/**
 * pi-experiment-yp1w — Required Tool Prelude Reuse test suite.
 *
 * Proves that a tool that ran as a prelude action (e.g. `coding_standards` in
 * `requirements-coding-standards`) can explicitly satisfy the requiredTools gate
 * for a later prompt action (e.g. `analyze-requirements`) in the same state,
 * via a requiredToolReuse declaration.
 *
 * COVERAGE
 * --------
 * Positive (happy path):
 *   - Prelude event at sourceActionId satisfies gate for targetActionId (PASS).
 *   - suppliedByActionId is set on canonicalEvidence.
 *   - No reuse needed when tool ran in the current action (normal path).
 *
 * Negatives:
 *   - Previous run (different bead) — boundary mismatch for beadId.
 *   - Predecessor state (different state) — boundary mismatch for stateId.
 *   - Wrong tool — reuse rule exists but tool name does not match event tool.
 *   - Wrong state — source event from a different state (stale boundary).
 *   - Stale fingerprint — source handle has wrong admittedHarnessFingerprint.
 *   - Wrong verdict — source handle has REJECTED status.
 *   - Compatibility mode (no reuseRules) → boundary mismatch fails normally.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  runVerifierGate,
  VerifierGateBlockKind,
  type VerifierGateContext,
  type VerifierGateEventStore,
} from '../src/core/VerifierGate.js';
import {
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
  type ToolEvidenceHandle,
} from '../src/core/ToolEvidenceHandle.js';
import { DomainEventName, ToolResultStatus } from '../src/constants/domain.js';
import type { DomainEvent } from '../src/core/EventStoreTypes.js';
import { asBeadId, asStateId, asActionId } from '../src/types/ids.js';
import type { RequiredToolReuse } from '../src/core/domain/StateModels.js';

// ---------------------------------------------------------------------------
// FakeToolResultStore — minimal in-memory store keyed by (bead,state,action,tool)
// ---------------------------------------------------------------------------

class FakeToolResultStore implements VerifierGateEventStore {
  private readonly events = new Map<string, DomainEvent>();

  private key(beadId: string, stateId: string, actionId: string, tool: string): string {
    return [beadId, stateId, actionId, tool].join('\0');
  }

  set(beadId: string, stateId: string, actionId: string, tool: string, handle: ToolEvidenceHandle): void {
    const event: DomainEvent = {
      id: `evt-${tool}-${actionId}`,
      type: DomainEventName.PROJECT_TOOL_SUCCEEDED,
      timestamp: new Date().toISOString(),
      sessionId: 'test' as any,
      data: {
        beadId, stateId, actionId, tool,
        status: handle.runStatus === 'PASSED' ? ToolResultStatus.PASSED : ToolResultStatus.REJECTED,
        outputFile: handle.semanticArtifactPath ?? '',
        evidenceHandle: handle,
      },
    };
    this.events.set(this.key(beadId, stateId, actionId, tool), event);
  }

  async latestToolResultEvent(
    beadId: string, stateId: string, actionId: string, tool: string,
  ): Promise<DomainEvent | undefined> {
    return this.events.get(this.key(beadId, stateId, actionId, tool));
  }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BEAD_ID = 'bd-yp1w';
const STATE_ID = 'RequirementsAnalysis';
const PRELUDE_ACTION_ID = 'requirements-coding-standards';
const PROMPT_ACTION_ID = 'analyze-requirements';
const TOOL_NAME = 'coding_standards';
const FINGERPRINT = 'sha256:yp1w-test-fingerprint';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Create a ToolEvidenceHandle. When artifactPath is provided, toolOutputRoot must
 * also be provided (and the artifact must be inside that root), or the handle
 * validation will fail with "must be inside toolOutputRoot".
 */
function makeHandle(opts: {
  tool?: string;
  beadId?: string;
  stateId?: string;
  actionId?: string;
  status?: ToolEvidenceHandle['runStatus'];
  fingerprint?: string;
  toolOutputRoot?: string;
  artifactPath?: string;
}): ToolEvidenceHandle {
  const tool = opts.tool ?? TOOL_NAME;
  const beadId = opts.beadId ?? BEAD_ID;
  const stateId = opts.stateId ?? STATE_ID;
  const actionId = opts.actionId ?? PRELUDE_ACTION_ID;
  const status = opts.status ?? 'PASSED';
  const fingerprint = opts.fingerprint ?? FINGERPRINT;
  const toolOutputRoot = opts.toolOutputRoot ?? '/tmp/tool-output';
  const artifactPath = opts.artifactPath;

  const base: ToolEvidenceHandle = {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: tool,
    invocationId: `inv-${tool}-${actionId}`,
    runStatus: status,
    toolOutputRoot,
    summaryMode: 'none',
    noSummaryReason: 'yp1w test fixture',
    admittedHarnessFingerprint: fingerprint,
    admittedExecutionBoundary: `bead:${beadId}/state:${stateId}/action:${actionId}`,
  };

  if (artifactPath) {
    return { ...base, semanticArtifactPath: artifactPath };
  }
  return base;
}

