// api.mjs —— runtime 侧业务核心
// 从 v1 tools/dsh-run.js、dsh-status.js、dsh-approve.js、dsh-cancel.js、dsh-diagnose.js 提取
// 「与宿主无关」的业务逻辑，重排为 runtime 的 HTTP API 处理函数。
// 宿主交互（deferred 通道 / 会话唤醒 / sessionPath / 返回文本组装）在 App 主进程侧完成；
// 这里只管：连接、任务引擎、状态快照、审批/取消、诊断、任务记录落盘。
//
// 与 v1 的差异（有意为之）：
//   - bundled（内置）模式：v2 首版暂未提供，连接层给人话错误（见 connection.mjs）。
//   - 配置来源：v1 直读 dataDir/config.json；v2 由主进程随每次调用传入（setConfig）。
//   - run() 永远「启动后台任务并立即返回」：同步等待（wait=true）由主进程轮询实现。

import fs from 'node:fs';
import path from 'node:path';
import { DshConnection } from './lib/connection.mjs';
import { TaskRunner } from './lib/task.mjs';
import { LabelStore } from './lib/labels.mjs';
import { SessionRoutes } from './lib/session-routes.mjs';
import { appendTaskRow, loadTaskLog, OP_KEEP } from './lib/task-log.mjs';
import { makeExternalClient } from './lib/external.mjs';
import { dshHome as dshHomeOf } from './lib/desktop-credentials.mjs';
import { discoverDshPorts } from './lib/port-discovery.mjs';

// ---- 小工具 ----

const HANDOFF_TIMEOUT_MS = 10_000; // 交接摘要提取超时（不阻塞主流程太久）
const HANDOFF_MAX_CHARS = 500; // 交接摘要长度上限

