// index.js —— DSH Envoy v2 App 主进程入口（Hana 1.0 / manifestVersion 2）
//
// 职责（薄代理层）：
//   1. 注册五个工具（dsh_run / dsh_status / dsh_approve / dsh_cancel / dsh_diagnose）——
//      参数校验后转调本 App 自己的受管 runtime（见 runtime/server.mjs）。
//   2. 管理 runtime 生命周期：懒启动（首次工具调用）、配置热同步、boot 文件（secret+config）。
//   3. 宿主任务通道：把异步派单注册成 session 级任务（sdk.tasks，delivery:next-step），
//      轮询 runtime 状态：任务终态 → tasks.complete/fail；DSH 审批挂起 → tasks.requestApproval。
//   4. 同步模式（wait=true）由本层轮询实现（runtime 的 run 永远立即返回）。
//
// 运行形态：AppHost child（无网络、install 只读 / app-data 可写）。所有 DSH 网络与文件访问
// 都在受管 runtime（profile=local-machine）里进行；本层与 runtime 之间是 loopback HTTP（sdk.runtime.fetch）。
// 为什么不用 native：native 在 Windows 上要求专用运行时身份，宿主侧就续命失败（实测）；
// local-machine 是 Hana 生态里其它本机型 App 都在用且验证可行的路径，语义上正是「本机应用工作流」。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { defineApp } from "./sdk/app-contract/server-client.js";

export const name = "dsh-envoy";

// ---- 常量（必须与 runtime/server.mjs 保持一致）----
const RUNTIME_ENTRY = "runtime/server.mjs";
const RUNTIME_READY_MARKER = "DSH_ENVOY_RUNTIME_READY";
const RUNTIME_SERVICE_ID = "dsh-envoy-runtime";
const BOOT_FILE = "runtime-boot.json";
// ---- 引擎生命周期的节奏与边界 ----
const RUNTIME_PORT_MIN = 40000; // 随机端口区间：避开固定端口的占用与上一实例残留
const RUNTIME_PORT_MAX = 60000;
const WATCHDOG_INTERVAL_MS = 10_000; // 看护周期
const RUNTIME_START_TIMEOUT_MS = 25_000; // 等引擎就绪的上限
const TOOL_WAIT_TIMEOUT_MS = 20_000; // 工具调用等引擎的上限
const PROFILE_CHAIN = ["local-machine", "native"]; // 运行模式优先级（scoped 在 Windows 上不可用）

const PUMP_INTERVAL_MS = 3000; // 轮询泵周期
const SYNC_POLL_MS = 2000; // 同步模式轮询周期
const SYNC_GRACE_MS = 60_000; // 同步模式在任务超时之外的宽限

// ---- 进程内单例（globalThis：跨工具共享；reload 时懒清理防叠加）----

function ensureState() {
  const g = globalThis;
  if (!g.__dshEnvoyApp || typeof g.__dshEnvoyApp !== "object") {
    g.__dshEnvoyApp = {
      sdk: null,
      runtimeId: null,
      runtimePort: null,
      usedProfile: null,
      secret: null,
      starting: null, // 启动单例 Promise（防并发重复拉起）
      readyAt: 0,
      lastError: null,
      attempts: [], // 最近一次启动的逐模式尝试记录
      watchdog: null,
      disposed: false,
      trackedOps: new Map(), // opId -> { taskId, sessionPath, tag, mode, createdAt }
      seenApprovals: new Map(), // dshApprovalId -> { at, taskId, tasksApprovalId }
      pumping: false,
      pumpFails: 0,
      timer: null,
    };
  }
  return g.__dshEnvoyApp;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cfgSnapshot(all) {
  // sdk.config.getAll() 已含 schema 默认值；只保留 runtime 认识的键，传递浅拷贝
  const keys = [
    "mode",
    "portAutoDiscover",
    "webPort",
    "desktopPort",
    "webToken",
    "webLogPath",
    "dshHome",
    "defaultCwd",
    "externalWorkspace",
    "defaultTimeoutMs",
    "approvalTimeoutMs",
    "externalModel",
    "externalReasoningEffort",
    "agentPreset",
  ];
  const out = {};
  for (const k of keys) {
    if (all && all[k] !== undefined) out[k] = all[k];
  }
  return out;
}

// ---- runtime 管理 ----

async function rtCall(sdk, st, method, apiPath, body) {
  if (!st.runtimeId) throw new Error("本地引擎未就绪（内部错误：应由 waitForRuntime 保证）");
  const init = {
    method,
    headers: { "x-dsh-envoy-secret": st.secret || "" },
  };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await sdk.runtime.fetch(st.runtimeId, apiPath, init);
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`runtime 响应不是 JSON（HTTP ${res.status}）：${String(text).slice(0, 200)}`);
  }
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error?.message || `runtime HTTP ${res.status}`);
  }
  return data?.result;
}

// ---- 引擎生命周期 ----
//
// 为什么启动不能放在工具调用里：Hana 的工具调用会带一枚调用令牌，宿主在 runtime.start 时
// 把它并进启动参数；而 local-machine 运行模式明确不接受作用域字段
// （readRoots / writeRoots / callToken / taskId）。两边规矩冲突，在工具 execute 里启动必然被拒。
// 正确的位置是 App 加载（apply）与后台定时器，那两处没有工具调用上下文。

