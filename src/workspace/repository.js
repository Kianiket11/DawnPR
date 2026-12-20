import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { isUtf8 } from 'node:buffer';
import { safeRepositoryPath, validateRepairChanges } from './policy.js';

const MiB = 1024 * 1024;
const owned = new Map();
const comparePaths = (left, right) => left < right ? -1 : Number(left > right);

function check(ok, code = 'INSPECTION_FAILED') {
  if (!ok) throw Object.assign(new Error(`Repair workspace: ${code}`), { code });
}

// No inherited Git configuration, credentials, alternate object stores or helper programs.
function git(cwd, args, { diff = false, input, localOnly = false } = {}) {
  const env = {
    PATH: '/usr/bin:/bin:/usr/local/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: localOnly ? '' : 'file',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0'
  };
  try {
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      '-c', 'submodule.recurse=false', ...args], {
      cwd, env, input, timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 2 * MiB,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
    });
  } catch (error) {
    if (diff && error.status === 1 && !error.signal && !error.code && !error.stderr.length) return error.stdout;
    check(false, 'GIT_FAILED');
  }
}

function withScratch(root, action) {
  const scratch = fs.mkdtempSync(join(root, 'review-'));
  try {
    git(scratch, ['init', '--quiet', '--template=', '--object-format=sha1']);
    return action(scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true });
  }
}

function blobId(scratch, data) {
  const oid = git(scratch, ['hash-object', '--stdin', '--no-filters'], { input: data });
  check(/^[a-f0-9]{40}\n$/.test(oid.toString()));
  return oid.toString('ascii', 0, 40);
}

function identity(path) {
  const info = fs.lstatSync(path, { bigint: true });
  check(info.isDirectory(), 'NOT_OWNED');
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function stateFor(workspace) {
  const state = owned.get(workspace?.workspaceId);
  check(state && state.info.workspacePath === workspace.workspacePath
    && state.info.baselineCommit === workspace.baselineCommit, 'NOT_OWNED');
  if (!state.removed) {
    check(identity(state.root) === state.rootId && identity(state.info.workspacePath) === state.checkoutId
      && fs.readFileSync(join(state.root, 'owner.json'), 'utf8') === state.record, 'NOT_OWNED');
  }
  return state;
}

/** Read only from the trusted pre-edit snapshot, not an editable filesystem path. */
export function baselineSource(workspace, path) {
  const state = stateFor(workspace);
  const data = state.files?.get(path)?.data;
  check(data && isUtf8(data) && !data.includes(0), 'INVALID_SOURCE');
  return data.toString();
}

/** Only registered handles can select a deletion target. Retain a tombstone for retries. */
export function cleanupRepairWorkspace(workspace) {
  const state = stateFor(workspace);
  if (!state.removed) {
    fs.rmSync(state.root, { recursive: true });
    owned.set(state.info.workspaceId, { info: state.info, removed: true });
  }
}

function records(bytes) {
  check(isUtf8(bytes) && (!bytes.length || bytes.at(-1) === 0));
  return bytes.toString().split('\0').slice(0, -1);
}

// Planning reads committed objects only. Disallow even file transports for lazy fetches.
export function verifyLocalBaseline(repo, { repository, baselineCommit }) {
  const read = (...args) => git(repo, args, { localOnly: true }).toString();
  check(read('rev-parse', '--show-toplevel') === `${repo}\n`
    && read('rev-parse', '--verify', 'HEAD^{commit}') === `${baselineCommit}\n`, 'LOCAL_BASELINE');
  const origin = read('config', '--local', '--no-includes', '-z', '--get-all', 'remote.origin.url');
  const origins = [`https://github.com/${repository}`, `git@github.com:${repository}`, `ssh://git@github.com/${repository}`];
  check(origins.some(url => origin === `${url}\0` || origin === `${url}.git\0`), 'LOCAL_IDENTITY');
}

export function committedLineCounts(repo, baselineCommit, paths) {
  const counts = new Map();
  const read = (...args) => git(repo, args, { localOnly: true });
  let remaining = 32 * MiB;
  for (const row of records(read('ls-tree', '-rz', '--full-tree', baselineCommit, '--', 'src'))) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/s.exec(row);
    if (!match || !paths.has(match[3])) continue;
    check(counts.size < 512, 'INSPECTION_LIMIT');
    const data = read('cat-file', 'blob', match[2]);
    remaining -= data.length;
    check(remaining >= 0, 'INSPECTION_LIMIT');
    let lines = 0;
    if (isUtf8(data) && !data.includes(0)) {
      for (const byte of data) if (byte === 10) lines++;
      if (data.length && data.at(-1) !== 10) lines++;
    }
    counts.set(match[3], lines);
  }
  return counts;
}

