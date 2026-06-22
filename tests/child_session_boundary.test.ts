/**
 * pi-experiment-dsm2.11 — Child-session boundary tests.
 *
 * Covers the full AC matrix:
 *   1. Fresh subagent default (inheritedContextMode = freshSubagent).
 *   2. Named continuation admission (inheritedContextMode = namedContinuation).
 *   3. Filtered parent orchestration: fresh child context excludes parent-only
 *      orchestration instructions (no namedContinuation = no inherited context).
 *   4. Disallowed nested fanout (spawnDepth > maxDepth → rejected).
 *   5. Malformed handoff (schema fail → non-authoritative MALFORMED_HANDOFF).
 *   6. Missing artifact (0-byte artifactRef → non-authoritative MISSING_ARTIFACT).
 *   7. Stale artifact from another run (runId mismatch → STALE_FROM_ANOTHER_RUN).
 *   8. Raw child prose (no schema-valid handoff → RAW_PROSE).
 *   9. Hidden-message success claims (→ HIDDEN_MESSAGE_SUCCESS_CLAIM).
 *  10. Child timeout (→ CHILD_TIMEOUT).
 *  11. Successful authoritative handoff (validates + runId match → authoritative: true).
 *  12. Schema-valid boundary record (positive/negative fixtures).
 *  13. Fail-closed assertion: invalid boundary does not admit spawn.
 *  14. Anti-drift: 'harness.childSession.boundary' registered in schemaRegistry.
 */

import { describe, it, expect } from 'vitest';

import {
  buildChildSessionBoundary,
  validateChildSessionBoundary,
  classifyChildHandoff,
  classifyChildTimeout,
  CHILD_SESSION_BOUNDARY_SCHEMA_ID,
  ChildSessionBoundaryError,
  type ChildSessionBoundaryInput,
  type ChildSessionBoundaryRecord,
  type HandoffClassifierContext,
} from '../src/core/ChildSessionBoundary.js';
import { schemaRegistry } from '../src/core/SchemaRegistry.js';
// Import HandoffSchemas to trigger schema registration (including ChildSessionBoundary).
import '../src/core/HandoffSchemas.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeInput(overrides: Partial<ChildSessionBoundaryInput> = {}): ChildSessionBoundaryInput {
  return {
    runId: 'run-test-001',
    beadId: 'pi-experiment-dsm2.11',
    stateId: 'RequirementsAnalysis',
    contextInstanceId: 'ctx-pi-experiment-dsm2.11-RequirementsAnalysis-1000',
    role: 'worker',
    allowedTools: ['submit_checkpoint', 'signal_completion'],
    inheritedContextMode: 'freshSubagent',
    spawnDepth: 0,
    maxDepth: 0,
    worktreeScope: {
      mode: 'worktree',
      worktreePath: '/tmp/worktrees/pi-experiment-dsm2.11'
    },
    artifactOutputDir: '.pi/artifacts',
    handoffSchemaId: 'harness.handoff.statusMutatingEvent',
    admittedFingerprint: 'sha256:abc123def456abc1',
    executionBoundaryRef: 'execboundary:abc123def456abc1',
    ...overrides,
  };
}

function makeValidHandoff(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'STATE_TRANSITIONED',
    beadId: 'pi-experiment-dsm2.11',
    workerId: 'worker-1',
    stateId: 'RequirementsAnalysis',
    timestamp: 1_779_000_000_000,
    idempotencyKey: 'key-1',
    actionId: 'analyze-requirements',
    transitionEvent: 'SUCCESS',
    summary: 'Requirements analyzed.',
    evidence: 'Artifact produced.',
    handover: 'Handover to next phase.',
    runId: 'run-test-001',
    ...overrides,
  };
}

function makeBoundaryCtx(record: ChildSessionBoundaryRecord): HandoffClassifierContext {
  return { boundary: record, runId: record.runId };
}

// ---------------------------------------------------------------------------
// AC1: Fresh subagent default
// ---------------------------------------------------------------------------

describe('AC1: fresh subagent default (inheritedContextMode = freshSubagent)', () => {
  it('buildChildSessionBoundary defaults to freshSubagent when no contextPolicy declared', () => {
    const boundary = buildChildSessionBoundary(makeInput({ inheritedContextMode: 'freshSubagent' }));
    expect(boundary.inheritedContextMode).toBe('freshSubagent');
    expect(boundary.noRecursion).toBe(true);
    expect(boundary.maxDepth).toBe(0);
    expect(boundary.spawnDepth).toBe(0);
  });

  it('freshSubagent boundary validates against schema', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const result = validateChildSessionBoundary(boundary);
    expect(result.valid).toBe(true);
  });

  it('boundary record schemaId is harness.childSession.boundary', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    expect(boundary.schemaId).toBe(CHILD_SESSION_BOUNDARY_SCHEMA_ID);
  });
});

