import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve, sep } from 'node:path';

const names = ['morning-report.html', 'report.json'];
const marker = '.dawnpr-report.json';
const stat = path => fs.lstatSync(path, { throwIfNoEntry: false });
const hash = value => createHash('sha256').update(value).digest('hex');
function check(ok) {
  if (!ok) throw new Error('Unsafe report output');
}

function outputRoot(path, storageDir) {
  check(path && !path.split(sep).includes('..') && !/[\p{Cc}\\]/u.test(path));
  const root = resolve(path);
  for (let dir = root; dirname(dir) !== dir; dir = dirname(dir)) {
    if (process.platform === 'darwin' && ['/tmp', '/var'].includes(dir)) break;
    const info = stat(dir);
    check(info ? info.isDirectory() : dir === root);
  }
  const canonical = stat(root) ? fs.realpathSync(root) : join(fs.realpathSync(dirname(root)), basename(root));
  const evidence = fs.realpathSync(storageDir);
  // Also reject case and Unicode aliases on case-insensitive macOS volumes.
  const key = value => value.normalize('NFC').toLowerCase() + sep;
  check(!key(canonical).startsWith(key(evidence)) && !key(evidence).startsWith(key(canonical)));
  if (!stat(root)) fs.mkdirSync(root, { mode: 0o700 });
  check((fs.lstatSync(root).mode & 0o777) === 0o700);
  return canonical;
}

function manifest(runId, files) {
  return JSON.stringify({ format: 'dawnpr-report-v1', runId, digests: names.map(name => hash(files[name])) });
}

function owned(dir, runId) {
  const info = stat(dir);
  if (!info) return false;
  check(info.isDirectory() && (info.mode & 0o777) === 0o700 && fs.readdirSync(dir).length === 3);
  const files = {};
  for (const name of [...names, marker]) {
    const path = join(dir, name);
    const entry = fs.lstatSync(path);
    check(entry.isFile() && entry.nlink === 1 && (entry.mode & 0o777) === 0o600 && entry.size <= 64 * 1024 * 1024);
    files[name] = fs.readFileSync(path, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
  }
  check(files[marker].toString() === manifest(runId, files));
  return true;
}

function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// A directory rename exposes both files together. A previous complete generation stays
// recoverable across the two renames; never update either public file in place.
export function publish(reportsDir, storageDir, runId, files) {
  check(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(runId));
  const root = outputRoot(reportsDir, storageDir);
  const target = join(root, runId);
  const backup = join(root, `.${runId}.previous`);
  const staging = join(root, `.${runId}.staging`);
  // Exclusive staging also blocks concurrent writers. A crashed writer's private staging
  // directory must be inspected and moved aside before retrying.
  const next = join(staging, 'next');
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    let exists = owned(target, runId);
    if (owned(backup, runId)) {
      if (!exists) fs.renameSync(backup, target);
      else fs.rmSync(backup, { recursive: true });
      exists = true;
    }
    fs.mkdirSync(next, { mode: 0o700 });
    const contents = { ...files, [marker]: manifest(runId, files) };
    for (const name of [...names, marker]) {
      check(Buffer.byteLength(contents[name]) <= 64 * 1024 * 1024);
      fs.writeFileSync(join(next, name), contents[name], { flag: 'wx', mode: 0o600, flush: true });
    }
    syncDir(next);
    if (exists) fs.renameSync(target, backup);
    try {
      syncDir(root);
      fs.renameSync(next, target);
    } catch (error) {
      if (exists && !stat(target)) fs.renameSync(backup, target);
      throw error;
    }
    syncDir(root);
    if (exists) fs.rmSync(backup, { recursive: true });
  } finally {
    if (stat(staging)) fs.rmSync(staging, { recursive: true });
  }
}
