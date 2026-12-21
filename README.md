# DawnPR

**Wake up to small, tested pull requests. You decide what merges.**

DawnPR takes a task developers often postpone — working through a SonarQube backlog — and runs it on a schedule. Omega coordinates discovery, repair, verification and publication. Tirion edits a disposable checkout. DawnPR checks the actual changes and tests them before opening a pull request for human review.

[Watch the 2:12 demo](https://youtu.be/hfE2XYOBtQA) · [Open the Morning Brief](https://kianiket11.github.io/DawnPR/) · [Read the results](runs/evidence/morning-report.md) · [Inspect the timestamped log](runs/evidence/night-shift.log) · [Reproduce recovery](#reproduce-the-recovery-demo)

[GitHub Actions](https://github.com/Kianiket11/DawnPR/actions/workflows/build.yml) · [DawnPR SonarQube Cloud](https://sonarcloud.io/dashboard?id=Kianiket11_DawnPR) · [Evaluation sandbox](https://github.com/Kianiket11/DawnPR-Sandbox)

## What happened overnight

From **11:15 PM on December 20 to 5:45 AM on December 21, 2026 (IST)**, DawnPR ran unattended for 6 hours and 30 minutes. It discovered five distinct findings in a deliberately seeded repository. One already had a [pilot PR](https://github.com/Kianiket11/DawnPR-Sandbox/pull/1). Three more were attempted. The remaining finding stayed in planning when the attempt budget ran out.

| Finding | What changed | Result |
|---|---|---|
| S1764 · `src/tasks.js:17` | Tirion produced no eligible change. DawnPR rejected the empty repair before testing or publication. | No PR |
| S905 · `src/tasks.js:28` | Removed a sum whose result was discarded. | [PR #2](https://github.com/Kianiket11/DawnPR-Sandbox/pull/2/files) · 9/9 baseline and 9/9 candidate |
| S2201 · `src/validation.js:7` | Removed a redundant `trim()` call while keeping the trimmed-length check. | [PR #3](https://github.com/Kianiket11/DawnPR-Sandbox/pull/3/files) · 9/9 baseline and 9/9 candidate |

**26 discovery cycles, 75 PR observations, 3 repair attempts, 2 new PRs, 0 automatic merges.** The scheduler continued planning and monitoring for 23 cycles after the third attempt. It recorded 4 min 22.531 s in work windows and 6 h 25 min 37.478 s in scheduled idle windows. It recorded no restarts or observation gaps. The operator reports no intervention.

Tirion reported 79,467 tokens across the attempts. The subscription covered the estimated $0.160035 of inference usage. At the last observation, GitHub Actions had passed for all three PRs. The sandbox SonarQube PR gates reported `OK` without revision evidence, so DawnPR marked them **unverified**. Resolution on main and semantic correctness remain open for review.

- [Execution summary and source checksums](runs/evidence/execution-summary.json) · [317 timestamped events](runs/evidence/night-shift.log)
- [Standalone HTML snapshot](docs/index.html) — download and open locally to view the report offline.
- [Sandbox baseline](https://github.com/Kianiket11/DawnPR-Sandbox/commit/35ae24c5e2619736ba4e1941428eebfca7ae0937) · [DawnPR revision used for the run](https://github.com/Kianiket11/DawnPR/commit/45e1323)

## How a repair earns a PR

1. **Plan.** [Discovery](src/workflow/planning.js) matches the local commit, GitHub branch and SonarQube analysis. The [planner](src/workflow/planner.js) ranks eligible findings. [SQLite history](src/workflow/history.js) prevents competing cycles from claiming the same work.
2. **Repair.** The [repair workflow](src/workflow/repair.js) records intent before calling [headless Tirion](src/adapters/tirion.js). It allows one invocation per attempt in an independent [Git checkout](src/workspace/repository.js).
3. **Inspect.** DawnPR compares files with a trusted baseline, enforces the [change policy](src/workspace/policy.js) and generates the patch itself. This run allowed one approved JavaScript file and at most 100 added plus deleted lines.
4. **Verify.** The [verification workflow](src/workflow/verification.js) applies the patch to a fresh checkout and compares the same regression suite on baseline and candidate in [isolated Docker runs](src/adapters/regression.js).
5. **Publish and monitor.** Only explicit publication authorization allows the [publisher](src/workflow/publishing.js) to create a repair branch and PR. The [monitor](src/adapters/monitoring.js) checks the expected head commit and tracks GitHub and SonarQube independently.

The [scheduler](src/workflow/overnight.js) starts sequential [Omega cycles](src/workflow/nightshift.js). [Persistence](src/workflow/persistence.js) saves checkpoints and uses exclusive SQLite ownership during recovery. Uncertain external operations require reconciliation. A detached Git checkout alone does not provide OS-level isolation.

## Known limitations

- The overnight run completed without restarts. Crash recovery was
  demonstrated separately using deterministic fixture stages and
  real worker processes.
- Both published repairs passed regression testing and GitHub Actions.
  SonarQube returned an OK quality gate, but insufficient revision
  evidence prevented independent attribution to the exact PR commits.
  Resolution on the sandbox's main branch remains unverified.
- The three-attempt limit stopped further repairs. Neither the token
  nor the estimated cost ceiling was reached. Discovery and monitoring
  continued until the scheduled deadline.
- The evaluation used a deliberately seeded sandbox repository.
  All generated pull requests remain subject to human review.

## Merge safeguards

After the overnight demonstration, branch protection was enabled
on the sandbox's main branch. Pull requests must be up to date
and pass the required Tests and SonarQube workflow before merging.
These protections also apply to repository administrators.
DawnPR never merges changes automatically.

## Reproduce the recovery demo

Use macOS or Linux with Git, Node.js 22.18 or newer and npm. The tests and demo need no provider credentials.

```sh
git clone https://github.com/Kianiket11/DawnPR.git
cd DawnPR
npm ci
npm test
npm run demo:crash
```

The supervisor runs an uninterrupted baseline, then kills a separate worker with `SIGKILL` after the repair checkpoint. A new worker resumes from the saved Omega checkpoint. Check the printed evidence directory and the three `PASS` lines.

- The planner, repairer and reviewer each start once in the interrupted run.
- The reviewer runs in a new process and the saved repair checkpoint stays unchanged.
- The recovered output matches the uninterrupted baseline.

Run `npm run coverage` for a coverage summary and `coverage/lcov.info`. The [CI workflow](.github/workflows/build.yml) generates coverage before scanning and waits for the quality gate.

[Recorded recovery demonstration](evidence/recovery/README.md) · [18 events](evidence/recovery/events.jsonl)

The demo uses offline fixture stages and real worker processes. The overnight run was separate. The demo does not establish recovery of a live editable checkout.

## Inspect live findings

The [discovery CLI](scripts/discover.js) reads unresolved findings and quality gate conditions. To inspect the public evaluation repository, run either command from the DawnPR directory.

```sh
npm run discover -- --project Kianiket11_DawnPR-Sandbox --branch main
npm run --silent discover -- --project Kianiket11_DawnPR-Sandbox --branch main --json
```

A successful query exits with code 0 even when the target fails its gate. For automation, inspect `qualityGate.status` and `qualityGate.failedConditions`. The sandbox contains deliberately seeded examples. Its findings can change with the analyzed revision and rule profile.

Discovery is anonymous by default. For a private project, supply `SONARQUBE_TOKEN` through the environment and add `--auth`. Only use a trusted SonarQube origin with credentials. Keep tokens out of command arguments, Git and published logs.

## Run your own schedule

Requires Node.js >=22.18.0. Tested locally with Node.js v26.15.1
on macOS ARM64 and in GitHub Actions with Node.js v26.14.0.

Live repair and publishing currently target only the evaluation sandbox. Use an authorized machine with Git, a configured Tirion CLI, Docker and a trusted preloaded verification image matching the committed lockfile. See [verification setup](VERIFICATION.md). Set `DAWNPR_VERIFY_IMAGE` to the local image ID. Supply credentials only through the environment.

For a **monitoring-only rehearsal**, start from the DawnPR repository root with the sandbox in a sibling directory. The example reads live providers and writes local evidence. It authorizes zero repairs and no publication.

```sh
git clone https://github.com/Kianiket11/DawnPR-Sandbox.git ../DawnPR-Sandbox
BASELINE=$(git -C ../DawnPR-Sandbox rev-parse HEAD)
npm run overnight -- \
  --repo ../DawnPR-Sandbox \
  --repository Kianiket11/DawnPR-Sandbox \
  --project Kianiket11_DawnPR-Sandbox \
  --branch main --baseline "$BASELINE" \
  --execute --duration 10m --interval 2m --max-attempts 0 --json
```

Skip the clone if you already have the checkout. Confirm its HEAD matches the current analyzed main revision. A fresh installation has no prior local publication history to monitor.

The recorded schedule used `--duration 390m --interval 15m --max-attempts 3 --max-tokens 120000 --max-usd-micros 2000000` and explicit `--publish`. Positive attempt limits permit real Tirion usage. Publishing requires sandbox write access.

### Overnight scheduling

`npm run overnight -- --repo PATH --repository Kianiket11/DawnPR-Sandbox --project Kianiket11_DawnPR-Sandbox --branch main --baseline FULL_SHA --execute --duration 6h --interval 15m --max-attempts 3 --max-usd-micros 5000000 --max-tokens 100000 --json`

Duration and interval accept seconds or `s`, `m`, `h` suffixes. Defaults: six hours, 15 minutes between cycles, one attempt, no spending or token cap. Add `--publish` to authorize GitHub writes separately. The single-cycle prerequisites below apply. After a limit or unknown metered usage, discovery continues read-only. Limits are checked **before** each invocation, not enforced by the provider: one call may overshoot. Failed calls count. Unknown totals are `null`.

After interruption, use `npm run overnight -- --repo PATH --resume RUN_ID --execute --json`, repeating `--publish` only if originally authorized. The original deadline, target, limits and authorization are pinned. SIGINT/SIGTERM stop the schedule. `runs/<RUN_ID>/` holds `schedule.json`, `activity.jsonl` and the terminal `summary.json`. Ambiguous work requires reconciliation. Test schedules use simulated time, not evidence of a live overnight run.

#### Read-only PR monitoring

Overnight cycles also check validated historical and newly published DawnPR PRs, even during discovery-only operation. No extra flags are required. The monitor makes GET requests only, after the cycle decision, at discovery intervals (at most once per minute except for new publications). It respects the existing deadline, cancellation and provider backoff. It checks the eight highest PR numbers and records omissions.

GitHub checks require the expected sandbox PR, head branch and commit. The latest run and attempt per linked `pull_request` workflow count; incomplete pages (over 100 runs) or more than eight workflows are unverified. A SonarQube PR gate needs an exact revision in the same response. A reported `OK` without revision proof is **unverified**, never proof of resolution on main. Outcomes include `pending`, `passed`, `failed`, `cancelled`, `stale`, `unavailable`, `rate_limited` and `unverified`.

`activity.jsonl` records `pr_observed` events and sweep gaps. `summary.json` contains the latest observations, counts across observations, cycle outcomes and timing. Resume skips committed observations for that cycle. `elapsedMs` is wall time: work and idle windows are intervals between recorded events, not proof of continuous activity. Time from the last record to resume is unobserved; exact downtime is unknown.

### Single-cycle nightshift

`npm run nightshift -- --repo PATH --repository Kianiket11/DawnPR-Sandbox --project Kianiket11_DawnPR-Sandbox --branch main --baseline FULL_SHA --execute --json`

Use an external checkout and a full baseline SHA. The cycle uses `SONARQUBE_TOKEN` and `GITHUB_TOKEN` from the environment, and the existing Docker verification setup. It stops after regression verification unless you also pass `--publish` (requires `GITHUB_TOKEN`). A PR still requires human review.

Resume with `npm run nightshift -- --repo PATH --resume RUN_ID --execute --json`, repeating `--publish` only if originally authorized. Use the same checkout and limits. `runs/<RUN_ID>/cycle.json` records the decision. A later read-only confirmation of an ambiguous publication is saved separately in `reconciliation.json`. Other unresolved operations require manual reconciliation.

### Morning reports

From the repository root, replace `OVERNIGHT_RUN_ID` with the overnight schedule ID, not a child cycle ID:

```sh
npm run report -- --run-id OVERNIGHT_RUN_ID
npm run --silent report -- --run-id OVERNIGHT_RUN_ID --json
npm run report -- --run-id OVERNIGHT_RUN_ID --html
```

The default is a short summary. `--json` sends just the versioned report to stdout with npm’s `--silent`. `--html` writes `reports/OVERNIGHT_RUN_ID/morning-report.html` and `report.json` from the same snapshot. Open the HTML locally or print to PDF. The page works offline; following provider links requires network access. HTML times use Asia/Kolkata (IST); JSON retains exact UTC timestamps.

The CLI reads `runs/` without resuming workflows or contacting providers. The reusable API is `aggregateReport({ storageDir, runId })`. Invalid evidence fails without partial JSON. Output directories must be private (0700), files are 0600. Keep the hidden `.dawnpr-report.json` integrity manifest with the pair. Regeneration refuses symlinks, unrelated files or edited reports. A generation is published by directory rename, not two file replacements. After a hard interruption the public directory may temporarily be absent. Once no writer is running, inspect and move aside any `.RUN_ID.staging` directory, leave `.RUN_ID.previous` intact and rerun the command.

For **DEMO DATA** only, run `node scripts/report-preview.js` and open `.preview/demo.html`, `demo-failure.html`, `demo-historical.html` or `demo-reconciliation.html` in that directory. These synthetic previews do not use execution evidence. Both `.preview/` and `reports/` are ignored by Git.

A selected finding may never be attempted. Regression success is not semantic approval; publication does not establish current review status. Monitoring counts observations, not new PRs, and reports the latest recorded results, not live status. A passing PR gate does not establish resolution on main.

Schema version 1 separates per-cycle discovery counts from unique findings and distinguishes session publications from historical observations. `null` means unknown. Times are recorded windows, not proof of continuous operation. An unfinished schedule with an intact journal is marked incomplete. Local checksums detect corruption, not deliberate replacement of the entire evidence set. Reports are limited to 512 cycles, 20,000 events, a 16 MiB journal and 8 MiB of JSON.

The public exports omit raw checkpoints, lock files, credentials and private run directories. Generating a new report requires the original local evidence. To inspect the recorded run, use the linked snapshot or exported log.

## Development tools

Built for [WeMakeDevs Night Shift](https://www.wemakedevs.org/hackathons/nightshift). Tirion was the primary coding tool for the workflows, adapters, scheduler, verification, reporting and tests. It also generated repair candidates during live execution.

ChatGPT assisted with architecture, implementation guidance, debugging, review, documentation and evidence preparation. Claude assisted with the Morning Brief design and initial HTML renderer. Tirion integrated and tested the renderer against the scheduler.

## License

[MIT](LICENSE)
