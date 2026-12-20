// Renders a validated Phase 7C.1 report (aggregateReport output) into the standalone morning-report
// template. Pure and synchronous: no file, network, clock or environment access.
import {
  UNAVAILABLE, badge, esc, formatClock, formatDateTime, formatDay, formatDuration, formatInt, formatUsdMicros,
  isCount, percent, plural, safeToken, shortSha
} from './format.js';

const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const PROJECT_KEY = /^[A-Za-z0-9_.:-]{1,200}$/;
const STAGES = ['history', 'planning', 'repair', 'verification', 'publication'];
const OK_STATUS = { history: ['ready'], planning: ['planned'], repair: ['candidate'], verification: ['regression_passed'], publication: ['published'] };
const STOP = { deadline: 'Reached its scheduled deadline', cancelled: 'Cancelled', reconciliation_required: 'Stopped: reconciliation required' };
const SESSION_STAMP = { deadline: 'Session completed', cancelled: 'Session cancelled', reconciliation_required: 'Reconciliation required' };
const BUDGET = {
  ATTEMPT_LIMIT: 'attempt limit reached', SPENDING_LIMIT: 'spending limit reached', TOKEN_LIMIT: 'token limit reached',
  UNKNOWN_COST: 'cost unknown, repairs suspended', UNKNOWN_TOKENS: 'token usage unknown, repairs suspended'
};
const WARNINGS = {
  REVIEW_UNSUCCESSFUL_CYCLES: 'At least one cycle ended failed or rejected. Review the ship’s log before trusting the night.',
  MANUAL_RECONCILIATION_REQUIRED: 'An outcome could not be confirmed. DawnPR will not retry it automatically; a human must reconcile it.',
  SCHEDULE_NOT_FINAL: 'The schedule has no recorded stop. This report is a snapshot of an unfinished or interrupted session.',
  REVIEW_UNOBSERVED_INTERVALS: 'Part of the elapsed time was not observed (restart or late wake-up). Downtime is not measured.',
  USAGE_UNKNOWN: 'Token or cost usage is incomplete, so totals are shown as unavailable instead of zero.',
  HUMAN_REVIEW_REQUIRED: 'Human review is required by policy. This report does not establish approval status.',
  REVIEW_BUDGET_OVERSHOOT: 'Usage exceeded a configured budget. Review the ledger.',
  MONITORING_GAPS: 'Some pull requests were not monitored completely (skipped, invalid or still pending).',
  CHECK_GITHUB_ACTIONS: 'GitHub Actions has not confirmed a passing result for every pull request.',
  CHECK_PR_QUALITY_GATE: 'The SonarQube pull request quality gate has not confirmed a pass for every pull request.'
};
const EVENT_JOKES = [
  '// not a bug, an “eligible finding”', '// if (x) return a; else return a;  ← peak commitment',
  '// trust the log, not the legend.', '// no force-push. we’re pirates, not animals.',
  '// check the signal flags, Captain.'
];
const SFX_OTHER = { partial: 'HALF!', failed: 'OUCH!', rejected: 'OUCH!', reconciliation: 'HALT!', cancelled: 'STOP!' };

const li = (cls, html) => `<li${cls ? ` class="${cls}"` : ''}>${html}</li>`;
const count = (bucket, key) => (isCount(bucket?.[key]) ? bucket[key] : 0);
const list = value => (Array.isArray(value) ? value : []);

function ext(url, text) {
  return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)} ↗</a>`;
}

// ---- trusted identities -------------------------------------------------------------------------
function identity(report) {
  const s = report.session ?? {};
  const repository = typeof s.repository === 'string' && REPOSITORY.test(s.repository) ? s.repository : null;
  const projectKey = typeof s.projectKey === 'string' && PROJECT_KEY.test(s.projectKey) ? s.projectKey : null;
  const links = {
    pull: n => (repository && Number.isSafeInteger(n) && n > 0 ? `https://github.com/${repository}/pull/${n}` : null),
    files: n => (repository && Number.isSafeInteger(n) && n > 0 ? `https://github.com/${repository}/pull/${n}/files` : null),
    commit: sha => (repository && shortSha(sha) ? `https://github.com/${repository}/commit/${sha}` : null),
    run: id => (repository && Number.isSafeInteger(id) && id > 0 ? `https://github.com/${repository}/actions/runs/${id}` : null),
    sonar: n => (projectKey && Number.isSafeInteger(n) && n > 0
      ? `https://sonarcloud.io/dashboard?id=${encodeURIComponent(projectKey)}&pullRequest=${n}` : null)
  };
  return { repository, projectKey, links };
}

function prFacts(pub, links) {
  const n = pub?.pullNumber;
  const latest = pub?.latest ?? null;
  const runs = list(latest?.github?.workflows).filter(w => Number.isSafeInteger(w?.runId) && w.runId > 0);
  const run = (runs.find(w => w.status === latest.github.status) ?? runs[0])?.runId;
  return {
    number: Number.isSafeInteger(n) && n > 0 ? n : null,
    state: ['open', 'closed', 'merged'].includes(latest?.pr?.state) ? latest.pr.state : null,
    commit: shortSha(pub?.commit),
    github: latest?.github?.status ?? 'unavailable',
    sonar: latest?.sonar?.status ?? 'unavailable',
    observed: latest?.observedAt ?? null,
    urls: {
      pull: links.pull(n), files: links.files(n), commit: links.commit(pub?.commit), sonar: links.sonar(n),
      actions: links.run(run) ?? (links.pull(n) ? `${links.pull(n)}/checks` : null)
    }
  };
}

