import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.js';
import { validateRepairChanges } from '../src/workspace/policy.js';
import { createRepairWorkspace, inspectWorkspaceChanges, cleanupRepairWorkspace } from '../src/workspace/repository.js';

const a = 'src/a.js';
const b = 'src/space name.js';
const { maxChangedFiles, maxChangedLines } = loadConfig({});
const policy = { allowedPaths: [a, b], maxChangedFiles, maxChangedLines };
const original = 'export default 1;\n';
const repair = 'export default 2;\n';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=DawnPR Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file'
    } }).trim();
}

function write(root, path, data = repair) {
  const file = join(root, path);
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

function source(t) {
  const sourcePath = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'dawnpr-source-'));
  t.after(() => fs.rmSync(sourcePath, { recursive: true, force: true }));
  git(sourcePath, 'init', '-q', '--template=');
  for (const file of [a, b, 'src/other.js', 'test/a.test.js', 'package.json', '.github/workflows/ci.yml']) {
    write(sourcePath, file, original);
  }
  write(sourcePath, '.gitignore', 'ignored/\n');
  git(sourcePath, 'add', '.');
  git(sourcePath, 'commit', '-qm', 'base');
  const baselineCommit = git(sourcePath, 'rev-parse', 'HEAD');
  write(sourcePath, a, 'newer\n');
  git(sourcePath, 'commit', '-qam', 'later');
  return { sourcePath, baselineCommit };
}

function fixture(t) {
  const options = source(t);
  const workspace = createRepairWorkspace(options);
  t.after(() => cleanupRepairWorkspace(workspace));
  const root = workspace.workspacePath;
  const inspect = overrides => inspectWorkspaceChanges({ workspace, policy: { ...policy, ...overrides } });
  return { ...options, workspace, root, inspect };
}

function rejected(result, reason) {
  assert.equal(result.approved, false);
  assert.ok(result.reasons.includes(reason), `${reason} missing from ${result.reasons}`);
  assert.equal(result.patch, null);
}

test('independent clean detached clone pins an older commit and never changes source', t => {
  const { sourcePath, baselineCommit, workspace, root, inspect } = fixture(t);
  assert.equal(git(root, 'rev-parse', 'HEAD'), baselineCommit);
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  assert.equal(git(root, 'remote'), '');
  assert.equal(git(root, 'config', '--local', 'core.hooksPath'), '/dev/null');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.ok(Date.parse(workspace.createdAt));
  assert.ok(fs.existsSync(join(dirname(root), 'owner.json')));
  assert.ok(!fs.existsSync(join(root, '.git/objects/info/alternates')));
  rejected(inspect(), 'EMPTY_REPAIR');
  write(root, a);
  const result = inspect();
  assert.deepEqual(result.reasons, []);
  assert.equal(result.approved, true);
  assert.equal(result.changedFiles, 1);
  assert.equal(result.addedLines, 1);
  assert.equal(result.deletedLines, 1);
  assert.equal(result.totalChangedLines, 2);
  assert.match(result.patch, /--- a\/src\/a.js\n\+\+\+ b\/src\/a.js/);
  assert.match(result.patch, /-export default 1;\n\+export default 2;/);
  cleanupRepairWorkspace(workspace);
  assert.equal(fs.existsSync(root), false);
  assert.equal(fs.readFileSync(join(sourcePath, a), 'utf8'), 'newer\n');
  assert.equal(git(sourcePath, 'status', '--porcelain'), '');
});

test('directory permission changes reject an authorized edit, including at the checkout root', t => {
  const { workspace, root, inspect, sourcePath } = fixture(t);
  write(root, a);
  for (const directory of [join(root, 'test'), join(root, '.github/workflows'), root]) {
    const mode = fs.statSync(directory).mode & 0o7777;
    fs.chmodSync(directory, mode === 0o777 ? 0o700 : 0o777);
    rejected(inspect(), 'DIRECTORY_MODE_CHANGE');
    fs.chmodSync(directory, mode);
    assert.equal(inspect().approved, true);
  }
  fs.chmodSync(join(root, 'test'), fs.statSync(join(root, 'test')).mode ^ 0o002);
  rejected(inspect(), 'DIRECTORY_MODE_CHANGE');
  cleanupRepairWorkspace(workspace);
  assert.equal(fs.existsSync(root), false);
  assert.equal(git(sourcePath, 'status', '--porcelain'), '');
});