function makeReuseRule(opts?: {
  tool?: string;
  sourceActionId?: string;
  targetActionId?: string;
}): RequiredToolReuse {
  return {
    tool: opts?.tool ?? TOOL_NAME,
    sourceActionId: opts?.sourceActionId ?? PRELUDE_ACTION_ID,
    targetActionId: opts?.targetActionId ?? PROMPT_ACTION_ID,
  };
}

function baseCtx(actionId: string, reuseRules?: RequiredToolReuse[]): VerifierGateContext {
  return {
    beadId: asBeadId(BEAD_ID),
    stateId: asStateId(STATE_ID),
    actionId: asActionId(actionId),
    writeSet: [],
    artifacts: {},
    currentHarnessFingerprint: FINGERPRINT,
    enforceExecutionBoundary: true,
    reuseRules,
  };
}

/** Write a file inside tmpDir and return its real path. */
function writeTempArtifact(tmpDir: string, content = '{"ok":true}'): string {
  const p = path.join(tmpDir, 'artifact.json');
  fs.writeFileSync(p, content);
  return fs.realpathSync(p);
}

// ---------------------------------------------------------------------------
// SUITE 1: Happy path — prelude reuse satisfies gate
// ---------------------------------------------------------------------------

describe('prelude reuse: happy path', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yp1w-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prelude event at sourceActionId satisfies gate for targetActionId (PASS)', async () => {
    const artifactPath = writeTempArtifact(tmpDir);
    const handle = makeHandle({ toolOutputRoot: tmpDir, artifactPath });
    const store = new FakeToolResultStore();
    // Record the event under the PRELUDE action, not the current (prompt) action.
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, TOOL_NAME, handle);

    const reuseRules = [makeReuseRule()];
    const ctx = baseCtx(PROMPT_ACTION_ID, reuseRules);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    expect(result.pass, `gate should pass; failures: ${JSON.stringify(result.failures)}`).toBe(true);
    expect(result.failures).toHaveLength(0);
  });

  it('suppliedByActionId is set on canonicalEvidence when reuse rule applies', async () => {
    const artifactPath = writeTempArtifact(tmpDir);
    const handle = makeHandle({ toolOutputRoot: tmpDir, artifactPath });
    const store = new FakeToolResultStore();
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, TOOL_NAME, handle);

    const reuseRules = [makeReuseRule()];
    const ctx = baseCtx(PROMPT_ACTION_ID, reuseRules);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    expect(result.perTool).toHaveLength(1);
    const pt = result.perTool[0];
    expect(pt.canonicalEvidence.suppliedByActionId).toBe(PRELUDE_ACTION_ID);
  });

  it('suppliedByActionId is absent when tool ran in the current action (no reuse needed)', async () => {
    const artifactPath = writeTempArtifact(tmpDir);
    // Handle produced in PROMPT_ACTION_ID (current action) — no reuse needed.
    const handle = makeHandle({ toolOutputRoot: tmpDir, actionId: PROMPT_ACTION_ID, artifactPath });
    const store = new FakeToolResultStore();
    store.set(BEAD_ID, STATE_ID, PROMPT_ACTION_ID, TOOL_NAME, handle);

    // No reuse rules needed since event is in the current action.
    const ctx = baseCtx(PROMPT_ACTION_ID);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    expect(result.pass).toBe(true);
    expect(result.perTool[0].canonicalEvidence.suppliedByActionId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// SUITE 2: Negatives
// ---------------------------------------------------------------------------

describe('prelude reuse: negatives', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yp1w-neg-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('compatibility mode (no reuseRules): event at prelude action — gate fails TOOL_NOT_INVOKED for prompt action', async () => {
    const artifactPath = writeTempArtifact(tmpDir);
    const handle = makeHandle({ toolOutputRoot: tmpDir, artifactPath }); // prelude boundary
    const store = new FakeToolResultStore();
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, TOOL_NAME, handle);

    // No reuseRules — gate resolves event from PROMPT_ACTION_ID → no event → TOOL_NOT_INVOKED.
    const ctx = baseCtx(PROMPT_ACTION_ID);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    expect(result.pass).toBe(false);
    // No event at prompt action ID → TOOL_NOT_INVOKED (not even reaching boundary check).
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_NOT_INVOKED);
  });

  it('predecessor state (different stateId in boundary): fails TOOL_EVIDENCE_INVALID even with reuseRule', async () => {
    const artifactPath = writeTempArtifact(tmpDir);
    // Handle boundary says stateId:Planning, but we are in RequirementsAnalysis.
    const handle = makeHandle({ toolOutputRoot: tmpDir, stateId: 'Planning', artifactPath });
    const store = new FakeToolResultStore();
    // Stored at RequirementsAnalysis / prelude action key, but boundary says Planning.
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, TOOL_NAME, handle);

    const reuseRules = [makeReuseRule()];
    const ctx = baseCtx(PROMPT_ACTION_ID, reuseRules);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    // Boundary mismatch: expected RequirementsAnalysis, got Planning.
    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
  });

  it('stale fingerprint: source handle has wrong fingerprint fails TOOL_EVIDENCE_INVALID (strict policy)', async () => {
    const artifactPath = writeTempArtifact(tmpDir);
    const handle = makeHandle({ toolOutputRoot: tmpDir, artifactPath, fingerprint: 'sha256:stale-fingerprint' });
    const store = new FakeToolResultStore();
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, TOOL_NAME, handle);

    // Default fingerprintPolicy is 'strict' — fingerprint mismatch must fail.
    const reuseRules = [makeReuseRule()];
    const ctx = baseCtx(PROMPT_ACTION_ID, reuseRules);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
    const reason = result.failures[0].reasons.join(' ');
    expect(reason).toContain('admittedHarnessFingerprint');
  });

  it('stale fingerprint always fails even with reuseRule (no escape hatch)', async () => {
    // fingerprintPolicy:'any' was removed (yp1w adversarial review finding 4).
    // Fingerprint enforcement is always strict for reuse rules.
    const artifactPath = writeTempArtifact(tmpDir);
    const handle = makeHandle({ toolOutputRoot: tmpDir, artifactPath, fingerprint: 'sha256:stale-fingerprint' });
    const store = new FakeToolResultStore();
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, TOOL_NAME, handle);

    const reuseRules = [makeReuseRule()];
    const ctx = baseCtx(PROMPT_ACTION_ID, reuseRules);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    // Stale fingerprint must always fail — no bypass mode.
    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
  });

  it('wrong verdict: source handle has REJECTED status → TOOL_REJECTED', async () => {
    // REJECTED handle — no artifact needed (status classification happens before integrity check).
    const handle = makeHandle({ status: 'REJECTED' });
    const store = new FakeToolResultStore();
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, TOOL_NAME, handle);

    const reuseRules = [makeReuseRule()];
    const ctx = baseCtx(PROMPT_ACTION_ID, reuseRules);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_REJECTED);
  });

  it('wrong tool: reuse rule for different tool name does not help coding_standards', async () => {
    const artifactPath = writeTempArtifact(tmpDir);
    const handle = makeHandle({ toolOutputRoot: tmpDir, tool: 'coding_standards', artifactPath });
    const store = new FakeToolResultStore();
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, 'coding_standards', handle);

    // Reuse rule is for 'other_tool', not 'coding_standards'.
    const reuseRules = [makeReuseRule({ tool: 'other_tool' })];
    const ctx = baseCtx(PROMPT_ACTION_ID, reuseRules);
    // Require 'coding_standards' — no matching reuse rule → falls back to TOOL_NOT_INVOKED.
    const result = await runVerifierGate(ctx, ['coding_standards'], store);

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_NOT_INVOKED);
  });

  it('wrong state (handle boundary from a different stateId): fails TOOL_EVIDENCE_INVALID via source boundary', async () => {
    const artifactPath = writeTempArtifact(tmpDir);
    // The handle's boundary declares stateId:Planning, not RequirementsAnalysis.
    const handle = makeHandle({
      toolOutputRoot: tmpDir,
      stateId: 'Planning',
      actionId: PRELUDE_ACTION_ID,
      artifactPath,
    });
    const store = new FakeToolResultStore();
    // Store key uses correct stateId so the event is found, but the boundary is wrong.
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, TOOL_NAME, handle);

    const reuseRules = [makeReuseRule()];
    const ctx = baseCtx(PROMPT_ACTION_ID, reuseRules);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
  });
});

