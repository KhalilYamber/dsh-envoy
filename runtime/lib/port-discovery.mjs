// port-discovery.mjs —— DSH 服务端口发现（适配 0.2.x 桌面端的动态端口）
//
// 背景（2026-10-17 起）：DSH 桌面端不再固定监听 19387，改为每次启动绑定一个动态端口
// （本机实测过 14614）。只按固定端口探测，会把「服务明明在跑」误判成「服务未启动」。
// Web 版（`dsh web`）仍固定 3080，因此固定候选继续保留，只把「运行时发现的端口」排在前面。
//
// 三条发现路径，按可靠性排序：
//   ① 远程访问插件落下的记录文件（remote-web-ui-*.json 里的 127.0.0.1:<port>）—— 直接、零成本
//   ② 本机 DSH 进程的 LISTENING 端口（tasklist/netstat；macOS/Linux 走 ps + lsof）—— 通用
//   ③ 配置里的固定端口（3080 / 19387）—— 兜底
//
// 纯只读：只读文件、只跑查询类命令，不改任何状态、不起任何服务。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/** DSH 桌面端进程名（Windows 任务管理器里显示的名字） */
const DESKTOP_PROCESS_NAMES = ['DeepSeek Harness.exe', 'DeepSeek-Harness.exe', 'dsh-desktop.exe'];
/** 进程名匹配用的宽松片段（小写比较） */
const PROCESS_HINTS = ['deepseek harness', 'deepseek-harness', 'dsh-desktop'];

/** 家目录候选（DSH 数据目录在 2026-11-24 搬过家：C:\Users\<user>\.dsh → D:\DSH\home） */
const HOME_CANDIDATES = ['D:\\DSH\\home', 'C:\\DSH\\home', 'D:\\DeepSeek-Harness'];

/** 缓存：避免每次工具调用都跑一遍 netstat（默认 15 秒） */
const DISCOVERY_TTL_MS = 15_000;
let _cache = { at: 0, key: '', ports: [] };

/** 跑一个只读命令并取 stdout；失败返回空串（发现失败不该阻塞连接）。 */
function execText(file, args, timeout = 6000) {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout) => resolve(err && !stdout ? '' : String(stdout || '')),
      );
    } catch {
      resolve('');
    }
  });
}

function pushPort(list, value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return;
  if (!list.includes(n)) list.push(n);
}

/**
 * 解析 DSH 家目录：配置 → 环境变量 → 常见位置（存在凭据或设置文件即认）。
 * DSH 桌面端 2026-11-24 把家目录搬到了 D:\DSH\home，C 盘旧路径是目录联接，
 * 用户按搬家脚本提示清理旧副本后，~/.dsh 就不存在了，所以这里不能只认 ~/.dsh。
 * @param {object} cfg 配置
 * @returns {string} 绝对路径
 */
export function resolveDshHome(cfg = {}) {
  const candidates = [];
  const add = (p) => {
    const s = String(p ?? '').trim();
    if (s && !candidates.includes(s)) candidates.push(s);
  };
  add(cfg.dshHome);
  add(process.env.DSH_HOME);
  add(path.join(os.homedir(), '.dsh'));
  for (const p of HOME_CANDIDATES) add(p);

  for (const dir of candidates) {
    try {
      if (
        fs.existsSync(path.join(dir, '.credentials.yaml'))
        || fs.existsSync(path.join(dir, 'settings.yaml'))
      ) {
        return dir;
      }
    } catch {
      // 权限异常当作不存在
    }
  }
  return path.join(os.homedir(), '.dsh');
}

/** ① 远程访问插件落下的记录文件：里面的 127.0.0.1:<port> 就是当下真实端口。 */
export function portsFromRegistryFiles(dshHome) {
  const out = [];
  const names = [
    'remote-web-ui-relay-bridge.json',
    'remote-web-ui-tunnel-child.json',
    'remote-web-ui-registry',
  ];
  for (const name of names) {
    const file = path.join(dshHome, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isDirectory()) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/127\.0\.0\.1:(\d{2,5})/g)) pushPort(out, m[1]);
    } catch {
      // 文件不存在或不可读：跳过
    }
  }
  return out;
}