test('patch applies to a separate baseline checkout with executable and ordinary modes intact', t => {
  const { sourcePath } = source(t);
  fs.chmodSync(join(sourcePath, a), 0o755);
  git(sourcePath, 'add', '--chmod=+x', a);
  git(sourcePath, 'commit', '-qm', 'executable source');
  const options = { sourcePath, baselineCommit: git(sourcePath, 'rev-parse', 'HEAD') };
  const workspace = createRepairWorkspace(options);
  t.after(() => cleanupRepairWorkspace(workspace));
  const baseline = createRepairWorkspace(options);
  t.after(() => cleanupRepairWorkspace(baseline));
  for (const path of [a, b]) write(workspace.workspacePath, path);
  const result = inspectWorkspaceChanges({ workspace, policy });
  assert.equal(result.approved, true);
  assert.match(result.patch, /^index \w+\.\.\w+ 100755$/m);
  assert.match(result.patch, /^index \w+\.\.\w+ 100644$/m);
  const patch = join(dirname(baseline.workspacePath), 'approved.patch');
  fs.writeFileSync(patch, result.patch);
  git(baseline.workspacePath, 'apply', '--check', '--index', patch);
  git(baseline.workspacePath, 'apply', '--index', patch);
  for (const [path, mode] of [[a, '100755'], [b, '100644']]) {
    const applied = join(baseline.workspacePath, path);
    assert.equal(fs.readFileSync(applied, 'utf8'), repair);
    assert.equal(fs.statSync(applied).mode & 0o111, fs.statSync(join(workspace.workspacePath, path)).mode & 0o111);
    assert.equal(git(baseline.workspacePath, 'ls-files', '--stage', path).split(' ')[0], mode);
  }
  fs.chmodSync(join(workspace.workspacePath, a), 0o644);
  rejected(inspectWorkspaceChanges({ workspace, policy }), 'MODE_CHANGE');
});

test('staged and unstaged repairs share limits; a divergent staged version fails closed', t => {
  const { root, inspect } = fixture(t);
  write(root, a);
  git(root, 'add', a);
  write(root, b);
  const result = inspect();
  assert.deepEqual(result.reasons, []);
  assert.equal(result.changedFiles, 2);
  assert.equal(result.totalChangedLines, 4);
  assert.match(result.patch, /space name.js/);
  rejected(inspect({ maxChangedFiles: 1 }), 'FILE_LIMIT');
  rejected(inspect({ maxChangedLines: 3 }), 'LINE_LIMIT');
  write(root, a, original);
  rejected(inspect(), 'STAGED_MISMATCH');
});

test('checksum-only corruption of a valid staged index is rejected without changing its entries', t => {
  const { root, inspect } = fixture(t);
  write(root, a);
  git(root, 'add', a);
  const index = join(root, '.git/index');
  const valid = fs.readFileSync(index);
  assert.equal(inspect().approved, true);
  for (const offset of [valid.length - 20, valid.length - 1]) {
    const corrupt = Buffer.from(valid);
    corrupt[offset] ^= 1;
    fs.writeFileSync(index, corrupt);
    rejected(inspect(), 'INVALID_INDEX');
  }
  fs.writeFileSync(index, valid);
  assert.equal(inspect().approved, true);
});

test('raw Git blob IDs match staged bytes including empty, UTF-8 and long input, but not a third version', t => {
  const { root, inspect } = fixture(t);
  for (const data of ['', 'export default "雪";', `// ${'x'.repeat(128 * 1024)}\n`]) {
    write(root, a, data);
    git(root, 'add', a);
    const oid = git(root, 'hash-object', '--no-filters', '--', a);
    assert.equal(git(root, 'rev-parse', `:${a}`), oid);
    const result = inspect();
    assert.deepEqual(result.reasons, []);
    assert.equal(result.approved, true);
    assert.ok(result.patch.includes(`..${oid.slice(0, 7)}`));
    write(root, a, `${data}\n`);
    rejected(inspect(), 'STAGED_MISMATCH');
  }
});

