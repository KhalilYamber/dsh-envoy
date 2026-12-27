# DSH Envoy（v2 App）

Hana 与 DeepSeek Harness（DSH）之间的交接层：Hana 把任务书外包给 DSH 执行，拿回结构化结果；审批同步回 Hana 内决策。

> **这是 DSH Envoy 的 v2 App 版**（Hana 1.0 的新扩展机制，`manifestVersion: 2`）。
> 旧版 v1 插件（dsh-bridge 2.3.0）仍可继续在 Hana 中运行；v2 版是面向 Hana 1.0 的正身。
> v2 首版聚焦**外接模式**（直连您自跑的 DSH），内置 bundled 模式规划中。

## 版本适配记录（3.2.0 到 3.3.0，2026-12-28）

适配目标环境：DSH **0.4.0-rc.1**（隔离 Web profile 回归 + 本机 47707 桌面端经 Hana 覆盖安装后真机验收）、Hana **1.6.74-beta**（宿主已加载 3.2.0；本版未改 Hana 侧契约）。实测结论与改动：

1. **模型目录端点迁移（关键）**。DSH 0.2.3-alpha.3 起把 `session/modelCatalog` 迁到 `models/catalog`，0.4.0 上旧端点回 404。`DshClient.modelCatalog()` 改调 `models/catalog`（返回的 `default` / `groups` / `failures` 结构不变）；连旧版 DSH 收到 404 时回退 `session/modelCatalog`。
2. **会话历史分页端点迁移**。0.3.0-rc.3 起移除 `session/page`，改用 `session/events`。`DshClient.page()` 改调 `session/events`，旧版 DSH 回退 `session/page`；请求与返回（`records` / `hasMore`，另多 `cursor`）兼容。
3. **resume 语义变化（关键）**。0.4.0 的 `session/create` 只在 `sessionId` 指向空白会话时复用；对已有非空会话会新建一个**不同 id** 的会话（隔离实测：旧版 3.2.0 连续两单 auto 复用后会话 id 已变）。`TaskRunner._ensureSession()` 在传 `sessionId`（显式 resume 或路由复用）时不再先调 `session/create`，直接把原 `sessionId` 交给后续 `session/selectModel` / `session/follow` / `session/prompt`（0.4.0 这些方法按 id 解析并恢复已有会话）。隔离实测新版连续任务与显式 resume 均保持原会话 id 且保留上下文。
4. **turn/end 失败字段**。0.4.0 的失败原因从 `reason.failure` 改为 `reason.error`（`LlmFailure`）。`judgeTurnEnd()` 两者都识别，任务失败时 `error` 文本不会丢失。
5. **已核对保持兼容的部分**：本地铸 cookie 认证（读 `.credentials.yaml` 的 `records > client-connection/browser-session`，v1 cookie 仍被 0.4.0 接受）、`$events` waterfall（帧 `agentId` 仍为会话 id，`request.toolName/callId/reason` 保留；`$events/result` 仍走同一 cookie 对应的 peer）、`session/list`、`session/follow`（snapshot 与实时帧）、`workspace/follow`（baseline）、`session/selectModel`（须带 provider；仍从模型目录 `default.provider` 取）、`session/cancel`、`session/prompt`、`workspace/create`、动态端口发现（本机实测发现 47707 / 9230）。
6. **上游行为差异（未在插件里加逻辑）**：0.4.0 起 `session/create` 只凭 `cwd` 新建的会话不再自动归入以该目录为环境的工作区（仍出现在会话列表并能正常派单/延续）；配置 `externalWorkspace` 命中时仍传 `workspaceId` 归入指定工作区。
7. **已归档会话会被 0.4.0 拒绝（未改插件行为）**：DSH 0.4.0 的 `archived-session-gate` 让已归档会话无法进入模型步骤（回合以 `blocked` 结束、无文本）。旧路由若指向已归档会话，auto 复用会得到 `blocked`；遇到时请在 DSH 中解除归档，或换一个路由/新会话。

隔离回归（DSH 0.4.0-rc.1 web profile + 隔离 `DSH_HOME`，旧版 3.2.0 写数据 → 3.3.0 覆盖安装 app 目录、保留 `app-data`）：27 项断言全部通过，覆盖两端健康且仅连隔离端口、派单与上下文延续、显式 resume 保持 id、`sessionPolicy=new` 交接摘要、模型目录与 `session/selectModel` 生效、`session/events` 分页、`dsh_status` 对账、`dsh_diagnose`、取消（aborted）、审批挂起→拒绝→任务收尾、`tasks.jsonl` 旧行原样保留、`labels.json` 计数续号、`session-routes.json` 路由保留并可继续复用、`external-auth.json` 缓存保留。活服务只读核对：`health`、`session/list`、`models/catalog`、`session/events`、`workspace/follow`、`$events` ready、`session/follow` snapshot 均通过。

