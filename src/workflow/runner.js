import { randomUUID } from 'node:crypto';
import { AgentWorkflowRunner } from '@future-agi/omega-core';
import { WorkflowPersistence } from './persistence.js';

const findings = [
  { findingId: 'SONAR-001', rule: 'javascript:S1871', file: 'fixture/price.js',
    line: 4, source: 'if (member) { return 10; } else { return 10; }' },
  { findingId: 'SONAR-002', rule: 'javascript:S1871', file: 'fixture/limit.js',
    line: 8, source: 'if (enabled) { return 25; } else { return 25; }' }
];

// Only fixture selectors enter Omega: its snapshots include the entire input.
function fixtureInput(input) {
  if (input?.task !== 'run-maintenance' || Object.keys(input).some(key => !['task', 'findingIndex'].includes(key))) {
    throw new Error('Invalid fixture input');
  }
  const selected = { task: 'run-maintenance' };
  if (Object.hasOwn(input, 'findingIndex')) {
    const index = input.findingIndex;
    if (!Number.isInteger(index) || !findings[index]) {
      throw new Error('Invalid fixture findingIndex');
    }
    selected.findingIndex = index;
  }
  return selected;
}

function planner(input) {
  return { finding: { ...findings[input.findingIndex ?? 0] } };
}

export function repairer({ finding } = {}) {
  const original = findings.find(item => item.findingId === finding?.findingId);
  if (!original || !Object.keys(original).every(key => original[key] === finding[key])) {
    throw new Error('Missing or invalid planner finding');
  }
  const body = finding.source.match(/\{ (return \d+;) \}/)?.[1];
  if (!body) throw new Error('Unsupported fixture branch');
  return {
    findingId: finding.findingId,
    change: { file: finding.file, line: finding.line, before: finding.source, after: body }
  };
}

export function reviewer({ findingId, change } = {}) {
  const original = findings.find(item => item.findingId === findingId);
  if (!original || !change?.before || !change.after || !change.file || !change.line) {
    throw new Error('Missing or invalid repairer proposal');
  }
  // Only eliminate a pure local boolean read with identical literal returns.
  const branches = /^if \((?:member|enabled)\) \{ (return \d+;) \} else \{ (return \d+;) \}$/.exec(original.source);
  const approved = Boolean(branches && branches[1] === branches[2] && change.after === branches[1]
    && change.before === original.source && change.file === original.file && change.line === original.line);
  return { findingId, approved };
}

const stages = [
  { name: 'planner', description: 'Select a fixture finding', execute: planner },
  { name: 'repairer', description: 'Collapse identical return branches', execute: repairer },
  { name: 'reviewer', description: 'Verify the target and both original return values', execute: reviewer }
];

const workflow = {
  id: 'dawnpr-fixture-workflow', name: 'DawnPR Fixture Workflow', version: '1.0.0',
  entryNodeIds: ['planner'], outputNodeId: 'reviewer',
  nodes: stages.map(({ name }, index) => ({
    id: name, kind: 'tool', config: {
      tool: name,
      inputFrom: index === 0 ? 'input' : `nodes.${stages[index - 1].name}.content`
    }
  })),
  edges: [
    { id: 'plan-repair', source: 'planner', target: 'repairer', kind: 'next' },
    { id: 'repair-review', source: 'repairer', target: 'reviewer', kind: 'next' }
  ]
};

async function execute(store, input, { onEvent, onCheckpointPublished, drain }, previous) {
  const events = [];
  const runner = new AgentWorkflowRunner({
    durability: 'sync', maxConcurrency: 1, journal: false,
    onCheckpoint(checkpoint, context) {
      const published = store.saveCheckpoint(checkpoint, context, input);
      return onCheckpointPublished?.({
        ...published, ...context, phase: checkpoint.phase,
        completedNodeIds: [...checkpoint.completedNodeIds], nextNodeIds: [...checkpoint.nextNodeIds]
      });
    },
    async onEvent(event) {
      const { kind, timestamp, workflowId, workflowRunId, traceId, nodeId, superstep } = event;
      const record = { kind, timestamp, workflowId, workflowRunId, traceId, nodeId, superstep };
      events.push(record);
      // Omega can include thrown handler messages in failed snapshots.
      try {
        await onEvent?.({ ...record });
      } catch {
        throw new Error('Workflow event handler failed');
      }
    }
  });
  for (const stage of stages) {
    runner.runtime.tools.register({ ...stage, inputSchema: { type: 'object' }, annotations: { readOnly: true } });
  }
  const result = previous
    ? await runner.resume(workflow, { input, drain }, { checkpoint: previous.checkpoint, runId: previous.workflowRunId })
    : await runner.run(workflow, { input, drain });
  return { runId: store.runId, result, events };
}

export async function startWorkflow(options = {}) {
  const { runId = randomUUID(), storageDir, input = { task: 'run-maintenance' } } = options;
  const selected = fixtureInput(input);
  const store = new WorkflowPersistence(storageDir, runId, workflow);
  return store.withOwnership(() => execute(store, selected, options), { create: true });
}

function continueRun(options, checkpointNumber) {
  const store = new WorkflowPersistence(options.storageDir, options.runId, workflow);
  return store.withOwnership(() => {
    // Discover the latest snapshot only after acquiring the writer lock.
    const previous = store.loadCheckpoint(checkpointNumber);
    const { phase, nextNodeIds } = previous.checkpoint;
    if (phase === 'finished' || (phase !== 'failed' && !nextNodeIds.length)) {
      throw new Error('Checkpoint has no remaining stages');
    }
    return execute(store, fixtureInput(previous.input), options, previous);
  });
}

export async function resumeWorkflow(options = {}) {
  // Preserve Phase 2A's explicit numbered fixture replay; normal recovery never
  // searches backwards for work when the latest checkpoint is terminal.
  if (options.checkpointNumber !== undefined) return replayWorkflow(options);
  return continueRun(options);
}

export async function replayWorkflow(options = {}) {
  if (!Number.isSafeInteger(options.checkpointNumber) || options.checkpointNumber < 1) {
    throw new Error('Invalid checkpoint number');
  }
  return continueRun(options, options.checkpointNumber);
}