/** 随机端口：避开固定端口的占用与上一实例残留。 */
function pickRuntimePort() {
  return RUNTIME_PORT_MIN + Math.floor(Math.random() * (RUNTIME_PORT_MAX - RUNTIME_PORT_MIN));
}

/** 等某个 runtime 从 starting 变成 ready；失败或退出返回 null（不抛）。 */
async function waitRuntimeReady(sdk, runtimeId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await sdk.runtime.get(runtimeId).catch(() => null);
    if (!info) return null;
    if (info.state === "ready" && info.service?.state === "ready") return info;
    if (info.state === "failed" || info.state === "exited" || info.state === "stopped") return null;
    await sleep(200);
  }
  return null;
}

/** 引擎状态快照（dsh_status / dsh_diagnose 降级时用）。 */
function engineStateSnapshot(st) {
  return {
    runtimeId: st.runtimeId,
    port: st.runtimePort,
    profile: st.usedProfile ?? null,
    readyAt: st.readyAt || null,
    starting: Boolean(st.starting),
    lastError: st.lastError ?? null,
    attempts: Array.isArray(st.attempts) ? st.attempts : [],
  };
}

/**
 * 拉起一个 runtime。只在 apply / 看护定时器里调用。
 * 用单例 Promise 锁防止并发重复启动。
 * @returns {Promise<string|null>} 就绪的 runtimeId；失败返回 null（错误留在 st.lastError）
 */
async function launchRuntime(sdk, st) {
  if (st.starting) return st.starting;
  st.starting = (async () => {
    try {
      const all = await sdk.config.getAll();
      const cfg = cfgSnapshot(all);
      if (!st.secret) st.secret = randomUUID();
      const port = pickRuntimePort();
      const boot = {
        secret: st.secret,
        port,
        config: cfg,
        startedAt: new Date().toISOString(),
      };
      const bootPath = path.join(sdk.dataDir, BOOT_FILE);
      await fs.promises.writeFile(bootPath, JSON.stringify(boot), "utf8");

      const attempts = [];
      let ready = null;
      for (const profile of PROFILE_CHAIN) {
        let started = null;
        try {
          started = await sdk.runtime.start({
            runtime: "node",
            entry: RUNTIME_ENTRY,
            profile,
            network: "external",
            service: { port, readyMarker: RUNTIME_READY_MARKER, id: RUNTIME_SERVICE_ID },
            args: ["--boot", bootPath],
          });
          ready = await waitRuntimeReady(sdk, started.runtimeId, RUNTIME_START_TIMEOUT_MS);
          if (ready) {
            attempts.push({ profile, ok: true, runtimeId: started.runtimeId });
            st.usedProfile = profile;
            break;
          }
          attempts.push({ profile, ok: false, error: "启动后未就绪" });
        } catch (e) {
          attempts.push({ profile, ok: false, code: e?.code ?? null, error: String(e?.message || e) });
        }
        if (started?.runtimeId) {
          await sdk.runtime.stop(started.runtimeId).catch(() => {});
        }
      }
      st.attempts = attempts;

      if (!ready) {
        st.lastError = attempts.map((a) => `${a.profile}=${a.code || a.error}`).join("；") || "无可用运行模式";
        st.runtimeId = null;
        st.readyAt = 0;
        return null;
      }
      st.runtimeId = ready.runtimeId;
      st.runtimePort = port;
      st.readyAt = Date.now();
      st.lastError = null;
      await sdk.logger.info(
        `dsh-envoy：本地引擎就绪（${ready.runtimeId}，profile=${st.usedProfile}，端口 ${port}）`,
      );
      return ready.runtimeId;
    } catch (e) {
      st.lastError = String(e?.message || e);
      return null;
    } finally {
      st.starting = null;
    }
  })();
  return st.starting;
}

/** 看护一次：引擎不在或已死就重建。 */
async function watchdogTick(sdk, st) {
  if (st.disposed) return;
  try {
    if (st.runtimeId) {
      const info = await sdk.runtime.get(st.runtimeId).catch(() => null);
      if (info && info.state === "ready" && info.service?.state === "ready") return;
      st.runtimeId = null;
      st.readyAt = 0;
    }
    await launchRuntime(sdk, st);
  } catch (e) {
    st.lastError = String(e?.message || e);
  }
}

/** 启动看护循环：App 加载时立即跑一次，之后周期检查。 */
function startWatchdog(sdk, st) {
  if (st.watchdog) {
    try {
      clearInterval(st.watchdog);
    } catch {
      // 忽略
    }
    st.watchdog = null;
  }
  st.disposed = false;
  void watchdogTick(sdk, st);
  st.watchdog = setInterval(() => {
    void watchdogTick(sdk, st);
  }, WATCHDOG_INTERVAL_MS);
  if (typeof st.watchdog?.unref === "function") st.watchdog.unref();
}

/**
 * 工具调用入口：只等引擎，绝不在这里启动。
 * @returns {Promise<string>} 可用的 runtimeId
 */
async function waitForRuntime(sdk, st, timeoutMs = TOOL_WAIT_TIMEOUT_MS) {
  const isReady = async () => {
    if (!st.runtimeId) return false;
    const info = await sdk.runtime.get(st.runtimeId).catch(() => null);
    return Boolean(info && info.state === "ready" && info.service?.state === "ready");
  };
  if (await isReady()) return st.runtimeId;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (st.starting) {
      await Promise.race([st.starting.catch(() => null), sleep(1000)]);
    } else {
      await sleep(300);
    }
    if (await isReady()) return st.runtimeId;
  }
  throw new Error(
    `本地引擎尚未就绪${st.lastError ? `（最近一次失败：${st.lastError}）` : ""}。`
    + "App 在后台自动重试，稍等再调一次即可；排查用 dsh_diagnose。",
  );
}

