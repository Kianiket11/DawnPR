# Candidate regression verification

```
npm run verify -- --repo PATH --run-id REPAIR_RUN_ID --execute
```

Use `npm run --silent verify -- ... --json` for machine output. `--timeout SECONDS` sets the per-suite deadline (1–600, default 120). Only `--auth` reads `GITHUB_TOKEN` and `SONARQUBE_TOKEN` for provider checks. No credentials enter test containers. Live use rechecks GitHub and SonarQube before running either suite.

## Trusted prerequisites

Use a trusted local Linux Docker engine on `/var/run/docker.sock` with cgroup limits, default seccomp and read-only bind mounts. Set `DAWNPR_VERIFY_IMAGE` to the **local image ID** (`sha256:` and 64 lowercase hex digits) from a trusted, separately provisioned build. This operator-controlled image is part of the trust boundary. It must contain `/usr/bin/env`, GNU `/usr/bin/timeout`, `/usr/local/bin/node` (Node 26), and the exact baseline npm dependency tree in `/node_modules`, readable by UID 65534. No volumes, credentials, application or extra test files. Provision it from the pinned manifest and lockfile with lifecycle scripts disabled. Its `dawnpr.lock.sha256` label must equal the SHA-256 of the raw committed `package-lock.json`. The label binds the operator's image to the lock, not an audit of its contents. The verifier never builds, pulls, installs or uses host node_modules.

Both runs use the same image, fixed Node test discovery, read-only independent checkouts and isolated loopback only. A structured reporter compares test identities and counts; arbitrary logs are discarded. Test names must be stable. Treat regression success as evidence only, not semantic or SonarQube approval.

## Exit codes and recovery

- 0: `regression_passed`.
- 1: invocation/storage/ownership failure. 2: missing guard or invalid arguments.
- 3: rejected. Reasons distinguish invalid evidence, stale baseline or authorization, workspace/patch failures, dependency mismatch, baseline failure or candidate regression. Detail codes distinguish missing/changed/incomplete suites, failed tests, isolation unavailable, invalid reports, output limit, cancellation or timeout.
- 4: reconciliation required. Interrupted checkpoints, missing final records, cleanup errors or unconfirmed termination are not replayed. Check the Docker daemon for surviving `dawnpr-` containers before manual workspace cleanup.

`runs/verify-<SHA-256 of repair run ID>/verification.json` and native checkpoints are separate from repair evidence. Repeating a run ID reads the saved decision, never starts a new test or grants fresh authorization. Keep run storage private and trusted; checksums are not signatures.