真机验收（2026-12-28，Hana 1.6.74-beta + DSH 桌面端 0.4.0-rc.1）：在 Hana 扩展管理中把 3.2.0 直接覆盖安装为 3.3.0（不卸载）；日志确认 `plugin "dsh-envoy" v3.3.0 loaded`、注册 5 个工具、本地引擎就绪；原有 2 条任务记录与 2 条路由保留；经未归档旧路由复用旧会话完成派单及上下文续问；新建 `workspace-write` 会话触发越界审批，`dsh_approve` 以 `allowed-once` 放行后写入成功、任务完成，审批历史落盘。

本次以 DSH 0.4.0 为适配与回归目标：旧版 DSH 的模型目录 / 分页 404 回退保留，但 resume 直连策略未在 0.2.x 上复测。

## 版本适配记录（3.1.0 到 3.2.0，2026-11-28）

适配目标环境：DSH 桌面端 **0.2.2-rc.5**、Hana **1.5.118-beta**。实测结论与改动：

1. **端口自动发现（关键）**。DSH 桌面端自 2026-10-17 起不再固定监听 19387，改为启动时绑一个动态端口（本机实测 14614）。旧写法只探 3080 / 19387，于是服务在跑也被判成「未启动」。
   - 新增 `runtime/lib/port-discovery.mjs`：先读 DSH 家目录的运行记录（`remote-web-ui-*.json`），再枚举 DSH 进程的 LISTENING 端口（Windows: tasklist + netstat；macOS/Linux: ps + lsof/ss），结果排在候选最前；固定端口退为兜底。
   - 结果缓存 15 秒；连接失败时强刷一次重试。设置项 `portAutoDiscover`（默认开）可关闭。
2. **DSH 家目录搬家**。2026-11-24 家目录从 `C:\Users\<user>\.dsh` 搬到 `D:\DSH\home`，C 盘留的是目录联接。凭据与端口发现都改为「配置 → 环境变量 → ~/.dsh → 已知搬家位置」四级解析，哪个目录里有 `settings.yaml` / `.credentials.yaml` 就认哪个。
3. **假健康报告的真因修复**。v1 时代 `reachable().then(() => true).catch(() => false)` 把返回 `false` 的布尔值洗成了 `true`（`reachable()` 自己吞异常，永不 reject），于是端口没监听也报「✅ 健康」。现在健康判定直接取 `health()`（可达 + 凭据），状态里区分「可达但凭据不可用」。
4. **审批通道字段兼容**。0.2.x 的审批 waterfall 把 agent 身份放在 `request.agent`（可能是对象），旧版读顶层 `agentId`。现在只在拿到字符串身份时做归属过滤，拿不到就不过滤（宁可多报一条，不误丢审批）。
5. **3.1.1：受管 runtime 的 profile 从 `native` 改为 `local-machine`**。native 在 Windows 上要求专用运行时身份，装完首次运行报「runtime 无就绪服务」；Hana 生态里其它能正常工作的本机型 App（hana-downloader / token-tracker-app / hana-remote-access）全部用 `local-machine`。该 profile 以当前 OS 用户权限运行，语义上正是我们要的：读 DSH 家目录、跑 netstat 枚举端口、连本地回环。注意它**拒绝 `readRoots`**，所以启动参数里不再声明读根。
6. **3.2.0：引擎的启动时机整体重构**。
   - **问题**：Hana 的工具调用会带一枚调用令牌（`callToken`），宿主在 `runtime.start` 时把它并进启动参数；而 `local-machine` 明确拒绝作用域字段（readRoots / writeRoots / callToken / taskId）。两边规矩冲突，在工具 `execute` 里启动必然被拒，而参数看上去是干净的（诊断文件已证实）。
   - **改法**：把引擎的拉起从工具调用里挑出去。`apply`（App 加载）阶段立即拉一次，之后每 10 秒看护一次；这两处都没有工具调用上下文。工具调用只做 `waitForRuntime()` 等待，绝不调 `start`。
   - **配套**：端口改为 40000–60000 随机（避开固定端口占用）；启动用 Promise 单例锁防并发；运行模式按 `local-machine → native` 降级；引擎未就绪时 `dsh_status` / `dsh_diagnose` 不再直接报错，而是给降级报告（含逐模式尝试结果与最近错误）。

实机验证（对 14614 上的活服务）：`session/list`、`session/create` + `session/prompt` + `session/follow`（端到端派单返回 14）、`$events`（拿到 ready 与 clientId）、`workspace/follow`（拿到 baseline）、`session/modelCatalog`、`session/selectModel`、`session/cancel`、`session/page` 均结构兼容，无需改写。认证沿用 `.credentials.yaml` 本地铸 cookie，实测有效。

