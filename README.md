# DawnPR

[GitHub Actions](https://github.com/Kianiket11/DawnPR/actions/workflows/build.yml) · [SonarQube Cloud](https://sonarcloud.io/dashboard?id=Kianiket11_DawnPR) · [Evaluation repository](https://github.com/Kianiket11/DawnPR-Sandbox)

DawnPR is a [Night Shift](https://www.wemakedevs.org/hackathons/nightshift) project built with Tirion. The goal is to turn overnight SonarQube findings into small, tested patches for human review.

**What works today** — Query SonarQube, run the offline Omega crash-recovery demo, or authorize one repair cycle or a bounded sequential schedule. Nothing merges automatically.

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

## Reproduce the recovery demo

Use macOS or Linux with Git, Node.js 22.18 or newer and npm. The tests and demo need no provider credentials.

```sh
git clone https://github.com/Kianiket11/DawnPR.git
cd DawnPR
npm ci
npm test
npm run demo:crash
```

The supervisor runs an uninterrupted baseline, then kills a separate worker with `SIGKILL` after the repair checkpoint. A new worker resumes the same Omega run. Check the printed evidence directory and the three `PASS` lines.

- The planner, repairer and reviewer each start once in the interrupted run.
- The reviewer runs in a new process and the saved repair checkpoint stays unchanged.
- The recovered output matches the uninterrupted baseline.

Run `npm run coverage` for a coverage summary and `coverage/lcov.info`. The [CI workflow](.github/workflows/build.yml) generates coverage before scanning and waits for the quality gate.

## Inspect live findings

The [discovery CLI](scripts/discover.js) reads unresolved findings and quality gate conditions. To inspect the public evaluation repository, run either command from the DawnPR directory.

```sh
npm run discover -- --project Kianiket11_DawnPR-Sandbox --branch main
npm run --silent discover -- --project Kianiket11_DawnPR-Sandbox --branch main --json
```

A successful query exits with code 0 even when the target fails its gate. For automation, inspect `qualityGate.status` and `qualityGate.failedConditions`. The sandbox contains deliberately seeded examples. Its findings can change with the analyzed revision and rule profile.

Discovery is anonymous by default. For a private project, supply `SONARQUBE_TOKEN` through the environment and add `--auth`. Only use a trusted SonarQube origin with credentials. Keep tokens out of command arguments, Git and published logs.

## Implementation boundaries

| Component | Responsibility |
| --- | --- |
| [Omega workflow](src/workflow/runner.js) | Hands fixture data from planner to repairer to reviewer. |
| [Persistence](src/workflow/persistence.js) | Saves checkpoints and uses a SQLite writer lock to prevent concurrent recovery of one run. |
| [Finding history](src/workflow/history.js) | Pass `history: true` to `startPlanning` or `startRepair` to enable history for that `storageDir`. Subsequent workflows detect `.finding-history/history.sqlite` automatically. Planning imports validated publications and previews the next finding; repair reserves it atomically. Reservations never expire, including after a crash. |
| [SonarQube adapter](src/adapters/sonarqube.js) | Fetches findings and gate results with bounded requests. |
| [Tirion adapter](src/adapters/tirion.js) | Runs a headless worker with execution limits and reports usage. |
| [Workspace](src/workspace/repository.js) and [policy](src/workspace/policy.js) | Inspect a detached checkout against trusted snapshots and allow only approved source paths. |

Git checkout isolation alone cannot contain arbitrary code. Stop the editor before inspecting changes. Workspace ownership and baseline snapshots currently live in the creating process. The fixture recovery demo does not establish recovery of a live repair workspace.

## Publishing evidence

Keep raw run directories, checkpoints, lock files and credentials local. The root `runs/evidence/` directory reserves three filenames for reviewed exports from a real run.

| File | Intended contents |
| --- | --- |
| `night-shift.log` | Timestamped events, handoffs, failures and recovery |
| `execution-summary.json` | Revisions, elapsed time, outcomes and measured usage |
| `morning-report.md` | Verified results, rejected changes and next actions |

Review each export for secrets, private paths and sensitive inputs before staging. Git ignore rules select filenames only. They do not sanitize contents. No overnight results are claimed here.

## License

[MIT](LICENSE)