test('changes and patch sections use deterministic UTF-16 order, not locale or Git byte order', t => {
  const { sourcePath } = source(t);
  const paths = ['src/Z.js', a, 'src/🚀.js', 'src/\ue000.js'];
  for (const path of [...paths].reverse()) write(sourcePath, path, 'export default null;\n');
  git(sourcePath, 'add', 'src');
  git(sourcePath, 'commit', '-qm', 'mixed path order');
  const workspace = createRepairWorkspace({ sourcePath, baselineCommit: git(sourcePath, 'rev-parse', 'HEAD') });
  t.after(() => cleanupRepairWorkspace(workspace));
  for (const path of [...paths].reverse()) write(workspace.workspacePath, path, `export default ${paths.indexOf(path)};\n`);
  const inspect = () => inspectWorkspaceChanges({ workspace, policy: {
    ...policy, allowedPaths: paths, maxChangedFiles: paths.length
  } });
  const result = inspect();
  assert.equal(result.approved, true);
  assert.deepEqual(result.changes.map(change => change.path), paths);
  assert.deepEqual(result.patch.match(/^\+export default \d+;/gm), paths.map((_, i) => `+export default ${i};`));
  assert.deepEqual(inspect(), result);
});

test('unauthorized source, regression tests, manifests and CI are rejected even alongside a valid fix', t => {
  const { root, inspect } = fixture(t);
  write(root, a);
  for (const path of ['src/other.js', 'test/a.test.js', 'package.json', '.github/workflows/ci.yml']) {
    write(root, path);
    rejected(inspect(), 'UNAUTHORIZED_FILE');
    write(root, path, original);
  }
});

test('untracked, ignored, unusual and staged-only additions cannot hide', t => {
  const { root, inspect } = fixture(t);
  write(root, a);
  for (const path of ['src/new.js', 'ignored/cache.js', 'src/tab\tand\nnewline.js']) {
    write(root, path);
    const result = inspect();
    rejected(result, 'NOT_MODIFICATION');
    assert.ok(result.changes.some(change => change.path === path));
    fs.unlinkSync(join(root, path));
  }
  write(root, 'src/new.js');
  git(root, 'add', 'src/new.js');
  fs.unlinkSync(join(root, 'src/new.js'));
  rejected(inspect(), 'NOT_MODIFICATION');
});

test('deletion, rename, mode changes, symlink and binary replacements fail closed', t => {
  const { root, inspect, sourcePath } = fixture(t);
  const path = join(root, a);
  fs.renameSync(path, `${path}.bak`);
  rejected(inspect(), 'NOT_MODIFICATION');
  fs.unlinkSync(`${path}.bak`);
  rejected(inspect(), 'NOT_MODIFICATION');
  fs.symlinkSync(join(sourcePath, a), path);
  rejected(inspect(), 'SYMLINK');
  fs.unlinkSync(path);
  write(root, a, Buffer.from([0, 1, 2]));
  rejected(inspect(), 'BINARY');
  write(root, a);
  fs.chmodSync(path, 0o755);
  rejected(inspect(), 'MODE_CHANGE');
  assert.equal(fs.readFileSync(join(sourcePath, a), 'utf8'), 'newer\n');
});

test('a new commit and moving HEAD back leave detectable metadata changes', t => {
  const { root, inspect, baselineCommit } = fixture(t);
  write(root, a);
  git(root, 'commit', '-qam', 'unexpected');
  rejected(inspect(), 'HEAD_MOVED');
  git(root, 'reset', '--soft', baselineCommit);
  rejected(inspect(), 'GIT_METADATA');
});