## 功能

五个工具（由本 App 注册，模型可直接调用）：

| 工具 | 用途 |
| --- | --- |
| `dsh_run` | 把任务交给 DSH 执行：默认异步（完成后宿主经后台消息送回结果，并注册为后台任务）；`wait=true` 同步等待；支持 `cwd` 会话延续（同工程自动复用同一 DSH 会话）、`sessionPolicy`（auto/new）、`sessionId`（resume）、`agentPreset` |
| `dsh_status` | 查连接状态、运行中任务、近期任务记录（最近 50 条，含审批历史）、挂起审批、会话路由表、DSH 侧对账 |
| `dsh_approve` | 应答 DSH 挂起的越界审批（`allowed-once` / `rejected`） |
| `dsh_cancel` | 取消运行中的任务（止损，幂等） |
| `dsh_diagnose` | 连接自愈体检（配置路径 / 连接健康 / 运行记录，每项带修复指引） |

配套：工作标签【MMdd-NN】、任务记录落盘（`tasks.jsonl`）、会话路由表（`session-routes.json`）、审批超时自动拒绝。

## 架构

```
Hana ── 工具调用 ──▶ App 主进程（薄代理：参数校验 / 宿主任务通道 / 轮询泵）
                        │  sdk.runtime.fetch（loopback HTTP + 共享密钥）
                        ▼
                    Runtime（native Node，可外网 / 可读用户文件）
                        │  HTTP + WebSocket（原生）
                        ▼
                    您自跑的 DSH：动态端口（自动发现；固定候选 3080 / 19387）
```

- **连接与凭据零配置**：先自动发现运行中的 DSH 端口，再按固定候选（Web 3080 / 桌面 19387）兜底探测，谁活着连谁。Web 版读启动日志里的 token 换 cookie（约 30 天、跨重启有效）；桌面版读 DSH 家目录（默认 `~/.dsh`，搬家后自动解析已知位置）`.credentials.yaml` 的签名密钥，本地铸一张浏览器 cookie（只读该文件，不写任何东西）。
- **runtime 隔离**：DSH 连接与任务执行全部在本 App 自己的受管 runtime 进程内进行；主进程（AppHost child，无网络权限）只做薄代理。runtime 与主进程之间是 loopback HTTP，带一次性共享密钥。
- **宿主任务通道**：异步派单注册为 Hana 后台任务（`next-step` 交付），完成后自动唤醒并把结果送回；DSH 审批挂起时经宿主任务审批通知。

## 安装与授权

1. 在 Hana 左下角打开 **设置 → 扩展 → 本地安装**，把本目录打包出的 zip 拖入（或点击选择）。
2. 出现「确认安装」卡片时核对名称、版本与声明能力，点「安装」：
   - `app/tools.expose-to-model`（工具暴露给模型）
   - `app/tasks.manage` / `app/session.start-turn`（后台任务与结果唤醒）
   - `app/runtime.execute` / `app/runtime.local-machine` / `app/runtime.network`（受管 runtime：以当前用户权限执行、访问本机文件、外部网络）
   - `app/resources.read`（读取 DSH 日志目录与 DSH 家目录）
   能力授权随这次安装确认写入 Hana 的权限账本（真机实测安装后工具即可被丽娜调用）。
3. **覆盖升级**：保持同一 `id`（`dsh-envoy`）与入口，在「本地安装」里直接选新包；卡片会提示「替换已安装版本」，安装即可，无需先卸载，`<HANA_HOME>/app-data/dsh-envoy` 里的配置与旧数据保留。
4. 若模型看不到工具，检查 Hana 中该 App 的权限授权里 `app/tools.expose-to-model` 是否被撤销或拒绝。

> 与 v1 插件同时启用会造成工具重名（`dsh_run` 等）：迁移时请先停用 v1 插件（dsh-bridge），再启用本 App。

## 配置

