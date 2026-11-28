// connection.js —— DSH 连接工厂（薄桥 2.0 传输层）
// 双传输腿共享状态机：
//   external：HTTP 直连用户自跑的 DSH host——Web 版默认 127.0.0.1:3080、桌面版默认 127.0.0.1:19387，
//             候选逐个探测（谁活着连谁）；审批完整，沿用 v0.2.5 帧处理
//   bundled：官方 SDK runtime（spawn + stdio JSON-RPC，官方 SDK client 驱动），fail-closed 无审批
// mode: 'auto'（默认）探测外部服务，有则 external，无则 bundled。
// 能力探针：external = HTTP 可达性（200 或 401 都算活着，凭据单独校验）；bundled = 官方 SDK
//           initialize 的 serverInfo（deepseek-harness-sdk-runtime）。
// 一个 DSH 原则：不写 patch、不改用户配置、不建 junction；bundled 只依赖官方 npm 安装命令的产出。
//
// 0.1.2+ 变化：根地址无凭据回 401，所以「服务在不在」与「凭据行不行」拆成两步——
//   可达性用 reachable()，凭据用 ensureAuth()。旧版拿 health() 当存活探针的写法会误判。

import { makeExternalClient, externalBaseUrl, candidateBaseUrls } from './external.mjs';
import { discoverDshPorts } from './port-discovery.mjs';

/** 端口发现缓存时间（每次连接前最多重算一次，避免频繁跑 netstat） */
const DISCOVERY_CACHE_MS = 15_000;

export class DshConnection {
  constructor({ mode, cfg, dataDir, logger }) {
    this.mode = mode;            // 'auto' | 'bundled' | 'external'
    this.cfg = cfg;              // 插件配置（含直读 config.json 的最新值，见 resolveLiveConfig）
    this.dataDir = dataDir;
    this.logger = logger || (() => {});
    this._impl = null;           // 'bundled' | 'external'
    this._client = null;
    this._sdkLeg = null;
    this._discoveredPorts = [];
    this._discoveredAt = 0;
  }

  get effectiveMode() {
    return this._impl;
  }

  get client() {
    if (!this._client) throw new Error('DSH 连接尚未就绪，请先调用 ensure()');
    return this._client;
  }

  /** SdkLeg 实例（v2 首版恒 null；bundled 规划中） */
  get sdkLeg() {
    return null;
  }

  /** 外接基址（排障提示复用）：已连上时给实际基址，否则给主候选 */
  externalBase() {
    try {
      if (this._client) return this._client.base;
    } catch {
      // 未就绪：落主候选
    }
    return externalBaseUrl(this.cfg);
  }

  /** 外接候选基址清单（错误提示与排障用） */
  externalCandidates() {
    return candidateBaseUrls(this.cfg);
  }

  /**
   * 刷新「运行时发现的 DSH 端口」（DSH 桌面端 0.2.x 起动态绑定，固定 19387 已不可靠）。
   * 发现的端口写进 cfg.discoveredPorts，由 candidatePorts 排到候选最前面。
   * 发现失败不抛错：退化为只用固定候选，保持旧行为。
   * @param {boolean} [force] 跳缓存重算
   * @returns {Promise<number[]>}
   */
  async _refreshDiscoveredPorts(force = false) {
    const now = Date.now();
    const useDiscovery = this.cfg.portAutoDiscover !== false;
    if (!useDiscovery) {
      // 关掉开关后不能再沿用上一次发现的端口（否则「关闭」只在下次重建连接时才生效）
      if ((this._discoveredPorts?.length ?? 0) > 0 || (this.cfg?.discoveredPorts?.length ?? 0) > 0) {
        this._discoveredPorts = [];
        this._discoveredAt = 0;
        this.cfg = { ...this.cfg, discoveredPorts: [] };
      }
      return [];
    }
    if (!force && now - this._discoveredAt < DISCOVERY_CACHE_MS) return this._discoveredPorts;
    let ports = [];
    try {
      ports = await discoverDshPorts({ cfg: this.cfg, force });
    } catch (e) {
      this._log('warn', `[dsh-envoy] 端口自动发现失败（忽略，退回固定候选）：${e?.message || e}`);
      ports = [];
    }
    this._discoveredPorts = ports;
    this._discoveredAt = now;
    const nextCfg = { ...this.cfg, discoveredPorts: ports };
    this.cfg = nextCfg;
    if (ports.length) {
      this._log('info', `[dsh-envoy] 端口自动发现：${ports.join('、')}（固定候选 ${candidateBaseUrls({ ...nextCfg, discoveredPorts: [] }).join('、')}）`);
    } else {
      this._log('info', '[dsh-envoy] 端口自动发现：未找到运行中的 DSH 端口，使用固定候选');
    }
    return ports;
  }