// ---------------------------------------------------------------------------
// AC2: Named continuation
// ---------------------------------------------------------------------------

describe('AC2: named continuation boundary', () => {
  it('builds namedContinuation boundary when inheritedContextMode = namedContinuation', () => {
    const boundary = buildChildSessionBoundary(makeInput({ inheritedContextMode: 'namedContinuation' }));
    expect(boundary.inheritedContextMode).toBe('namedContinuation');
  });

  it('namedContinuation boundary is schema-valid', () => {
    const boundary = buildChildSessionBoundary(makeInput({ inheritedContextMode: 'namedContinuation' }));
    const result = validateChildSessionBoundary(boundary);
    expect(result.valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AC3: Filtered parent orchestration
// ---------------------------------------------------------------------------

describe('AC3: filtered parent orchestration artifacts', () => {
  it('fresh subagent boundary does NOT carry namedContinuation (no parent context inherited)', () => {
    const boundary = buildChildSessionBoundary(makeInput({ inheritedContextMode: 'freshSubagent' }));
    // A freshSubagent boundary means the child starts in a clean context —
    // no parent orchestration instructions or stale subagent artifacts can be inherited.
    expect(boundary.inheritedContextMode).toBe('freshSubagent');
    // The parent-visible contract is always present (parent knows what to expect).
    expect(boundary.parentStatusEventContract.eventNames).toContain('STATE_TRANSITIONED');
    expect(boundary.parentStatusEventContract.eventNames).toContain('STATE_FAILED');
  });

  it('named continuation boundary IS explicitly declared (no silent inheritance)', () => {
    const boundary = buildChildSessionBoundary(makeInput({ inheritedContextMode: 'namedContinuation' }));
    // The boundary explicitly declares namedContinuation — not freshSubagent.
    // This is the only way parent context can be inherited.
    expect(boundary.inheritedContextMode).toBe('namedContinuation');
  });
});

// ---------------------------------------------------------------------------
// AC4 (recursion): Disallowed nested fanout — spawnDepth > maxDepth
// ---------------------------------------------------------------------------

describe('AC4 (recursion): disallowed nested fanout / no-recursion invariant', () => {
  it('rejects spawnDepth > maxDepth (workers cannot spawn workers)', () => {
    expect(() => buildChildSessionBoundary(makeInput({ spawnDepth: 1, maxDepth: 0 }))).toThrow(ChildSessionBoundaryError);
  });

  it('error message identifies no-recursion violation', () => {
    expect(() => buildChildSessionBoundary(makeInput({ spawnDepth: 1, maxDepth: 0 }))).toThrow('NO_RECURSION_VIOLATED');
  });

  it('rejects spawnDepth 2 when maxDepth 1', () => {
    expect(() => buildChildSessionBoundary(makeInput({ spawnDepth: 2, maxDepth: 1 }))).toThrow(ChildSessionBoundaryError);
  });

  it('allows spawnDepth === maxDepth (boundary value)', () => {
    const boundary = buildChildSessionBoundary(makeInput({ spawnDepth: 1, maxDepth: 1 }));
    expect(boundary.spawnDepth).toBe(1);
    expect(boundary.maxDepth).toBe(1);
    // noRecursion is only true when maxDepth === 0
    expect(boundary.noRecursion).toBe(false);
  });

  it('default maxDepth is 0 (noRecursion = true)', () => {
    const boundary = buildChildSessionBoundary(makeInput({ spawnDepth: undefined, maxDepth: undefined }));
    expect(boundary.maxDepth).toBe(0);
    expect(boundary.noRecursion).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AC5: Malformed handoff
// ---------------------------------------------------------------------------

describe('AC5: malformed handoff → MALFORMED_HANDOFF', () => {
  it('classifies payload failing schema validation as MALFORMED_HANDOFF', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    // Missing required fields (beadId, stateId, actionId, etc.)
    const malformed = { type: 'STATE_TRANSITIONED', runId: 'run-test-001' };
    const result = classifyChildHandoff(malformed, ctx);
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('MALFORMED_HANDOFF');
    }
  });

  it('empty object is MALFORMED_HANDOFF', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const result = classifyChildHandoff({}, ctx);
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('MALFORMED_HANDOFF');
    }
  });
});

// ---------------------------------------------------------------------------
// AC6: Missing artifact
// ---------------------------------------------------------------------------

describe('AC6: missing artifact → MISSING_ARTIFACT', () => {
  it('classifies payload with artifactRefs[0].bytes=0 as MISSING_ARTIFACT', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const payload = makeValidHandoff({
      artifactRefs: [{ semanticPath: 'implementation/result.json', bytes: 0, sha256: 'a'.repeat(64) }]
    });
    const result = classifyChildHandoff(payload, ctx);
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('MISSING_ARTIFACT');
    }
  });
});

// ---------------------------------------------------------------------------
// AC7: Stale from another run
// ---------------------------------------------------------------------------

describe('AC7: stale artifact from another run → STALE_FROM_ANOTHER_RUN', () => {
  it('classifies payload with mismatched runId as STALE_FROM_ANOTHER_RUN', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const payload = makeValidHandoff({ runId: 'different-run-xyz' });
    const result = classifyChildHandoff(payload, ctx);
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('STALE_FROM_ANOTHER_RUN');
    }
  });
});

// ---------------------------------------------------------------------------
// AC8: Raw child prose
// ---------------------------------------------------------------------------

describe('AC8: raw child prose → RAW_PROSE', () => {
  it('classifies a plain string as RAW_PROSE', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const result = classifyChildHandoff('I have completed the task successfully.', ctx);
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('RAW_PROSE');
    }
  });

  it('classifies null as RAW_PROSE', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const result = classifyChildHandoff(null, ctx);
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('RAW_PROSE');
    }
  });

  it('classifies undefined as RAW_PROSE', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const result = classifyChildHandoff(undefined, ctx);
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('RAW_PROSE');
    }
  });
});

