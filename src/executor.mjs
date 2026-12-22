import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

const OUTPUT_CAP = 200_000;

let cachedWindowsShell = null;

/**
 * Prefer PowerShell 7 (pwsh.exe) when installed; fall back to the
 * built-in Windows PowerShell 5.1 (powershell.exe). Note the two are
 * separate programs: `powershell.exe` is always 5.1, so `&&` chaining
 * only works when pwsh is used.
 */
function resolveWindowsShell() {
  if (cachedWindowsShell) return cachedWindowsShell;
  const candidates = [
    process.env.ProgramFiles &&
      path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  ].filter(Boolean);
  cachedWindowsShell =
    candidates.find((p) => {
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    }) || 'powershell.exe';
  return cachedWindowsShell;
}


export class ShellExecutor extends EventEmitter {
  constructor(config, logger, { maxHistory = 100 } = {}) {
    super();
    this.config = config;
    this.logger = logger;
    this.maxHistory = maxHistory;
    this.jobs = [];
    this.runningProcesses = new Map();
  }

  getJobs() {
    return this.jobs;
  }

  getJob(id) {
    return this.jobs.find((j) => j.id === id) || null;
  }

  /**
   * Run a shell command in `cwd`, streaming stdout/stderr events in real time.
   */
  run({ command, cwd, timeoutMs, clientIp }) {
    const id = crypto.randomBytes(6).toString('hex');
    const effectiveTimeout = Math.min(
      Number(timeoutMs) || this.config.defaultExecTimeoutMs,
      this.config.maxExecTimeoutMs
    );

    const job = {
      id,
      command,
      cwd,
      clientIp: clientIp || '',
      status: 'running', // running | success | failed | timeout | killed | error
      startedAt: new Date().toISOString(),
      endedAt: null,
      durationMs: null,
      code: null,
      stdout: '',
      stderr: '',
      truncated: false,
      timeoutMs: effectiveTimeout,
    };

    this.jobs.unshift(job);
    if (this.jobs.length > this.maxHistory) {
      this.jobs.pop();
    }

    const startTs = Date.now();
    this.logger.exec(`开始执行 [${id}]: ${command}`, { cwd, timeoutMs: effectiveTimeout });
    this.emit('job:start', job);

    return new Promise((resolve) => {
      const isWin = process.platform === 'win32';
      const shell = isWin ? resolveWindowsShell() : 'bash';
      const child = spawn(
        shell,
        isWin ? ['-NoProfile', '-Command', command] : ['-lc', command],
        { cwd, windowsHide: true }
      );

      this.runningProcesses.set(id, { child, killedByUser: false, timedOut: false });

      const appendChunk = (stream, chunk) => {
        const text = chunk.toString('utf8');
        if (job[stream].length < OUTPUT_CAP) {
          const remaining = OUTPUT_CAP - job[stream].length;
          job[stream] += text.slice(0, remaining);
          if (text.length > remaining) job.truncated = true;
        } else {
          job.truncated = true;
        }
        this.emit('job:chunk', { id, stream, text });
      };

      child.stdout.on('data', (d) => appendChunk('stdout', d));
      child.stderr.on('data', (d) => appendChunk('stderr', d));

      const timer = setTimeout(() => {
        const proc = this.runningProcesses.get(id);
        if (proc) {
          proc.timedOut = true;
          this._terminateProcessTree(child);
        }
      }, effectiveTimeout);

      const finalize = (code, errMessage) => {
        clearTimeout(timer);
        const proc = this.runningProcesses.get(id);
        this.runningProcesses.delete(id);

        job.endedAt = new Date().toISOString();
        job.durationMs = Date.now() - startTs;
        job.code = code;

        if (errMessage) {
          job.status = 'error';
          job.stderr += (job.stderr ? '\n' : '') + errMessage;
        } else if (proc?.killedByUser) {
          job.status = 'killed';
        } else if (proc?.timedOut) {
          job.status = 'timeout';
        } else if (code === 0) {
          job.status = 'success';
        } else {
          job.status = 'failed';
        }

        this.logger.exec(
          `执行结束 [${id}] status=${job.status} exit=${code} (${job.durationMs}ms)`,
          { command: command.slice(0, 120) }
        );
        this.emit('job:end', job);

        resolve({
          id,
          status: job.status,
          code,
          stdout: job.stdout.slice(0, OUTPUT_CAP),
          stderr: job.stderr.slice(0, OUTPUT_CAP),
          error: errMessage || undefined,
        });
      };

      child.on('close', (code) => finalize(code, null));
      child.on('error', (err) => finalize(-1, String(err.message)));
    });
  }

  killJob(id) {
    const proc = this.runningProcesses.get(id);
    if (!proc) return false;
    proc.killedByUser = true;
    this.logger.warn('shell', `操作员在控制台手动中止了命令 [${id}]`);
    this._terminateProcessTree(proc.child);
    return true;
  }

  killAll() {
    for (const [id, proc] of this.runningProcesses.entries()) {
      proc.killedByUser = true;
      this.logger.warn('shell', `服务关闭，中止运行中的命令 [${id}]`);
      this._terminateProcessTree(proc.child);
    }
  }

  _terminateProcessTree(child) {
    if (!child || child.killed) return;
    try {
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
        });
      } else {
        child.kill('SIGKILL');
      }
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
}
