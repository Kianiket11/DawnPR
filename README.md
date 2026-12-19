# DawnPR

[GitHub Actions](https://github.com/Kianiket11/DawnPR/actions/workflows/build.yml) · [SonarQube Cloud](https://sonarcloud.io/dashboard?id=Kianiket11_DawnPR) · [Evaluation repository](https://github.com/Kianiket11/DawnPR-Sandbox)

DawnPR is a [Night Shift](https://www.wemakedevs.org/hackathons/nightshift) project built with Tirion. The goal is to turn overnight SonarQube findings into small, tested patches for human review.

**What works today** — Query a live SonarQube project and run a reproducible Omega crash-recovery demo. These are separate commands. The demo uses fixture data. Live repair planning, unattended repairs, draft pull requests and overnight reporting are still in development.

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
