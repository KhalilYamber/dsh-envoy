// gen-tools-manifest.mjs —— 从 index.js 的 TOOL_META 生成 manifest.json 的 activation.tools
//
// 单一真源：index.js 导出的 TOOL_META（name / description / parameters / sessionPermission）。
// 改工具描述或参数后执行本脚本同步 manifest.json，不要手工改 activation.tools。
//
// 用法（在 App 目录下）：node tools/gen-tools-manifest.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');

const { TOOL_META } = await import(pathToFileURL(path.join(appDir, 'index.js')).href);
if (!Array.isArray(TOOL_META) || TOOL_META.length === 0) {
  console.error('TOOL_META 未找到或为空（index.js 导出缺失）');
  process.exit(1);
}

const manifestPath = path.join(appDir, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const tools = TOOL_META.map((t) => ({
  name: t.name,
  description: t.description,
  parameters: t.parameters,
  ...(t.sessionPermission ? { sessionPermission: t.sessionPermission } : {}),
}));

manifest.activation = { ...(manifest.activation || { mode: 'on-demand' }), tools };
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(
  `manifest.json: activation.tools 已从 TOOL_META 生成（${tools.length} 个：${tools.map((t) => t.name).join(', ')}）`,
);