test('never runs checkout config, hooks or filters and rejects corrupt indexes', t => {
  const { root, inspect } = fixture(t);
  write(root, a);
  const config = fs.readFileSync(join(root, '.git/config'));
  git(root, 'remote', 'add', 'other', '/not/a/remote');
  rejected(inspect(), 'GIT_METADATA');
  write(root, '.git/config', config);
  write(root, '.git/hooks/post-index-change', '#!/bin/sh\ntouch hook-ran\n');
  fs.chmodSync(join(root, '.git/hooks/post-index-change'), 0o755);
  rejected(inspect(), 'GIT_METADATA');
  fs.appendFileSync(join(root, '.git/config'), '\n[core]\n fsmonitor = touch ran\n[filter "bad"]\n clean = touch filtered\n');
  write(root, '.gitattributes', '*.js filter=bad\n');
  rejected(inspect(), 'GIT_METADATA');
  for (const file of ['ran', 'filtered', 'hook-ran']) assert.equal(fs.existsSync(join(root, file)), false);
  write(root, '.git/index', 'broken');
  rejected(inspect(), 'INVALID_INDEX');
});

test('refuses excess inspection bytes, oversized patches and nested repositories', t => {
  const { root, inspect } = fixture(t);
  write(root, a, 'x'.repeat(1100000));
  rejected(inspect(), 'PATCH_LIMIT');
  write(root, a, Buffer.alloc(4194305));
  rejected(inspect(), 'INSPECTION_LIMIT');
  write(root, a);
  fs.mkdirSync(join(root, 'nested/.git'), { recursive: true });
  rejected(inspect(), 'SUBMODULE');
});

test('workspace policy excludes tracked test paths even when explicitly allowlisted', () => {
  const blocked = ['src/__specs__/a.js', 'src/test-helpers.js', 'src/app.test.unit.js',
    'src/Test/a.js', 'src/tests/a.js', 'src/SPEC/a.js', 'src/app.__Specs__.js', 'src/lib-TESTS-utils.js'];
  const allowed = ['src/contest.js', 'src/latest.js', 'src/inspector.js', 'src/app.js'];
  function decision(path) {
    return validateRepairChanges([{ path, kind: 'modified', added: 1, deleted: 1 }], { ...policy, allowedPaths: [path] });
  }
  assert.deepEqual(blocked.filter(path => !decision(path).reasons.includes('UNAUTHORIZED_FILE')), []);
  assert.deepEqual(allowed.filter(path => decision(path).approved), allowed);
});

test('policy disallows traversal, hidden paths, non-source files, non-modifications and invalid counts', () => {
  const change = { path: a, kind: 'modified', added: 1, deleted: 1 };
  const reasons = (fields, overrides) => validateRepairChanges([{ ...change, ...fields }], { ...policy, ...overrides }).reasons;
  for (const path of ['/src/a.js', '../src/a.js', 'src/../a.js', 'src\\a.js', 'src//a.js', 'src/.git/a.js']) {
    assert.ok(reasons({ path }, { allowedPaths: [path] }).includes('UNSAFE_PATH'));
  }
  for (const path of ['src/.secret.js', 'src/test/a.js', 'src/a.spec.js', 'src/a.test.js', 'src/docs/a.js',
    'README.md', 'src/manifest.js', 'package-lock.json', 'src/a.json', '.github/a.js']) {
    assert.ok(reasons({ path }, { allowedPaths: [path] }).includes('UNAUTHORIZED_FILE'));
  }
  for (const kind of ['renamed', 'copied', 'added', 'deleted']) assert.ok(reasons({ kind }).includes('NOT_MODIFICATION'));
  assert.ok(reasons({ submodule: true }).includes('SUBMODULE'));
  assert.ok(reasons({ added: -1 }).includes('INVALID_CHANGE'));
  assert.ok(reasons({}, { maxChangedFiles: 0 }).includes('INVALID_POLICY'));
  assert.ok(validateRepairChanges([change, change], policy).reasons.includes('INVALID_CHANGE'));
});