function prLinks(facts) {
  const out = [];
  if (facts.urls.pull) out.push(ext(facts.urls.pull, `View pull request #${facts.number}`));
  if (facts.urls.actions) out.push(ext(facts.urls.actions, 'View GitHub Actions'));
  if (facts.urls.sonar) out.push(ext(facts.urls.sonar, 'View SonarQube'));
  if (facts.urls.commit) out.push(ext(facts.urls.commit, `View commit ${facts.commit}`));
  return out.join(' · ');
}

// ---- derived facts ------------------------------------------------------------------------------
function analyse(report) {
  const cycles = list(report.cycles);
  const pubs = [...new Map(list(report.publications).map(pub => [pub.pullNumber, pub])).values()];
  const session = report.session ?? {};
  const fresh = pubs.filter(p => p?.origin === 'session');
  const previous = pubs.filter(p => p?.origin !== 'session');
  const stageCounts = {};
  for (const stage of STAGES) {
    stageCounts[stage] = {};
    for (const cycle of cycles) {
      const status = cycle?.stages?.[stage];
      if (typeof status === 'string') stageCounts[stage][status] = (stageCounts[stage][status] ?? 0) + 1;
    }
  }
  let passed = 0, total = 0, suites = 0;
  for (const cycle of cycles) {
    const suite = cycle?.regression?.candidate;
    if (suite && isCount(suite.tests) && isCount(suite.passed)) { passed += suite.passed; total += suite.tests; suites++; }
  }
  const lastDiscovery = cycles.findLast(c => c?.discovery)?.discovery ?? null;
  const reconciliation = cycles.filter(c => c?.status === 'reconciliation_required');
  const rateLimits = list(report.timeline).filter(e => e?.type === 'rate_limit').length;
  const publicationSkipped = cycles.length > 0 && cycles.every(c => c?.stages?.publication === 'skipped');
  return { cycles, pubs, session, fresh, previous, stageCounts, tests: suites ? { passed, total } : null,
    lastDiscovery, reconciliation, rateLimits, publicationSkipped };
}

function stateFrom(stage, counts) {
  const n = key => count(counts, key);
  if (n('reconciliation_required')) return 'reconciliation';
  const ok = OK_STATUS[stage].reduce((sum, key) => sum + n(key), 0);
  const bad = n('failed');
  const rej = n('rejected');
  if (ok && (bad || rej)) return 'partial';
  if (ok) return 'success';
  if (bad) return 'failed';
  if (rej) return 'rejected';
  if (n('no_eligible_findings')) return 'no_eligible_findings';
  if (n('skipped')) return 'skipped';
  return 'unavailable';
}

function pubHealth(pubs) {
  const states = pubs.flatMap(p => [p?.latest?.github?.status, p?.latest?.sonar?.status]);
  if (states.includes('failed')) return 'failed';
  if (states.includes('pending')) return 'pending';
  if (states.length && states.every(s => s === 'passed')) return 'passed';
  return 'unverified';
}

function verdict(report, a) {
  const { session, fresh, cycles } = a;
  const repairs = report.repairs ?? {};
  const monitored = count(report.monitoring, 'observations');
  if (session.reconciliationRequired) {
    return ['reconciliation', 'Human intervention required before DawnPR can continue.', 'The Captain is needed', 'Halt! Something needs your eyes first.'];
  }
  if (session.terminationReason === 'cancelled' || session.evidence === 'incomplete' || !session.terminationReason) {
    return ['interrupted', 'The voyage was interrupted. Review the execution log.', 'The voyage was interrupted', 'The voyage stopped early. Check the log.'];
  }
  if (fresh.length) {
    const n = fresh.length;
    return ['published', `DawnPR opened ${n} pull ${plural(n, 'request')} this session.`,
      `${n} new ${plural(n, 'PR')}`, 'Bounty spotted! Check the ship’s log, Captain.'];
  }
  if (count(repairs, 'verified')) {
    return ['verified', a.publicationSkipped ? 'Regression passed. Publication was skipped.' : 'Regression passed. No pull request was published.',
      'Regression passed', 'Tests passed, but nothing was published.'];
  }
  if (count(repairs, 'attempted')) {
    return ['attempted', 'DawnPR attempted repairs, but none were verified.', 'No verified repair', 'We tried. Nothing verified.'];
  }
  if (cycles.length && cycles.every(c => c?.status === 'no_eligible_findings') && !monitored) {
    return ['none', 'No eligible repairs found during this voyage.', 'Nothing to repair', 'Calm seas. Nothing eligible.'];
  }
  if (monitored) return ['monitor', 'DawnPR recorded pull request observations.', 'Watching the harbor', 'Previous bounties in the log.'];
  if (count(report.findings, 'uniqueSelected')) return ['planned', 'Findings were selected but no repair was attempted.', 'Discovery only', 'No repair attempt recorded.'];
  return ['unknown', 'No repair attempt was recorded. Check discovery evidence.', 'Check the log', 'Eligibility not confirmed.'];
}

