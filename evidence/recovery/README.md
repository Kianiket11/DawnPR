# DawnPR — Crash Recovery Evidence

## Objective

Demonstrate that a native Omega workflow can recover from a forced process termination without repeating completed stages.

## Reproduce locally

From the repository root:

```bash
npm run demo:crash
```

The demonstration uses deterministic offline fixtures and requires macOS or Linux.

## Recorded execution

Date: 20 December 2026

| Event | UTC timestamp | Process |
|---|---|---|
| Planner started | 17:18:43.662 | 90195 |
| Checkpoint 1 published | 17:18:43.675 | 90195 |
| Repairer started | 17:18:43.680 | 90195 |
| Checkpoint 2 published | 17:18:43.686 | 90195 |
| SIGKILL confirmed | 17:18:43.693 | 90195 |
| Reviewer started | 17:18:44.152 | 90196 |
| Checkpoint 3 published | 17:18:44.166 | 90196 |
| Final checkpoint published | 17:18:44.171 | 90196 |

## Recovery boundary

Checkpoint 2 recorded the planner and repairer as completed, with the reviewer as the next executable stage.

The supervisor confirmed termination of the original worker. A new worker recovered from the persisted checkpoint and executed only the remaining reviewer stage.

Checkpoint 2 SHA-256:

```text
66885f1ae02434b5cc1a9b6126e7f0a6855042095f013b0aff6194dd50dcb1c6
```

## Results

| Metric | Result |
|---|---|
| Planner executions | 1 |
| Repairer executions | 1 |
| Reviewer executions | 1 |
| Repeated completed stages | 0 |
| Termination to reviewer start | 459 ms |
| Checkpoint integrity | Preserved |
| Final workflow status | Succeeded |
| Output matches uninterrupted baseline | Yes |

## Evidence

- [Timestamped execution events](events.jsonl)
- [SHA-256 checksums](SHA256SUMS.txt)
- [Crash demonstration implementation](../../src/workflow/crash-demo.js)
- [Persistence implementation](../../src/workflow/persistence.js)

## Scope

This controlled demonstration uses real operating-system processes, SIGKILL and persistent native Omega checkpoints with deterministic fixture stages.

The separate live overnight execution completed without a recorded restart. Its evidence is available in [the overnight evidence directory](../../runs/evidence/).

Live external operations with ambiguous outcomes require reconciliation before further execution.