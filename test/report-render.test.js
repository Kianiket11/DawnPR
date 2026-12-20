import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { badge, esc, formatClock, formatDateTime, formatDay, formatDuration, formatInt, formatUsdMicros, percent, plural, safeToken, shortSha } from '../src/report/format.js';
import { fillTemplate, placeholders, renderReport } from '../src/report/render.js';
import { main } from '../scripts/report.js';
import { ruleDescription } from '../src/workflow/planner.js';
import { cycleFor, emptyReport, failureReport, historicalReport, incompleteReport, multiReport, publication, reconciliationReport, successReport } from '../test-support/report-fixtures.js';

const templatePath = fileURLToPath(new URL('../templates/morning-report.html', import.meta.url));
const template = fs.readFileSync(templatePath, 'utf8');
const render = (report, options) => renderReport(report, template, { ruleDescription: rule => (rule === 'javascript:S3923' ? 'Identical branches in a conditional' : undefined), ...options });
const BANNED = /undefined|NaN|\[object Object\]|Invalid Date|\{\{\{|\}\}\}/;
const text = html => html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<script>[\s\S]*?<\/script>/, '');

test('formatters keep unknown distinct from zero and convert USD micros exactly', () => {
  assert.equal(formatUsdMicros(0), '$0.00');
  assert.equal(formatUsdMicros(85300), '$0.0853');
  assert.equal(formatUsdMicros(1), '$0.000001');
  assert.equal(formatUsdMicros(1000000), '$1.00');
  assert.equal(formatUsdMicros(1234567), '$1.234567');
  assert.equal(formatUsdMicros(1500000000), '$1,500.00');
  for (const bad of [null, undefined, -1, 1.5, '5', NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatUsdMicros(bad), 'Unavailable');
    assert.equal(formatInt(bad), 'Unavailable');
    assert.equal(formatDuration(bad), 'Unavailable');
  }
  assert.equal(formatInt(0), '0');
  assert.equal(formatInt(1234567), '1,234,567');
  assert.equal(formatDuration(0), '0 ms');
  assert.equal(formatDuration(18240), '18.24 s');
  assert.equal(formatDuration(330000), '5 min 30 s');
  assert.equal(formatDuration(3900000), '1 h 05 min');
  assert.equal(formatDateTime('2031-03-04T01:02:03.000Z'), '2031-03-04 06:32:03 IST');
  assert.equal(formatDay('2031-03-04T01:02:03.000Z'), '4 Mar 2031');
  assert.equal(formatClock('2031-03-04T01:02:03.000Z'), '06:32:03');
  assert.equal(formatDay('2031-12-31T18:30:00.000Z'), '1 Jan 2032');
  assert.equal(formatDateTime('2031-12-31T18:30:00.000Z'), '2032-01-01 00:00:00 IST');
  for (const bad of ['nope', null, 5, undefined]) {
    assert.equal(formatDateTime(bad), 'Unavailable');
    assert.equal(formatDay(bad), 'Unavailable');
    assert.equal(formatClock(bad), 'Unavailable');
  }
  assert.equal(plural(1, 'PR'), 'PR');
  assert.equal(plural(0, 'PR'), 'PRs');
  assert.equal(plural(2, 'entry', 'entries'), 'entries');
  assert.equal(shortSha('a'.repeat(40)), 'aaaaaaa');
  assert.equal(shortSha('A'.repeat(40)), null);
  assert.equal(safeToken('ok-1.2:3_x'), 'ok-1.2:3_x');
  assert.equal(safeToken('has space'), null);
  assert.equal(safeToken('<x>'), null);
});

test('budget percentages are exact, overshoot is reported and bars never overflow', () => {
  assert.deepEqual(percent(50, 200), { label: '25%', width: 25, over: false });
  assert.deepEqual(percent(150, 100), { label: '150%', width: 100, over: true });
  assert.deepEqual(percent(1, 3), { label: '33.3%', width: 33.3, over: false });
  assert.deepEqual(percent(0, 0), { label: '0%', width: 0, over: false });
  assert.equal(percent(5, 0).over, true);
  assert.equal(percent(null, 5), null);
  assert.equal(percent(5, null), null);
  assert.equal(percent(-1, 5), null);
  const html = render(successReport({ budgets: { ...successReport().budgets, maxTokens: 100000 },
    usage: { tokens: 150000, estimatedUsdMicros: 47250, subscriptionCoveredUsdMicros: null } }));
  assert.match(html, /150%/);
  assert.match(html, /class="bar over"><span style="width:100%">/);
  for (const [, width] of html.matchAll(/style="width:([\d.]+)%"/g)) assert.ok(Number(width) <= 100);
});

