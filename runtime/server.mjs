// server.mjs —— DSH Envoy v2 runtime 入口（受管 Node runtime）
//
// 由 App 主进程通过 sdk.runtime.start({ runtime:"node", entry:"runtime/server.mjs",
//   profile:"local-machine", network:"external", service:{ port, readyMarker, id },
//   args:["--boot","<dataDir>/runtime-boot.json"] }) 启动。
//
// 约定：
//   - 就绪后向 stdout 打印 READY_MARKER（宿主据此放行服务代理；字符串必须与 index.js 一致）。
//   - 启动参数：--boot <runtime-boot.json 绝对路径>；未给时从 cwd（App 数据目录）下找同名文件。
//     boot 文件含 { secret, config, port }；主进程在 start 前写入（见 index.js ensureRuntime）。
//   - 只接受带正确 x-dsh-envoy-secret 头的请求（防本机其他进程误触）。
//   - 日志走 stderr（stdout 只留给 readyMarker）；宿主 runtime.watch 可观察两流。
//
// 职责边界：本进程承载全部 DSH 连接与任务执行（local-machine profile：以当前用户权限访问本机文件与网络）；
// App 主进程（AppHost child，无网络）只做薄代理与宿主交互（工具/任务通道）。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { RuntimeCore } from './api.mjs';

const READY_MARKER = 'DSH_ENVOY_RUNTIME_READY'; // 必须与 index.js 的 RUNTIME_READY_MARKER 一致
const BOOT_FILE = 'runtime-boot.json';
const DEFAULT_PORT = 31380; // 兜底端口：boot 文件没给 port 时才用。App 实际每次启动在 40000–60000 随机取，并写进 boot 文件。
const MAX_BODY = 1 << 20; // 1 MiB（与 sdk.runtime.fetch 请求体上限一致）

function logLine(level, msg) {
  try {
    console.error(`[${new Date().toISOString()}] [${level}] ${msg}`);
  } catch {
    // 日志失败静默
  }
}

/** 解析 --key value 形式的启动参数 */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] ?? '');
    if (a.startsWith('--')) {
      out[a.slice(2)] = argv[i + 1] != null ? String(argv[i + 1]) : '';
      i += 1;
    }
  }
  return out;
}

/** 读 boot 文件：优先 --boot 参数，其次 cwd（App 数据目录）；失败时逐候选报原因 */
function readBoot(args) {
  const candidates = [];
  if (args.boot) candidates.push(String(args.boot));
  candidates.push(path.join(process.cwd(), BOOT_FILE));
  const errors = [];
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(c, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.secret) {
        logLine('info', `boot 文件：${c}`);
        return parsed;
      }
      errors.push(`${c}：缺少 secret 字段`);
    } catch (e) {
      errors.push(`${c}：${e?.message || e}`);
    }
  }
  throw new Error(`runtime-boot.json 读取失败（${errors.join('；')}）`);
}

/** 收集请求体（JSON），超限即断 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error(`请求体超限（>${MAX_BODY} bytes）`));
        try {
          req.destroy();
        } catch {
          // 忽略
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (e) {
        reject(new Error(`请求体不是合法 JSON：${e?.message || e}`));
      }
    });
    req.on('error', reject);
  });
}

// ---- 启动 ----

const args = parseArgs(process.argv.slice(2));
let boot;
try {
  boot = readBoot(args);
} catch (e) {
  logLine('error', e.message);
  process.exit(2);
}

const core = new RuntimeCore({
  dataDir: process.cwd(),
  cfg: boot.config || {},
  log: logLine,
});

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => {
    try {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    } catch {
      // 连接已断
    }
  };
  try {
    if (req.headers['x-dsh-envoy-secret'] !== boot.secret) {
      return send(403, { ok: false, error: { message: 'forbidden' } });
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /ping') {
      return send(200, { ok: true, pid: process.pid, startedAt: core.startedAt });
    }
    if (route === 'POST /config') {
      const body = await readBody(req);
      core.setConfig(body?.config || {});
      return send(200, { ok: true });
    }
    if (route === 'POST /run') {
      const body = await readBody(req);
      const result = await core.run(body?.params || {});
      return send(200, { ok: true, result });
    }
    if (route === 'GET /state') {
      const result = await core.state({
        lite: url.searchParams.get('lite') === '1',
        sessionId: url.searchParams.get('sessionId') || '',
      });
      return send(200, { ok: true, result });
    }
    if (route === 'GET /op') {
      const result = await core.opDetail(url.searchParams.get('opId') || '');
      return send(200, { ok: true, result });
    }
    if (route === 'POST /approve') {
      const body = await readBody(req);
      const result = await core.approve(body || {});
      return send(200, { ok: true, result });
    }
    if (route === 'POST /cancel') {
      const body = await readBody(req);
      const result = await core.cancel(body || {});
      return send(200, { ok: true, result });
    }
    if (route === 'POST /diagnose') {
      const result = await core.diagnose();
      return send(200, { ok: true, result });
    }
    return send(404, { ok: false, error: { message: `unknown route ${route}` } });
  } catch (e) {
    logLine('error', `请求失败：${e?.stack || e?.message || e}`);
    return send(500, { ok: false, error: { message: String(e?.message || e) } });
  }
});

const port = Number(boot.port) || DEFAULT_PORT;
server.on('error', (e) => {
  logLine('error', `listen 失败（127.0.0.1:${port}）：${e?.message || e}`);
  process.exit(3);
});
server.listen(port, '127.0.0.1', () => {
  // 先打 marker（宿主放行服务代理的开关），再补一行人类可读日志
  console.log(READY_MARKER);
  logLine('info', `listening on 127.0.0.1:${port} (pid ${process.pid})`);
});

process.on('unhandledRejection', (e) => {
  logLine('error', `unhandledRejection: ${e?.stack || e}`);
});
process.on('uncaughtException', (e) => {
  logLine('error', `uncaughtException: ${e?.stack || e}`);
  process.exit(4);
});