设置页（扩展管理 → 本 App → 设置）与 v1 基本一致，已去掉内置模式专用项：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `auto` | auto=探测到外部 DSH 就连；external=始终直连 |
| `webPort` / `desktopPort` | 3080 / 19387 | Web 版 / 桌面版 DSH 端口（自动探测，谁活着连谁） |
| `webToken` | 空 | 一般不用填（自动从日志取）；自动读取失败时手工粘贴 |
| `webLogPath` | `D:\DeepSeek-Harness\dsh-web.out.log` | 取 token 的锚点（同目录优先读 `dsh-web.token`） |
| `dshHome` | 空（自动解析：`~/.dsh` → 已知搬家位置） | 桌面端凭据来源 |
| `defaultCwd` | 空 | 派单默认目录 |
| `externalWorkspace` | 空 | 外接偏好工作区（按标题匹配） |
| `defaultTimeoutMs` | 600000 | 单次任务默认超时 |
| `approvalTimeoutMs` | 180000 | 审批无人应答自动拒绝（0=禁用） |
| `externalModel` / `externalReasoningEffort` | 空 / default | 派单模型与思考强度（留空=跟随 DSH 默认） |
| `agentPreset` | 空 | 新建会话透传的预设 id（留空=尊重 DSH 默认） |

## 与 v1 插件（dsh-bridge 2.3.0）的差异

- **形态**：v2 App（装载在 `<HANA_HOME>/apps/dsh-envoy/`，首次装载需安装审核与能力授权）；v1 是插件（`<HANA_HOME>/plugins/`）。
- **模式**：v2 首版仅外接模式；v1 的内置 bundled 模式未提供（规划中）。`permission` 参数保留但外接模式会报错（同 v1 外接行为）。
- **数据目录**：v2 使用 `<HANA_HOME>/app-data/dsh-envoy/`；**不自动继承 v1 的任务记录与会话路由表**（历史 `tasks.jsonl` 可在旧插件数据目录 `plugin-data/dsh-bridge/` 找到；如需延续会话路由，可手工拷贝 `session-routes.json`）。
- **连接凭据**：v2 的 cookie 缓存位于自己的数据目录（`external-auth.json`），首单重新换取。
- **唤醒通道**：v1 用宿主 deferred 通道；v2 用宿主任务通道（`next-step` 交付 + 任务审批）。SKILL 中的"盯梢对账"流程保留为兜底。

## 开发与校验

本目录是源码工程（纯 `.js` / `.mjs`，零 npm 依赖，随包附带本地 SDK `sdk/`）。

打包（产出发版用的 zip 与 entry.json）：

```powershell
pwsh tools/pack.ps1                 # 默认输出到同级 dsh-envoy-dist/
pwsh tools/pack.ps1 -OutDir dist    # 或指定目录（CI 用这个）
```

打包会自动排除 `.git`、`.github`、`node_modules`、`dist`、`_backup_*`，并把 sha256 写进 entry.json。
少了这层排除，项目一旦有了 `.git`，安装包会把四百多个 git 对象一起装进去。

runtime 可独立冒烟：在任意目录放一个 `runtime-boot.json`（`{"secret":"x","port":41000,"config":{...}}`），
`node runtime/server.mjs --boot <path>` 启动后，带 `x-dsh-envoy-secret` 头请求 `/ping`、`/state?lite=1` 即可自检。
端口由 boot 文件决定（App 每次启动在 40000–60000 区间随机取）。

## 发版流程

1. 改 `manifest.json` 的 `version`（例如 `3.2.1`），提交并推送。
2. 打 tag 并推送：

   ```bash
   git tag v3.2.1
   git push origin v3.2.1
   ```

3. GitHub Actions 的 `release` 流水线接手：校验 tag 与 manifest 版本一致 → 跑 `tools/pack.ps1` 打包 → 上传 zip 与 entry.json → 下载回来验 zip 可解压、包内版本/id、以及 entry.json 记录的 sha256。任一环节失败会自行删除该 release，不留空壳。
4. 也可以手动触发：Actions → release → Run workflow，填不带 `v` 的版本号。

> 本地手打的 zip 与 release 上的 zip 内容一致，但 sha256 不同（zip 内含文件时间戳，每次打包哈希都会变）。校验时以 entry.json 里记录的那个值为准。

## 已知限制（v2 首版）

- 仅外接模式；无内置 bundled 模式。
- 同步模式（`wait=true`）无审批通知（同 v1 已知边界）：任务若中途挂起审批，只能等超时自动拒绝或在 DSH Web UI 处理。
- 宿主重启后，运行时状态（进行中任务的内存态）不保留：任务记录（tasks.jsonl）仍可查，进行中任务标记为「上次中断」。
- 真实环境验收（3.3.0）：Hana **1.6.74-beta** + DSH **0.4.0-rc.1**；隔离 Web profile 完成 runtime 回归（派单、上下文延续、显式 resume、模型目录/选择、取消、审批挂起→拒绝往返、旧数据保留均实测通过），本机桌面端经 Hana 覆盖安装完成真机验收（派单、旧会话延续、异步后台消息、审批挂起→`allowed-once` 放行）。`turn/end` 的 `reason.error` 分支按 0.4.0 类型与源码核对，未构造真实失败请求；已归档会话的 `blocked` 行为见上文第 7 点。