  /** 重建一个外接客户端（带 token 提供者与 cookie 缓存） */
  externalClient() {
    return makeExternalClient(this.cfg, this.dataDir, this.logger);
  }

  /** 解析最终模式（auto 探测；判定原因写日志供排障） */
  async resolveMode() {
    const want = this.cfg.mode || 'auto';
    if (want === 'bundled' || want === 'embedded') return 'bundled'; // embedded 为历史配置值，等价 bundled
    if (want === 'external') {
      await this._refreshDiscoveredPorts();
      return 'external';
    }
    // auto：先做端口发现，再探测外部服务（只判可达，不要求凭据），可用则外接。
    // v2 首版没有 bundled 腿：探测失败也按 external 走，由 ensure() 给出「DSH 服务未运行」的启动指引。
    await this._refreshDiscoveredPorts();
    const probe = this.externalClient();
    if (await probe.reachable()) {
      this._log('info', `[dsh-envoy] auto 探测：${probe.base} 可达 → external（候选 ${candidateBaseUrls(this.cfg).join('、')}）`);
      return 'external';
    }
    this._log('info', `[dsh-envoy] auto 探测：候选 ${candidateBaseUrls(this.cfg).join('、')} 均不可达 → 按 external 处理（将给出启动指引）`);
    return 'external';
  }

  /** 确保连接可用；external 校验可达与凭据，bundled 校验官方 SDK runtime 就位（不 spawn） */
  async ensure() {
    const mode = await this.resolveMode();
    this._log('info', `[dsh-envoy] 生效模式：${mode}（配置 mode=${this.cfg.mode || 'auto'}）`);
    if (mode === 'external') {
      const client = this.externalClient();
      // 存活：失败时给出「服务未启动」的人话提示（auto 模式下可能是闲置看护停了服务）
      if (!(await client.reachable())) {
        // 第一次失败：强刷端口发现再试一次（DSH 刚重启换了端口、或本进程缓存过期）
        const ports = await this._refreshDiscoveredPorts(true);
        const retry = ports.length ? this.externalClient() : null;
        if (retry && (await retry.reachable())) {
          this._impl = 'external';
          this._client = retry;
          this._sdkLeg = null;
          this._log('info', `[dsh-envoy] 端口刷新后连上：${retry.base}`);
          return this;
        }
        throw new Error(
          `外接模式：DSH 服务未运行（已探测 ${client.baseUrls.join('、')}）。`
          + '请先启动您的 DSH（Web 版默认 3080；桌面版 0.2.x 起改用动态端口，本 App 会自动发现）。'
        );
      }
      // 凭据：token → cookie。cookie 缓存有效时不打扰用户。
      try {
        await client.ensureAuth();
      } catch (e) {
        if (e?.code === 'auth-token-missing' || e?.code === 'auth-failed') {
          throw new Error(
            `外接模式：DSH 服务在跑，但没有可用访问凭据。${e.message}`
          );
        }
        throw e;
      }
      this._impl = 'external';
      this._client = client;
      this._sdkLeg = null;
      return this;
    }

    // bundled：v2 首版暂未提供（规划中）。给人话指引，而不是静默降级。
    throw new Error(
      '内置（bundled）模式在 DSH Envoy v2 首版中暂未提供。'
      + '请启动您的 DSH（Web 版默认 3080；桌面版 0.2.x 起动态端口，本 App 会自动发现），并把连接模式设为 auto 或 external。'
    );
  }

  /** 卸载/重载时回收（仅 bundled 有子进程要收） */
  async dispose() {
    if (this._sdkLeg) {
      await this._sdkLeg.dispose().catch(() => {});
      this._sdkLeg = null;
    }
    this._impl = null;
    this._client = null;
  }

  /** 日志落点（logger 为函数或 {info/warn/error} 对象，两者皆兼容） */
  _log(level, msg) {
    try {
      if (typeof this.logger === 'function') this.logger(msg);
      else if (this.logger && typeof this.logger[level] === 'function') this.logger[level](msg);
    } catch {
      // 日志失败静默
    }
  }
}