// ---- 轮询泵：任务终态 → tasks.complete/fail；新审批 → tasks.requestApproval ----

function startPump(sdk, st) {
  if (st.timer) {
    try {
      clearInterval(st.timer);
    } catch {
      // 忽略
    }
    st.timer = null;
  }
  st.pumpFails = 0;
  st.timer = setInterval(() => {
    pumpTick(sdk, st).catch(() => {});
  }, PUMP_INTERVAL_MS);
  // 不因内部定时器阻止宿主进程退出（App 进程由宿主 IPC 保持；unref 只影响退出行为）
  if (typeof st.timer?.unref === "function") st.timer.unref();
}

async function pumpTick(sdk, st) {
  if (st.pumping || !st.runtimeId) return;
  if (st.trackedOps.size === 0 && st.seenApprovals.size === 0) return;
  st.pumping = true;
  try {
    const state = await rtCall(sdk, st, "GET", "/state?lite=1");
    st.pumpFails = 0;

    // 1. 终态收集（取详情后完成任务通道；失败保留下轮重试）
    for (const [opId, tr] of [...st.trackedOps]) {
      const op = (state.ops || []).find((o) => o.opId === opId);
      if (!op) continue;
      if (op.status === "running" || op.status === "cancelling") continue;
      try {
        const detail = await rtCall(sdk, st, "GET", `/op?opId=${encodeURIComponent(opId)}`);
        const final = detail || op;
        if (op.status === "completed") {
          await sdk.tasks.complete(tr.taskId, doneResult(opId, final, tr.mode));
        } else {
          await sdk.tasks.fail(tr.taskId, {
            message: String(op.error || op.status || "error").slice(0, 500),
            opId,
            status: op.status,
            stopReason: op.stopReason ?? null,
          });
        }
        st.trackedOps.delete(opId);
      } catch {
        // 投递失败：保留跟踪，下轮以相同终态重试（对应 next-step 的「重试同一结果」语义）
      }
    }

    // 2. 新审批 → 宿主任务审批（通知 Agent；真实 DSH 应答仍走 dsh_approve → runtime）
    for (const ap of state.pendingApprovals || []) {
      if (!ap?.approvalId || st.seenApprovals.has(ap.approvalId)) continue;
      const tr = ap.opId ? st.trackedOps.get(ap.opId) : null;
      const rec = { at: Date.now(), taskId: tr?.taskId ?? null, tasksApprovalId: null };
      st.seenApprovals.set(ap.approvalId, rec);
      if (tr?.taskId) {
        try {
          const tasksApproval = await sdk.tasks.requestApproval({
            taskId: tr.taskId,
            label: `DSH 审批: ${ap.toolName || "tool"}`,
            details: {
              approvalId: ap.approvalId,
              opId: ap.opId ?? null,
              toolName: ap.toolName ?? null,
              reason: ap.reason ?? null,
              args: ap.argsPreview ?? null,
            },
            timeoutMs: 0, // 超时自动拒绝由 runtime 侧计时器负责（approvalTimeoutMs）
          });
          rec.tasksApprovalId = tasksApproval?.approvalId ?? null;
        } catch {
          // 审批通知失败：不影响 DSH 侧（dsh_status 仍可见 pending；超时兜底仍在）
        }
      }
    }

    // 3. 已解决的审批清理（保留仍在挂起的；防止表膨胀）
    const pendingIds = new Set((state.pendingApprovals || []).map((a) => a.approvalId));
    for (const [id] of [...st.seenApprovals]) {
      if (!pendingIds.has(id)) st.seenApprovals.delete(id);
    }
  } catch (e) {
    st.pumpFails += 1;
    if (st.pumpFails >= 20) {
      // 连续失败（约 1 分钟）：停泵并丢弃 runtime 引用，允许下次工具调用重建
      try {
        clearInterval(st.timer);
      } catch {
        // 忽略
      }
      st.timer = null;
      st.runtimeId = null;
      try {
        await sdk.logger.warn(`dsh-envoy：轮询泵连续失败，已停泵（${e?.message || e}）`);
      } catch {
        // 日志失败静默
      }
    }
  } finally {
    st.pumping = false;
  }
}

/** 异步完成通道的 result 负载（对齐 v1 deferred resolve 的 doneResult 结构） */
function doneResult(opId, final, mode) {
  return {
    kind: "dsh-done",
    opId,
    tool: "dsh_run",
    tag: final?.tag ?? null,
    sessionId: final?.sessionId ?? null,
    mode: mode ?? null,
    status: final?.status ?? "error",
    stopReason: final?.stopReason ?? null,
    conclusion: String(final?.conclusion ?? "").slice(0, 4000),
    checkpoints: Array.isArray(final?.checkpoints) ? final.checkpoints : [],
    artifacts: Array.isArray(final?.artifacts) ? final.artifacts : [],
    usage: final?.usage ?? null,
    durationMs: final?.durationMs ?? null,
    ...(final?.error ? { error: String(final.error).slice(0, 500) } : {}),
  };
}

