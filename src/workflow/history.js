import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { createRepairPlan } from './planner.js';

const directory = '.finding-history';
const filename = 'history.sqlite';
const metadata = 'CREATE TABLE metadata (version INTEGER PRIMARY KEY CHECK(version = 1), entries INTEGER NOT NULL) STRICT';
const schema = `CREATE TABLE findings (
  repository TEXT, projectKey TEXT, branch TEXT, baselineCommit TEXT, issueKey TEXT,
  repairRunId TEXT NOT NULL UNIQUE, attemptId TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
  verificationRunId TEXT, publicationRunId TEXT, pullNumber INTEGER, pullUrl TEXT, checksum TEXT NOT NULL,
  PRIMARY KEY(repository, projectKey, branch, baselineCommit, issueKey)
) STRICT`;
const transitions = {
  reserved: ['running', 'failed', 'reconciliation_required'],
  running: ['candidate', 'rejected', 'failed', 'reconciliation_required'],
  candidate: ['verified', 'rejected', 'reconciliation_required'],
  verified: ['published', 'reconciliation_required'],
  reconciliation_required: [], published: [], failed: [], rejected: []
};
const digest = value => createHash('sha256').update(value).digest('hex');
const scope = ({ repository, projectKey, branch, baselineCommit }) => [repository, projectKey, branch, baselineCommit];
const matches = (row, target) => scope(row).every((value, i) => value === scope(target)[i]);
function check(ok) {
  if (!ok) throw new Error('Invalid or conflicting finding history');
}

function validate(row) {
  check(scope(row).every(value => typeof value === 'string' && value.trim() && !/\p{Cc}/u.test(value))
    && /^[a-f0-9]{40}$/.test(row.baselineCommit) && /^[\w-]{1,200}$/.test(row.issueKey)
    && [row.repairRunId, row.attemptId].every(id => typeof id === 'string' && /^[a-zA-Z0-9][\w-]{0,95}$/.test(id))
    && Object.hasOwn(transitions, row.status) && new Date(row.createdAt).toISOString() === row.createdAt
    && new Date(row.updatedAt).toISOString() === row.updatedAt && row.createdAt <= row.updatedAt);
  const id = digest(row.repairRunId);
  if (row.verificationRunId !== null) check(row.verificationRunId === `verify-${id}`);
  if (row.publicationRunId !== null) check(row.publicationRunId === `publish-${id}` && row.verificationRunId);
  if (['verified', 'published'].includes(row.status)) check(row.verificationRunId);
  if (row.status === 'published') check(row.publicationRunId && Number.isSafeInteger(row.pullNumber)
    && row.pullNumber > 0 && row.pullUrl === `https://github.com/${row.repository}/pull/${row.pullNumber}`);
  else check(row.pullNumber === null && row.pullUrl === null);
}