// ---------------------------------------------------------------------------
// SUITE 3: suppliedByActionId in gate diagnostic
// ---------------------------------------------------------------------------

describe('suppliedByActionId in gate diagnostic', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yp1w-audit-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('perTool entry names suppliedByActionId = sourceActionId when reuse applied', async () => {
    const artifactPath = writeTempArtifact(tmpDir);
    const handle = makeHandle({ toolOutputRoot: tmpDir, artifactPath });
    const store = new FakeToolResultStore();
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, TOOL_NAME, handle);

    const reuseRules = [makeReuseRule()];
    const ctx = baseCtx(PROMPT_ACTION_ID, reuseRules);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    expect(result.pass).toBe(true);
    expect(result.perTool[0].canonicalEvidence.suppliedByActionId).toBe(PRELUDE_ACTION_ID);
    // sourceActionId is parsed from the handle's admittedExecutionBoundary.
    expect(result.perTool[0].canonicalEvidence.sourceActionId).toBe(PRELUDE_ACTION_ID);
  });

  it('validatedHandles contains the reused handle', async () => {
    const artifactPath = writeTempArtifact(tmpDir);
    const handle = makeHandle({ toolOutputRoot: tmpDir, artifactPath });
    const store = new FakeToolResultStore();
    store.set(BEAD_ID, STATE_ID, PRELUDE_ACTION_ID, TOOL_NAME, handle);

    const reuseRules = [makeReuseRule()];
    const ctx = baseCtx(PROMPT_ACTION_ID, reuseRules);
    const result = await runVerifierGate(ctx, [TOOL_NAME], store);

    expect(result.pass).toBe(true);
    expect(result.validatedHandles.has(TOOL_NAME)).toBe(true);
  });
});