function tree(repo, sha) {
  const entries = new Map();
  for (const row of records(git(repo, ['ls-tree', '-rz', '--full-tree', sha]))) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/s.exec(row);
    check(match && safeRepositoryPath(match[3]), 'UNSAFE_TREE');
    entries.set(match[3], { mode: match[1], oid: match[2] });
  }
  return entries;
}

/** Create from a trusted non-bare local SHA-1 repository. No implicit cleanup on success. */
export function createRepairWorkspace({ sourcePath, baselineCommit }) {
  check(typeof sourcePath === 'string' && sourcePath && typeof baselineCommit === 'string'
    && /^[a-f0-9]{40}$/.test(baselineCommit), 'INVALID_BASELINE');
  let root, rootId;
  try {
    const source = fs.realpathSync(sourcePath);
    const temp = fs.realpathSync(tmpdir());
    check(!`${temp}${sep}`.startsWith(`${source}${sep}`) && source !== sep, 'INVALID_SOURCE');
    check(git(source, ['rev-parse', '--show-toplevel']).toString() === `${source}\n`, 'INVALID_SOURCE');
    check(git(source, ['cat-file', '-t', baselineCommit]).toString() === 'commit\n', 'INVALID_BASELINE');
    root = fs.mkdtempSync(join(temp, 'dawnpr-repair-'));
    rootId = identity(root);
    const workspacePath = join(root, 'checkout');
    git(root, ['clone', '--no-local', '--no-checkout', '--no-recurse-submodules', '--template=', '--', source, workspacePath]);
    git(workspacePath, ['remote', 'remove', 'origin']);
    git(workspacePath, ['config', '--local', 'core.hooksPath', '/dev/null']);
    const entries = tree(workspacePath, baselineCommit);
    git(workspacePath, ['checkout', '--detach', '--no-recurse-submodules', baselineCommit, '--']);
    check(git(workspacePath, ['rev-parse', 'HEAD']).toString() === `${baselineCommit}\n`
      && !git(workspacePath, ['remote']).length
      && !git(workspacePath, ['status', '--porcelain=v1', '-z', '--ignored']).length, 'DIRTY_BASELINE');
    fs.mkdirSync(join(workspacePath, '.git/hooks'), { recursive: true });
    const { files, metadata, directoryModes } = snapshot(workspacePath);
    check(files.size === entries.size && metadata.get('HEAD')?.data.toString() === `${baselineCommit}\n`, 'DIRTY_BASELINE');
    withScratch(root, scratch => {
      for (const [path, file] of files) {
        const entry = entries.get(path);
        check(entry && file.data && blobId(scratch, file.data) === entry.oid
          && Boolean(file.mode & 0o100) === (entry.mode === '100755'), 'DIRTY_BASELINE');
      }
    });
    const info = Object.freeze({ workspaceId: randomUUID(), workspacePath, baselineCommit,
      createdAt: new Date().toISOString() });
    const checkoutId = identity(workspacePath);
    const record = JSON.stringify({ ...info, rootId, checkoutId, manifest: [...entries], directoryModes: [...directoryModes] });
    fs.writeFileSync(join(root, 'owner.json'), record, { flag: 'wx', mode: 0o600 });
    owned.set(info.workspaceId, { root, rootId, checkoutId, info, record, files, metadata, entries, directoryModes });
    return info;
  } catch {
    if (root && rootId && identity(root) === rootId) fs.rmSync(root, { recursive: true });
    check(false, 'CREATION_FAILED');
  }
}

// Enumerate the filesystem, not the index: ignores, assume-unchanged and staging
// cannot hide files. Never open special files or follow links.
function snapshot(root, baselineModes) {
  const directoryModes = new Map();
  function recordDirectory(path, mode) {
    // Check before opening the directory, even if chmod removed traversal access.
    if (baselineModes?.has(path)) check(baselineModes.get(path) === mode, 'DIRECTORY_MODE_CHANGE');
    directoryModes.set(path, mode);
  }
  recordDirectory('', fs.lstatSync(root).mode & 0o7777);
  const files = new Map();
  const metadata = new Map();
  let remaining = 64 * MiB;
  let count = 0;
  function visit(directory, prefix, git) {
    const dir = fs.opendirSync(directory, { encoding: 'buffer' });
    try {
      let entry;
      while ((entry = dir.readSync())) {
        check(++count <= 10000 && isUtf8(entry.name), 'INSPECTION_LIMIT');
        const name = entry.name.toString();
        const path = prefix + name;
        check(path.length <= 1024 && path.split('/').length <= 64, 'INSPECTION_LIMIT');
        const full = join(directory, name);
        const stat = fs.lstatSync(full);
        const mode = stat.mode & 0o7777;
        if (stat.isDirectory()) {
          if (!git) recordDirectory(path, mode);
          if (!git && path === '.git') visit(full, '', true);
          else {
            if (git) metadata.set(path, { mode, directory: true });
            else check(name.toLowerCase() !== '.git', 'SUBMODULE');
            visit(full, `${path}/`, git);
          }
          continue;
        }
        if (!git && stat.isSymbolicLink()) {
          files.set(path, { mode, symlink: true });
          continue;
        }
        check(stat.isFile() && stat.nlink === 1 && stat.size <= (git ? 32 : 4) * MiB
          && (remaining -= stat.size) >= 0, 'INSPECTION_LIMIT');
        const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const data = Buffer.alloc(stat.size);
          check(fs.readSync(fd, data) === stat.size && fs.fstatSync(fd).size === stat.size);
          (git ? metadata : files).set(path, { mode, data });
        } finally {
          fs.closeSync(fd);
        }
      }
    } finally {
      dir.closeSync();
    }
  }
  visit(root, '', false);
  return { files, metadata, directoryModes };
}