// ---- 文案辅助 ----

/** 路由动作的人话说明（拼进返回文本；explicit / ignored 输出空串） */
function routeActionText(action, sid) {
  const short = sid ? String(sid).slice(0, 12) : null;
  switch (action) {
    case "reuse":
      return `，延续工程会话 ${short ? `${short}…` : ""}`;
    case "create":
      return "，已登记新工程会话（后续同工程任务将自动延续）";
    case "new-with-handoff":
      return "，已开新会话（任务书已附带旧会话交接摘要）";
    case "new-no-old":
      return "，已开新会话（无旧会话可交接）";
    case "reuse-failed-recreated":
      return "，旧会话已失效，自动新建并登记新会话";
    case "no-cwd":
      return "，本次未参与会话延续（未提供工作目录 cwd）";
    case "explicit":
    case "ignored":
    default:
      return "";
  }
}

const MODE_LINE = (base) => `生效模式：external（直连您自跑的 DSH @${base || "127.0.0.1"}）`;

const RUN_FOLLOWUP =
  "⚠️ 派单后请立即盯梢：用 exec_command 等待 15~20 秒后调 dsh_status；若发现挂起审批，立即向用户内联问询" +
  "（呈现 DSH 审批标识、工具名、理由、命令原文），用户答复后调 dsh_approve；未发现审批且任务未结束则再盯 1~2 轮（共最多 5 轮），" +
  "之后如实告知用户任务仍在后台运行。";

// ---- 工具实现 ----