// Publish only a fully initialized database. Never recreate a missing table in an existing file.
function initialize(path) {
  const temp = `${path}.${randomUUID()}`;
  fs.mkdirSync(temp, { mode: 0o700 });
  try {
    const file = join(temp, filename);
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    const db = new DatabaseSync(file);
    try { db.exec(`${schema}; ${metadata}; INSERT INTO metadata VALUES (1, 0)`); } finally { db.close(); }
    try { fs.renameSync(temp, path); } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

function save(db, row, update = false) {
  validate(row);
  const values = Object.values(row);
  const checksum = digest(JSON.stringify(values));
  if (update) {
    const result = db.prepare(`UPDATE findings SET status=?, updatedAt=?, verificationRunId=?, publicationRunId=?,
      pullNumber=?, pullUrl=?, checksum=? WHERE repairRunId=? AND attemptId=?`).run(row.status, row.updatedAt,
      row.verificationRunId, row.publicationRunId, row.pullNumber, row.pullUrl, checksum, row.repairRunId, row.attemptId);
    check(result.changes === 1);
  } else {
    db.prepare(`INSERT INTO findings VALUES (${values.map(() => '?').join(',')},?)`).run(...values, checksum);
    db.exec('UPDATE metadata SET entries = entries + 1');
  }
  return row;
}

function reservation(target, issueKey, { repairRunId, attemptId }) {
  const [repository, projectKey, branch, baselineCommit] = scope(target);
  const now = new Date().toISOString();
  return { repository, projectKey, branch, baselineCommit, issueKey, repairRunId, attemptId,
    status: 'reserved', createdAt: now, updatedAt: now, verificationRunId: null, publicationRunId: null,
    pullNumber: null, pullUrl: null };
}

export function existingHistory(storageDir = 'runs') {
  if (fs.lstatSync(join(storageDir, directory), { throwIfNoEntry: false })) return new FindingHistory(storageDir);
}

export async function planningHistory({ storageDir = 'runs', history }) {
  const store = existingHistory(storageDir)
    ?? (history === true ? new FindingHistory(storageDir) : undefined);

  await store?.importPublished();
  return store;
}

export class FindingHistory {
  constructor(storageDir = 'runs') {
    fs.mkdirSync(storageDir, { recursive: true });
    const dir = join(storageDir, directory);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) initialize(dir);
    check(fs.lstatSync(dir).isDirectory());
    this.path = join(dir, filename);
  }

  #transaction(action) {
    const stat = fs.lstatSync(this.path);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && !(stat.mode & 0o077));
    const db = new DatabaseSync(this.path);
    try {
      db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
      check(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok'
        && db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name').all()
          .map(r => r.sql).join() === [schema, metadata].join());
      const rows = db.prepare('SELECT * FROM findings').all().map(({ checksum, ...row }) => {
        check(checksum === digest(JSON.stringify(Object.values(row))));
        validate(row);
        return row;
      });
      check(db.prepare('SELECT entries FROM metadata WHERE version = 1').get()?.entries === rows.length);
      const result = action(db, rows);
      db.exec('COMMIT');
      return result;
    } finally { db.close(); }
  }

  get(repairRunId) {
    return this.#transaction((db, rows) => rows.find(row => row.repairRunId === repairRunId));
  }

  // Selection and insertion share one writer transaction. Only internal revalidation passes an owner.
  plan(target, discovery, lines, { reserve, owner, expected } = {}) {
    return this.#transaction((db, rows) => {
      const scoped = rows.filter(row => matches(row, target));
      const own = owner && scoped.find(row => row.repairRunId === owner.repairRunId && row.attemptId === owner.attemptId);
      if (owner) check(!reserve && own && ['reserved', 'candidate'].includes(own.status));
      if (reserve) check(!rows.some(row => row.repairRunId === reserve.repairRunId || row.attemptId === reserve.attemptId));
      const excluded = new Set(scoped.filter(row => row !== own).map(row => row.issueKey));
      const plan = createRepairPlan(target, discovery, lines, excluded);
      // A parent may narrow authorization, never override discovery or reserve a fallback.
      if (expected) check(reserve && plan.selectedFinding && isDeepStrictEqual(plan.selectedFinding, expected.selectedFinding)
        && isDeepStrictEqual(plan.analysis, expected.analysis));
      if (owner) check(plan.selectedFinding?.issueKey === own.issueKey);
      if (reserve && plan.selectedFinding) save(db, reservation(target, plan.selectedFinding.issueKey, reserve));
      return plan;
    });
  }

  // A history row is an index, not proof of publication. The monitor also revalidates the files.
  published() {
    return this.#transaction((db, rows) => rows.filter(row => row.status === 'published')
      .sort((a, b) => b.pullNumber - a.pullNumber));
  }

  async importPublished() {
    const { publicationSnapshot } = await import('./publishing.js');
    const storageDir = dirname(dirname(this.path));
    return this.#transaction((db, rows) => {
      let imported = 0;
      const names = fs.readdirSync(storageDir)
        .sort((a, b) => a < b ? -1 : Number(a > b));

      for (const name of names) {
        if (!/^publish-[a-f0-9]{64}$/.test(name)) continue;
        const { outcome, record } = publicationSnapshot(storageDir, name);
        const { verificationRunId, publicationRunId, pullNumber, pullUrl } = record;
        const row = reservation(outcome, outcome.selectedFinding.issueKey, record);
        const previous = rows.find(item => matches(item, row) && item.issueKey === row.issueKey);
        if (previous) {
          check(previous.repairRunId === record.repairRunId && previous.attemptId === record.attemptId);
          // Only validated, completed publication evidence can resolve a lost write response.
          if (previous.status === 'reconciliation_required' && previous.publicationRunId === publicationRunId) {
            save(db, { ...previous, status: 'published', updatedAt: new Date().toISOString(), pullNumber, pullUrl }, true);
          } else check(previous.status === 'published' && previous.pullNumber === pullNumber && previous.pullUrl === pullUrl);
          continue;
        }
        rows.push(save(db, { ...row, status: 'published', verificationRunId, publicationRunId, pullNumber, pullUrl }));
        imported++;
      }
      return imported;
    });
  }

  transition({ repairRunId, attemptId }, status, { verificationRunId, publicationRunId, pullNumber, pullUrl } = {}) {
    return this.#transaction((db, rows) => {
      const row = rows.find(item => item.repairRunId === repairRunId);
      check(row && row.attemptId === attemptId && transitions[row.status].includes(status));
      return save(db, { ...row, status, updatedAt: new Date().toISOString(),
        verificationRunId: verificationRunId ?? row.verificationRunId, publicationRunId: publicationRunId ?? null,
        pullNumber: pullNumber ?? null, pullUrl: pullUrl ?? null }, true);
    });
  }
}