function verifyMetadata(original, current) {
  const reasons = new Set();
  for (const [path, before] of original) {
    const after = current.get(path);
    if (before.mode !== after?.mode || before.directory !== after.directory
      || (path !== 'index' && before.data && !before.data.equals(after.data))) {
      reasons.add(path === 'HEAD' ? 'HEAD_MOVED' : 'GIT_METADATA');
    }
  }
  for (const [path, file] of current) {
    if (original.has(path)) continue;
    // git add creates loose objects. They are never consulted as trusted inputs.
    const loose = file.directory ? /^objects\/[0-9a-f]{2}$/ : /^objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/;
    if (!loose.test(path)) reasons.add('GIT_METADATA');
  }
  return reasons;
}

// Traditional Git indexes end in a raw SHA-1 checksum of all preceding bytes,
// not a blob ID. This verifies format integrity, not authenticity: the trusted
// manifest and file snapshots, never this checksum, authorize changes.
function indexChecksum(data) {
  return createHash('sha1').update(data).digest();
}

// Read only v2 index entries (fixed header, NUL path, eight-byte padding).
// Never hand the editable .git directory, config or index to a Git process.
function stagedEntries(index) {
  const entries = new Map();
  const end = index.length - 20;
  check(end >= 12 && index.toString('hex', 0, 8) === '4449524300000002'
    && indexChecksum(index.subarray(0, end)).equals(index.subarray(end)), 'INVALID_INDEX');
  const count = index.readUInt32BE(8);
  let offset = 12;
  for (let i = 0; i < count; i++) {
    check(offset + 62 < end, 'INVALID_INDEX');
    const flags = index.readUInt16BE(offset + 60);
    const length = flags & 0xfff;
    const bytes = index.subarray(offset + 62, offset + 62 + length);
    const path = bytes.toString();
    check(flags === length && length < 4095 && isUtf8(bytes) && safeRepositoryPath(path)
      && !entries.has(path) && index[offset + 62 + length] === 0, 'INVALID_INDEX');
    entries.set(path, { mode: index.readUInt32BE(offset + 24).toString(8),
      oid: index.toString('hex', offset + 40, offset + 60) });
    offset += Math.ceil((63 + length) / 8) * 8;
  }
  // Only optional extensions may be ignored; split/sparse indexes are unsupported.
  while (offset < end) {
    check(offset + 8 <= end && index[offset] >= 65 && index[offset] <= 90, 'INVALID_INDEX');
    offset += 8 + index.readUInt32BE(offset + 4);
  }
  check(offset === end, 'INVALID_INDEX');
  return entries;
}

function compareFiles(scratch, path, before, after, gitMode) {
  const left = `a/${path}`;
  const right = `b/${path}`;
  for (const [name, data] of [[left, before], [right, after]]) {
    const target = join(scratch, name);
    fs.mkdirSync(dirname(target), { recursive: true });
    fs.writeFileSync(target, data, { flag: 'wx' });
    // Git records only the executable bit. Use the trusted tree mode on both sides.
    fs.chmodSync(target, gitMode === '100755' ? 0o700 : 0o600);
  }
  const bytes = git(scratch, ['diff', '--no-index', '--no-prefix', '--no-ext-diff', '--no-textconv',
    '--no-color', '--no-renames', '--', left, right], { diff: true });
  check(isUtf8(bytes) && bytes.length <= MiB, 'PATCH_LIMIT');
  const patch = bytes.toString();
  const hunk = patch.indexOf('\n@@ ');
  check(hunk >= 0);
  const body = patch.slice(hunk);
  return { patch, added: body.match(/\n\+/g)?.length ?? 0, deleted: body.match(/\n-/g)?.length ?? 0 };
}