// ---- human actions ------------------------------------------------------------------------------
function buildOrders(report, a, ids) {
  const items = new Map();
  const add = (key, priority, title, text, action, link = '') => {
    if (!items.has(key)) items.set(key, { priority, title, text, action, link });
  };
  const { session } = a;
  if (session.reconciliationRequired) {
    add('reconcile', 1, 'An outcome could not be confirmed', 'The scheduler recorded an unresolved operation.',
      'Inspect the run evidence and the external side effects by hand. DawnPR will not retry automatically.');
  }
  for (const cycle of a.cycles) {
    if (cycle?.stages?.verification === 'rejected' || cycle?.stages?.verification === 'failed') {
      add(`verify:${cycle.runId}`, 2, 'Regression verification did not pass', `Finding ${safeToken(cycle?.finding?.issueKey) ?? 'unknown'} was not verified.`, 'Do not merge anything derived from this candidate. Read the verification evidence.');
    }
  }
  for (const pub of a.pubs) {
    const f = prFacts(pub, ids.links);
    const who = f.number ? `PR #${f.number}` : 'A pull request';
    const links = prLinks(f);
    if (f.github === 'failed') add(`ci:${f.number}`, 2, `${who}: GitHub Actions failed`, 'A confirmed failing workflow run.', 'Open the run, read the failure and decide whether to fix or close the PR.', links);
    if (f.sonar === 'failed') add(`sq:${f.number}`, 2, `${who}: SonarQube quality gate failed`, 'The PR quality gate reported an error.', 'Open the analysis and review the failing conditions.', links);
    if (pub?.origin === 'session' && !['closed', 'merged'].includes(f.state)) add(`review:${f.number}`, 3, `${who}: check review status`, 'Review status is not recorded. Passing tests do not establish correctness.', 'Check the diff and reviews on GitHub before merging.', links);
    if (!['passed', 'failed'].includes(f.sonar)) add(`sqv:${f.number}`, 4, `${who}: SonarQube result is ${String(f.sonar).replace('_', ' ')}`, 'No confirmed pass or failure for this revision.', 'Check the quality gate on SonarQube yourself.', links);
    if (!['passed', 'failed'].includes(f.github)) add(`ciu:${f.number}`, 4, `${who}: GitHub Actions is ${String(f.github).replace('_', ' ')}`, 'No confirmed result for this revision.', 'Check the checks tab before relying on this PR.', links);
  }
  if (session.evidence && session.evidence !== 'complete') {
    add('evidence', 5, 'Execution evidence is not complete', session.evidence === 'gaps' ? 'Time or PR observations are missing.' : 'Some execution evidence is missing.',
      'Treat durations and outcomes as partial. Re-generate the report after the session finishes.');
  }
  const budgetLimit = report.budgets?.lastCycleDecision;
  if (list(Object.keys(report.budgets?.overshoot ?? {})).length) add('overshoot', 6, 'A budget was exceeded', 'Recorded usage went beyond a configured limit.', 'Review the ledger and adjust the limits before the next run.');
  else if (BUDGET[budgetLimit] && budgetLimit !== 'ATTEMPT_LIMIT') add('budget', 6, 'Budget stopped further repairs', `Last decision: ${BUDGET[budgetLimit]}.`, 'Raise the limit or resolve missing usage data if you want more repairs.');
  if (list(report.warnings).includes('USAGE_UNKNOWN')) add('usage', 6, 'Usage data is incomplete', 'Provider usage was missing or invalid for at least one attempt.', 'Cost and token totals are unavailable, not zero.');
  const sorted = [...items.values()].sort((x, y) => x.priority - y.priority);
  const labels = ['', 'Reconciliation', 'Failed verification or CI', 'Review status', 'Unverified result', 'Evidence', 'Budget'];
  const html = sorted.length
    ? `<ol class="orders">${sorted.map(i => `<li class="box order p${i.priority}"><span class="prio">Priority ${i.priority} · ${labels[i.priority]}</span>
<h3>${esc(i.title)}</h3><p>${esc(i.text)}</p>
<p class="act">Do this: ${esc(i.action)}</p>${i.link ? `<p>${i.link}</p>` : ''}</li>`).join('')}</ol>`
    : '<div class="box empty"><h3>No urgent orders</h3><p>Nothing in this report needs immediate action. Any generated change still needs human review before merging.</p></div>';
  return { html, count: sorted.length };
}

// ---- sections -----------------------------------------------------------------------------------
function panels(report, a) {
  const { stageCounts: sc, session } = a;
  const repairs = report.repairs ?? {};
  const findings = report.findings ?? {};
  const attempted = count(repairs, 'attempted');
  const idle = state => (['skipped', 'unavailable', 'no_eligible_findings'].includes(state) ? 'not_attempted' : state);
  let discovery = isCount(findings.uniqueDiscovered) ? 'success' : 'unavailable';
  if (discovery === 'unavailable' && session.terminationReason === 'cancelled') discovery = 'cancelled';
  const planning = stateFrom('planning', sc.planning);
  const repair = attempted ? stateFrom('repair', sc.repair) : 'not_attempted';
  const verification = count(repairs, 'candidates') || count(sc.verification, 'regression_passed') || count(sc.verification, 'rejected')
    ? stateFrom('verification', sc.verification) : 'not_attempted';
  let publication = a.fresh.length ? 'success' : idle(stateFrom('publication', sc.publication));
  if (a.fresh.length) {
    const health = pubHealth(a.fresh);
    publication = health === 'passed' ? 'success' : health === 'failed' ? 'partial' : health === 'pending' ? 'pending' : 'unverified';
  }
  const states = [discovery, planning === 'success' ? 'success' : planning, repair, verification, publication];
  const who = ['DawnPR · Discovery', 'DawnPR · Planning', 'Tirion · Repair', 'Docker · Verification', 'DawnPR · Publication & monitoring'];
  const disc = a.lastDiscovery;
  const tests = a.tests ? `${formatInt(a.tests.passed)} of ${formatInt(a.tests.total)} candidate tests passed` : 'No candidate regression suite recorded';
  const bubbles = [
    isCount(findings.uniqueDiscovered)
      ? `${formatInt(findings.uniqueDiscovered)} unique ${plural(findings.uniqueDiscovered, 'finding')} seen over ${formatInt(findings.successfulPolls)} ${plural(findings.successfulPolls, 'poll')}.`
      : 'No successful discovery poll was recorded.',
    `${formatInt(count(sc.planning, 'planned'))} ${plural(count(sc.planning, 'planned'), 'cycle')} planned a repair; ${formatInt(count(sc.planning, 'no_eligible_findings'))} found nothing eligible.`,
    attempted ? `${formatInt(attempted)} repair ${plural(attempted, 'attempt')}: ${formatInt(repairs.candidates)} ${plural(repairs.candidates, 'candidate')}, ${formatInt(repairs.rejected)} rejected, ${formatInt(repairs.failed)} failed.` : 'No repair was attempted.',
    `${tests}.`,
    a.fresh.length ? `${formatInt(a.fresh.length)} new pull ${plural(a.fresh.length, 'request')} opened. Review and merging are yours.` : 'No new pull request was opened.'
  ];
  const caps = [
    disc ? `Eligible at last poll: <b>${formatInt(disc.eligible)}</b> · excluded <b>${formatInt(disc.excluded)}</b>` : 'Eligibility unavailable',
    `Selected: <b>${formatInt(findings.uniqueSelected)}</b> · history-excluded <b>${disc ? formatInt(disc.historyExcluded) : UNAVAILABLE}</b>`,
    `Authorized attempts: <b>${formatInt(attempted)}</b> · verified <b>${formatInt(repairs.verified)}</b>`,
    `Blocked: <b>${formatInt(count(sc.verification, 'rejected'))}</b> ${plural(count(sc.verification, 'rejected'), 'verification')} rejected`,
    `GitHub: <b>${esc(pubLabel(a, 'github'))}</b> · SonarQube: <b>${esc(pubLabel(a, 'sonar'))}</b>${a.previous.length ? ` · watching ${formatInt(a.previous.length)} earlier` : ''}`
  ];
  const names = ['a', 'b', 'c', 'd', 'e'];
  const sfx = ['SCAN!', 'PLAN!', 'ZAP!', 'CLANK!', 'SPLASH!'];
  return names.map((cls, i) => {
    const state = states[i];
    const word = state === 'success' ? sfx[i] : SFX_OTHER[state] ?? 'HMM…';
    return `<div class="mp ${cls}"><span class="no">${i + 1}</span>
<div class="sfx" aria-hidden="true">${esc(word)}</div>
<div class="who">${esc(who[i])}</div>
<div>${badge(state)}</div>
<div class="bubble">${esc(bubbles[i])}</div>
<div class="cap">${caps[i]}</div>
<div class="joke">${esc(EVENT_JOKES[i])}</div></div>`;
  }).join('');
}

