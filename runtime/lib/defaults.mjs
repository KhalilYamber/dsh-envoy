// defaults.mjs —— 运行侧配置默认值（兜底表）
// v1 的默认值权威来源是 manifest.json（lib/manifest-defaults.js 从 contributes.configuration 读取）；
// v2 里配置的权威来源是主进程：主进程用 sdk.config.getAll()（schema 默认值已填充）取回完整配置快照，
// 随每次调用传给运行侧。本表仅作运行侧兜底（防快照缺键），键值与 manifest.json 的
// contributes.settings.schema.properties[].default 必须保持一致（改默认值请两处同步）。

export const DEFAULTS = {
  mode: 'auto',
  webPort: 3080,
  desktopPort: 19387,
  webToken: '',
  webLogPath: 'D:\\DeepSeek-Harness\\dsh-web.out.log',
  dshHome: '',
  defaultCwd: '',
  externalWorkspace: '',
  defaultTimeoutMs: 600000,
  approvalTimeoutMs: 180000,
  externalModel: '',
  externalReasoningEffort: 'default',
  agentPreset: '',
};

/** 取单个配置默认值（缺键返回 undefined，由各调用方自行兜底） */
export function defaultOf(key) {
  return DEFAULTS[key];
}
