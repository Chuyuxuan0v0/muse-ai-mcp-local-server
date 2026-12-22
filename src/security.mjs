import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DENY_PATTERN =
  /(^|[\\/])(\.env.*|.*\.(pem|key|p12|pfx|keystore)|id_(rsa|ed25519|ecdsa).*|credentials.*|.*secret.*|\.npmrc|\.netrc|\.aws[\\/].*|\.ssh[\\/].*)$/i;

export const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.turbo',
  'coverage',
]);

/**
 * Constant-time token comparison. Never matches empty strings.
 */
export function safeTokenEqual(given, expected) {
  if (!given || !expected || typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function pathsEqual(a, b) {
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function isInsideDir(target, dir) {
  if (pathsEqual(target, dir)) return true;
  const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
  return process.platform === 'win32'
    ? target.toLowerCase().startsWith(prefix.toLowerCase())
    : target.startsWith(prefix);
}

/**
 * Resolve an existing file/directory safely inside `root`,
 * or (when an absolute path is given) inside an explicitly whitelisted read-only `extraReads` entry.
 * Blocks symlink escapes and sensitive files matching DENY_PATTERN.
 */
export function resolveSafeReadPath(root, relPath, extraReads = []) {
  if (!relPath || typeof relPath !== 'string') {
    return { ok: false, reason: 'not_found' };
  }

  // 1. Standard resolution inside active root
  const full = path.resolve(root, relPath);
  let real;
  try {
    real = fs.realpathSync(full);
  } catch {
    return { ok: false, reason: 'not_found' };
  }

  if (isInsideDir(real, root)) {
    const rel = path.relative(root, real);
    if (DENY_PATTERN.test(rel)) {
      return { ok: false, reason: 'denied_file', rel };
    }
    return { ok: true, fullPath: real, rel, isExtra: false };
  }

  // 2. Check temporary external read-only whitelist (only when caller passes an absolute path)
  if (path.isAbsolute(relPath) && Array.isArray(extraReads) && extraReads.length > 0) {
    for (const entry of extraReads) {
      if (!entry || !entry.path) continue;
      let entryReal;
      try {
        entryReal = fs.realpathSync(entry.path);
      } catch {
        continue;
      }
      const matched =
        entry.type === 'file'
          ? pathsEqual(real, entryReal)
          : isInsideDir(real, entryReal);
      if (matched) {
        const checkRel =
          entry.type === 'file' ? path.basename(real) : path.relative(entryReal, real);
        if (DENY_PATTERN.test(checkRel)) {
          return { ok: false, reason: 'denied_file', rel: real };
        }
        return { ok: true, fullPath: real, rel: real, isExtra: true };
      }
    }
  }

  return { ok: false, reason: 'outside_root' };
}

/**
 * Resolve a target path for writing safely inside `root`.
 * Validates both logical path and nearest existing ancestor's realpath to prevent symlink escapes.
 */
export function resolveSafeWritePath(root, relPath) {
  if (!relPath || typeof relPath !== 'string') {
    return { ok: false, reason: 'empty_path' };
  }
  const target = path.resolve(root, relPath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return { ok: false, reason: 'outside_root' };
  }
  const rel = path.relative(root, target);
  if (!rel || DENY_PATTERN.test(rel)) {
    return { ok: false, reason: 'denied_file', rel };
  }

  // Check nearest existing ancestor via realpathSync so symlinks cannot redirect outside root
  let probe = target;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== root && !realProbe.startsWith(root + path.sep)) {
      return { ok: false, reason: 'symlink_escape' };
    }
  } catch {
    return { ok: false, reason: 'invalid_ancestor' };
  }

  return { ok: true, fullPath: target, rel };
}

/**
 * Walk directory tree up to maxDepth / maxEntries, respecting SKIP_DIRS & DENY_PATTERN.
 */
export function walkProjectFiles(root, { maxDepth = 4, maxEntries = 2000 } = {}) {
  const out = [];
  function walk(dir, depth) {
    if (depth > maxDepth || out.length >= maxEntries) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= maxEntries) break;
      if (SKIP_DIRS.has(e.name) || e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full);
      if (DENY_PATTERN.test(rel)) continue;
      out.push(rel.split(path.sep).join('/') + (e.isDirectory() ? '/' : ''));
      if (e.isDirectory()) {
        walk(full, depth + 1);
      }
    }
  }
  walk(root, 0);
  return out;
}