/** 解析 `netstat -ano` 的 LISTENING 行，返回 [{port, pid}]（只看回环与通配地址）。 */
export function parseNetstatListening(text) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    if (parts[0] !== 'TCP') continue;
    // 状态列位置随 IPv4/IPv6 略有差异，直接找 LISTENING
    const stateIdx = parts.findIndex((p) => p === 'LISTENING' || p === '侦听');
    if (stateIdx < 0) continue;
    const pid = Number(parts[stateIdx + 1]);
    const local = parts[1];
    const m = local.match(/:(\d+)$/);
    if (!m) continue;
    const addr = local.slice(0, local.length - m[0].length);
    // 只认本机可连的回环/通配监听
    if (!(addr === '127.0.0.1' || addr === '0.0.0.0' || addr === '[::]' || addr === '[::1]')) continue;
    if (!out.some((x) => x.port === Number(m[1]))) {
      out.push({ port: Number(m[1]), pid: Number.isInteger(pid) ? pid : null });
    }
  }
  return out;
}

/** ② Windows：tasklist 找 DSH 进程 PID，再 netstat 取这些 PID 的监听端口。 */
async function portsFromDshProcessesWindows() {
  const tasklist = await execText('tasklist', ['/FO', 'CSV', '/NH']);
  const pids = new Set();
  for (const raw of tasklist.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('"')) continue;
    const cols = line.split('","').map((c) => c.replace(/^"|"$/g, ''));
    const imageName = (cols[0] || '').toLowerCase();
    if (!PROCESS_HINTS.some((h) => imageName.includes(h))) continue;
    const pid = Number(cols[1]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  if (pids.size === 0) return [];

  const netstat = await execText('netstat', ['-ano', '-p', 'tcp']);
  const listening = parseNetstatListening(netstat);
  const out = [];
  for (const row of listening) {
    if (row.pid != null && pids.has(row.pid)) pushPort(out, row.port);
  }
  return out;
}

/** ② macOS / Linux：ps 找 DSH 进程 PID，再 lsof（或 ss）取监听端口。 */
async function portsFromDshProcessesPosix() {
  const ps = await execText('ps', ['-ax', '-o', 'pid=,comm=']);
  const pids = new Set();
  for (const raw of ps.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sp = line.indexOf(' ');
    if (sp < 0) continue;
    const pid = Number(line.slice(0, sp));
    const comm = line.slice(sp + 1).toLowerCase();
    if (!PROCESS_HINTS.some((h) => comm.includes(h))) continue;
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  if (pids.size === 0) return [];

  const out = [];
  const lsof = await execText('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']);
  for (const raw of lsof.split(/\r?\n/)) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length < 9) continue;
    const pid = Number(parts[1]);
    if (!pids.has(pid)) continue;
    const m = (parts[8] || '').match(/:(\d+)$/);
    if (m) pushPort(out, m[1]);
  }
  if (out.length === 0) {
    const ss = await execText('ss', ['-ltnp']);
    for (const raw of ss.split(/\r?\n/)) {
      const m = raw.match(/:(?:127\.0\.0\.1|0\.0\.0\.0|\*|\[::\]|\[::1\]):(\d+)\s/);
      const pidMatch = raw.match(/pid=(\d+)/);
      if (!m) continue;
      if (pidMatch && !pids.has(Number(pidMatch[1]))) continue;
      pushPort(out, m[1]);
    }
  }
  return out;
}

/** ② 按平台取「DSH 进程正在监听的端口」。 */
export async function portsFromDshProcesses() {
  try {
    if (process.platform === 'win32') return await portsFromDshProcessesWindows();
    return await portsFromDshProcessesPosix();
  } catch {
    return [];
  }
}

/**
 * 汇总发现结果：记录文件优先，其次进程监听端口。
 * @param {object} [options]
 * @param {string} [options.dshHome] DSH 家目录（缺省按 resolveDshHome 猜）
 * @param {object} [options.cfg] 配置（用于解析家目录）
 * @param {boolean} [options.force] 跳缓存重算
 * @param {boolean} [options.useDiscovery] false 时直接返回空（用户关掉自动发现）
 * @returns {Promise<number[]>} 端口列表（去重，按可靠性排序）
 */
export async function discoverDshPorts({
  dshHome, cfg = {}, force = false, useDiscovery = true,
} = {}) {
  if (!useDiscovery) return [];
  const home = dshHome || resolveDshHome(cfg);
  const key = home;
  const now = Date.now();
  if (!force && _cache.key === key && now - _cache.at < DISCOVERY_TTL_MS) {
    return [..._cache.ports];
  }

  const out = [];
  for (const p of portsFromRegistryFiles(home)) pushPort(out, p);
  for (const p of await portsFromDshProcesses()) pushPort(out, p);

  _cache = { at: now, key, ports: [...out] };
  return out;
}

/** 仅测试/排障用：清缓存 */
export function clearDiscoveryCache() {
  _cache = { at: 0, key: '', ports: [] };
}