function pubLabel(a, service) {
  if (!a.fresh.length) return 'n/a';
  const states = new Set(a.fresh.map(p => p?.latest?.[service]?.status ?? 'unavailable'));
  return [...states].map(s => String(s).replace('_', ' ')).join(', ');
}

function stats(report, a) {
  const f = report.findings ?? {};
  const r = report.repairs ?? {};
  const cost = report.usage?.estimatedUsdMicros;
  const cards = [
    [formatInt(f.uniqueDiscovered), 'Unique findings discovered', !isCount(f.uniqueDiscovered)],
    [a.lastDiscovery ? formatInt(a.lastDiscovery.eligible) : UNAVAILABLE, 'Eligible (latest poll)', !a.lastDiscovery],
    [formatInt(r.attempted), 'Repair attempts', false],
    [formatInt(r.verified), 'Regression verified', false],
    [formatInt(a.fresh.length), 'New pull requests', false],
    [a.tests ? `${formatInt(a.tests.passed)} / ${formatInt(a.tests.total)}` : UNAVAILABLE, 'Candidate tests', !a.tests],
    [isCount(r.failed) && isCount(r.rejected) ? formatInt(r.failed + r.rejected) : UNAVAILABLE, 'Repairs failed or rejected', false],
    [formatUsdMicros(cost), 'Estimated AI cost', !isCount(cost)]
  ];
  return cards.map(([value, label, small]) => `<div class="box stat"><strong${small ? ' class="small"' : ''}>${esc(value)}</strong><small>${esc(label)}</small></div>`).join('');
}

function suiteLine(label, suite) {
  if (!suite) return `${label}: not recorded`;
  if (!isCount(suite.tests)) return `${label}: report unavailable`;
  return `${label}: ${formatInt(suite.passed)}/${formatInt(suite.tests)} passed${suite.failed ? `, ${formatInt(suite.failed)} failed` : ''}`;
}

