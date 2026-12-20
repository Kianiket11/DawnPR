import { once } from 'node:events';
import { FindingHistory } from '../src/workflow/history.js';

const [dir, id] = process.argv.slice(2);
const request = once(process, 'message');
process.send('ready');
const [{ target, findings, lines }] = await request;
const history = new FindingHistory(dir);
const reserve = { repairRunId: id, attemptId: `attempt-${id}` };
process.send(history.plan(target, { findings }, new Map(lines), { reserve }).status);
process.disconnect();
