import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const APP_DIR = path.resolve(__dirname, '..');

/**
 * Find the local Tailscale IPv4 interface (100.64.0.0/10).
 */
export function findTailscaleAddress(overrideBind) {
  if (overrideBind && overrideBind.trim()) {
    return overrideBind.trim();
  }
  const interfaces = os.networkInterfaces();
  for (const addrs of Object.values(interfaces)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const parts = a.address.split('.').map(Number);
      if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
        return a.address;
      }
    }
  }
  return null;
}

function readJsonIfExists(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (err) {
    console.warn(`[config] 无法解析配置文件 ${filePath}: ${err.message}`);
  }
  return {};
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function toBool(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  const s = String(val).toLowerCase().trim();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

export function loadConfig(argv = process.argv.slice(2)) {
  const baseConfig = readJsonIfExists(path.join(APP_DIR, 'config.json'));
  const localConfig = readJsonIfExists(path.join(APP_DIR, 'config.local.json'));
  const fileConfig = { ...baseConfig, ...localConfig };
  const { positional, flags } = parseCliArgs(argv);

  const rawRoot =
    flags.root ||
    positional[0] ||
    process.env.PROJECT_ROOT ||
    fileConfig.root ||
    process.cwd();

  const resolvedRoot = path.resolve(rawRoot);
  let realRoot;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
    if (!fs.statSync(realRoot).isDirectory()) {
      throw new Error(`路径不是文件夹: ${realRoot}`);
    }
  } catch (err) {
    throw new Error(`无效的项目目录 "${rawRoot}": ${err.message}`);
  }

  const port = Number(
    flags.port ||
      positional[1] ||
      process.env.PORT ||
      fileConfig.port ||
      8787
  );

  const dashboardPort = Number(
    flags['dashboard-port'] ||
      flags.dashboardPort ||
      process.env.DASHBOARD_PORT ||
      fileConfig.dashboardPort ||
      port + 1
  );

  const dashboardHost = String(
    flags['dashboard-host'] ||
      process.env.DASHBOARD_HOST ||
      fileConfig.dashboardHost ||
      '127.0.0.1'
  );

  const bindOverride =
    flags.bind || process.env.BIND || fileConfig.bind || '';

  const bind = findTailscaleAddress(bindOverride);
  if (!bind) {
    throw new Error(
      '没找到 Tailscale 网卡地址（100.64.0.0/10）。请先完成入网（tailscale up ...），或通过 BIND=127.0.0.1 临时指定本地调试地址。'
    );
  }

  const writeEnabled = toBool(
    flags.write ?? process.env.WRITE_ENABLED ?? fileConfig.writeEnabled,
    true
  );
  const execEnabled = toBool(
    flags.exec ?? process.env.EXEC_ENABLED ?? fileConfig.execEnabled,
    true
  );

  return {
    appDir: APP_DIR,
    logsDir: path.join(APP_DIR, 'logs'),
    dataDir: path.join(APP_DIR, 'data'),
    root: realRoot,
    port,
    bind,
    dashboardPort,
    dashboardHost,
    writeEnabled,
    execEnabled,
    logRetentionDays: Number(fileConfig.logRetentionDays || 14),
    defaultExecTimeoutMs: Number(fileConfig.defaultExecTimeoutMs || 300_000),
    maxExecTimeoutMs: Number(fileConfig.maxExecTimeoutMs || 900_000),
  };
}