function bounties(report, a, ids, ruleDescription) {
  const cards = a.cycles.filter(c => c?.repairAuthorized);
  const byRun = new Map(a.fresh.map(p => [p.publicationRunId, p]));
  if (!cards.length) {
    return { sub: 'No completed repair attempt to display.', html: `<div class="box empty"><h3>No repairs this voyage</h3>
<p>${count(report.findings, 'uniqueSelected') ? 'Selection did not lead to an authorized attempt.' : 'No completed cycle recorded a repair attempt.'}</p></div>` };
  }
  const shown = cards.slice(0, 24);
  const html = shown.map(cycle => {
    const rule = typeof cycle.finding?.rule === 'string' ? cycle.finding.rule : null;
    const described = rule && typeof ruleDescription === 'function' ? ruleDescription(rule) : null;
    const pub = cycle.status === 'published' && cycle.stages?.publication === 'published'
      && cycle.stages.verification === 'regression_passed' && cycle.stages.repair === 'candidate'
      && cycle.publicationRunId && byRun.get(cycle.publicationRunId);
    const f = pub ? prFacts(pub, ids.links) : null;
    const state = cycle.status === 'reconciliation_required' ? 'reconciliation' : cycle.status;
    const tag = { reconciliation: 'Reconcile', published: 'Published', verified: 'Regression passed', rejected: 'Rejected', failed: 'Failed' }[state] ?? 'Attempted';
    const stages = STAGES.slice(1).map(s => `${esc(s)} ${badge(cycle.stages?.[s] ?? 'unavailable')}`).join(' ');
    return `<article class="poster"><span class="flagtag">${esc(tag)}</span>
<div class="wanted">WANTED</div>
<div class="tagline">Dead or… refactored</div>
<h3>${esc(typeof described === 'string' && described ? described : rule ?? 'Selected finding')}</h3>
<div class="where">${esc(rule ?? 'rule unavailable')} · finding ${esc(safeToken(cycle.finding?.issueKey) ?? UNAVAILABLE)}</div>
<div class="facts">
<div class="badges">${stages}</div>
<div>${esc(suiteLine('Baseline', cycle.regression?.baseline))}</div>
<div>${esc(suiteLine('Candidate', cycle.regression?.candidate))}</div>
${f ? `<div class="badges">PR ${f.number ? `#${f.number}` : UNAVAILABLE} ${badge(f.state ?? 'unavailable')} · Actions ${badge(f.github)} · SonarQube ${badge(f.sonar)}</div>
<div>Commit ${f.commit ? `<code>${esc(f.commit)}</code>` : UNAVAILABLE} · Observed ${esc(formatDateTime(f.observed))}</div>` : '<div>No pull request from this cycle.</div>'}
</div>
<p class="note"><b>Not in the sanitized report</b> · file, line, severity, patch statistics and per-repair cost. The raw patch is never copied here.</p>
${f ? `<div class="bounty"><span class="reward">${f.urls.files ? ext(f.urls.files, 'Review changes on GitHub') : 'Changes unavailable'}</span></div><p class="where">${prLinks(f)}</p>` : ''}
<p class="where">Human review is required before merging. Semantic review: unverified.</p>
</article>`;
  }).join('');
  const more = cards.length > shown.length ? `<p class="sub">${formatInt(cards.length - shown.length)} more attempts are in report.json.</p>` : '';
  const sub = `${formatInt(cards.length)} ${plural(cards.length, 'repair attempt')} recorded. Check the changes on GitHub before you merge.`;
  return { sub, html: `<div class="bounties">${html}</div>${more}` };
}

function confession(report, a) {
  const lines = new Map();
  const add = (key, text, ok = false) => lines.set(key, li(ok ? 'ok' : '', text));
  for (const code of list(report.warnings)) {
    add(code, `<b>${esc(code.startsWith('CHECK_') || code.startsWith('REVIEW_') || code === 'MONITORING_GAPS' ? 'Needs a look.' : 'Heads up.')}</b> ${esc(WARNINGS[code] ?? 'Unrecognized warning code. See report.json.')}`);
  }
  const r = report.repairs ?? {};
  if (count(r, 'failed')) add('failed', `<b>${formatInt(r.failed)} repair ${plural(r.failed, 'attempt')} failed.</b> No change from them was published.`);
  if (count(r, 'rejected')) add('rejected', `<b>${formatInt(r.rejected)} ${plural(r.rejected, 'candidate')} rejected.</b> Policy or inspection did not approve ${r.rejected === 1 ? 'it' : 'them'}.`);
  if (a.rateLimits) add('rate', `<b>Rate limited ${formatInt(a.rateLimits)} ${plural(a.rateLimits, 'time')}.</b> Check the timeline for backoff intervals.`);
  if (a.fresh.length || a.previous.length) add('main', '<b>Resolution on main is unverified.</b> A passing PR check does not prove the finding is gone from main.');
  if (count(r, 'candidates') || count(r, 'verified')) add('semantic', '<b>Semantic approval is unverified.</b> Passing tests are not the same as correct. A human should read the diff.');
  add('review', '<b>Human review is required</b> before merging any generated change.', true);
  return `<span class="stamp">Captain’s confession</span><h3>What this brief can’t claim</h3><ul>${[...lines.values()].join('')}</ul>`;
}

function evidence(report, a) {
  const s = a.session;
  const t = report.timing ?? {};
  const restarts = isCount(t.restarts) ? t.restarts : null;
  const unobserved = isCount(t.unobservedMs) ? t.unobservedMs : null;
  const rows = [
    ['Session', safeToken(s.runId) ?? UNAVAILABLE], ['Baseline commit', shortSha(s.baselineCommit) ?? UNAVAILABLE],
    ['Evidence', ({ complete: 'Complete', gaps: 'Has gaps', incomplete: 'Incomplete' })[s.evidence] ?? UNAVAILABLE],
    ['Recorded restarts', formatInt(restarts)], ['Unobserved time', formatDuration(unobserved)],
    ['Late wake-ups', formatInt(t.lateWakeups)], ['Completed cycles requiring reconciliation', formatInt(a.reconciliation.length)],
    ['Reconciliation required', s.reconciliationRequired ? 'Yes' : 'No']
  ];
  let note;
  if (restarts) note = `<div class="calm">Recovery was recorded: the schedule resumed ${formatInt(restarts)} ${plural(restarts, 'time')} after an interruption. Downtime was not measured, so it is shown as unknown.</div>`;
  else note = restarts === null ? '<div class="calm">Restart count unavailable.</div>'
    : '<div class="calm">No restart was recorded in this session. Crash recovery was not exercised here.</div>';
  const gap = (s.evidence && s.evidence !== 'complete') || unobserved
    ? `<div class="warn"><b>Evidence warning.</b> Elapsed time is not the same as uninterrupted operation${isCount(unobserved) && isCount(s.elapsedMs) && unobserved ? `: ${esc(formatDuration(unobserved))} of ${esc(formatDuration(s.elapsedMs))} was unobserved` : ''}.</div>` : '';
  return `<span class="stamp">Evidence integrity</span><h3>Can this report be trusted?</h3><dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${note}${gap}`;
}

