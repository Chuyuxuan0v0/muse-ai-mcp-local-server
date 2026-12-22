import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DENY_PATTERN } from './security.mjs';

function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

export class ServerState extends EventEmitter {
  constructor(config, logger) {
    super();
    this.config = config;
    this.logger = logger;
    this.startedAt = Date.now();

    this.readToken = generateToken();
    this.writeToken = generateToken();
    this.writeEnabled = config.writeEnabled;
    this.execEnabled = config.execEnabled;

    this.workspacesFile = path.join(config.dataDir, 'workspaces.json');
    this.extraReadsFile = path.join(config.dataDir, 'extra-reads.json');
    fs.mkdirSync(config.dataDir, { recursive: true });

    this.workspaces = this._loadWorkspaces();
    this.extraReads = this._loadExtraReads();
    this.activeRoot = config.root;
    this._ensureWorkspace(config.root);

    this.stats = {
      totalRequests: 0,
      readRequests: 0,
      writeRequests: 0,
      execRequests: 0,
      authFailures: 0,
      securityBlocks: 0,
      errors: 0,
    };
  }

  _loadWorkspaces() {
    try {
      if (fs.existsSync(this.workspacesFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.workspacesFile, 'utf8'));
        if (Array.isArray(parsed)) {
          return parsed.filter((w) => w && typeof w.path === 'string');
        }
      }
    } catch (err) {
      this.logger.warn('state', `读取工作区列表失败，将重新初始化: ${err.message}`);
    }
    return [];
  }

  _saveWorkspaces() {
    try {
      fs.writeFileSync(
        this.workspacesFile,
        JSON.stringify(this.workspaces, null, 2),
        'utf8'
      );
    } catch (err) {
      this.logger.error('state', `保存工作区列表失败: ${err.message}`);
    }
  }

  _ensureWorkspace(dirPath, label) {
    const normalized = fs.realpathSync(path.resolve(dirPath));
    let existing = this.workspaces.find(
      (w) => w.path.toLowerCase() === normalized.toLowerCase()
    );
    if (!existing) {
      existing = {
        id: crypto.randomBytes(6).toString('hex'),
        path: normalized,
        label: label || path.basename(normalized) || normalized,
        addedAt: new Date().toISOString(),
      };
      this.workspaces.push(existing);
      this._saveWorkspaces();
    } else if (label && label.trim()) {
      existing.label = label.trim();
      this._saveWorkspaces();
    }
    return existing;
  }

  addWorkspace(dirPath, { label, switchTo = true } = {}) {
    if (!dirPath || typeof dirPath !== 'string') {
      throw new Error('目录路径不能为空');
    }
    const resolved = path.resolve(dirPath.trim());
    let real;
    try {
      real = fs.realpathSync(resolved);
      if (!fs.statSync(real).isDirectory()) {
        throw new Error('目标路径不是文件夹');
      }
    } catch (err) {
      throw new Error(`无法访问目录 "${dirPath}": ${err.message}`);
    }

    const ws = this._ensureWorkspace(real, label);
    this.logger.info('workspace', `已添加项目目录: ${ws.path}`, { label: ws.label });

    if (switchTo) {
      this.activeRoot = ws.path;
      this.logger.info('workspace', `已切换当前工作目录 -> ${ws.path}`);
    }
    this._emitChange('workspace');
    return ws;
  }

  selectWorkspace(dirPathOrId) {
    const ws = this.workspaces.find(
      (w) =>
        w.id === dirPathOrId ||
        w.path.toLowerCase() === String(dirPathOrId).toLowerCase()
    );
    if (!ws) {
      throw new Error('未找到指定的项目目录');
    }
    if (!fs.existsSync(ws.path) || !fs.statSync(ws.path).isDirectory()) {
      throw new Error(`目录已不存在或无法访问: ${ws.path}`);
    }
    this.activeRoot = ws.path;
    this.logger.info('workspace', `已切换当前工作目录 -> ${ws.path}`);
    this._emitChange('workspace');
    return ws;
  }

  removeWorkspace(id) {
    const idx = this.workspaces.findIndex((w) => w.id === id);
    if (idx === -1) {
      throw new Error('未找到指定的项目目录');
    }
    const target = this.workspaces[idx];
    if (target.path.toLowerCase() === this.activeRoot.toLowerCase()) {
      throw new Error('不能移除当前正在使用的目录，请先切换到其他目录');
    }
    this.workspaces.splice(idx, 1);
    this._saveWorkspaces();
    this.logger.info('workspace', `已移除保存的目录: ${target.path}`);
    this._emitChange('workspace');
  }

  _loadExtraReads() {
    try {
      if (fs.existsSync(this.extraReadsFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.extraReadsFile, 'utf8'));
        if (Array.isArray(parsed)) {
          return parsed.filter(
            (e) => e && typeof e.path === 'string' && (e.type === 'file' || e.type === 'dir')
          );
        }
      }
    } catch (err) {
      this.logger.warn('state', `读取外部只读白名单失败: ${err.message}`);
    }
    return [];
  }

  _saveExtraReads() {
    try {
      fs.writeFileSync(
        this.extraReadsFile,
        JSON.stringify(this.extraReads, null, 2),
        'utf8'
      );
    } catch (err) {
      this.logger.error('state', `保存外部只读白名单失败: ${err.message}`);
    }
  }

  addExtraRead(targetPath, { label } = {}) {
    if (!targetPath || typeof targetPath !== 'string') {
      throw new Error('路径不能为空');
    }
    const resolved = path.resolve(targetPath.trim());
    let real;
    let stat;
    try {
      real = fs.realpathSync(resolved);
      stat = fs.statSync(real);
    } catch (err) {
      throw new Error(`无法访问路径 "${targetPath}": ${err.message}`);
    }

    const type = stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null;
    if (!type) {
      throw new Error('仅支持添加普通文件或文件夹');
    }

    if (type === 'file' && DENY_PATTERN.test(path.basename(real))) {
      throw new Error('该文件命中敏感文件保护规则（如 .env / 密钥 / 凭据），禁止加入白名单');
    }

    let existing = this.extraReads.find(
      (e) => e.path.toLowerCase() === real.toLowerCase()
    );
    if (!existing) {
      existing = {
        id: crypto.randomBytes(6).toString('hex'),
        path: real,
        type,
        label: (label && label.trim()) || path.basename(real) || real,
        addedAt: new Date().toISOString(),
      };
      this.extraReads.push(existing);
    } else if (label && label.trim()) {
      existing.label = label.trim();
    }
    this._saveExtraReads();
    this.logger.info(
      'whitelist',
      `已添加外部只读白名单 (${type === 'file' ? '文件' : '目录'}): ${existing.path}`
    );
    this._emitChange('extraReads');
    return existing;
  }

  removeExtraRead(id) {
    const idx = this.extraReads.findIndex((e) => e.id === id);
    if (idx === -1) {
      throw new Error('未找到指定的白名单项');
    }
    const [removed] = this.extraReads.splice(idx, 1);
    this._saveExtraReads();
    this.logger.info('whitelist', `已移除外部只读白名单: ${removed.path}`);
    this._emitChange('extraReads');
  }

  clearExtraReads() {
    if (!this.extraReads.length) return;
    this.extraReads = [];
    this._saveExtraReads();
    this.logger.info('whitelist', '已清空所有外部只读白名单');
    this._emitChange('extraReads');
  }

  rotateToken(kind) {
    if (kind === 'read' || kind === 'both') {
      this.readToken = generateToken();
      this.logger.warn('auth', '已刷新只读访问 Token (x-token)，旧 Token 立即失效');
    }
    if (kind === 'write' || kind === 'both') {
      this.writeToken = generateToken();
      this.logger.warn('auth', '已刷新写入/执行 Token (x-write-token)，旧 Token 立即失效');
    }
    this._emitChange('token');
    return { readToken: this.readToken, writeToken: this.writeToken };
  }

  setPermissions({ writeEnabled, execEnabled }) {
    if (typeof writeEnabled === 'boolean') {
      this.writeEnabled = writeEnabled;
      this.logger.warn(
        'auth',
        `写入权限 (/write) 已${writeEnabled ? '开启' : '关闭'}`
      );
    }
    if (typeof execEnabled === 'boolean') {
      this.execEnabled = execEnabled;
      this.logger.warn(
        'auth',
        `Shell 执行权限 (/exec) 已${execEnabled ? '开启' : '关闭'}`
      );
    }
    this._emitChange('permissions');
  }

  recordStat(key) {
    if (key in this.stats) {
      this.stats[key] += 1;
      this._emitChange('stats');
    }
  }

  getSnapshot() {
    const apiUrl = `http://${this.config.bind}:${this.config.port}`;
    const dashboardUrl = `http://${this.config.dashboardHost}:${this.config.dashboardPort}`;
    return {
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      apiUrl,
      dashboardUrl,
      bind: this.config.bind,
      port: this.config.port,
      dashboardHost: this.config.dashboardHost,
      dashboardPort: this.config.dashboardPort,
      activeRoot: this.activeRoot,
      activeRootName: path.basename(this.activeRoot) || this.activeRoot,
      workspaces: this.workspaces.map((w) => ({
        ...w,
        active: w.path.toLowerCase() === this.activeRoot.toLowerCase(),
        exists: fs.existsSync(w.path),
      })),
      extraReads: this.extraReads.map((e) => ({
        ...e,
        exists: fs.existsSync(e.path),
      })),
      readToken: this.readToken,
      writeToken: this.writeToken,
      writeEnabled: this.writeEnabled,
      execEnabled: this.execEnabled,
      stats: { ...this.stats },
      platform: process.platform,
      nodeVersion: process.version,
      logsDir: this.config.logsDir,
    };
  }

  _emitChange(reason) {
    this.emit('change', { reason, snapshot: this.getSnapshot() });
  }
}