function nextOpId() {
  return `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
}

/** 带超时的 Promise（超时 reject，不悬挂） */
function withTimeout(promise, ms, msg) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(msg)), ms)),
  ]);
}

/** 从 history 事件数组提取最近的有效消息文本（与 v1 dsh-run / task.js 同读取链） */
function extractLastTexts(events) {
  const texts = [];
  for (const item of Array.isArray(events) ? events : []) {
    const ev = item?.event ?? item;
    if (!ev || typeof ev !== 'object') continue;
    const t = ev.type;
    if (t !== 'assistant/message' && t !== 'turn/end' && t !== 'message') continue;
    let text = '';
    const msg = ev.message ?? (ev.data && ev.data.message);
    if (msg && typeof msg === 'object') {
      if (Array.isArray(msg.content)) {
        text = msg.content
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('');
      } else if (typeof msg.content === 'string') {
        text = msg.content;
      }
    }
    if (!text && typeof ev.data === 'string') text = ev.data;
    text = String(text ?? '').trim();
    if (text) texts.push(text);
  }
  return texts;
}

function clipHandoff(text) {
  const t = String(text ?? '').trim();
  if (!t) return '';
  return t.length > HANDOFF_MAX_CHARS ? `${t.slice(0, HANDOFF_MAX_CHARS)}…` : t;
}

/** 会话失效判定（auto 复用失败时触发自动新建的凭据） */
function isSessionGone(e) {
  const msg = String(e?.message || e);
  return /not ?found|不存在|未找到|archived|已归档|invalid session/i.test(msg);
}

/** 审批 args 摘要：对象/数组转 JSON，超过 300 字符截断 */
function summarizeArgs(args) {
  if (args == null) return null;
  let s;
  try {
    s = typeof args === 'string' ? args : JSON.stringify(args);
  } catch {
    s = String(args);
  }
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

/** 尽力抽取会话摘要字段（schema 未知，取常见键；全空时给 JSON 截断兜底） */
function pickSessionFields(raw) {
  if (!raw || typeof raw !== 'object') return { raw: String(raw).slice(0, 300) };
  const out = {};
  for (const k of ['sessionId', 'id', 'cwd', 'title', 'workspaceId', 'updatedAt', 'createdAt', 'status', 'model']) {
    if (raw[k] !== undefined && raw[k] !== null) out[k] = raw[k];
  }
  if (Object.keys(out).length === 0) {
    try {
      out.raw = JSON.stringify(raw).slice(0, 300);
    } catch {
      out.raw = String(raw).slice(0, 300);
    }
  }
  return out;
}

/** 时间戳 → 「更新于 N 分钟前」人话 */
function agoText(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '更新时间未知';
  const ms = n < 1e12 ? n * 1000 : n; // 防御：秒/毫秒皆兼容
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60000));
  return `更新于 ${mins} 分钟前`;
}

function fileExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p);
  } catch {
    return false;
  }
}

// ---- RuntimeCore ----

export class RuntimeCore {
  /**
   * @param {object} opts
   * @param {string} opts.dataDir  App 数据目录（app-data/dsh-envoy；runtime 隐式可写）
   * @param {object} [opts.cfg]    初始配置快照（主进程传入）
   * @param {function} [opts.log]  日志函数 (level, msg) => void
   */
  constructor({ dataDir, cfg, log } = {}) {
    this.dataDir = dataDir || null;
    this.cfg = { ...(cfg || {}) };
    this.log = typeof log === 'function' ? log : () => {};
    this.startedAt = new Date().toISOString();
    this.connection = null;
    this.runner = null;
    this.ops = new Map();
    this.labels = new LabelStore(this.dataDir);
    this.routes = new SessionRoutes(this.dataDir);
    this.routes.load();
    this._taskLogLoaded = false;
  }

  _log(level, msg) {
    try {
      this.log(level, msg);
    } catch {
      // 日志失败静默
    }
  }

  /** 刷新配置（主进程随调用传入最近值；连接层同步刷新） */
  setConfig(cfg) {
    this.cfg = { ...(cfg || {}) };
    if (this.connection) this.connection.cfg = this.cfg;
  }

  /** 任务记录启动恢复（幂等） */
  _loadLog() {
    if (this._taskLogLoaded) return;
    this._taskLogLoaded = true;
    const adapter = {
      dataDir: this.dataDir,
      ops: this.ops,
      _taskLogLoaded: false,
    };
    loadTaskLog(adapter);
    this.ops = adapter.ops;
  }

  /** 懒建连接并 ensure（人话错误）——external 校验可达与凭据；bundled 抛「暂未提供」 */
  async ensureConnection() {
    const cfg = this.cfg;
    if (!this.connection) {
      this.connection = new DshConnection({ mode: cfg.mode, cfg, dataDir: this.dataDir, logger: (m) => this._log('info', m) });
    }
    this.connection.cfg = cfg;
    await this.connection.ensure();
    return this.connection;
  }

  /** 懒建/刷新 TaskRunner 单例（external 腿） */
  _ensureRunner(conn, mode) {
    const cfg = this.cfg;
    if (!this.runner) {
      this.runner = new TaskRunner({
        client: conn.client,
        labels: this.labels,
        defaultTimeoutMs: cfg.defaultTimeoutMs,
        approvalTimeoutMs: cfg.approvalTimeoutMs,
        dataDir: this.dataDir,
        logger: {
          debug: (m) => this._log('debug', m),
          info: (m) => this._log('info', m),
          warn: (m) => this._log('warn', m),
          error: (m) => this._log('error', m),
        },
        onApproval: (pending) => {
          // 审批抵达记录（状态事实源 = runner.pendingApprovals，/state 直接读）
          this._log('info', `[dsh-envoy] 审批挂起：${pending.approvalId} [${pending.toolName ?? 'tool'}]`);
        },
        opLog: this.ops,
        mode,
        externalModel: cfg.externalModel,
        externalReasoningEffort: cfg.externalReasoningEffort,
        externalWorkspace: cfg.externalWorkspace,
      });
    }
    // 每次派单刷新：client / 模式 / 超时（对齐 v1 dsh-run 的 live 配置刷新语义）
    this.runner.client = conn.client;
    this.runner.mode = mode;
    const defMs = Number(cfg.defaultTimeoutMs);
    if (Number.isFinite(defMs) && defMs > 0) this.runner.defaultTimeoutMs = defMs;
    this.runner.approvalTimeoutMs = cfg.approvalTimeoutMs;
    this.runner.externalModel = cfg.externalModel;
    this.runner.externalReasoningEffort = cfg.externalReasoningEffort;
    this.runner.externalWorkspace = cfg.externalWorkspace;
    return this.runner;
  }

  // ---- 派单（dsh_run 核心；启动后台任务并立即返回） ----

  /**
   * @param {object} params 工具参数（task/cwd/project/timeout/sessionId/sessionPolicy/agentPreset/permission）
   * @returns {Promise<object>} { opId, tag, mode, sessionId, routeAction, cwd, policy, agentPreset, startedAt, externalBase }
   */
  async run(params = {}) {
    this._loadLog();
    const cfg = this.cfg;
    const task = String(params.task ?? '').trim();
    if (!task) throw new Error('task 不能为空：请给出要 dsh 执行的任务书文本');
    const sidParam = String(params.sessionId ?? '').trim() || null;
    const cwd = String(params.cwd ?? '').trim() || String(cfg.defaultCwd ?? '').trim();
    const project = String(params.project ?? '').trim() || null;
    const policyRaw = String(params.sessionPolicy ?? '').trim();
    const policy = policyRaw || 'auto';
    if (!['auto', 'new'].includes(policy)) throw new Error('sessionPolicy 只支持 auto / new');
    const timeoutSec = Number(params.timeout);
    const timeoutMs = Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.round(timeoutSec * 1000) : undefined;
    const agentPreset = String(params.agentPreset ?? '').trim() || null;
    const permission = String(params.permission ?? '').trim() || null;

    // 1. 连接（懒建 + ensure；bundled 在 v2 首版会以人话错误终止）
    let conn;
    try {
      conn = await this.ensureConnection();
    } catch (e) {
      const msg = String(e?.message || e);
      if (/外接|DSH 服务不可达|DSH 服务未运行/.test(msg)) {
        const candidates = (() => {
          try {
            return this.connection?.externalCandidates?.() ?? [];
          } catch {
            return [];
          }
        })();
        const where = candidates.length ? candidates.join('、') : 'http://127.0.0.1:3080';
        throw new Error(`DSH 服务未运行，请先启动（外接模式，已探测 ${where}）。`);
      }
      throw e;
    }
    const mode = conn.effectiveMode;
    if (mode === 'external' && permission) {
      throw new Error(
        'permission 参数仅内置模式有效（v2 首版暂无内置模式）。外接模式下 DSH 的权限由审批流程管理：审批挂起时用 dsh_approve 放行即可，无需 permission 参数。'
      );
    }

    // 2. 标签【MMdd-NN】
    let tag = null;
    try {
      tag = this.labels.next();
    } catch {
      tag = null;
    }

    // 3. runner 单例
    const runner = this._ensureRunner(conn, mode);

    // 4. 任务记录登记与 opId
    const opId = nextOpId();
    const entry = {
      opId,
      tag,
      task: task.slice(0, 500),
      cwd: cwd || null,
      mode,
      status: 'running',
      startedAt: new Date().toISOString(),
      sessionId: sidParam,
      policy,
      agentPreset,
      output: null,
      approvals: [],
    };
    this.ops.set(opId, entry);
    while (this.ops.size > OP_KEEP) {
      const oldest = this.ops.keys().next().value;
      if (!oldest) break;
      this.ops.delete(oldest);
    }

    // 5. 会话策略决策（explicit > sessionPolicy(auto/new)；无 cwd 时路由不生效）
    const routeKey = cwd ? (project ? `${cwd}\u0000${project}` : cwd) : null;
    let routeCwd = null;
    let routeAction = null;
    let resumeSid = sidParam;
    let effectiveTask = task;

    if (sidParam) {
      routeAction = 'explicit';
    } else if (cwd) {
      if (policy === 'new') {
        const oldSid = this.routes.get(routeKey);
        if (oldSid) {
          const handoff = await this._buildHandoff(oldSid, conn.client);
          effectiveTask = `${handoff}\n\n${task}`;
          routeAction = 'new-with-handoff';
        } else {
          routeAction = 'new-no-old';
        }
      } else {
        const hit = this.routes.get(routeKey);
        if (hit) {
          resumeSid = hit;
          routeAction = 'reuse';
        } else {
          routeAction = 'create';
        }
      }
      routeCwd = routeKey;
    } else {
      routeAction = 'no-cwd';
    }
    entry.routeAction = routeAction;

    // 6. 后台执行（立即返回；settle 写任务记录 + 路由登记）
    const runOptions = {
      task: effectiveTask,
      cwd: cwd || undefined,
      tag: tag ?? undefined,
      sessionId: resumeSid ?? undefined,
      timeoutMs,
      opId,
      ...(agentPreset ? { agentPreset } : {}),
      onProgress: (p) => {
        const e = this.ops.get(opId);
        if (!e) return;
        if (p?.sessionId) e.sessionId = p.sessionId;
        if (p?.output != null) e.output = String(p.output).slice(-8000);
      },
    };
    const runOnce = (sid) => runner.run({ ...runOptions, sessionId: sid ?? undefined });
    let runPromise = runOnce(resumeSid);
    if (routeCwd && routeAction === 'reuse') {
      runPromise = runPromise.catch((e) => {
        if (!isSessionGone(e)) throw e;
        this.routes.remove(routeCwd);
        routeAction = 'reuse-failed-recreated';
        entry.routeAction = routeAction;
        return runOnce(null);
      });
    }

    const settle = (final) => {
      const e = this.ops.get(opId);
      if (e) {
        e.status = final?.ok ? 'completed' : (final?.status ?? 'error');
        e.stopReason = final?.stopReason ?? null;
        e.sessionId = final?.sessionId ?? e.sessionId;
        e.durationMs = final?.durationMs ?? null;
        e.usage = final?.usage ?? null;
        e.endedAt = new Date().toISOString();
        if (final?.error) e.error = String(final.error).slice(0, 2000);
        delete e.output;
        // 终态结论与验收字段（主进程经 GET /op 取回，用于任务通道投递与同步返回）
        e.conclusion = String(final?.conclusion ?? '').slice(0, 4000);
        e.checkpoints = Array.isArray(final?.checkpoints) ? final.checkpoints : [];
        e.artifacts = Array.isArray(final?.artifacts) ? final.artifacts : [];
        appendTaskRow({ dataDir: this.dataDir }, e);
      }
      if (routeCwd && final?.sessionId && mode === 'external') {
        this.routes.set(routeCwd, final.sessionId);
      }
    };

    runPromise.then(
      (final) => {
        try {
          settle(final);
        } catch (err) {
          this._log('error', `[dsh-envoy] settle 失败：${err?.message || err}`);
        }
      },
      (e) => {
        const msg = String(e?.message || e);
        const ent = this.ops.get(opId);
        if (ent) {
          ent.status = 'error';
          ent.error = msg.slice(0, 2000);
          ent.endedAt = new Date().toISOString();
          appendTaskRow({ dataDir: this.dataDir }, ent);
        }
        this._log('error', `[dsh-envoy] dsh_run 兜底失败：${msg}`);
      }
    );

    // 7. 立即返回
    let externalBase = null;
    try {
      externalBase = conn.externalBase();
    } catch {
      externalBase = null;
    }
    return {
      opId,
      tag,
      mode,
      sessionId: sidParam,
      routeAction,
      cwd: cwd || null,
      policy,
      agentPreset: mode === 'external' ? agentPreset : null,
      startedAt: entry.startedAt,
      externalBase,
      task: task.slice(0, 120),
    };
  }

  // ---- 状态快照（dsh_status 核心；lite 档供主进程轮询，full 档供工具展示） ----

  /**
   * @param {object} [opts]
   * @param {boolean} [opts.lite] 轻量档：不探测外部服务、不做对账（轮询泵用）
   * @param {string} [opts.sessionId] full 档：查询指定会话是否存在
   */
  async state({ lite = false, sessionId = '' } = {}) {
    this._loadLog();
    const cfg = this.cfg;
    let liveCfg = cfg; // 端口发现后的配置（含 discoveredPorts），供对账与会话查询复用
    const conn = this.connection;
    const runner = this.runner;

    const running = [];
    if (runner) {
      for (const c of runner._runs ?? new Map()) {
        running.push({ opId: c.opKey ?? null, sessionId: c.sessionId ?? null, cancelled: Boolean(c.cancelled) });
      }
    }

    const pendingApprovals = (runner?.pendingApprovals ?? []).map((p) => {
      let opId = null;
      if (p.sessionId) {
        for (const c of runner?._runs ?? new Map()) {
          if (c.sessionId === p.sessionId) {
            opId = c.opKey ?? p.sessionId;
            break;
          }
        }
      }
      return {
        approvalId: p.approvalId,
        opId,
        toolName: p.toolName ?? null,
        reason: p.reason ?? null,
        argsPreview: summarizeArgs(p.args),
        args: p.args ?? null,
        callId: p.callId ?? null,
        status: p.status,
        outcome: p.outcome ?? null,
        at: p.at ?? null,
        auto: p.auto ?? null,
      };
    });

    // 任务记录：最新在前 + 同会话 cache 增量（v1 dsh-status 同款算法）。
    // 快照视图：conclusion/checkpoints/artifacts 属大字段，单条经 GET /op 取（轮询与状态快照保持轻量）
    const opsInOrder = [...this.ops.values()];
    const sessionPrevCache = new Map();
    const opsOut = [];
    for (const o of opsInOrder) {
      const u = o.usage ?? null;
      const cache = u && typeof u.cache === 'number' ? u.cache : null;
      let cacheDelta = null;
      if (cache !== null && o.sessionId) {
        const prev = sessionPrevCache.get(o.sessionId);
        cacheDelta = prev !== undefined ? cache - prev : null;
        sessionPrevCache.set(o.sessionId, cache);
      }
      const meta = o;
      const { conclusion: omit1, fullOutput: omit2, checkpoints: omit3, artifacts: omit4, ...lean } = meta;
      opsOut.push({ ...lean, cacheDelta });
    }
    opsOut.reverse();

    let routes = {};
    try {
      routes = this.routes.all();
    } catch {
      routes = {};
    }

    const out = {
      startedAt: this.startedAt,
      cfgEcho: {
        mode: cfg.mode,
        webPort: cfg.webPort,
        desktopPort: cfg.desktopPort,
        webLogPath: cfg.webLogPath,
        dshHome: cfg.dshHome,
        defaultCwd: cfg.defaultCwd,
        externalWorkspace: cfg.externalWorkspace,
        defaultTimeoutMs: cfg.defaultTimeoutMs,
        approvalTimeoutMs: cfg.approvalTimeoutMs,
        externalModel: cfg.externalModel,
        externalReasoningEffort: cfg.externalReasoningEffort,
        agentPreset: cfg.agentPreset,
      },
      connection: {
        mode: cfg.mode || 'auto',
        effectiveMode: conn?.effectiveMode ?? null,
        base: (() => {
          try {
            return conn?.externalBase?.() ?? null;
          } catch {
            return null;
          }
        })(),
        candidates: (() => {
          try {
            return conn?.externalCandidates?.() ?? null;
          } catch {
            return null;
          }
        })(),
      },
      running,
      pendingApprovals,
      ops: opsOut,
      routes,
    };
    if (lite) return out;

    // full 档：external 探测（先刷新端口发现，再验可达 + 凭据）
    // 注意：reachable() 返回布尔值而不会抛错，写成 .then(() => true) 会把 false 洗成 true，
    // 那是 v1 时期「端口未监听也报健康」的真正原因（2026-11 修复）。
    let external = null;
    try {
      liveCfg = cfg;
      try {
        if (conn && typeof conn._refreshDiscoveredPorts === 'function') {
          await conn._refreshDiscoveredPorts();
          liveCfg = conn.cfg;
        } else {
          const ports = await discoverDshPorts({ cfg });
          if (ports.length) liveCfg = { ...cfg, discoveredPorts: ports };
        }
      } catch {
        // 端口发现失败不影响探测
      }
      const probe = makeExternalClient(liveCfg, this.dataDir, null);
      const reachable = await probe.reachable().catch(() => false);
      let healthy = false;
      let authError = null;
      if (reachable) {
        healthy = await probe.health().then(() => true).catch((e) => {
          authError = String(e?.message || e);
          return false;
        });
      }
      external = {
        base: probe.base,
        reachable,
        healthy,
        authError,
        candidates: probe.baseUrls,
        discoveredPorts: Array.isArray(liveCfg?.discoveredPorts) ? liveCfg.discoveredPorts : [],
      };
    } catch (e) {
      external = { error: String(e?.message || e) };
    }
    out.external = external;

    // full 档：DSH 侧对账（活动会话不在本地任务记录）
    let reconcile = null;
    if (external?.healthy) {
      try {
        let client = null;
        try {
          client = conn?.client ?? null;
        } catch {
          client = null;
        }
        if (!client) client = makeExternalClient(liveCfg, this.dataDir, null);
        const raw = await client.listSessions();
        const items = Array.isArray(raw) ? raw : (raw?.items ?? []);
        const sorted = items.slice().sort((a, b) => Number(b?.updatedAt ?? 0) - Number(a?.updatedAt ?? 0));
        const recent = sorted.slice(0, 10);
        const localSids = new Set([...this.ops.values()].map((o) => o.sessionId).filter(Boolean));
        const unknown = [];
        for (const it of recent) {
          const sid = it?.sessionId ?? it?.id;
          if (!sid || localSids.has(sid)) continue;
          if (it?.running !== true) continue;
          let state = 'turn 运行中';
          try {
            const events = await client.history(sid);
            let lastStart = -1;
            let lastEnd = -1;
            let lastReq = -1;
            let lastRes = -1;
            for (const item of events ?? []) {
              const ev = item?.event ?? item;
              const t = ev?.type;
              const seq = Number(ev?.seq ?? -1);
              if (t === 'turn/start') lastStart = Math.max(lastStart, seq);
              else if (t === 'turn/end') lastEnd = Math.max(lastEnd, seq);
              else if (t === 'approval/asked') lastReq = Math.max(lastReq, seq);
              else if (t === 'approval/decided') lastRes = Math.max(lastRes, seq);
            }
            state = lastReq > lastRes ? '审批挂起' : lastStart > lastEnd ? 'turn 运行中' : '空闲';
          } catch {
            state = '（历史读取失败）';
          }
          unknown.push({ sessionId: sid, updatedAt: it.updatedAt ?? null, updatedAgo: agoText(it.updatedAt), state });
        }
        reconcile = { checked: recent.length, unknown };
      } catch (e) {
        reconcile = { checked: 0, unknown: [], error: e?.message ?? String(e) };
      }
    }
    out.reconcile = reconcile;

    // full 档：指定会话查询
    let session = null;
    let sessionNote = null;
    const sidQuery = String(sessionId ?? '').trim();
    if (sidQuery) {
      let client = null;
      try {
        client = conn?.client ?? null;
      } catch {
        client = null;
      }
      if (!client && external?.healthy) {
        client = makeExternalClient(liveCfg, this.dataDir, null);
      }
      if (!client) {
        sessionNote = '当前无可用 DSH 连接（尚未派过单且无外部服务），无法查询会话；先调 dsh_run 派一单即可建立连接';
      } else {
        try {
          const raw = await client.listSessions();
          const items = Array.isArray(raw) ? raw : (raw?.items ?? raw?.sessions ?? []);
          const hit = items.find((it) => (it?.sessionId ?? it?.id) === sidQuery);
          if (hit) {
            session = { found: true, ...pickSessionFields(hit) };
          } else {
            session = { found: false, sessionId: sidQuery };
            sessionNote = `会话 ${sidQuery} 不存在于当前 DSH 会话列表（可能已归档或属于另一个 DSH 服务）`;
          }
        } catch (e) {
          sessionNote = `查询会话失败：${e?.message || e}`;
        }
      }
    }
    out.session = session;
    out.sessionNote = sessionNote;
    return out;
  }

  /** 单条任务全量（含 conclusion 等大字段）；不存在返回 null（主进程终态收集用） */
  async opDetail(opId) {
    this._loadLog();
    const id = String(opId ?? '').trim();
    if (!id) return null;
    const op = this.ops.get(id);
    return op ? { ...op } : null;
  }

  // ---- 审批应答（dsh_approve 核心） ----

  async approve({ approvalId, outcome } = {}) {
    if (!this.runner || typeof this.runner.respondApproval !== 'function') {
      throw new Error('无运行中的 dsh 任务：尚未派单或任务已全部收尾（先调 dsh_run 派一单）');
    }
    const id = String(approvalId ?? '').trim();
    if (!id) throw new Error('approvalId 必填（审批通知里带）');
    const finalOutcome = outcome === 'rejected' ? 'rejected' : 'allowed-once';
    const entry = (this.runner.pendingApprovals ?? []).find((p) => p.approvalId === id) ?? null;
    const accepted = await this.runner.respondApproval(id, finalOutcome);
    return {
      approvalId: id,
      toolName: entry?.toolName ?? 'tool',
      reason: entry?.reason ?? null,
      outcome: finalOutcome,
      accepted: Boolean(accepted),
    };
  }

  // ---- 止损（dsh_cancel 核心） ----

  async cancel({ sessionId } = {}) {
    if (!this.runner || typeof this.runner.cancelRequested !== 'function') {
      return { cancelled: false, runningCount: 0, reason: 'no-runner' };
    }
    const runs = this.runner._runs ?? new Map();
    if (runs.size === 0) {
      return { cancelled: false, runningCount: 0, reason: 'idle' };
    }
    const sid = String(sessionId ?? '').trim() || null;
    if (!sid && runs.size > 1) {
      throw new Error(`有 ${runs.size} 个运行中的任务，请传 sessionId 指定要取消的任务（可用 dsh_status 查看）`);
    }
    let target = null;
    if (sid) {
      target = runs.get(sid) ?? [...runs.values()].find((c) => c.sessionId === sid) ?? null;
    } else if (runs.size === 1) {
      target = [...runs.values()][0];
    }
    if (!target) {
      return { cancelled: false, runningCount: runs.size, reason: 'not-found' };
    }
    const ok = this.runner.cancelRequested(target.opKey ?? target.sessionId ?? sid);
    const cancelledSid = target.sessionId ?? null;
    let routesRemoved = 0;
    if (cancelledSid) {
      try {
        routesRemoved = this.routes.removeBySessionId(cancelledSid);
      } catch {
        // 路由摘除失败静默（不影响取消本身）
      }
    }
    try {
      const entry = this.ops.get(target.opKey);
      if (entry && entry.status === 'running') entry.status = 'cancelling';
    } catch {
      // 任务记录更新失败静默
    }
    return {
      cancelled: true,
      accepted: Boolean(ok),
      opId: target.opKey ?? null,
      sessionId: cancelledSid,
      routesRemoved,
      runningCount: runs.size,
    };
  }

  // ---- 诊断（dsh_diagnose 核心；v2 版重设计：无 bundled 检查） ----

  async diagnose() {
    this._loadLog();
    let cfg = this.cfg;
    const lines = [];
    const details = { reportAt: new Date().toISOString() };

    // ① 配置路径检查（只查存在性，不读内容）
    const logPath = String(cfg.webLogPath ?? '').trim();
    const logDir = logPath ? path.dirname(logPath) : null;
    const tokenFile = logPath ? path.join(logDir, 'dsh-web.token') : null;
    const home = dshHomeOf(cfg);
    const credFile = path.join(home, '.credentials.yaml');
    const c1 = [
      { name: 'DSH 启动日志目录', path: logDir, ok: fileExists(logDir), note: 'webLogPath 所在目录（取 token 的锚点）' },
      { name: 'token 文件', path: tokenFile, ok: fileExists(tokenFile), note: '可选：存在时优先使用（桌面端没有，属正常）' },
      { name: 'DSH 家目录', path: home, ok: fileExists(home), note: '桌面端凭据来源' },
      { name: '凭据文件 .credentials.yaml', path: credFile, ok: fileExists(credFile), note: '可选：桌面端铸 cookie 用（Web 端不需要）' },
    ];
    details.config = c1;

    // ①.5 端口发现（DSH 桌面端 0.2.x 起不再固定 19387，改为动态端口）
    let discovered = [];
    let discoverError = null;
    const discoveryEnabled = cfg.portAutoDiscover !== false;
    try {
      discovered = await discoverDshPorts({ cfg, force: true, useDiscovery: discoveryEnabled });
    } catch (e) {
      discoverError = String(e?.message || e);
    }
    if (discovered.length) cfg = { ...cfg, discoveredPorts: discovered };
    details.discovery = { ports: discovered, error: discoverError };

    // ② 连接检查（可达 + 凭据健康）
    let external = null;
    try {
      const probe = makeExternalClient(cfg, this.dataDir, null);
      const reachable = await probe.reachable();
      let healthy = false;
      let authError = null;
      if (reachable) {
        healthy = await probe
          .health()
          .then(() => true)
          .catch((e) => {
            authError = String(e?.message || e);
            return false;
          });
      }
      external = { base: probe.base, candidates: probe.baseUrls, reachable, healthy, authError };
    } catch (e) {
      external = { error: String(e?.message || e) };
    }
    details.connection = external;

    // ③ 运行记录检查
    const opsArr = [...this.ops.values()];
    const lastTerminal = opsArr.filter((o) => o.status !== 'running' && o.status !== 'cancelling').slice(-1)[0] ?? null;
    const lastError = [...opsArr].reverse().find((o) => o.status === 'error') ?? null;
    let routesCount = 0;
    try {
      routesCount = Object.keys(this.routes.all()).length;
    } catch {
      routesCount = 0;
    }
    const runningCount = this.runner ? (this.runner._runs ?? new Map()).size : 0;
    const pendingCount = this.runner?.pendingApprovals?.length ?? 0;
    details.records = {
      opsCount: this.ops.size,
      routesCount,
      runningCount,
      pendingCount,
      lastTerminal: lastTerminal
        ? { opId: lastTerminal.opId, status: lastTerminal.status, tag: lastTerminal.tag ?? null, endedAt: lastTerminal.endedAt ?? null }
        : null,
      lastError: lastError ? { opId: lastError.opId, error: String(lastError.error ?? '').slice(0, 300) } : null,
    };

    // 文本组装（人话体检报告）
    lines.push('【dsh 体检报告】（DSH Envoy v2 · external 模式）');
    const c1ok = c1.every((c) => c.ok || c.name.includes('可选'));
    lines.push(`① 配置路径：${c1ok ? '✅ 关键路径就位' : '⚠️ 有缺失（见下）'}`);
    for (const c of c1) {
      lines.push(`   ${c.ok ? '✅' : c.name.includes('可选') ? '➖' : '❌'} ${c.name}：${c.path ?? '—'}${c.note ? `（${c.note}）` : ''}`);
    }
    const connOk = Boolean(external?.healthy);
    lines.push(
      `①.5 端口发现：${!discoveryEnabled
        ? '➖ 自动发现已关闭（设置项 portAutoDiscover），只用固定候选 3080 / 19387'
        : discovered.length
          ? `✅ 发现运行中的 DSH 端口 ${discovered.join('、')}`
          : `➖ 未发现动态端口（将只用固定候选 3080 / 19387）${discoverError ? `：${discoverError}` : ''}`}`
    );
    lines.push(
      `② 连接（external）：${connOk
        ? `✅ ${external.base} 健康`
        : external?.reachable
          ? `⚠️ 服务在跑但凭据不可用：${external.authError ?? '未知'}`
          : `❌ 不可达（已探测 ${(external?.candidates ?? []).join('、') || '—'}）`}`
    );
    if (!connOk) {
      lines.push('   怎么修：启动您的 DSH（Web 版浏览器开 http://127.0.0.1:3080；桌面版启动应用即可，0.2.x 起端口是动态的，本 App 会自动发现）。若桌面版已在跑却报不可达，看①.5 是否发现了端口；发现了却连不上，多半是凭据（.credentials.yaml）读不到。');
    }
    lines.push(
      `③ 运行记录：任务记录 ${details.records.opsCount} 条 · 会话路由 ${routesCount} 个 · 运行中 ${runningCount} 个 · 挂起审批 ${pendingCount} 个`
    );
    if (details.records.lastTerminal) {
      const lt = details.records.lastTerminal;
      lines.push(`   最近一条：${lt.opId} ${lt.status}${lt.tag ? ` ${lt.tag}` : ''}${lt.endedAt ? `（${lt.endedAt}）` : ''}`);
    }
    if (details.records.lastError) {
      lines.push(`   最近错误：${details.records.lastError.opId} — ${details.records.lastError.error}`);
    }
    lines.push(`可信度：${connOk ? '✅ 连接健康，各检查有效' : '⚠️ 连接未就绪，部分结论待连接恢复后复核'}`);

    return { text: lines.join('\n'), details };
  }

  // ---- 交接摘要（v1 dsh-run 的 buildHandoff 移植） ----

  async _buildHandoff(oldSid, client) {
    const fetchTexts = async () => {
      const events = await withTimeout(client.history(oldSid), HANDOFF_TIMEOUT_MS, '交接摘要提取超时');
      const texts = extractLastTexts(events);
      if (!texts.length) throw new Error('旧会话无可提取的消息');
      return texts;
    };
    try {
      const texts = await fetchTexts();
      return `这是延续会话 ${oldSid} 的工作。旧会话背景摘要：${clipHandoff(texts.slice(-3).join('\n'))}。请继续：`;
    } catch (e) {
      this._log('warn', `[dsh-envoy] 交接摘要提取失败（${e?.message || e}），降级为仅注明延续`);
      try {
        const texts = await fetchTexts();
        const last = texts[texts.length - 1] ?? '';
        if (last) {
          return `这是延续会话 ${oldSid} 的工作。旧会话背景摘要：${clipHandoff(last)}。请继续：`;
        }
      } catch {
        // 降级失败：仅注明延续
      }
      return `这是延续会话 ${oldSid} 的工作。请继续：`;
    }
  }
}
