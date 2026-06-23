/**
 * pi-experiment-yp1w — WorkerRunController requiredToolReuse wiring e2e test.
 *
 * GOAL
 * ----
 * Prove that the PRODUCTION caller — auditRequiredToolsArtifactPresence in
 * WorkerRunController — reads requiredToolReuse from activeRun.state and passes
 * it as reuseRules into VerifierGateContext, so that a prelude-action
 * coding_standards event can satisfy the gate for a later formulate-plan action
 * without re-invocation.
 *
 * MUTATION TEST
 * -------------
 * This test goes RED if the production caller stops passing reuseRules to the
 * gate (e.g. if the `reuseRules` spread in auditRequiredToolsArtifactPresence
 * is removed). It does NOT merely test the gate internals.
 *
 * SHAPE
 * -----
 * - Cerdiwen-shaped state: Planning state with requiredToolReuse
 *   coding_standards: planning-coding-standards → formulate-plan.
 * - Prelude event recorded at planning-coding-standards action.
 * - Gate evaluated at formulate-plan action.
 * - PASS: reuseRules wired → coding_standards prelude satisfies formulate-plan.
 * - FAIL (mutation check): remove reuseRules from ctx → NEVER_INVOKED for coding_standards.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  auditRequiredToolsArtifactPresence,
  type RequiredToolAuditEntry,
} from '../src/extension/WorkerRunController.js';
import { RequiredToolAuditState } from '../src/core/vocabulary.js';
import { EventStore } from '../src/core/EventStore.js';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { ArtifactPaths } from '../src/core/ArtifactPaths.js';
import { PlanWriteSet } from '../src/core/PlanWriteSet.js';
import { TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION, type ToolEvidenceHandle } from '../src/core/ToolEvidenceHandle.js';
import { DomainEventName, ToolResultStatus } from '../src/constants/domain.js';
import type { ActiveRun } from '../src/extension/SessionTypes.js';
import type { SDLCState, TeammateAction } from '../src/core/domain/StateModels.js';
import type { RuntimeServices } from '../src/core/RuntimeServices.js';
import { asBeadId } from '../src/types/ids.js';

// ---------------------------------------------------------------------------
// Constants — mirrors the cerdiwen Planning state shape
// ---------------------------------------------------------------------------

const BEAD_ID = 'bd-yp1w-e2e' as ReturnType<typeof asBeadId>;
const STATE_ID = 'Planning';
const PRELUDE_ACTION_ID = 'planning-coding-standards';
const PROMPT_ACTION_ID = 'formulate-plan';
const TOOL_NAME = 'coding_standards';
const FINGERPRINT = 'sha256:yp1w-e2e-fingerprint';

// ---------------------------------------------------------------------------
// Minimal YAML config (no tool definitions needed, just valid schema)
// ---------------------------------------------------------------------------

function harnessYaml(): string {
  return `
settings:
  startState: Planning
  maxConcurrentSlots: 1
  handoverTemplate: test
  defaultModel: gpt-4
  worktreePolicy:
    default: never
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Planning:
    identity: { role: Planner, expertise: cerdiwen, constraints: [] }
    requiredTools: [coding_standards]
    requiredToolReuse:
      - tool: coding_standards
        sourceActionId: planning-coding-standards
        targetActionId: formulate-plan
    actions:
      - id: planning-coding-standards
        type: tool
        tool: coding_standards
      - id: formulate-plan
        type: prompt
        prompt: Do the plan.
    transitions:
      SUCCESS: done
      FAILURE: Planning
`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a PASSED ToolEvidenceHandle recorded in the prelude action. */
function makePrelHandle(artifactPath: string, toolOutputRoot: string): ToolEvidenceHandle {
  return {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: TOOL_NAME,
    invocationId: `inv-${TOOL_NAME}-${PRELUDE_ACTION_ID}`,
    runStatus: 'PASSED',
    semanticArtifactPath: artifactPath,
    toolOutputRoot,
    summaryMode: 'none',
    noSummaryReason: 'yp1w e2e fixture',
    admittedHarnessFingerprint: FINGERPRINT,
    admittedExecutionBoundary: `bead:${BEAD_ID}/state:${STATE_ID}/action:${PRELUDE_ACTION_ID}`,
  };
}

// ---------------------------------------------------------------------------
// Test harness — real EventStore + real ArtifactPaths + real PlanWriteSet
// ---------------------------------------------------------------------------

interface Harness {
  projectRoot: string;
  tmpDir: string;
  store: EventStore;
  services: Pick<RuntimeServices, 'projectRoot' | 'eventStore' | 'artifactPaths' | 'planWriteSet'>;
  planningState: SDLCState;
  formAction: TeammateAction;
}