test('rejects non-repositories, abbreviated, missing and non-commit baselines without exposing diagnostics', t => {
  const options = source(t);
  const { sourcePath } = options;
  for (const baselineCommit of ['abc', '0'.repeat(40), git(sourcePath, 'rev-parse', 'HEAD:src/a.js')]) {
    assert.throws(() => createRepairWorkspace({ sourcePath, baselineCommit }), /INVALID_BASELINE|CREATION_FAILED/);
  }
  assert.throws(() => createRepairWorkspace({ ...options, sourcePath: join(sourcePath, 'src') }), /CREATION_FAILED/);
  assert.throws(() => createRepairWorkspace({ ...options, sourcePath: join(sourcePath, 'private-secret') }),
    { message: 'Repair workspace: CREATION_FAILED' });
  assert.equal(git(sourcePath, 'status', '--porcelain'), '');
});

test('tracked links, gitlinks and unsafe paths are rejected before checkout; partial clones are removed', t => {
  const { sourcePath, baselineCommit } = source(t);
  const temp = fs.mkdtempSync(join(tmpdir(), 'dawnpr-failure-'));
  const previous = process.env.TMPDIR;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  process.env.TMPDIR = temp;
  for (const kind of ['link', 'gitlink', 'unsafe']) {
    if (kind === 'link') {
      fs.symlinkSync(a, join(sourcePath, 'link'));
      git(sourcePath, 'add', 'link');
    } else if (kind === 'gitlink') {
      git(sourcePath, 'update-index', '--add', '--cacheinfo', `160000,${baselineCommit},module`);
    } else {
      write(sourcePath, 'src/unsafe\nname.js');
      git(sourcePath, 'add', '.');
    }
    git(sourcePath, 'commit', '-qm', kind);
    const sha = git(sourcePath, 'rev-parse', 'HEAD');
    const status = git(sourcePath, 'status', '--porcelain');
    assert.throws(() => createRepairWorkspace({ sourcePath, baselineCommit: sha }), /CREATION_FAILED/);
    assert.deepEqual(fs.readdirSync(temp), []);
    assert.equal(git(sourcePath, 'rev-parse', 'HEAD'), sha);
    assert.equal(git(sourcePath, 'status', '--porcelain'), status);
    git(sourcePath, 'reset', '--hard', 'HEAD~1');
  }
});

test('only registered, unreplaced roots can be inspected or removed; repeated cleanup is safe', t => {
  const { root, sourcePath, workspace, inspect } = fixture(t);
  for (const forged of [{ ...workspace, workspaceId: 'other' }, { ...workspace, workspacePath: sourcePath }]) {
    assert.throws(() => cleanupRepairWorkspace(forged), /NOT_OWNED/);
  }
  fs.renameSync(root, `${root}-saved`);
  try {
    fs.symlinkSync(sourcePath, root);
    assert.throws(() => cleanupRepairWorkspace(workspace), /NOT_OWNED/);
    assert.throws(inspect, /NOT_OWNED/);
    fs.unlinkSync(root);
    fs.mkdirSync(root);
    assert.throws(() => cleanupRepairWorkspace(workspace), /NOT_OWNED/);
    fs.rmdirSync(root);
  } finally {
    fs.renameSync(`${root}-saved`, root);
  }
  assert.ok(fs.existsSync(join(sourcePath, a)));
  cleanupRepairWorkspace({ ...workspace });
  cleanupRepairWorkspace(workspace);
  assert.throws(inspect, /NOT_OWNED/);
});

test('ambient Git overrides cannot redirect clone, index, or diff; ownership records are checked', t => {
  const options = source(t);
  const overrides = { GIT_DIR: '/missing', GIT_WORK_TREE: options.sourcePath, GIT_INDEX_FILE: '/missing',
    GIT_EXTERNAL_DIFF: 'nonexistent-helper', GIT_CONFIG_COUNT: '99' };
  for (const [key, value] of Object.entries(overrides)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const workspace = createRepairWorkspace(options);
  t.after(() => cleanupRepairWorkspace(workspace));
  write(workspace.workspacePath, a);
  assert.equal(inspectWorkspaceChanges({ workspace, policy }).approved, true);
  const owner = join(dirname(workspace.workspacePath), 'owner.json');
  const saved = fs.readFileSync(owner);
  try {
    fs.writeFileSync(owner, '{}');
    assert.throws(() => cleanupRepairWorkspace(workspace), /NOT_OWNED/);
  } finally {
    fs.writeFileSync(owner, saved);
  }
});
