import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function digest(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function evidenceFile(storageDir, runId) {
  return join(storageDir, runId, 'events.jsonl');
}

export function appendEvidence(storageDir, runId, event) {
  const row = { timestamp: new Date().toISOString(), runId, pid: process.pid, ...event };
  appendFileSync(evidenceFile(storageDir, runId), `${JSON.stringify(row)}\n`, { mode: 0o600, flush: true });
}

export function readEvidence(storageDir, runId) {
  return readFileSync(evidenceFile(storageDir, runId), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
}