// ---------------------------------------------------------------------------
// AC9: Hidden-message success claims
// ---------------------------------------------------------------------------

describe('AC9: hidden-message success claims → HIDDEN_MESSAGE_SUCCESS_CLAIM', () => {
  it('classifies { type: "success" } without schema fields as HIDDEN_MESSAGE_SUCCESS_CLAIM', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const result = classifyChildHandoff({ type: 'success', message: 'I finished the task.' }, ctx);
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('HIDDEN_MESSAGE_SUCCESS_CLAIM');
    }
  });

  it('classifies { status: "done" } without beadId/stateId as HIDDEN_MESSAGE_SUCCESS_CLAIM', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const result = classifyChildHandoff({ status: 'done', result: 'completed' }, ctx);
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('HIDDEN_MESSAGE_SUCCESS_CLAIM');
    }
  });

  it('classifies { outcome: "SUCCESS" } without beadId/stateId as HIDDEN_MESSAGE_SUCCESS_CLAIM', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const result = classifyChildHandoff({ outcome: 'SUCCESS', timestamp: 1000 }, ctx);
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('HIDDEN_MESSAGE_SUCCESS_CLAIM');
    }
  });
});

// ---------------------------------------------------------------------------
// AC10: Child timeout
// ---------------------------------------------------------------------------

describe('AC10: child timeout → CHILD_TIMEOUT', () => {
  it('classifyChildTimeout returns authoritative: false with CHILD_TIMEOUT reason', () => {
    const result = classifyChildTimeout();
    expect(result.authoritative).toBe(false);
    if (!result.authoritative) {
      expect(result.reason).toBe('CHILD_TIMEOUT');
    }
  });
});

// ---------------------------------------------------------------------------
// AC11: Successful authoritative handoff
// ---------------------------------------------------------------------------

