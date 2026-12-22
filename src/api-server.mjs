import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  safeTokenEqual,
  resolveSafeReadPath,
  resolveSafeWritePath,
  walkProjectFiles,
} from './security.mjs';

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        req.destroy();
        reject(new Error('payload too large'));
        return;
      }
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!aborted) resolve(body);
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

export function createApiServer({ state, logger, executor }) {
  const server = http.createServer(async (req, res) => {
    const startTs = Date.now();
    const clientIp = req.socket.remoteAddress || 'unknown';
    const url = new URL(req.url || '/', 'http://localhost');

    state.recordStat('totalRequests');

    const send = (code, body, type = 'application/json') => {
      const durationMs = Date.now() - startTs;
      if (!res.headersSent) {
        res.writeHead(code, { 'Content-Type': `${type}; charset=utf-8` });
      }
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
      return durationMs;
    };

    // 1. Read token check (required for all endpoints)
    if (!safeTokenEqual(req.headers['x-token'], state.readToken)) {
      state.recordStat('authFailures');
      const ms = send(401, { error: 'unauthorized' });
      logger.security(`鉴权失败 (x-token 无效) ${req.method} ${url.pathname}`, {
        clientIp,
        status: 401,
        ms,
      });
      return;
    }

    const root = state.activeRoot;

    try {
      // POST /exec
      if (url.pathname === '/exec' && req.method === 'POST') {
        if (!safeTokenEqual(req.headers['x-write-token'], state.writeToken)) {
          state.recordStat('authFailures');
          const ms = send(401, { error: 'write unauthorized' });
          logger.security('鉴权失败 (x-write-token 无效) POST /exec', {
            clientIp,
            status: 401,
            ms,
          });
          return;
        }
        if (!state.execEnabled) {
          state.recordStat('securityBlocks');
          const ms = send(403, { error: 'exec disabled by operator' });
          logger.security('拦截 /exec：控制台已关闭 Shell 执行权限', {
            clientIp,
            status: 403,
            ms,
          });
          return;
        }

        const raw = await readBody(req, 100_000);
        const { command, timeoutMs } = JSON.parse(raw || '{}');
        if (!command || typeof command !== 'string') {
          send(400, { error: 'empty command' });
          return;
        }

        state.recordStat('execRequests');
        const result = await executor.run({
          command,
          cwd: root,
          timeoutMs,
          clientIp,
        });

        if (result.error) {
          state.recordStat('errors');
          send(500, { error: result.error });
        } else {
          send(200, {
            code: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
          });
        }
        return;
      }

      // POST /write
      if (url.pathname === '/write' && req.method === 'POST') {
        if (!safeTokenEqual(req.headers['x-write-token'], state.writeToken)) {
          state.recordStat('authFailures');
          const ms = send(401, { error: 'write unauthorized' });
          logger.security('鉴权失败 (x-write-token 无效) POST /write', {
            clientIp,
            status: 401,
            ms,
          });
          return;
        }
        if (!state.writeEnabled) {
          state.recordStat('securityBlocks');
          const ms = send(403, { error: 'write disabled by operator' });
          logger.security('拦截 /write：控制台已关闭写入权限', {
            clientIp,
            status: 403,
            ms,
          });
          return;
        }

        const raw = await readBody(req, 3_000_000);
        const { path: rel, content } = JSON.parse(raw || '{}');
        if (typeof content !== 'string') {
          send(400, { error: 'content must be a string' });
          return;
        }

        const check = resolveSafeWritePath(root, rel);
        if (!check.ok) {
          state.recordStat('securityBlocks');
          const ms = send(403, { error: check.reason });
          logger.security(`拦截写入 ${rel || '(empty)'}: ${check.reason}`, {
            clientIp,
            status: 403,
            ms,
          });
          return;
        }

        fs.mkdirSync(path.dirname(check.fullPath), { recursive: true });
        fs.writeFileSync(check.fullPath, content, 'utf8');
        state.recordStat('writeRequests');
        const ms = send(200, { ok: true, path: check.rel });
        logger.write(`写入文件 ${check.rel} (${content.length} chars)`, {
          clientIp,
          status: 200,
          ms,
        });
        return;
      }

      // GET /list (supports optional ?dir=<whitelisted-dir>)
      if (url.pathname === '/list' && req.method === 'GET') {
        const dirParam = url.searchParams.get('dir');
        if (dirParam) {
          const check = resolveSafeReadPath(root, dirParam, state.extraReads);
          if (!check.ok || !fs.statSync(check.fullPath).isDirectory()) {
            state.recordStat('securityBlocks');
            const ms = send(403, { error: 'directory not allowed' });
            logger.security(`拦截 /list?dir=${dirParam}: ${check.reason || 'not_dir'}`, {
              clientIp,
              status: 403,
              ms,
            });
            return;
          }
          const files = walkProjectFiles(check.fullPath);
          state.recordStat('readRequests');
          const ms = send(200, { root: check.fullPath, files, isExtra: check.isExtra });
          logger.api(`GET /list?dir=${check.fullPath} -> ${files.length} 项`, {
            clientIp,
            status: 200,
            ms,
          });
          return;
        }

        const files = walkProjectFiles(root);
        state.recordStat('readRequests');
        const payload = { root: path.basename(root), files };
        if (state.extraReads.length > 0) {
          payload.extraReads = state.extraReads.map((e) => ({
            path: e.path,
            type: e.type,
            label: e.label,
          }));
        }
        const ms = send(200, payload);
        logger.api(`GET /list -> ${files.length} 项 (${path.basename(root)})`, {
          clientIp,
          status: 200,
          ms,
        });
        return;
      }

      // GET /extras
      if (url.pathname === '/extras' && req.method === 'GET') {
        state.recordStat('readRequests');
        const extras = state.extraReads.map((e) => ({
          path: e.path,
          type: e.type,
          label: e.label,
        }));
        const ms = send(200, { extraReads: extras });
        logger.api(`GET /extras -> ${extras.length} 项`, {
          clientIp,
          status: 200,
          ms,
        });
        return;
      }

      // GET /read?path=...
      if (url.pathname === '/read' && req.method === 'GET') {
        const reqPath = url.searchParams.get('path') || '';
        const check = resolveSafeReadPath(root, reqPath, state.extraReads);
        if (!check.ok) {
          if (check.reason === 'denied_file' || check.reason === 'outside_root') {
            state.recordStat('securityBlocks');
            const ms = send(404, { error: 'not found' });
            logger.security(`拦截读取 ${reqPath}: ${check.reason}`, {
              clientIp,
              status: 404,
              ms,
            });
            return;
          }
          const ms = send(404, { error: 'not found' });
          logger.api(`GET /read 未找到: ${reqPath}`, {
            clientIp,
            status: 404,
            ms,
          });
          return;
        }

        const stat = fs.statSync(check.fullPath);
        if (!stat.isFile()) {
          send(404, { error: 'not found' });
          return;
        }
        if (stat.size > 2_000_000) {
          send(413, { error: 'file too large' });
          return;
        }

        const text = fs.readFileSync(check.fullPath, 'utf8').slice(0, 200_000);
        state.recordStat('readRequests');
        const ms = send(200, text, 'text/plain');
        logger.api(
          `GET /read ${check.isExtra ? '[外部白名单] ' : ''}${check.rel} (${stat.size} B)`,
          {
            clientIp,
            status: 200,
            ms,
          }
        );
        return;
      }

      // GET /grep?q=...
      if (url.pathname === '/grep' && req.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        if (!q) {
          send(400, { error: 'empty q' });
          return;
        }
        const hits = [];
        const files = walkProjectFiles(root);
        for (const rel of files) {
          if (rel.endsWith('/') || hits.length >= 200) continue;
          const check = resolveSafeReadPath(root, rel);
          if (!check.ok) continue;
          try {
            const stat = fs.statSync(check.fullPath);
            if (!stat.isFile() || stat.size > 2_000_000) continue;
            const lines = fs.readFileSync(check.fullPath, 'utf8').split('\n');
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].includes(q) && hits.length < 200) {
                hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
              }
            }
          } catch {
            // skip unreadable files
          }
        }
        state.recordStat('readRequests');
        const ms = send(200, { hits });
        logger.api(`GET /grep "${q.slice(0, 60)}" -> ${hits.length} 命中`, {
          clientIp,
          status: 200,
          ms,
        });
        return;
      }

      // Unknown endpoint
      const ms = send(404, {
        error: 'unknown endpoint: /list /read?path= /grep?q= /write /exec',
      });
      logger.api(`未知路径 ${req.method} ${url.pathname}`, {
        clientIp,
        status: 404,
        ms,
      });
    } catch (err) {
      state.recordStat('errors');
      const ms = send(500, { error: String(err.message) });
      logger.error('http', `请求异常 ${req.method} ${url.pathname}: ${err.message}`, {
        clientIp,
        status: 500,
        ms,
      });
    }
  });

  return server;
}
