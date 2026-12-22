import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const INDEX_HTML_PATH = path.join(__dirname, 'public', 'index.html');

function readJsonBody(req, maxBytes = 200_000) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('payload too large'));
        return;
      }
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error(`JSON 解析失败: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function listWindowsDrives() {
  const drives = [];
  for (let code = 65; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    try {
      if (fs.existsSync(drive)) {
        drives.push({ name: drive, path: drive });
      }
    } catch {
      // ignore inaccessible drives
    }
  }
  return drives;
}

function browseDirectory(dirParam, { includeFiles = false } = {}) {
  const desktopDir = path.join(os.homedir(), 'Desktop');
  if (!dirParam || !dirParam.trim()) {
    if (process.platform === 'win32') {
      return {
        current: '',
        parent: null,
        desktopDir: fs.existsSync(desktopDir) ? desktopDir : '',
        dirs: listWindowsDrives(),
        files: [],
      };
    }
    dirParam = '/';
  }

  const resolved = path.resolve(dirParam);
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error('目标不是文件夹');
  }

  const entries = fs.readdirSync(resolved, { withFileTypes: true });
  const dirs = [];
  const files = [];
  for (const e of entries) {
    if (e.name.startsWith('$') || e.name === 'System Volume Information') continue;
    if (e.isDirectory()) {
      dirs.push({
        name: e.name,
        path: path.join(resolved, e.name),
      });
    } else if (includeFiles && e.isFile()) {
      files.push({
        name: e.name,
        path: path.join(resolved, e.name),
      });
    }
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));

  const parentDir = path.dirname(resolved);
  const parent =
    parentDir !== resolved
      ? parentDir
      : process.platform === 'win32'
        ? ''
        : null;

  return {
    current: resolved,
    parent,
    desktopDir: fs.existsSync(desktopDir) ? desktopDir : '',
    dirs,
    files,
  };
}

export function createDashboardServer({ state, logger, executor }) {
  const sseClients = new Set();

  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  state.on('change', ({ reason, snapshot }) => {
    broadcast('state', { reason, snapshot });
  });
  logger.on('log', (entry) => broadcast('log', entry));
  logger.on('cleared', () => broadcast('logs:cleared', {}));
  executor.on('job:start', (job) => broadcast('job:start', job));
  executor.on('job:chunk', (chunk) => broadcast('job:chunk', chunk));
  executor.on('job:end', (job) => broadcast('job:end', job));

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 20_000);
  heartbeat.unref();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const sendJson = (code, data) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(data));
    };

    try {
      // Serve Dashboard HTML
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      // SSE realtime stream
      if (req.method === 'GET' && url.pathname === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(
          `event: init\ndata: ${JSON.stringify({
            snapshot: state.getSnapshot(),
            logs: logger.getRecent(300),
            jobs: executor.getJobs(),
          })}\n\n`
        );
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // Status snapshot
      if (req.method === 'GET' && url.pathname === '/api/status') {
        sendJson(200, state.getSnapshot());
        return;
      }

      // Rotate token
      if (req.method === 'POST' && url.pathname === '/api/tokens/rotate') {
        const { kind = 'read' } = await readJsonBody(req);
        if (!['read', 'write', 'both'].includes(kind)) {
          sendJson(400, { error: 'invalid token kind' });
          return;
        }
        const tokens = state.rotateToken(kind);
        sendJson(200, { ok: true, ...tokens });
        return;
      }

      // Update permissions
      if (req.method === 'POST' && url.pathname === '/api/permissions') {
        const body = await readJsonBody(req);
        state.setPermissions({
          writeEnabled: body.writeEnabled,
          execEnabled: body.execEnabled,
        });
        sendJson(200, { ok: true, snapshot: state.getSnapshot() });
        return;
      }

      // Add workspace
      if (req.method === 'POST' && url.pathname === '/api/workspaces') {
        const { path: dirPath, label, switchTo = true } = await readJsonBody(req);
        const ws = state.addWorkspace(dirPath, { label, switchTo });
        sendJson(200, { ok: true, workspace: ws, snapshot: state.getSnapshot() });
        return;
      }

      // Select workspace
      if (req.method === 'POST' && url.pathname === '/api/workspaces/select') {
        const { id } = await readJsonBody(req);
        const ws = state.selectWorkspace(id);
        sendJson(200, { ok: true, workspace: ws, snapshot: state.getSnapshot() });
        return;
      }

      // Remove workspace
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/workspaces/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/workspaces/'.length));
        state.removeWorkspace(id);
        sendJson(200, { ok: true, snapshot: state.getSnapshot() });
        return;
      }

      // Add external read-only whitelist entry (file or dir)
      if (req.method === 'POST' && url.pathname === '/api/extras') {
        const { path: targetPath, label } = await readJsonBody(req);
        const entry = state.addExtraRead(targetPath, { label });
        sendJson(200, { ok: true, entry, snapshot: state.getSnapshot() });
        return;
      }

      // Clear all external read-only whitelist entries
      if (req.method === 'POST' && url.pathname === '/api/extras/clear') {
        state.clearExtraReads();
        sendJson(200, { ok: true, snapshot: state.getSnapshot() });
        return;
      }

      // Remove external read-only whitelist entry
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/extras/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/extras/'.length));
        state.removeExtraRead(id);
        sendJson(200, { ok: true, snapshot: state.getSnapshot() });
        return;
      }

      // Browse local filesystem directories/files (localhost-only Dashboard)
      if (req.method === 'GET' && url.pathname === '/api/fs/browse') {
        const dir = url.searchParams.get('dir') || '';
        const includeFiles = url.searchParams.get('includeFiles') === '1';
        const result = browseDirectory(dir, { includeFiles });
        sendJson(200, result);
        return;
      }

      // Kill a running shell job
      if (
        req.method === 'POST' &&
        url.pathname.startsWith('/api/exec/') &&
        url.pathname.endsWith('/kill')
      ) {
        const id = url.pathname.slice('/api/exec/'.length, -'/kill'.length);
        const killed = executor.killJob(id);
        sendJson(killed ? 200 : 404, { ok: killed });
        return;
      }

      // Clear in-memory logs
      if (req.method === 'POST' && url.pathname === '/api/logs/clear') {
        logger.clearMemory();
        sendJson(200, { ok: true });
        return;
      }

      sendJson(404, { error: 'not found' });
    } catch (err) {
      sendJson(400, { error: String(err.message) });
    }
  });

  server.on('close', () => {
    clearInterval(heartbeat);
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  });

  return server;
}