const TIMELINE = {
  started: ['⚓', 'Session started', ''], resumed: ['↻', 'Workflow resumed', 'bad'], cycle_intent: ['◎', 'Cycle began', 'mute'],
  repair_authorized: ['⚡', 'Repair started', ''], repair_usage: ['¤', 'Tirion usage recorded', 'mute'],
  idle: ['…', 'Idle monitoring', 'mute'], rate_limit: ['⏳', 'Rate limiting', 'bad'], pr_observed: ['◉', 'GitHub Actions and SonarQube observed', 'mute'],
  monitoring_completed: ['◉', 'Monitoring sweep completed', 'mute'], stopped: ['⚑', 'Session completed', 'ok']
};
const GROUPABLE = new Set(['idle', 'pr_observed', 'monitoring_completed', 'repair_usage']);

function describe(event) {
  const type = event?.type;
  if (type === 'stage_completed') {
    const status = event.status;
    const label = {
      history: 'History checked', planning: 'Discovery performed', repair: status === 'candidate' ? 'Candidate generated' : status === 'rejected' ? 'Repair rejected' : 'Repair finished',
      verification: 'Regression verification completed', publication: status === 'published' ? 'PR published' : 'Publication step'
    }[event.stage] ?? 'Stage completed';
    const cls = ['failed', 'rejected', 'reconciliation_required'].includes(status) ? 'bad' : status === 'skipped' ? 'mute' : ['candidate', 'regression_passed', 'published', 'planned'].includes(status) ? 'ok' : '';
    return { icon: '✦', text: `${label}`, badge: badge(status ?? 'unverified'), cls, group: status === 'skipped' };
  }
  if (type === 'cycle_completed') {
    const budget = BUDGET[event.budgetDecision];
    return { icon: '■', text: 'Cycle completed', badge: badge(event.status ?? 'unverified'), cls: ['failed', 'rejected', 'reconciliation_required'].includes(event.status) ? 'bad' : '', extra: budget ? `Budget: ${budget}` : '' };
  }
  const base = TIMELINE[type];
  if (!base) return { icon: '?', text: 'Unrecognized event', cls: 'mute', group: true };
  const out = { icon: base[0], text: base[1], cls: base[2], group: GROUPABLE.has(type), key: type };
  if (type === 'resumed') out.extra = `Evidence gap detected: ${formatDuration(event.gap?.unobservedMs)} unobserved, downtime unknown.`;
  if (type === 'idle') out.extra = event.until ? `Until ${formatClock(event.until)} IST` : '';
  if (type === 'rate_limit') out.extra = event.retryAt ? `Retry after ${formatClock(event.retryAt)} IST` : '';
  if (type === 'stopped') {
    out.extra = STOP[event.reason] ?? '';
    if (event.reason !== 'deadline') { out.cls = 'bad'; out.text = 'Session stopped'; }
  }
  if (event.wakeGap) out.extra = `${out.extra ? `${out.extra}. ` : ''}Evidence gap detected: late wake-up, ${formatDuration(event.wakeGap.unobservedMs)} unobserved.`;
  if (event.wakeGap) { out.group = false; out.cls = 'bad'; }
  if (type === 'cycle_intent' && event.budgetDecision && event.budgetDecision !== 'ALLOW') out.extra = `Budget: ${BUDGET[event.budgetDecision] ?? 'blocked'}`;
  return out;
}

function voyage(report) {
  const rows = [];
  for (const event of list(report.timeline)) {
    const d = describe(event);
    const last = rows.at(-1);
    if (d.group && last?.group && last.text === d.text) { last.n++; last.end = event.timestamp; continue; }
    rows.push({ ...d, n: 1, start: event.timestamp, end: event.timestamp });
  }
  if (!rows.length) return '<div class="box empty"><h3>No timeline recorded</h3></div>';
  const render = row => `<li class="${esc(row.cls ?? '')}" data-icon="${esc(row.icon)}"><time datetime="${esc(row.start)}" title="${esc(row.start)}">${esc(formatDateTime(row.start))}${row.n > 1 ? ` → ${esc(formatClock(row.end))} IST` : ''}</time>
<div class="t">${esc(row.text)}${row.n > 1 ? ` ×${formatInt(row.n)}` : ''} ${row.badge ?? ''}</div>${row.extra ? `<div class="joke" style="color:var(--muted)">${esc(row.extra)}</div>` : ''}</li>`;
  const head = rows.slice(0, 40).map(render).join('');
  const tail = rows.slice(40);
  const t = report.timing ?? {};
  const parts = [['work', t.workWindowMs, 'sw-work', 'Recorded work window'], ['idle', t.idleWindowMs, 'sw-idle', 'Scheduled idle'], ['gap', t.unobservedMs, 'sw-gap', 'Unobserved']];
  const total = parts.reduce((s, p) => s + (isCount(p[1]) ? p[1] : 0), 0);
  const bar = total ? `<div role="img" aria-label="Recorded duration split"><div class="split">${parts.filter(p => isCount(p[1]) && p[1]).map(p => `<span class="${p[2]}" style="width:${(p[1] / total * 100).toFixed(2)}%"></span>`).join('')}</div>
<div class="legend">${parts.map(p => `<span><i class="${p[2]}"></i>${esc(p[3])}: ${esc(formatDuration(p[1]))}</span>`).join('')}</div></div>` : '';
  return `${bar}<ol class="voyage">${head}</ol>${tail.length ? `<details><summary>Show ${formatInt(tail.length)} more ${plural(tail.length, 'entry', 'entries')}</summary><ol class="voyage">${tail.map(render).join('')}</ol></details>` : ''}`;
}