function makeHarness(): Harness {
  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yp1w-e2e-')));
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yp1w-e2e-artifacts-')));

  fs.writeFileSync(path.join(projectRoot, 'harness.yaml'), harnessYaml());
  const configLoader = new ConfigLoader(undefined, projectRoot);
  const store = new EventStore(configLoader, undefined, undefined, projectRoot);
  store.setSessionId(`test-${process.pid}-${Math.random().toString(36).slice(2)}`);

  const artifactPaths = new ArtifactPaths(configLoader, undefined, projectRoot);
  const planWriteSet = new PlanWriteSet(configLoader, artifactPaths, projectRoot);

  // Load the Planning state config from the harness config.
  const config = configLoader.load();
  const planningState = config.states['Planning'] as SDLCState;

  const formAction: TeammateAction = {
    id: PROMPT_ACTION_ID,
    type: 'prompt',
    prompt: 'Do the plan.',
  };

  const services = {
    projectRoot,
    eventStore: store,
    artifactPaths,
    planWriteSet,
  } as Pick<RuntimeServices, 'projectRoot' | 'eventStore' | 'artifactPaths' | 'planWriteSet'>;

  return { projectRoot, tmpDir, store, services, planningState, formAction };
}

function makeActiveRun(h: Harness): ActiveRun {
  return {
    beadId: BEAD_ID,
    stateId: STATE_ID,
    state: h.planningState,
    action: h.formAction,
    requiredItems: [],
    startedAt: Date.now(),
    checkpointAccepted: false,
    parentSequenceCompleted: false,
    completedActionIds: [],
    worklogManager: { flush: async () => {}, append: async () => {} } as unknown as import('../src/core/WorklogManager.js').WorklogManager,
  };
}

// ---------------------------------------------------------------------------
// SUITE 1: reuseRules wired → prelude satisfies gate (PASS)
// ---------------------------------------------------------------------------

describe('WorkerRunController.auditRequiredToolsArtifactPresence: requiredToolReuse wired (yp1w)', () => {
  let h: Harness;

  beforeEach(() => { h = makeHarness(); });
  afterEach(() => {
    fs.rmSync(h.projectRoot, { recursive: true, force: true });
    fs.rmSync(h.tmpDir, { recursive: true, force: true });
  });

  it('PASS: prelude coding_standards event satisfies formulate-plan gate via state.requiredToolReuse', async () => {
    // Write the artifact inside tmpDir so semanticArtifactPath is valid.
    const artifactPath = path.join(h.tmpDir, 'coding-standards.json');
    fs.writeFileSync(artifactPath, JSON.stringify({ rules: ['no-any'] }));

    const handle = makePrelHandle(artifactPath, h.tmpDir);

    // Record the event at the PRELUDE action (planning-coding-standards), not at formulate-plan.
    await h.store.record(DomainEventName.PROJECT_TOOL_SUCCEEDED, {
      beadId: BEAD_ID,
      stateId: STATE_ID,
      actionId: PRELUDE_ACTION_ID,
      tool: TOOL_NAME,
      status: ToolResultStatus.PASSED,
      outputFile: artifactPath,
      evidenceHandle: handle,
    });

    const activeRun = makeActiveRun(h);
    // Set the current fingerprint to match the handle.
    const audit = await auditRequiredToolsArtifactPresence(
      activeRun,
      [TOOL_NAME],
      h.services as RuntimeServices,
      FINGERPRINT  // currentHarnessFingerprint
    );

    const entry = audit.entries.find((e: RequiredToolAuditEntry) => e.name === TOOL_NAME);
    expect(entry, 'audit entry for coding_standards must exist').toBeDefined();
    expect(entry!.state, `coding_standards must be PASSED via reuse; blockingEvidence: ${audit.blockingEvidence.join(' | ')}`).toBe(RequiredToolAuditState.PASSED);
    expect(audit.blockingEvidence).toHaveLength(0);
  });

  it('FAIL without reuseRules: prelude event at planning-coding-standards is NOT found at formulate-plan (NEVER_INVOKED)', async () => {
    // This test proves the production wiring is load-bearing: if reuseRules were NOT passed,
    // the gate would look for coding_standards at formulate-plan (not found) → NEVER_INVOKED.
    const artifactPath = path.join(h.tmpDir, 'coding-standards.json');
    fs.writeFileSync(artifactPath, JSON.stringify({ rules: ['no-any'] }));

    const handle = makePrelHandle(artifactPath, h.tmpDir);

    // Record event at PRELUDE action only — no event at formulate-plan.
    await h.store.record(DomainEventName.PROJECT_TOOL_SUCCEEDED, {
      beadId: BEAD_ID,
      stateId: STATE_ID,
      actionId: PRELUDE_ACTION_ID,
      tool: TOOL_NAME,
      status: ToolResultStatus.PASSED,
      outputFile: artifactPath,
      evidenceHandle: handle,
    });

    // Simulate a state WITHOUT requiredToolReuse (should fail).
    const stateWithoutReuse: SDLCState = { ...h.planningState, requiredToolReuse: undefined };
    const activeRun: ActiveRun = {
      ...makeActiveRun(h),
      state: stateWithoutReuse,
    };

    const audit = await auditRequiredToolsArtifactPresence(
      activeRun,
      [TOOL_NAME],
      h.services as RuntimeServices,
      FINGERPRINT
    );

    const entry = audit.entries.find((e: RequiredToolAuditEntry) => e.name === TOOL_NAME);
    // Without reuseRules, the gate looks at formulate-plan (no event there) → NEVER_INVOKED.
    expect(entry!.state).toBe(RequiredToolAuditState.NEVER_INVOKED);
    expect(audit.blockingEvidence.length).toBeGreaterThan(0);
  });
});