test('escaping covers markup, quotes, braces, backticks and control characters', () => {
  assert.equal(esc('<a href="x" onclick=\'y\'>&{{{lead}}}`'), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&#123;&#123;&#123;lead&#125;&#125;&#125;&#96;');
  assert.equal(esc('a\u0000b\u202ec'), 'abc');
  assert.equal(esc(null), '');
  assert.match(badge('unknown-status'), /b-neutral/);
  assert.doesNotMatch(badge('unknown-status'), /b-ok/);
  assert.match(badge('passed'), /b-ok/);
  assert.match(badge('failed'), /b-bad/);
  assert.match(badge('pending'), /b-warn/);
  for (const key of ['passed', 'failed', 'pending', 'cancelled', 'stale', 'unavailable', 'rate_limited', 'unverified']) {
    assert.match(badge(key), /<i aria-hidden="true">[^<]+<\/i> [A-Z]/, key);
  }
});

test('successful report renders real data in the preserved design with no leftovers or pilot data', () => {
  const html = render(successReport());
  assert.doesNotMatch(text(html), BANNED);
  assert.match(html, /DawnPR opened 1 pull request this session\./);
  assert.match(html, /1 new PR/);
  assert.match(html, /Action items <b>1<\/b>/);
  assert.match(html, /2031-03-04 06:30:00 IST/);
  assert.match(html, /datetime="2031-03-04T01:00:00.000Z"/);
  assert.doesNotMatch(html, /Needs you|waiting for you|awaits human review/);
  assert.match(html, /example-org\/demo-repo/);
  assert.match(html, />\$0\.04725</);
  assert.match(html, />9 \/ 9</);
  assert.match(html, /<title>DawnPR · Morning Brief · 4 Mar 2031<\/title>/);
  assert.doesNotMatch(html, /\$0\.0853|S3923 goes first|PR #1\b|97\.97|35ae24c|f45cb6cf|13:13|Live pilot|Seeded findings|DawnPR-Sandbox/);
  for (const marker of ['class="hero"', 'class="page"', 'class="poster"', 'class="box ledger"', 'jokebox', 'class="mini-wrap"', 'class="kanji"',
    '<svg class="sea"', "Cap'n Bolt", 'Print / Save PDF', 'Awaiting the Captain’s orders', 'The overnight voyage', 'The Captain’s ledger',
    'Previous bounties — still under watch', 'Bounties still at large', 'Ship’s log', 'Captain’s confession', 'WANTED', 'Another one']) {
    assert.ok(html.includes(marker), marker);
  }
  assert.doesNotMatch(html, /DEMO DATA/);
  assert.match(render(successReport(), { demo: true }), /DEMO DATA — NOT LIVE EXECUTION EVIDENCE/);
});

test('output is deterministic and the template has no unfilled placeholder after rendering', () => {
  const report = successReport();
  assert.equal(render(report), render(JSON.parse(JSON.stringify(report))));
  for (const name of placeholders(template)) assert.ok(name.length > 0);
  assert.throws(() => fillTemplate('{{{lead}}} {{{missing}}}', { lead: 'x' }), /unresolved placeholders/);
  assert.equal(fillTemplate('{{{lead}}}', { lead: '{{{lead}}}' }), '{{{lead}}}');
  assert.throws(() => renderReport(null, template));
  assert.throws(() => renderReport({ schemaVersion: 2, session: {} }, template));
  assert.throws(() => renderReport(successReport(), 5));
  assert.throws(() => renderReport(successReport(), '{{{unknown_placeholder}}}'));
});

test('the page is standalone: no remote assets, handlers, eval or report data inside executable script', () => {
  const html = render(successReport());
  assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic|<link\b|@import|url\(\s*['"]?https?:|\ssrc=["']?https?:|<iframe|<img|<form|<object|<embed/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.doesNotMatch(scripts[0][1], /eval\(|new Function|fetch\(|XMLHttpRequest|innerHTML|demo-run-1|example-org/);
  assert.match(html, /@media print/);
  assert.match(html, /prefers-reduced-motion/);
  assert.match(html, /overflow-wrap:anywhere/);
  assert.match(html, /:focus-visible/);
  const hrefs = [...html.matchAll(/href="(https?:[^"]*)"/g)].map(m => m[1]);
  assert.ok(hrefs.length > 0);
  for (const href of hrefs) assert.match(href, /^https:\/\/(github\.com\/example-org\/demo-repo\/|sonarcloud\.io\/dashboard\?id=example-org_demo-repo&amp;pullRequest=\d+$)/);
  for (const [anchor] of html.matchAll(/<a href="https?:[^>]*>/g)) assert.match(anchor, /target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /<a class="skip" href="#brief">/);
});

test('headlines follow actual outcomes and never imply success', () => {
  const two = successReport({ publications: [publication(11), publication(12)] });
  assert.match(render(two), /opened 2 pull requests this session\./);
  assert.match(render(emptyReport()), /No eligible repairs found during this voyage\./);
  assert.match(render(historicalReport()), /DawnPR recorded pull request observations\./);
  assert.match(render(incompleteReport()), /The voyage was interrupted\. Review the execution log\./);
  assert.match(render(reconciliationReport()), /Human intervention required before DawnPR can continue\./);
  const cancelled = successReport({ session: { ...successReport().session, terminationReason: 'cancelled' }, publications: [] });
  assert.match(render(cancelled), /The voyage was interrupted/);
  const verified = successReport({ publications: [], cycles: [cycleFor(1, { status: 'verified', stages: { history: 'ready', planning: 'planned', repair: 'candidate', verification: 'regression_passed', publication: 'skipped' } })] });
  assert.match(render(verified), /Regression passed\. Publication was skipped\./);
  const unpublished = successReport({ publications: [], cycles: [cycleFor(1, { status: 'verified', stages: { history: 'ready', planning: 'planned', repair: 'candidate', verification: 'regression_passed', publication: 'failed' } })] });
  assert.match(render(unpublished), /Regression passed\. No pull request was published\./);
  const tried = successReport({ publications: [], repairs: { attempted: 2, rejected: 1, failed: 1, candidates: 0, verified: 0 } });
  assert.match(render(tried), /attempted repairs, but none were verified/);
  assert.doesNotMatch(render(failureReport()), /While you slept/);
});

test('multiple repair cards, failed repairs and the empty state', () => {
  const many = successReport({ cycles: [cycleFor(1), cycleFor(2), cycleFor(3)], completedCycles: 3, publications: [publication(1), publication(2), publication(3)].map((p, i) => ({ ...p, publicationRunId: cycleFor(i + 1).publicationRunId })) });
  const html = render(many);
  assert.equal(html.match(/<article class="poster">/g).length, 3);
  assert.equal(html.match(/Review changes on GitHub/g).length, 3);
  const failed = render(failureReport());
  assert.equal(failed.match(/<article class="poster">/g).length, 3);
  assert.match(failed, /REJECTED|Rejected/);
  assert.match(failed, /Baseline: 9\/9 passed/);
  assert.match(failed, /Candidate: 7\/9 passed, 2 failed/);
  assert.doesNotMatch(failed, /Review changes on GitHub/);
  const empty = render(emptyReport());
  assert.doesNotMatch(empty, /<article class="poster">/);
  assert.match(empty, /No repairs this voyage/);
  const huge = successReport({ cycles: Array.from({ length: 30 }, (_, i) => cycleFor(i % 9 + 1)), completedCycles: 30 });
  const big = render(huge);
  assert.equal(big.match(/<article class="poster">/g).length, 24);
  assert.match(big, /6 more attempts are in report\.json/);
});

test('failure states never look like success and unknown usage is not zero', () => {
  const html = render(failureReport());
  const panels = html.match(/<div class="page">[\s\S]*?<\/div>\s*<h2/)[0];
  assert.match(panels, /Partially successful|Rejected|Failed/);
  assert.doesNotMatch(panels.split('class="mp d"')[1], /SPLASH|PASS/);
  assert.match(panels, /HALF!|OUCH!/);
  const metered = failureReport();
  metered.budgets.maxTokens = 1000;
  assert.match(render(metered), /Usage unknown of/);
  metered.budgets.overshoot = { tokens: 500 };
  assert.match(render(metered), /Token budget overshoot[\s\S]{0,40}500/);
  assert.match(html, /Usage data is incomplete/);
  assert.doesNotMatch(html, /NOT_A_REAL_CODE/);
  assert.match(render(successReport({ warnings: ['NOT_A_REAL_CODE'] })), /Unrecognized warning code/);
  assert.match(html, /Regression verification did not pass/);
  const stats = html.match(/<div class="stats"[\s\S]*?<\/div>\s*<h2/)[0];
  assert.match(stats, /Unavailable<\/strong><small>Estimated AI cost/);
  const zero = render(emptyReport());
  assert.match(zero, />\$0\.00<\/strong><small>Estimated AI cost/);
  assert.match(zero, /No limit configured/);
  assert.match(zero, /Total tokens<\/dt><dd>0</);
  const budget0 = render(successReport({ budgets: { maxTokens: 0, maxUsdMicros: 0, maxAttempts: 0, lastCycleDecision: 'ATTEMPT_LIMIT', overshoot: {} } }));
  assert.match(budget0, /\(zero budget\)/);
  const stopped = render(successReport({ budgets: { ...successReport().budgets, lastCycleDecision: 'TOKEN_LIMIT' } }));
  assert.match(stopped, /Budget stopped further repairs/);
  assert.doesNotMatch(render(successReport()), /Budget stopped further repairs/);
});

test('historical publications are separate, deduplicated and never counted as new', () => {
  const dup = historicalReport();
  dup.publications.push({ ...dup.publications[0] });
  const html = render(dup);
  assert.match(html, /New PRs <b>0<\/b>/);
  assert.doesNotMatch(html, /While you slept/);
  const previous = html.match(/Previous bounties[\s\S]*?Bounties still at large/)[0];
  assert.equal(previous.match(/<div class="rule">PR #5<\/div>/g).length, 1);
  assert.match(previous, /Closed/);
  assert.doesNotMatch(previous, /Merged/);
  assert.match(previous, /PR #6/);
  assert.match(previous, /Observed 2031-03-04 06:37:00 IST/);
  dup.publications[1].latest = null;
  assert.match(render(dup), /Observed Unavailable/);
  assert.match(previous, /closed does not mean merged/);
  assert.match(render(successReport()), /Nothing under watch/);
  const merged = historicalReport();
  merged.publications[0].latest.pr.state = 'merged';
  assert.match(render(merged), /Merged/);
  assert.match(render(merged), /Main resolution: unverified/);
});

test('GitHub Actions and SonarQube are independent and unverified evidence is never green', () => {
  const mixed = successReport();
  mixed.publications[0].latest.sonar = { status: 'unverified', gateStatus: 'NONE', revision: null, analysisAt: null };
  const html = render(mixed);
  const card = html.match(/<article class="poster">[\s\S]*?<\/article>/)[0];
  assert.match(card, /Actions <span class="badge b-ok">/);
  assert.match(card, /SonarQube <span class="badge b-neutral">/);
  for (const status of ['pending', 'cancelled', 'stale', 'unavailable', 'rate_limited', 'failed']) {
    const report = successReport();
    report.publications[0].latest.github = { status, workflows: null };
    const out = render(report);
    assert.match(out.match(/<article class="poster">[\s\S]*?<\/article>/)[0], new RegExp(`Actions <span class="badge b-(warn|neutral|bad)"`), status);
  }
  const noLatest = successReport();
  noLatest.publications[0].latest = null;
  assert.match(render(noLatest), /Actions <span class="badge b-neutral"><i aria-hidden="true">\?<\/i> Unavailable/);
});

test('reconciliation, recovery and evidence gaps are explained honestly', () => {
  const html = render(reconciliationReport());
  assert.match(html, /HALT!/);
  assert.match(html, /Reconciliation required/);
  assert.match(html, /An outcome could not be confirmed/);
  assert.match(html, /Recovery was recorded: the schedule resumed 1 time/);
  assert.match(html, /Downtime was not measured/);
  assert.match(html, /Evidence gap detected/);
  assert.match(html, /Evidence warning\./);
  assert.match(html, /10 min 00 s of 30 min 00 s was unobserved/);
  assert.doesNotMatch(html, /continuous/);
  const calm = render(successReport());
  assert.match(calm, /No restart was recorded in this session\. Crash recovery was not exercised here\./);
  assert.doesNotMatch(calm, /Evidence warning/);
  assert.match(render(incompleteReport()), /Execution evidence is not complete/);
  assert.match(render(incompleteReport()), /Not finished/);
});

test('timeline groups repetitive events, keeps failures visible and stays short initially', () => {
  const base = successReport();
  const polls = Array.from({ length: 400 }, (_, i) => ({ timestamp: new Date(Date.UTC(2031, 2, 4, 2, 0, i)).toISOString(), elapsedMs: 7200000 + i * 1000, type: 'pr_observed', cycleRunId: 'cycle-a', observation: {} }));
  const timeline = [...base.timeline.slice(0, 3), ...polls, { timestamp: '2031-03-04T05:00:00.000Z', elapsedMs: 1, type: 'rate_limit', cycleRunId: null, retryAt: '2031-03-04T05:05:00.000Z' },
    ...Array.from({ length: 60 }, (_, i) => ({ timestamp: '2031-03-04T06:00:00.000Z', elapsedMs: i, type: i % 2 ? 'cycle_intent' : 'idle', cycleRunId: 'x', until: '2031-03-04T06:30:00.000Z' }))];
  const html = render({ ...base, timeline });
  assert.match(html, /GitHub Actions and SonarQube observed ×400/);
  assert.match(html, /Rate limiting/);
  assert.match(html, /<details><summary>Show \d+ more entries<\/summary>/);
  assert.ok(html.length < 300000);
  const unknown = render({ ...base, timeline: [{ timestamp: 'bad', type: 'mystery' }, { type: 'stage_completed', stage: 'zzz', status: 'weird' }] });
  assert.match(unknown, /Unrecognized event/);
  assert.doesNotMatch(text(unknown), BANNED);
  assert.match(render({ ...base, timeline: [] }), /No timeline recorded/);
  const split = html.match(/<div class="split">[\s\S]*?<\/div>/)[0];
  assert.match(split, /sw-work/);
});

test('malicious report values cannot inject markup, scripts, links or placeholders', () => {
  const evil = '<script>alert(1)</script>"><img src=x onerror=alert(1)>{{{lead}}}';
  const report = successReport({
    session: { ...successReport().session, runId: evil, branch: evil, repository: 'evil"onmouseover="x/repo', projectKey: 'bad key"' },
    cycles: [cycleFor(1, { finding: { issueKey: evil, rule: evil } })],
    publications: [publication(11, { pullUrl: 'javascript:alert(1)', commit: evil, publicationRunId: cycleFor(1).publicationRunId, latest: { observedAt: evil, pr: { status: 'verified', state: evil }, github: { status: evil, workflows: [{ runId: evil, url: 'javascript:alert(2)' }] }, sonar: { status: evil } } })],
    warnings: [evil]
  });
  const html = render(report);
  assert.doesNotMatch(html, /<script>alert|<img|href="javascript:|<[^>]*\bon(error|mouseover)\s*=/i);
  assert.doesNotMatch(text(html), /\{\{\{/);
  assert.doesNotMatch(html, /href="https?:/);
  assert.doesNotMatch(text(html), BANNED);
  const safeRepoBadProject = render(successReport({ session: { ...successReport().session, projectKey: 'bad key"' } }));
  assert.match(safeRepoBadProject, /github\.com\/example-org\/demo-repo\/pull\/11/);
  assert.doesNotMatch(safeRepoBadProject, /sonarcloud\.io/);
  const odd = render({ schemaVersion: 1, session: {}, cycles: 'x', publications: null, timeline: 5, warnings: 'x', repairs: null, usage: null, budgets: null, timing: null, findings: null, monitoring: null });
  assert.doesNotMatch(text(odd), BANNED);
  assert.match(odd, /Unavailable/);
});

test('long identifiers and many cycles stay safe and bounded', () => {
  const id = 'x'.repeat(96);
  const html = render(successReport({ session: { ...successReport().session, runId: id } }));
  assert.ok(html.includes(id));
  assert.equal(render(successReport({ session: { ...successReport().session, runId: 'y'.repeat(300) } })).includes('y'.repeat(300)), false);
  const many = successReport({ cycles: Array.from({ length: 150 }, (_, i) => cycleFor(i % 9 + 1)) });
  assert.match(render(many), /First 100 cycles shown/);
});

test('the renderer and CLI source contain no execution, network or Docker capability', () => {
  for (const file of ['../src/report/render.js', '../src/report/format.js', '../scripts/report.js']) {
    const source = fs.readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
    assert.doesNotMatch(source, /child_process|\bfetch\(|node:http|node:https|node:net|\beval\(|new Function|innerHTML|process\.env|startRepair|runTirion|isolatedExecutor|startPublication|startVerification|monitorPublications|resumeOvernight/, file);
  }
});

test('demo evidence binds each published PR to one successful cycle and reconciles the timeline', () => {
  for (const make of [multiReport, successReport, emptyReport, failureReport, historicalReport, incompleteReport, reconciliationReport]) {
    const report = make();
    const { timeline, cycles, repairs, session, timing, publications, monitoring } = report;
    assert.match(render(report, { demo: true }), /DEMO DATA/);
    for (const key of ['runId', 'publicationRunId', 'repairRunId', 'verificationRunId', 'planningRunId']) {
      assert.equal(new Set(cycles.map(c => c[key])).size, cycles.length);
    }
    assert.deepEqual(timeline.filter(e => e.type === 'cycle_completed').map(e => e.cycleRunId), cycles.map(c => c.runId));
    assert.equal(repairs.attempted, timeline.filter(e => e.type === 'repair_authorized').length);
    assert.ok(report.budgets.maxAttempts >= repairs.attempted);
    assert.equal(repairs.verified, cycles.filter(c => c.stages.verification === 'regression_passed').length);
    assert.equal(timing.workWindowMs + timing.idleWindowMs + timing.unobservedMs, session.elapsedMs);
    let last = 0;
    for (const e of timeline) {
      assert.equal(Date.parse(e.timestamp) - Date.parse(session.startedAt), e.elapsedMs);
      assert.ok(e.elapsedMs >= last && e.elapsedMs <= session.elapsedMs);
      last = e.elapsedMs;
    }
    const observations = timeline.filter(e => e.type === 'pr_observed');
    assert.equal(monitoring.observations, observations.length);
    for (const pub of publications) {
      const matching = cycles.filter(c => c.publicationRunId === pub.publicationRunId);
      assert.deepEqual(matching.map(c => c.status), pub.origin === 'session' ? ['published'] : []);
      assert.equal(pub.observations, observations.filter(e => e.observation.pullNumber === pub.pullNumber).length);
      if (pub.latest.sonar.revision) assert.equal(pub.latest.sonar.revision, pub.commit);
      assert.ok(Date.parse(pub.latest.observedAt) <= Date.parse(session.startedAt) + session.elapsedMs);
    }
  }
  const demo = multiReport();
  demo.cycles[2].publicationRunId = demo.cycles[0].publicationRunId;
  demo.cycles[3].publicationRunId = demo.cycles[1].publicationRunId;
  const cards = render(demo).match(/<article class="poster">[\s\S]*?<\/article>/g);
  assert.equal(cards.length, 4);
  assert.match(cards[0], /PR #11/);
  assert.match(cards[1], /PR #13/);
  for (const card of cards.slice(2)) assert.doesNotMatch(card, /PR #|github\.com/);
  for (const state of ['merged', 'closed']) {
    const report = successReport();
    report.publications[0].latest.pr.state = state;
    assert.doesNotMatch(render(report), /waiting for you|awaits human review|check review status|Review needed/i);
  }
});

// ---- CLI --------------------------------------------------------------------------------------
function setup(t, report = successReport()) {
  const root = fs.mkdtempSync(join(tmpdir(), 'dawnpr-report-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storageDir = join(root, 'runs');
  fs.mkdirSync(join(storageDir, 'demo-run-1'), { recursive: true });
  fs.writeFileSync(join(storageDir, 'demo-run-1', 'activity.jsonl'), 'evidence\n');
  const reportsDir = join(root, 'reports');
  const out = [], err = [];
  let aggregations = 0;
  const aggregate = () => { aggregations++; return report; };
  const cli = (args, extra = {}) => main(args, { storageDir, reportsDir, aggregate, output: { log: v => out.push(v), error: v => err.push(v) }, ...extra });
  return { root, storageDir, reportsDir, out, err, cli, report, get aggregations() { return aggregations; } };
}
function digest(dir) {
  const hash = createHash('sha256');
  for (const name of fs.readdirSync(dir, { recursive: true }).sort()) {
    const stat = fs.lstatSync(join(dir, name));
    hash.update(JSON.stringify([name, stat.mode, stat.mtimeMs]));
    if (stat.isFile()) hash.update(fs.readFileSync(join(dir, name)));
  }
  return hash.digest('hex');
}

test('CLI --html writes matching HTML and JSON from one aggregation and never touches evidence', t => {
  const s = setup(t);
  const before = digest(s.storageDir);
  assert.equal(s.cli(['--run-id', 'demo-run-1', '--html']), 0);
  assert.equal(s.aggregations, 1);
  assert.equal(digest(s.storageDir), before);
  const dir = join(s.reportsDir, 'demo-run-1');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.dawnpr-report.json', 'morning-report.html', 'report.json']);
  const json = fs.readFileSync(join(dir, 'report.json'), 'utf8');
  assert.equal(json, `${JSON.stringify(s.report)}\n`);
  const html = fs.readFileSync(join(dir, 'morning-report.html'), 'utf8');
  assert.equal(html, renderReport(JSON.parse(json), template, { ruleDescription }));
  assert.match(html, /demo-run-1/);
  assert.doesNotMatch(text(html), BANNED);
  assert.match(s.out[0], /Morning report written: .*reports\/demo-run-1\/morning-report\.html/);
  assert.doesNotMatch(s.out.join(''), new RegExp(s.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  for (const path of [s.reportsDir, dir]) assert.equal(fs.statSync(path).mode & 0o777, 0o700);
  for (const file of fs.readdirSync(dir)) assert.equal(fs.statSync(join(dir, file)).mode & 0o777, 0o600);
  const first = html;
  assert.equal(s.cli(['--run-id', 'demo-run-1', '--html']), 0);
  assert.equal(fs.readFileSync(join(dir, 'morning-report.html'), 'utf8'), first);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.dawnpr-report.json', 'morning-report.html', 'report.json']);
});

test('CLI --json is unchanged and rejects ambiguous or unsafe arguments before writing anything', t => {
  const s = setup(t);
  assert.equal(s.cli(['--run-id', 'demo-run-1', '--json']), 0);
  assert.equal(s.out[0], JSON.stringify(s.report));
  assert.equal(s.cli(['--run-id', 'demo-run-1']), 0);
  assert.match(s.out.at(-1), /demo-run-1: deadline \(complete\)\n2 cycles, 1 attempts, 1 regression verified, 1 published/);
  assert.equal(fs.existsSync(s.reportsDir), false);
  for (const args of [['--html'], ['--run-id', 'a', '--run-id', 'b', '--html'], ['--run-id', 'demo-run-1', '--json', '--html'],
    ['--run-id', '../x', '--html'], ['--run-id', '/tmp/x', '--html'], ['--run-id', 'a b', '--html'], ['--run-id', '..', '--html'],
    ['--run-id', '.', '--html'], ['--run-id', 'x'.repeat(97), '--html'], ['--run-id', 'a/b', '--html'], ['--run-id', 'a\\b', '--html'],
    ['--run-id', 'demo-run-1', '--html', '--bogus']]) {
    assert.equal(s.cli(args), 1, args.join(' '));
    assert.equal(fs.existsSync(s.reportsDir), false);
  }
  assert.doesNotMatch(s.err.join('\n'), /\/tmp|\.\./);
});

test('CLI refuses output inside or around the evidence directory and symlinked destinations', t => {
  const s = setup(t);
  const args = ['--run-id', 'demo-run-1', '--html'];
  const before = digest(s.storageDir);
  for (const reportsDir of [s.storageDir, join(s.storageDir, 'reports'), s.root]) assert.equal(s.cli(args, { reportsDir }), 1);
  assert.equal(digest(s.storageDir), before);
  const elsewhere = join(s.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, s.reportsDir);
  assert.equal(s.cli(args), 1);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.unlinkSync(s.reportsDir);
  const alias = join(s.root, 'alias');
  fs.symlinkSync(s.storageDir, alias);
  assert.equal(s.cli(args, { reportsDir: join(alias, 'nested') }), 1);
  assert.equal(s.cli(args, { reportsDir: `${s.storageDir}/../reports` }), 1);
  assert.equal(s.cli(args, { storageDir: alias, reportsDir: join(s.storageDir, 'nested') }), 1);
  assert.equal(digest(s.storageDir), before);
  fs.mkdirSync(s.reportsDir, { mode: 0o700 });
  fs.symlinkSync(elsewhere, join(s.reportsDir, 'demo-run-1'));
  assert.equal(s.cli(args), 1);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.unlinkSync(join(s.reportsDir, 'demo-run-1'));
  fs.writeFileSync(s.reportsDir + '-file', 'x');
  assert.equal(s.cli(args, { reportsDir: s.reportsDir + '-file' }), 1);
});

test('CLI rejects symlinks, hard links, directories and unrelated files even inside an owned report', t => {
  const s = setup(t);
  const args = ['--run-id', 'demo-run-1', '--html'];
  assert.equal(s.cli(args), 0);
  const dir = join(s.reportsDir, 'demo-run-1');
  const secret = join(s.root, 'secret.txt');
  fs.writeFileSync(secret, 'keep me', { mode: 0o600 });
  for (const name of fs.readdirSync(dir)) {
    const path = join(dir, name);
    const original = fs.readFileSync(path);
    for (const replace of [() => fs.symlinkSync(secret, path), () => fs.linkSync(secret, path),
      () => fs.mkdirSync(path), () => fs.writeFileSync(path, 'unrelated', { mode: 0o600 })]) {
      fs.unlinkSync(path);
      replace();
      const before = digest(dir);
      assert.equal(s.cli(args), 1);
      assert.equal(digest(dir), before);
      fs.rmSync(path, { recursive: true });
      fs.writeFileSync(path, original, { mode: 0o600 });
    }
  }
  assert.equal(fs.readFileSync(secret, 'utf8'), 'keep me');
  fs.writeFileSync(join(dir, 'notes'), 'unrelated');
  assert.equal(s.cli(args), 1);
});

test('CLI failures write nothing and leave no partial files', t => {
  const missing = setup(t);
  assert.equal(missing.cli(['--run-id', 'demo-run-1', '--html'], { templatePath: join(missing.root, 'nope.html') }), 1);
  assert.equal(fs.existsSync(missing.reportsDir), false);
  const broken = setup(t);
  fs.writeFileSync(join(broken.root, 'bad.html'), '<p>{{{nothing_matches}}}</p>');
  assert.equal(broken.cli(['--run-id', 'demo-run-1', '--html'], { templatePath: join(broken.root, 'bad.html') }), 1);
  assert.match(broken.err.at(-1), /publication failed/);
  const threw = setup(t);
  assert.equal(threw.cli(['--run-id', 'demo-run-1', '--html'], { aggregate: () => { throw new Error('private-secret'); } }), 1);
  assert.doesNotMatch(threw.err.join(''), /private-secret/);
  assert.equal(fs.existsSync(threw.reportsDir), false);
  const link = setup(t);
  fs.writeFileSync(join(link.root, 'real.html'), template);
  fs.symlinkSync(join(link.root, 'real.html'), join(link.root, 'link.html'));
  assert.equal(link.cli(['--run-id', 'demo-run-1', '--html'], { templatePath: join(link.root, 'link.html') }), 1);
  const interrupted = setup(t);
  const args = ['--run-id', 'demo-run-1', '--html'];
  assert.equal(interrupted.cli(args), 0);
  const dir = join(interrupted.reportsDir, 'demo-run-1');
  const before = digest(dir);
  interrupted.report.usage.tokens++;
  const rename = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (...args) => { if (++calls === 2) throw new Error('disk'); return rename(...args); });
  assert.equal(interrupted.cli(['--run-id', 'demo-run-1', '--html']), 1);
  t.mock.restoreAll();
  assert.equal(digest(dir), before);
  assert.deepEqual(fs.readdirSync(interrupted.reportsDir), ['demo-run-1']);
  assert.equal(interrupted.out.length, 1);
  rename(dir, join(interrupted.reportsDir, '.demo-run-1.previous'));
  assert.equal(interrupted.cli(args), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, 'report.json'))), interrupted.report);
  assert.equal(fs.readFileSync(join(dir, 'morning-report.html'), 'utf8'), renderReport(interrupted.report, template, { ruleDescription }));
});
