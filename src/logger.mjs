import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const LEVEL_COLORS = {
  DEBUG: '\x1b[90m',
  INFO: '\x1b[36m',
  API: '\x1b[34m',
  WRITE: '\x1b[33m',
  EXEC: '\x1b[35m',
  WARN: '\x1b[33m',
  SECURITY: '\x1b[31m',
  ERROR: '\x1b[31m',
};
const RESET = '\x1b[0m';

function formatLocalDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatLocalTime(d) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return (
    `${formatLocalDate(d)} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
  );
}

export class Logger extends EventEmitter {
  constructor(logsDir, { maxMemoryEntries = 500, retentionDays = 14 } = {}) {
    super();
    this.logsDir = logsDir;
    this.maxMemoryEntries = maxMemoryEntries;
    this.retentionDays = retentionDays;
    this.entries = [];
    this.seq = 0;
    fs.mkdirSync(this.logsDir, { recursive: true });
    this._cleanupOldLogs();
  }

  _cleanupOldLogs() {
    if (!this.retentionDays || this.retentionDays <= 0) return;
    try {
      const cutoff = Date.now() - this.retentionDays * 24 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(this.logsDir)) {
        if (!/^\d{4}-\d{2}-\d{2}\.(log|jsonl)$/.test(name)) continue;
        const full = path.join(this.logsDir, name);
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoff) {
          fs.unlinkSync(full);
        }
      }
    } catch {
      // ignore cleanup errors
    }
  }

  log(level, category, message, meta = null) {
    const now = new Date();
    const entry = {
      id: ++this.seq,
      ts: now.toISOString(),
      time: formatLocalTime(now),
      level: String(level || 'INFO').toUpperCase(),
      category: category || 'system',
      message: String(message || ''),
      meta: meta || undefined,
    };

    this.entries.push(entry);
    if (this.entries.length > this.maxMemoryEntries) {
      this.entries.shift();
    }

    this._writeConsole(entry);
    this._writeFiles(now, entry);
    this.emit('log', entry);
    return entry;
  }

  info(category, message, meta) {
    return this.log('INFO', category, message, meta);
  }

  api(message, meta) {
    return this.log('API', 'http', message, meta);
  }

  write(message, meta) {
    return this.log('WRITE', 'fs', message, meta);
  }

  exec(message, meta) {
    return this.log('EXEC', 'shell', message, meta);
  }

  warn(category, message, meta) {
    return this.log('WARN', category, message, meta);
  }

  security(message, meta) {
    return this.log('SECURITY', 'security', message, meta);
  }

  error(category, message, meta) {
    return this.log('ERROR', category, message, meta);
  }

  getRecent(limit = 200) {
    return this.entries.slice(-limit);
  }

  clearMemory() {
    this.entries = [];
    this.emit('cleared');
  }

  _writeConsole(entry) {
    const color = LEVEL_COLORS[entry.level] || '';
    const metaStr = entry.meta ? ` ${JSON.stringify(entry.meta)}` : '';
    console.log(
      `${color}[${entry.time}] [${entry.level.padEnd(8)}] [${entry.category}]${RESET} ${entry.message}${metaStr}`
    );
  }

  _writeFiles(now, entry) {
    try {
      const dateStr = formatLocalDate(now);
      const txtPath = path.join(this.logsDir, `${dateStr}.log`);
      const jsonlPath = path.join(this.logsDir, `${dateStr}.jsonl`);

      const metaStr = entry.meta ? ` | ${JSON.stringify(entry.meta)}` : '';
      const line = `[${entry.time}] [${entry.level}] [${entry.category}] ${entry.message}${metaStr}\n`;

      fs.appendFile(txtPath, line, 'utf8', () => {});
      fs.appendFile(jsonlPath, JSON.stringify(entry) + '\n', 'utf8', () => {});
    } catch {
      // Avoid crashing server on disk log errors
    }
  }
}
