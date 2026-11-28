# DSH Envoy（v2 App）

Hana 与 DeepSeek Harness（DSH）之间的交接层：Hana 把任务书外包给 DSH 执行，拿回结构化结果；审批同步回 Hana 内决策。

> **这是 DSH Envoy 的 v2 App 版**（Hana 1.0 的新扩展机制，`manifestVersion: 2`）。
> 旧版 v1 插件（dsh-bridge 2.3.0）仍可继续在 Hana 中运行；v2 版是面向 Hana 1.0 的正身。
> v2 首版聚焦**外接模式**（直连您自跑的 DSH），内置 bundled 模式规划中。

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
                    您自跑的 DSH：Web 版 127.0.0.1:3080 / 桌面版 127.0.0.1:19387
```

- **连接与凭据零配置**：同时探测 Web 版（3080）与桌面版（19387），谁活着连谁。Web 版读启动日志里的 token 换 cookie（约 30 天、跨重启有效）；桌面版读 DSH 家目录（默认 `~/.dsh`）`.credentials.yaml` 的签名密钥，本地铸一张浏览器 cookie（只读该文件，不写任何东西）。
- **runtime 隔离**：DSH 连接与任务执行全部在本 App 自己的受管 runtime 进程内进行；主进程（AppHost child，无网络权限）只做薄代理。runtime 与主进程之间是 loopback HTTP，带一次性共享密钥。
- **宿主任务通道**：异步派单注册为 Hana 后台任务（`next-step` 交付），完成后自动唤醒并把结果送回；DSH 审批挂起时经宿主任务审批通知。

## 安装与授权

1. 把本目录（或打包出的 zip）交给 Hana 的扩展管理（App 页）做安装审核。
2. 审核时会展示声明能力，请确认：
   - `app/tools.expose-to-model`（工具暴露给模型——**安装后在 Security / App capabilities 面板为要用它的 Agent 打开**）
   - `app/tasks.manage` / `app/session.start-turn`（后台任务与结果唤醒）
   - `app/runtime.execute` / `app/runtime.local-machine` / `app/runtime.network`（受管 runtime：以当前用户权限执行、访问本机文件、外部网络）
   - `app/resources.read`（读取 DSH 日志目录与 DSH 家目录——对外部读根的显式授权）
3. 安装后在「App capabilities」面板打开工具暴露开关；本 App 的工具才会进入模型工具列表。

> 与 v1 插件同时启用会造成工具重名（`dsh_run` 等）：迁移时请先停用 v1 插件（dsh-bridge），再启用本 App。

## 配置

设置页（扩展管理 → 本 App → 设置）与 v1 基本一致，已去掉内置模式专用项：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `auto` | auto=探测到外部 DSH 就连；external=始终直连 |
| `webPort` / `desktopPort` | 3080 / 19387 | Web 版 / 桌面版 DSH 端口（自动探测，谁活着连谁） |
| `webToken` | 空 | 一般不用填（自动从日志取）；自动读取失败时手工粘贴 |
| `webLogPath` | `D:\DeepSeek-Harness\dsh-web.out.log` | 取 token 的锚点（同目录优先读 `dsh-web.token`） |
| `dshHome` | 空（= `~/.dsh`） | 桌面端凭据来源 |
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
- 真实环境验收已完成（Hana 1.5.118-beta + DSH 0.2.2-rc.5）：派单、后台任务回送、状态查询、端口自动发现均实测通过。审批链路的代码路径已实现，但尚未在真实越界操作下触发过，属未验。