// ---- 工具元数据单一真源（TOOL_META）----
// 本数组是五个工具静态声明的唯一真源：index.js 据此注册（buildTools 组装 execute）；
// manifest.json 的 activation.tools 由 tools/gen-tools-manifest.mjs 从本数组生成。改描述只改这里。
export const TOOL_META = [
    {
      name: "dsh_run",
      description:
        "把任务交给 DeepSeek Harness（dsh）执行：dsh 是完整编码 agent（官方 API、沙箱 bash 与文件系统工具、上下文压缩、subagent 级联），" +
        "任务文本作为用户消息发给 dsh agent，cwd 是其沙箱工作目录，外接模式下同时是会话延续的钥匙（建议传本任务所属的工程目录）。" +
        "默认异步：立即返回「已派单」，任务完成后宿主经后台消息自动唤醒、结果送达；传 wait=true 同步等待最终结果（长任务会阻塞当前回合）。" +
        "外接模式：agent 请求越界权限时任务挂起，插件经宿主任务通道发审批通知（带 opId/approvalId/理由/参数原文），用 dsh_approve 应答；" +
        "无人应答超时自动拒绝（approvalTimeoutMs，0=禁用）。" +
        "注意：外接同步模式（wait=true）无审批通知（已知边界），挂起审批只能靠超时自动拒绝或在 dsh Web UI 处理。" +
        "resume：外接模式传 sessionId 复用已有会话继续（agent 保留上文）。" +
        "agentPreset：仅外接模式生效（session.create 透传预设 id，预设传递不复制）。" +
        "进度与任务记录用 dsh_status 查看；止损用 dsh_cancel。",
      parameters: {
        type: "object",
        properties: {
          task: { type: "string", description: "要 dsh 执行的任务书文本（作为用户消息发给 dsh agent，应包含完整上下文与明确交付物）" },
          cwd: { type: "string", description: "dsh agent 的工作目录（绝对路径）。外接模式的会话延续钥匙：传本任务所属的工程目录，同目录任务按工程标记复用同一会话；不传时回落插件设置「派单默认目录」。resume（传 sessionId）时被忽略" },
          project: { type: "string", description: "工程标记（可选）：同一目录下区分多个工程的会话，例如 hdb-repo、side-chat。传了它，路由按「目录 + 标记」记账，同标记的派单接续同一会话；留空则按目录记账（旧行为）。" },
          timeout: { type: "number", description: "超时秒数，缺省用插件配置 defaultTimeoutMs（默认 600 秒）。长任务建议显式调大" },
          wait: { type: "boolean", description: "false（默认）= 异步：立即返回已派单，完成后宿主唤醒、结果后台送达；true = 同步：等任务跑完直接返回最终结果（长任务会阻塞当前回合；外接模式同步时无审批通知）" },
          sessionId: { type: "string", description: "复用已有 dsh 会话（resume）：传上次任务的 sessionId 则在该会话继续，agent 保留上文。目标会话应已空闲。显式传 sessionId 时优先于 sessionPolicy（不查路由表、不写路由表）" },
          sessionPolicy: { type: "string", enum: ["auto", "new"], description: "会话策略：auto（默认）= 按工作目录（cwd）查会话路由表，该工程有活跃会话则自动复用（agent 保留上文，省 token）；未命中则新建并登记进路由表。new = 强制新建会话；新建前自动从旧会话（同 cwd 的活跃会话，若有）提取交接摘要，拼在任务书开头。何时用 new：DSH 侧上下文太满、旧会话状态混乱、或想干净重来。决定权在用户口头指示，本机制不做自动检测" },
          agentPreset: { type: "string", description: "Agent 预设 id：新建会话时经 session.create 透传给 DSH（预设传递不复制，插件不存任何预设定义）。不传时插件不动 DSH 的默认预设（尊重用户已有 DSH）。resume（传 sessionId）时该值被忽略。" },
          permission: { type: "string", enum: ["workspace-write", "danger-full-access", "read-only"], description: "保留参数（v2 首版暂无内置模式，外接模式传此参数会报错）。外接模式下 DSH 的权限由审批流程管理：审批挂起时用 dsh_approve 放行即可" },
        },
        required: ["task"],
      },
      sessionPermission: { kind: "external_side_effect" },
    },
    {
      name: "dsh_status",
      description:
        "查 dsh 连接状态与任务记录（只读，无副作用）：连接模式与健康（外接服务探测 + 端口自动发现）、运行中任务、" +
        "近期任务记录（最近 50 条，含每条任务的审批历史）、挂起审批列表（approvalId/toolName/args 摘要/理由，用 dsh_approve 应答）、" +
        "DSH 侧对账（外接健康时自动列出「DSH 侧活动会话但不在本地任务记录」的情况，宿主重启后对账用）。" +
        "外接模式传 sessionId 可查询该 dsh 会话是否在当前任务记录。",
      parameters: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "可选：查询指定 dsh 会话是否在当前任务记录（存在/不存在，尽力返回 cwd 等摘要）" },
        },
        required: [],
      },
      sessionPermission: { readOnly: true },
    },
    {
      name: "dsh_approve",
      description:
        "应答 dsh 任务挂起的权限审批：dsh agent 请求越界权限时任务挂起，插件经宿主任务通道发审批通知" +
        "（带 approvalId/toolName/理由/参数原文）。allowed-once（默认）= 放行本次请求，agent 继续执行；" +
        "rejected = 拒绝本次请求。无人应答超时自动拒绝（approvalTimeoutMs，0=禁用）；审批也可在 dsh Web UI 人工处理。",
      parameters: {
        type: "object",
        properties: {
          approvalId: { type: "string", description: "审批 id（审批通知里带）" },
          outcome: { type: "string", enum: ["allowed-once", "rejected"], description: "allowed-once（默认）= 放行本次请求；rejected = 拒绝本次请求" },
          toolName: { type: "string", description: "展示用：DSH 请求越界的工具名（审批通知里带，弹窗展示用）" },
          reason: { type: "string", description: "展示用：DSH 请求越界的理由（审批通知里带，弹窗展示用）" },
          args: { type: "string", description: "展示用：DSH 要执行的命令/参数原文（审批通知里带，弹窗展示用，授权决策依据）" },
          taskPreview: { type: "string", description: "展示用：所属任务预览（审批通知里带，弹窗展示用）" },
        },
        required: ["approvalId"],
      },
      sessionPermission: { kind: "external_side_effect" },
    },
    {
      name: "dsh_cancel",
      description:
        "取消运行中的 dsh 任务（止损）：不传 id 时取消唯一运行中的任务；有多个任务在跑时须传 id 指定。" +
        "传 sessionId（内部中断会话，任务以 aborted 终态收尾）。幂等：无运行任务时返回「无需取消」。",
      parameters: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "要取消任务对应的 dsh 会话 id（dsh_run 返回 / dsh_status 任务记录里带）。缺省取消唯一运行中的任务；有多个任务在跑时必须传" },
        },
        required: [],
      },
      sessionPermission: { kind: "external_side_effect" },
    },
    {
      name: "dsh_diagnose",
      description:
        "dsh 连接自愈体检（只读，无副作用）：定位「连不上 DSH」到底坏在哪一环——" +
        "① 配置路径（DSH 启动日志目录 / token 文件 / DSH 家目录 / .credentials.yaml 的存在性）；" +
         "①.5 端口自动发现（DSH 桌面端 0.2.x 起改用动态端口，这里报当下发现的端口）；" +
        "② 连接（外接服务可达性与凭据健康，发现的动态端口 + 固定候选逐一探测）；" +
        "③ 运行记录（任务记录条数、会话路由、运行中任务、挂起审批、最近一条错误）。" +
        "每项附人话修复指引（坏在哪/为什么坏/怎么修）。",
      parameters: { type: "object", properties: {}, required: [] },
      sessionPermission: { readOnly: true },
    },
  ];