describe('AC11: successful authoritative handoff', () => {
  it('authoritative: true for schema-valid payload with matching runId', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const payload = makeValidHandoff();
    const result = classifyChildHandoff(payload, ctx);
    expect(result.authoritative).toBe(true);
  });

  it('authoritative: true for STATE_FAILED payload with matching runId', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const payload = makeValidHandoff({
      type: 'STATE_FAILED',
      transitionEvent: 'FAILURE',
      idempotencyKey: 'key-failure-1',
    });
    const result = classifyChildHandoff(payload, ctx);
    expect(result.authoritative).toBe(true);
  });

  it('authoritative: true when payload has no runId field (runId field optional in handoff)', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    // makeValidHandoff includes runId; create a version without it
    const { runId: _r, ...payloadWithoutRunId } = makeValidHandoff() as Record<string, unknown>;
    const result = classifyChildHandoff(payloadWithoutRunId, ctx);
    expect(result.authoritative).toBe(true);
  });

  it('authoritative: true when payload has matching runId', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const ctx = makeBoundaryCtx(boundary);
    const payload = makeValidHandoff({ runId: 'run-test-001' }); // matches boundary.runId
    const result = classifyChildHandoff(payload, ctx);
    expect(result.authoritative).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AC12: Schema-valid boundary record (positive/negative fixtures)
// ---------------------------------------------------------------------------

describe('AC12: schema validation (positive/negative fixtures)', () => {
  it('positive fixture: fresh subagent boundary is valid', () => {
    const entry = schemaRegistry.getEntry(CHILD_SESSION_BOUNDARY_SCHEMA_ID);
    const validate = schemaRegistry.getValidator(CHILD_SESSION_BOUNDARY_SCHEMA_ID);
    for (const fixture of entry.positiveFixtures) {
      expect(validate(fixture.value), `Positive fixture "${fixture.label}" should be valid`).toBe(true);
    }
  });

  it('negative fixtures: invalid records fail schema validation', () => {
    const entry = schemaRegistry.getEntry(CHILD_SESSION_BOUNDARY_SCHEMA_ID);
    const validate = schemaRegistry.getValidator(CHILD_SESSION_BOUNDARY_SCHEMA_ID);
    for (const fixture of entry.negativeFixtures) {
      expect(validate(fixture.value), `Negative fixture "${fixture.label}" should be invalid`).toBe(false);
    }
  });

  it('validateChildSessionBoundary returns valid:true for built record', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const result = validateChildSessionBoundary(boundary);
    expect(result.valid).toBe(true);
  });

  it('validateChildSessionBoundary returns valid:false for record missing beadId', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const broken = { ...boundary, beadId: undefined };
    const result = validateChildSessionBoundary(broken);
    expect(result.valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// AC13: Fail-closed assertion — invalid boundary blocks spawn
// ---------------------------------------------------------------------------

describe('AC13: fail-closed — invalid boundary blocks spawn', () => {
  it('validateChildSessionBoundary returns valid:false with diagnostic for missing runId', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const broken = { ...boundary, runId: '' }; // empty string fails minLength:1
    const result = validateChildSessionBoundary(broken, { beadId: boundary.beadId, stateId: boundary.stateId });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.diagnostic.schemaId).toBe(CHILD_SESSION_BOUNDARY_SCHEMA_ID);
      expect(result.diagnostic.failurePath.length).toBeGreaterThan(0);
    }
  });

  it('validateChildSessionBoundary returns valid:false for wrong schemaId', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const broken = { ...boundary, schemaId: 'wrong.schema.id' };
    const result = validateChildSessionBoundary(broken);
    expect(result.valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// AC14: Anti-drift — schema registered in schemaRegistry
// ---------------------------------------------------------------------------

describe('AC14: anti-drift — harness.childSession.boundary registered', () => {
  it('schema is registered in schemaRegistry', () => {
    expect(schemaRegistry.has(CHILD_SESSION_BOUNDARY_SCHEMA_ID)).toBe(true);
  });

  it('schema entry has required metadata (owner, replayPolicy, fixtures)', () => {
    const entry = schemaRegistry.getEntry(CHILD_SESSION_BOUNDARY_SCHEMA_ID);
    expect(entry.owner).toBeTruthy();
    expect(entry.replayPolicy).toMatch(/^(CRITICAL|BEST_EFFORT|NONE)$/);
    expect(entry.positiveFixtures.length).toBeGreaterThan(0);
    expect(entry.negativeFixtures.length).toBeGreaterThan(0);
  });

  it('schema entry has deterministicEvidenceFields (all fields are harness-set)', () => {
    const entry = schemaRegistry.getEntry(CHILD_SESSION_BOUNDARY_SCHEMA_ID);
    const detFields = (entry as unknown as Record<string, unknown>).deterministicEvidenceFields as string[] | undefined;
    expect(Array.isArray(detFields)).toBe(true);
    expect(detFields).toContain('beadId');
    expect(detFields).toContain('runId');
    expect(detFields).toContain('noRecursion');
  });

  it('schema entry has empty llmAuthoredFields (no model content in boundary)', () => {
    const entry = schemaRegistry.getEntry(CHILD_SESSION_BOUNDARY_SCHEMA_ID);
    const llmFields = (entry as unknown as Record<string, unknown>).llmAuthoredFields as string[] | undefined;
    expect(Array.isArray(llmFields)).toBe(true);
    expect(llmFields!.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Extra: allowedTools sorting
// ---------------------------------------------------------------------------

describe('allowedTools: sorted deterministically', () => {
  it('allowedTools is always sorted alphabetically', () => {
    const boundary = buildChildSessionBoundary(makeInput({
      allowedTools: ['z_tool', 'a_tool', 'm_tool']
    }));
    expect(boundary.allowedTools).toEqual(['a_tool', 'm_tool', 'z_tool']);
  });
});

// ---------------------------------------------------------------------------
// Extra: parentStatusEventContract defaults
// ---------------------------------------------------------------------------

describe('parentStatusEventContract defaults', () => {
  it('includes all standard status-mutating event names', () => {
    const boundary = buildChildSessionBoundary(makeInput());
    const { eventNames } = boundary.parentStatusEventContract;
    expect(eventNames).toContain('STATE_TRANSITIONED');
    expect(eventNames).toContain('STATE_FAILED');
    expect(eventNames).toContain('STATE_BLOCKED');
    expect(eventNames).toContain('CONTEXT_RESTART_REQUESTED');
    expect(eventNames).toContain('HARNESS_RESTART_REQUESTED');
  });
});