function inspect(state, policy, scratch) {
  const { files, metadata } = snapshot(state.info.workspacePath, state.directoryModes);
  const reasons = verifyMetadata(state.metadata, metadata);
  const staged = metadata.get('index')?.data;
  const index = staged ? stagedEntries(staged) : new Map();
  const changes = [];
  let patch = '';
  const paths = new Set([...state.files.keys(), ...files.keys(), ...index.keys()]);
  for (const path of [...paths].sort(comparePaths)) {
    const before = state.files.get(path);
    const after = files.get(path);
    const base = state.entries.get(path);
    const stage = index.get(path);
    const change = { path, kind: 'modified', added: 0, deleted: 0 };
    if (!before) change.kind = 'added';
    else if (!after || !stage) change.kind = 'deleted';
    if (after?.symlink || stage?.mode === '120000') change.symlink = true;
    if (stage?.mode === '160000') change.submodule = true;
    if ((before && after && before.mode !== after.mode) || (stage && base && stage.mode !== base.mode)) {
      change.modeChanged = true;
    }
    if (before && after?.data) {
      // A partially staged third version cannot be represented by a single reviewed patch.
      const unchanged = before.data.equals(after.data);
      if (stage && stage.oid !== base.oid && (unchanged || stage.oid !== blobId(scratch, after.data))) {
        reasons.add('STAGED_MISMATCH');
      }
      if (unchanged) {
        if (change.kind === 'modified' && !change.modeChanged) continue;
      } else if ([before.data, after.data].some(data => !isUtf8(data) || /[\x00-\x08\x0e-\x1f\x7f]/.test(data.toString()))) {
        change.binary = true;
      } else {
        const diff = compareFiles(scratch, path, before.data, after.data, base.mode);
        patch += diff.patch;
        check(Buffer.byteLength(patch) <= MiB, 'PATCH_LIMIT');
        change.added = diff.added;
        change.deleted = diff.deleted;
      }
    }
    changes.push(change);
    check(changes.length <= 32, 'INSPECTION_LIMIT');
  }
  const decision = validateRepairChanges(changes, policy);
  for (const reason of decision.reasons) reasons.add(reason);
  return { ...decision, approved: !reasons.size, reasons: [...reasons], changes, patch: reasons.size ? null : patch };
}

/** Only apply to a freshly created, owned checkout. Never accept patch options or paths. */
export function applyCandidate(workspace, bytes) {
  const state = stateFor(workspace);
  check(!state.removed && Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MiB, 'INVALID_PATCH');
  git(state.info.workspacePath, ['apply', '--whitespace=nowarn', '-'], { input: bytes, localOnly: true });
}

/** Reconstruct the exact Git objects from verified bytes in a disposable private clone. */
export function publicationObjects(sourcePath, outcome, bytes) {
  verifyLocalBaseline(sourcePath, outcome);
  const workspace = createRepairWorkspace({ sourcePath, baselineCommit: outcome.baselineCommit });
  try {
    applyCandidate(workspace, bytes);
    const result = inspectWorkspaceChanges({ workspace, policy: outcome });
    const [path] = outcome.allowedPaths;
    check(result.approved && result.changedFiles === 1 && Buffer.from(result.patch).equals(bytes)
      && result.addedLines === outcome.policy.addedLines && result.deletedLines === outcome.policy.deletedLines);
    const repo = workspace.workspacePath;
    const read = (...args) => git(repo, args, { localOnly: true }).toString().trim();
    const baseTree = read('rev-parse', 'HEAD^{tree}');
    git(repo, ['apply', '--cached', '--whitespace=nowarn', '-'], { localOnly: true, input: bytes });
    const tree = read('write-tree');
    const oid = read('rev-parse', `:${path}`);
    const content = git(repo, ['cat-file', 'blob', oid], { localOnly: true });
    return { path, mode: stateFor(workspace).entries.get(path).mode, oid, content, tree, baseTree };
  } finally {
    cleanupRepairWorkspace(workspace);
  }
}

/** Call after the editor has stopped. Only copied bytes enter the private diff repository. */
export function inspectWorkspaceChanges({ workspace, policy }) {
  const state = stateFor(workspace);
  check(!state.removed, 'NOT_OWNED');
  try {
    return withScratch(state.root, scratch => inspect(state, policy, scratch));
  } catch (error) {
    const known = ['INVALID_INDEX', 'SUBMODULE', 'INSPECTION_LIMIT', 'PATCH_LIMIT', 'DIRECTORY_MODE_CHANGE'];
    const code = known.includes(error.code) ? error.code : 'INSPECTION_FAILED';
    return { approved: false, reasons: [code], changedFiles: 0, addedLines: 0,
      deletedLines: 0, totalChangedLines: 0, changes: [], patch: null };
  }
}