function buildTools(sdk, st) {
  const registerCommon = async () => {
    // 只等引擎就绪；启动由 App 加载阶段与看护定时器负责（那里没有工具调用上下文）
    await waitForRuntime(sdk, st);
  };

  /** dsh_run */
  async function toolRun(args, context) {
    const task = String(args?.task ?? "").trim();
    if (!task) throw new Error("task 不能为空：请给出要 dsh 执行的任务书文本");
    const params = {
      task,
      cwd: args?.cwd,
      project: args?.project,
      timeout: args?.timeout,
      sessionId: args?.sessionId,
      sessionPolicy: args?.sessionPolicy,
      agentPreset: args?.agentPreset,
      permission: args?.permission,
    };
    await registerCommon();
    const res = await rtCall(sdk, st, "POST", "/run", { params });
    const isSync = args?.wait === true;
    const routeText = routeActionText(res.routeAction, res.sessionId);
    const modeLine = MODE_LINE(res.externalBase);
    const tagOut = res.tag ?? "??";

    if (!isSync) {
      // 异步：注册宿主任务通道（完成后经 next-step 唤醒；失败降级为纯盯梢）
      let taskNote = "";
      if (context?.callToken) {
        try {
          const task = await sdk.tasks.create({
            callToken: context.callToken,
            scope: "session",
            label: `DSH 任务【${tagOut}】`,
            delivery: "next-step",
            metadata: { opId: res.opId, tag: res.tag ?? null },
          });
          st.trackedOps.set(res.opId, {
            taskId: task.taskId,
            sessionPath: context.sessionPath ?? null,
            tag: res.tag ?? null,
            mode: res.mode,
            createdAt: Date.now(),
          });
        } catch (e) {
          taskNote = `（任务通道注册失败，完成后请用 dsh_status 主动查询结果：${String(e?.message || e).slice(0, 200)}）`;
        }
      } else {
        taskNote = "（无调用凭证，未注册任务通道；完成后请用 dsh_status 主动查询结果）";
      }
      return {
        content: [
          {
            type: "text",
            text:
              `已派单【${tagOut}】任务（opId: ${res.opId}）。${modeLine}${routeText}` +
              `完成后宿主经后台消息带回结果；进度与任务记录可随时用 dsh_status 查看，止损用 dsh_cancel。${RUN_FOLLOWUP}${taskNote}`,
          },
        ],
        details: {
          dsh: { opId: res.opId, tag: res.tag, sessionId: res.sessionId, status: "running", mode: res.mode, wait: false, policy: res.policy, routeAction: res.routeAction },
        },
      };
    }

    // 同步：轮询直到终态（runtime 的 run 永远立即返回）
    const all = await sdk.config.getAll();
    const defMs = Number(all?.defaultTimeoutMs);
    const timeoutMs = Number.isFinite(Number(args?.timeout)) && Number(args.timeout) > 0
      ? Number(args.timeout) * 1000
      : Number.isFinite(defMs) && defMs > 0
        ? defMs
        : 600000;
    const deadline = Date.now() + timeoutMs + SYNC_GRACE_MS;
    let final = null;
    while (Date.now() < deadline) {
      const state = await rtCall(sdk, st, "GET", "/state?lite=1");
      const op = (state.ops || []).find((o) => o.opId === res.opId);
      if (op && op.status !== "running" && op.status !== "cancelling") {
        try {
          final = await rtCall(sdk, st, "GET", `/op?opId=${encodeURIComponent(res.opId)}`);
        } catch {
          final = op;
        }
        break;
      }
      await sleep(SYNC_POLL_MS);
    }
    if (!final) {
      throw new Error(`dsh_run 同步等待超时（opId ${res.opId} 仍在运行；可用 dsh_status 查看，或改用 wait=false 异步模式）`);
    }
    const conclusion = String(final?.conclusion ?? "");
    const head0 = conclusion || "（dsh 未返回文本）";
    const head = head0.startsWith(`【${tagOut}】`) ? head0.slice(tagOut.length + 2) : head0.slice(0, 4000);
    const statusLine =
      final?.status === "completed"
        ? ""
        : `\n[status: ${final?.status ?? "error"}${final?.stopReason ? `, stopReason: ${final.stopReason}` : ""}]` +
          (final?.error ? `\n错误：${String(final.error).slice(0, 300)}` : "");
    const syncNote = "\n（同步模式无审批通知：任务若中途挂起审批，只能等超时自动拒绝或在 dsh Web UI 处理）";
    const u = final?.usage ?? null;
    const usageLine = u
      ? `\n用量：输入 ${u.input ?? "—"} · 输出 ${u.output ?? "—"} · 缓存 ${u.cache ?? "—"} · 耗时 ${Math.round((Number(final?.durationMs) || 0) / 100) / 10}s · 会话 ${String(final?.sessionId ?? res.sessionId ?? "—").slice(0, 12)}…`
      : "";
    return {
      content: [
        {
          type: "text",
          text: `【${tagOut}】${head}${statusLine}${syncNote}${usageLine}\n${modeLine}${routeActionText(final?.routeAction ?? res.routeAction, final?.sessionId ?? res.sessionId)}`,
        },
      ],
      details: {
        dsh: {
          opId: res.opId,
          tag: final?.tag ?? res.tag,
          sessionId: final?.sessionId ?? res.sessionId,
          mode: res.mode,
          status: final?.status ?? "error",
          stopReason: final?.stopReason ?? null,
          conclusion: conclusion.slice(0, 4000),
          checkpoints: Array.isArray(final?.checkpoints) ? final.checkpoints : [],
          artifacts: Array.isArray(final?.artifacts) ? final.artifacts : [],
          usage: final?.usage ?? null,
          durationMs: final?.durationMs ?? null,
          wait: true,
          policy: res.policy,
          routeAction: final?.routeAction ?? res.routeAction,
          ...(final?.error ? { error: String(final.error).slice(0, 500) } : {}),
        },
      },
    };
  }

  /** dsh_status */
  async function toolStatus(args) {
    try {
      await waitForRuntime(sdk, st, 8000);
    } catch {
      // 引擎未就绪时也给一份可读状态，而不是直接抛错
      const snap = engineStateSnapshot(st);
      const lines = [
        "本地引擎：❌ 未就绪" + (snap.lastError ? `（${snap.lastError}）` : ""),
        `运行模式尝试：${snap.attempts.length ? snap.attempts.map((a) => `${a.profile}=${a.ok ? "就绪" : (a.code || a.error)}`).join("；") : "尚未开始"}`,
        "运行中：无",
        "挂起审批：无",
        "提示：引擎由 App 在后台每 10 秒重试；稍等再查，或调 dsh_diagnose 看明细。",
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { dsh: { engine: snap } },
      };
    }
    const sessionId = String(args?.sessionId ?? "").trim();
    const s = await rtCall(
      sdk,
      st,
      "GET",
      sessionId ? `/state?sessionId=${encodeURIComponent(sessionId)}` : "/state",
    );
    const cfg = s.cfgEcho || {};
    const lines = [];
    lines.push(`连接模式：${cfg.mode || "auto"}${s.connection?.effectiveMode ? `（当前生效：${s.connection.effectiveMode}）` : "（连接尚未建立）"}`);
    if (s.external) {
      lines.push(
        `外部 DSH：${s.external.base ?? "—"} ${s.external.healthy ? "✅ 健康" : s.external.reachable ? `⚠️ 可达但凭据不可用：${s.external.authError ?? "未知"}` : "❌ 不可达"}` +
          (Array.isArray(s.external.candidates) && s.external.candidates.length > 1 ? `（候选：${s.external.candidates.join("、")}）` : ""),
      );
    }
    if (s.external) {
      const discovered = Array.isArray(s.external.discoveredPorts) ? s.external.discoveredPorts : [];
      lines.push(
        discovered.length
          ? `端口自动发现：✅ ${discovered.join("、")}（DSH 桌面端 0.2.x 起为动态端口）`
          : "端口自动发现：➖ 未发现（只用固定候选 3080 / 19387）",
      );
    }
    const running = s.running ?? [];
    if (running.length) {
      lines.push(
        `运行中 ${running.length} 个：` +
          running
            .map((r) => `${r.opId ?? "?"}${r.sessionId ? `（会话 ${String(r.sessionId).slice(0, 12)}…）` : ""}${r.cancelled ? "[已请求取消]" : ""}`)
            .join("；"),
      );
    } else {
      lines.push("运行中：无");
    }
    const pas = s.pendingApprovals ?? [];
    if (pas.length) {
      lines.push(
        `挂起审批 ${pas.length} 个（用 dsh_approve 应答）：` +
          pas.map((p) => `${p.approvalId} [${p.toolName ?? "tool"}]${p.reason ? `（${String(p.reason).slice(0, 80)}）` : ""}`).join("；"),
      );
    } else {
      lines.push("挂起审批：无");
    }
    if (s.reconcile?.unknown?.length) {
      lines.push(
        `⚠️ DSH 侧有 ${s.reconcile.unknown.length} 个活动会话不在本地任务记录（可能宿主重启过）：` +
          s.reconcile.unknown.map((u2) => `${u2.sessionId}（${u2.updatedAgo ?? "更新时间未知"}，状态 ${u2.state}）`).join("；"),
      );
      lines.push("如需接管请向用户说明并派新任务或 resume");
    }
    const ops = s.ops ?? [];
    if (ops.length) {
      lines.push(`近期任务（${ops.length} 条，最新在前）：`);
      for (const o of ops.slice(0, 20)) {
        lines.push(
          `· ${o.opId} ${o.status}${o.status === "interrupted" ? "（上次中断）" : ""} ${o.tag ?? ""} ` +
            `${o.durationMs != null ? `${(o.durationMs / 1000).toFixed(1)}s` : "-"} ` +
            `${String(o.task ?? "").slice(0, 40)}${o.approvals?.length ? `（审批 ${o.approvals.length} 条）` : ""}`,
        );
      }
    } else {
      lines.push("近期任务：空");
    }
    if (sessionId) {
      if (s.session?.found) {
        lines.push(
          `会话 ${sessionId}：存在` +
            `${s.session.cwd ? `（cwd: ${s.session.cwd}` : ""}` +
            `${s.session.title ? `，title: ${String(s.session.title).slice(0, 80)}` : ""}${s.session.cwd ? "）" : ""}`,
        );
      } else if (s.sessionNote) {
        lines.push(s.sessionNote);
      }
    }
    const routeEntries = Object.entries(s.routes ?? {});
    if (routeEntries.length) {
      lines.push(`会话路由表（${routeEntries.length} 个工程，auto 模式自动延续）：`);
      for (const [cwd, v] of routeEntries) {
        const ago =
          v.updatedAt && Number.isFinite(Date.parse(v.updatedAt))
            ? `${Math.max(0, Math.round((Date.now() - Date.parse(v.updatedAt)) / 60000))} 分钟前更新`
            : "更新未知";
        const shownKey = String(cwd).split(String.fromCharCode(0)).join("  ⊙工程：");
        lines.push(`· ${shownKey} → ${String(v.sessionId).slice(0, 12)}…（${ago}）`);
      }
      lines.push("想开新会话：对 Agent 说「开新会话」即可（sessionPolicy=new，自动带交接摘要）");
    } else {
      lines.push("会话路由表：空（同工程任务将新建会话并自动登记）");
    }
    return {
      content: [{ type: "text", text: lines.join("\n") }],
      details: { dsh: { ...s } },
    };
  }

  /** dsh_approve */
  async function toolApprove(args) {
    const approvalId = String(args?.approvalId ?? "").trim();
    if (!approvalId) throw new Error("approvalId 必填（审批通知里带）");
    const outcome = args?.outcome === "rejected" ? "rejected" : "allowed-once";
    await registerCommon();
    const res = await rtCall(sdk, st, "POST", "/approve", { approvalId, outcome });
    // 宿主任务审批收尾（若泵曾注册过）
    const rec = st.seenApprovals.get(approvalId);
    if (rec?.tasksApprovalId) {
      try {
        await sdk.tasks.respondApproval({ approvalId: rec.tasksApprovalId, outcome: outcome === "rejected" ? "rejected" : "allowed-once" });
      } catch {
        // 宿主侧收尾失败不影响 DSH 侧应答结果
      }
    }
    const verb = res.outcome === "allowed-once" ? "已放行" : "已拒绝";
    const reasonText = res.reason ? `（理由：${String(res.reason).slice(0, 300)}）` : "";
    return {
      content: [{ type: "text", text: `${verb}审批 ${res.approvalId} [${res.toolName ?? "tool"}]${reasonText}` }],
      details: { dsh: { approvalId: res.approvalId, toolName: res.toolName, outcome: res.outcome, accepted: Boolean(res.accepted) } },
    };
  }

  /** dsh_cancel */
  async function toolCancel(args) {
    const sid = String(args?.sessionId ?? "").trim();
    await registerCommon();
    const res = await rtCall(sdk, st, "POST", "/cancel", { sessionId: sid || undefined });
    if (!res?.cancelled) {
      const why = res?.reason === "not-found"
        ? `${sid || "（未指定）"} 对应的任务不存在或已结束（取消幂等）`
        : "没有运行中的 dsh 任务（尚未派单或任务已全部收尾）";
      return {
        content: [{ type: "text", text: `无需取消：${why}` }],
        details: { dsh: { sessionId: sid || null, cancelled: false, runningCount: res?.runningCount ?? 0 } },
      };
    }
    const short = res.sessionId ? `${String(res.sessionId).slice(0, 12)}…` : "（会话尚未建立）";
    return {
      content: [
        {
          type: "text",
          text: `已请求取消任务 ${res.opId ?? sid}（会话 ${short}）：dsh agent 将收到中断，任务以 aborted 终态收尾，宿主经后台消息带回结果`,
        },
      ],
      details: { dsh: { opId: res.opId ?? null, sessionId: res.sessionId ?? null, accepted: Boolean(res.accepted), status: "cancelling" } },
    };
  }

  /** dsh_diagnose */
  async function toolDiagnose() {
    let engineReady = true;
    try {
      await waitForRuntime(sdk, st, 5000);
    } catch {
      engineReady = false;
    }
    if (!engineReady) {
      const snap = engineStateSnapshot(st);
      const lines = [
        "【dsh 体检报告】（DSH Envoy v2 · 本地引擎未就绪）",
        `① 引擎：❌ 未就绪${snap.lastError ? `（${snap.lastError}）` : ""}`,
        `② 运行模式尝试：${snap.attempts.length ? snap.attempts.map((a) => `${a.profile}=${a.ok ? "就绪" : (a.code || a.error)}`).join("；") : "尚未开始"}`,
        `③ 当前实例：${snap.runtimeId ?? "无"}${snap.port ? `（端口 ${snap.port}）` : ""}${snap.profile ? ` profile=${snap.profile}` : ""}`,
        "",
        "说明：引擎由 App 在加载时启动，不在工具调用里启动；后台每 10 秒重试一次。",
        "一直停在这里时：确认本 App 已获授本机运行能力（local-machine 或 native），且 DSH 服务在运行。",
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { dsh: { engine: snap } },
      };
    }
    const res = await rtCall(sdk, st, "POST", "/diagnose");
    return {
      content: [{ type: "text", text: res?.text ?? "（诊断未返回文本）" }],
      details: { dsh: { ...(res?.details ?? {}), engine: engineStateSnapshot(st) } },
    };
  }

  // 工具元数据（name/description/parameters/sessionPermission）见文件顶部 TOOL_META；
  // manifest.json 的 activation.tools 与它同源生成。
  const handlers = {
    dsh_run: toolRun,
    dsh_status: toolStatus,
    dsh_approve: toolApprove,
    dsh_cancel: toolCancel,
    dsh_diagnose: toolDiagnose,
  };
  return TOOL_META.map((meta) => ({ ...meta, execute: handlers[meta.name] }));
}

// ---- 入口 ----

export default defineApp(async (sdk) => {
  await sdk.logger.info("dsh-envoy：v2 App 加载中…");
  const st = ensureState();

  // reload 防叠加：清掉上一实例的轮询泵（globalThis 单例跨实例共享）
  if (st.timer) {
    try {
      clearInterval(st.timer);
    } catch {
      // 忽略
    }
    st.timer = null;
  }

  // 注册五个工具（与 manifest.activation.tools 静态声明一致）
  const tools = buildTools(sdk, st);
  for (const t of tools) {
    await sdk.tools.register({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      sessionPermission: t.sessionPermission,
      execute: async (argsWithContext) => {
        const { context, ...toolArgs } = argsWithContext ?? {};
        return t.execute(toolArgs, context ?? {});
      },
    });
  }

  // 启动轮询泵（任务终态/审批 → 宿主任务通道）
  startPump(sdk, st);
  // 启动引擎看护：App 加载阶段没有工具调用上下文，runtime 只能从这里拉起
  startWatchdog(sdk, st);
  await sdk.logger.info(`dsh-envoy：已注册 ${tools.length} 个工具，引擎看护已启动`);
});