function meter(label, used, limit, formatter, unitNote) {
  const none = limit === null || limit === undefined;
  if (none) return `<div class="meter"><div class="lbl"><span>${esc(label)}</span><span>No limit configured · used ${esc(used === null ? UNAVAILABLE : formatter(used))}</span></div></div>`;
  if (used === null || used === undefined) return `<div class="meter"><div class="lbl"><span>${esc(label)}</span><span>Usage unknown of ${esc(formatter(limit))}</span></div></div>`;
  const p = percent(used, limit);
  return `<div class="meter"><div class="lbl"><span>${esc(label)}</span><span>${esc(formatter(used))} of ${esc(formatter(limit))}${limit === 0 ? ' (zero budget)' : ''} · ${esc(p.label)}</span></div>
<div class="bar${p.over ? ' over' : ''}"><span style="width:${p.width}%"></span></div>${p.over ? `<div class="joke" style="color:var(--coral)">Over budget${unitNote ? ` (${esc(unitNote)})` : ''}.</div>` : ''}</div>`;
}

function ledger(report, a) {
  const s = a.session;
  const t = report.timing ?? {};
  const u = report.usage ?? {};
  const b = report.budgets ?? {};
  const row = (k, v) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`;
  const over = b.overshoot ?? {};
  const execution = [
    row('Configured duration', formatDuration(s.durationMs)), row('Elapsed wall-clock', formatDuration(s.elapsedMs)),
    row('Recorded work window', formatDuration(t.workWindowMs)), row('Scheduled idle window', formatDuration(t.idleWindowMs)),
    row('Unobserved', formatDuration(t.unobservedMs)), row('Session start', formatDateTime(s.startedAt)),
    row('Session finish', s.finishedAt ? formatDateTime(s.finishedAt) : 'Not finished'), row('Original deadline', formatDateTime(s.deadline)),
    row('Completed cycles', formatInt(report.completedCycles)), row('Recovery count', formatInt(t.restarts)),
    row('Delayed wake-ups', formatInt(t.lateWakeups)), row('Max wake-up delay', formatDuration(t.maxWakeDelayMs)),
    row('Stop reason', STOP[s.terminationReason] ?? 'None recorded')
  ].join('');
  const usage = [
    row('Repair attempts authorized', formatInt(report.repairs?.attempted)), row('Total tokens', formatInt(u.tokens)),
    row('Estimated cost (not billed)', formatUsdMicros(u.estimatedUsdMicros)), row('Subscription-covered estimate', formatUsdMicros(u.subscriptionCoveredUsdMicros)),
    row('Token budget overshoot', isCount(over.tokens) ? formatInt(over.tokens) : 'None recorded'),
    row('Spending overshoot', isCount(over.usdMicros) ? formatUsdMicros(over.usdMicros) : 'None recorded')
  ].join('');
  const attempts = report.repairs?.attempted;
  const meters = meter('Attempts', isCount(attempts) ? attempts : null, b.maxAttempts, formatInt, '')
    + meter('Tokens', isCount(u.tokens) ? u.tokens : null, b.maxTokens, formatInt, 'tokens')
    + meter('Estimated spend', isCount(u.estimatedUsdMicros) ? u.estimatedUsdMicros : null, b.maxUsdMicros, formatUsdMicros, 'USD');
  return `<div class="grid2"><div class="box ledger"><span class="stamp">Execution</span><dl class="kv">${execution}</dl></div>
<div class="box ledger"><span class="stamp">AI usage</span><dl class="kv">${usage}</dl>${meters}
<p class="joke" style="color:var(--muted)">Input, output and cached token splits are not carried in the sanitized report.</p></div></div>`;
}

function previous(report, a, ids) {
  const seen = new Set();
  const rows = a.previous.filter(p => { const key = p?.pullNumber ?? p?.publicationRunId; if (seen.has(key)) return false; seen.add(key); return true; });
  if (!rows.length) return '<div class="box empty"><h3>Nothing under watch</h3><p>No earlier pull request was monitored in this session.</p></div>';
  return `<div class="prev">${rows.map(pub => {
    const f = prFacts(pub, ids.links);
    return `<div class="mini"><span class="free">WATCHED</span><div class="rule">${f.number ? `PR #${f.number}` : 'PR'}</div>
<p>State ${badge(f.state ?? 'unavailable')}<br>Actions ${badge(f.github)}<br>SonarQube ${badge(f.sonar)}</p>
<code>${f.commit ?? UNAVAILABLE}</code>
<p class="joke">Observed ${esc(formatDateTime(f.observed))} · ${formatInt(pub?.observations)} ${plural(pub?.observations, 'observation')}</p>
<p>${prLinks(f)}</p></div>`;
  }).join('')}</div><p class="keep">// closed does not mean merged, and merged does not mean the finding is resolved on main. Main resolution: unverified.</p>`;
}

function atLarge(report, a) {
  const d = a.lastDiscovery;
  const items = [
    ['Eligible', d ? formatInt(d.eligible) : UNAVAILABLE, 'At the latest discovery poll'],
    ['Excluded', d ? formatInt(d.excluded) : UNAVAILABLE, 'Not eligible under policy at that poll'],
    ['Already attempted', d ? formatInt(d.historyExcluded) : UNAVAILABLE, 'Excluded because history shows an earlier attempt'],
    ['Selected this session', formatInt(report.findings?.uniqueSelected), 'Findings DawnPR chose to repair'],
    ['PRs observed', formatInt(a.pubs.filter(p => p.observations > 0).length), 'Distinct new and historical pull requests'],
    ['Blocked by policy', UNAVAILABLE, 'Not recorded in the sanitized report']
  ];
  return `<div class="mini-wrap">${items.map(([k, v, note], i) => `<div class="mini"><span class="free">${esc(k.toUpperCase())}</span>
<div class="rule num">${esc(v)}</div><p>${esc(note)}</p><span class="joke">${esc(EVENT_JOKES[i % EVENT_JOKES.length])}</span></div>`).join('')}</div>`;
}

function shipLog(report, a) {
  const s = a.session;
  const e = (k, v) => `<div class="box entry"><span class="who">${esc(k)}</span><p>${v}</p></div>`;
  const code = v => `<code>${esc(v)}</code>`;
  const mon = report.monitoring ?? {};
  const entries = [
    e('Overnight run ID', code(safeToken(s.runId) ?? UNAVAILABLE)),
    e('Baseline', `${code(shortSha(s.baselineCommit) ?? UNAVAILABLE)} on ${code(safeToken(s.branch) ?? UNAVAILABLE)}`),
    e('Final status', esc(STOP[s.terminationReason] ?? 'No final status recorded')),
    e('Window', `${esc(formatDateTime(s.startedAt))} → ${esc(s.finishedAt ? formatDateTime(s.finishedAt) : 'not finished')}`),
    e('Monitoring', `${formatInt(mon.observations)} ${plural(mon.observations, 'observation')} · ${formatInt(mon.invalid)} invalid · ${formatInt(mon.skipped)} skipped`),
    e('Recovery events', formatInt(report.timing?.restarts))
  ].join('');
  const cycles = a.cycles.slice(0, 100);
  const ids = cycles.map((c, i) => `<div><b>Cycle ${i + 1}</b> · ${esc(c?.status ?? 'unknown')}<br>`
    + ['runId', 'planningRunId', 'repairRunId', 'verificationRunId', 'publicationRunId'].map(k => `${esc(k.replace('RunId', '').replace('run', 'cycle'))} ${code(safeToken(c?.[k]) ?? UNAVAILABLE)}`).join('<br>')
    + '</div>').join('');
  const details = cycles.length ? `<details><summary>Technical identifiers (${formatInt(a.cycles.length)} ${plural(a.cycles.length, 'cycle')})</summary><div class="ids">${ids}</div>${a.cycles.length > 100 ? '<p>First 100 cycles shown. See report.json for all.</p>' : ''}</details>` : '';
  return `<div class="log">${entries}</div>${details}`;
}

// ---- template -----------------------------------------------------------------------------------
const PLACEHOLDER = /\{\{\{([a-z_]+)\}\}\}/g;

export function placeholders(template) {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map(m => m[1]))];
}

// Single pass: substituted content is never scanned again, so report data cannot inject placeholders.
export function fillTemplate(template, values) {
  const used = placeholders(template);
  const missing = used.filter(name => typeof values[name] !== 'string');
  if (missing.length) throw new Error('Report template has unresolved placeholders');
  return template.replace(PLACEHOLDER, (_, name) => values[name]);
}

export function renderReport(report, template, { ruleDescription, demo = false } = {}) {
  if (!report || report.schemaVersion !== 1 || typeof report.session !== 'object' || typeof template !== 'string') {
    throw new Error('Cannot render an invalid report');
  }
  const a = analyse(report);
  const ids = identity(report);
  const [, lead, short, bubble] = verdict(report, a);
  const orders = buildOrders(report, a, ids);
  const s = a.session;
  const b = bounties(report, a, ids, ruleDescription);
  const facts = [
    `Repository <b>${esc(ids.repository ?? UNAVAILABLE)}</b>`, `Branch <b>${esc(safeToken(s.branch) ?? UNAVAILABLE)}</b>`,
    `Baseline <b>${esc(shortSha(s.baselineCommit) ?? UNAVAILABLE)}</b>`, `New PRs <b>${formatInt(a.fresh.length)}</b>`,
    `Action items <b>${formatInt(orders.count)}</b>`, `Elapsed <b>${esc(formatDuration(s.elapsedMs))}</b>`,
    `Evidence <b>${esc(({ complete: 'complete', gaps: 'has gaps', incomplete: 'incomplete' })[s.evidence] ?? UNAVAILABLE)}</b>`
  ];
  const tldr = `<b>TL;DR</b> · ${formatInt(report.repairs?.verified)} regression-verified ${plural(report.repairs?.verified, 'repair')}, ${formatInt(a.fresh.length)} new ${plural(a.fresh.length, 'PR')}`
    + `${a.tests ? `, ${formatInt(a.tests.passed)}/${formatInt(a.tests.total)} candidate tests passed` : ''}. Merge decisions are yours.`
    + `${a.fresh.length || a.previous.length ? ' Not proven: that SonarQube considers any finding gone from main.' : ''}`;
  const values = {
    title: esc(`DawnPR · Morning Brief · ${formatDay(s.startedAt)}`),
    description: esc(`DawnPR overnight maintenance report: ${lead}`),
    masthead: esc(`MORNING EDITION · ${formatDay(s.startedAt)} · IST`),
    demo_banner: demo ? '<div class="demo" role="note">DEMO DATA — NOT LIVE EXECUTION EVIDENCE</div>' : '',
    stamp: esc(demo ? 'Demo data' : SESSION_STAMP[s.terminationReason] ?? 'Session not finished'),
    headline_short: esc(short), lead: esc(lead), bubble: esc(bubble), tldr,
    hero_meta: facts.map(f => `<span>${f}</span>`).join(''),
    orders: orders.html, stats: stats(report, a), panels: panels(report, a),
    bounty_sub: esc(b.sub), bounties: b.html, confession: confession(report, a), evidence: evidence(report, a),
    voyage: voyage(report), ledger: ledger(report, a), previous: previous(report, a, ids), atlarge: atLarge(report, a),
    log_sub: esc(`${formatInt(a.cycles.length)} ${plural(a.cycles.length, 'cycle')} · ${formatInt(report.timeline?.length)} timeline ${plural(report.timeline?.length, 'event')}`),
    shiplog: shipLog(report, a),
    footer: esc(`DawnPR · session ${safeToken(s.runId) ?? UNAVAILABLE} · ${formatDay(s.startedAt)} · evidence ${s.evidence ?? 'unavailable'} · elapsed ${formatDuration(s.elapsedMs)}`)
  };
  return fillTemplate(template, values);
}
