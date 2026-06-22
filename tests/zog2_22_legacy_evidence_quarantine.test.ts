/**
 * pi-experiment-zog2.22 — legacy tool-evidence quarantine conformance suite.
 *
 * GOAL
 * ----
 * Prove that the production quarantine seam (LegacyToolEvidenceQuarantine +
 * VerifierGate wiring) correctly:
 *
 *   1. Quarantines outputFile-only PROJECT_TOOL records — gate does NOT satisfy
 *      requiredTools; bounded diagnostic is produced.
 *   2. Quarantines child ToolResultBase TOOL_INVOCATION records — same.
 *   3. Quarantines command child-artifact payloads — same.
 *   4. Quarantines synthetic-marker records (data.synthetic / _migrationDebt) —
 *      NOT filtered into success; deterministically quarantined.
 *   5. Quarantines partial-evidence records (handle present but invalid) — same.
 *   6. Valid canonical handle events are NOT quarantined — gate behaves exactly
 *      as before (regression guard for cerdiwen's canonical tools).
 *   7. LOAD-BEARING mutation check: removing the quarantine wiring in VerifierGate
 *      makes a named assertion fail (proves the seam is wired, not orphaned).
 *   8. Negative-fixture isolation: old-shape fixtures are confined to the test's
 *      isolated fake store; production EventStore rejects synthetic writes.
 *
 * STRUCTURE
 * ---------
 * - All old-shape fixtures live in an in-memory SingleEventStore — NEVER in a
 *   production EventStore instance.
 * - Each test asserts both the gate outcome (pass:false / kind) and the quarantine
 *   diagnostic shape (recordType, missingCanonicalFields, schemaId, sourceEventId,
 *   remediation, no raw bodies).
 */

import { describe, it, expect, afterEach } from 'vitest';

import {
  verifier,
  VerifyVerdict,
  type VerifyContext,
  type VerifyResult,
} from '../src/contract.js';
import {
  runVerifierGate,
  VerifierGateBlockKind,
  type VerifierGateContext,
  type VerifierGateEventStore,
  type VerifierGateFailure,
} from '../src/core/VerifierGate.js';
import {
  classifyLegacyToolEvidence,
  type LegacyEvidenceQuarantineDiagnostic,
} from '../src/core/LegacyToolEvidenceQuarantine.js';
import {
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
  type ToolEvidenceHandle,
} from '../src/core/ToolEvidenceHandle.js';
import { DomainEventName, ToolResultStatus } from '../src/constants/domain.js';
import type { DomainEvent } from '../src/core/EventStoreTypes.js';
import {
  EventStore,
  EventStoreSyntheticRejectedError,
} from '../src/core/EventStore.js';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { Logger } from '../src/core/Logger.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// Isolated in-memory fake store — old-shape fixtures live ONLY here
// ---------------------------------------------------------------------------

class SingleEventStore implements VerifierGateEventStore {
  constructor(private readonly event: DomainEvent | undefined) {}
  async latestToolResultEvent(): Promise<DomainEvent | undefined> {
    return this.event;
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function makeEvent(
  type: DomainEventName | string,
  data: Record<string, unknown>,
  id = 'evt-zog2-22',
): DomainEvent {
  return {
    id,
    type,
    timestamp: new Date().toISOString(),
    sessionId: 'zog2-22-test',
    data,
  };
}

/** Build a minimal valid PASSED ToolEvidenceHandle for use in positive tests. */
function makeCanonicalHandle(
  tool: string,
  semanticArtifactPath: string,
  toolOutputRoot: string,
  overrides: Partial<ToolEvidenceHandle> = {},
): ToolEvidenceHandle {
  return {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: tool,
    invocationId: `inv-${tool}-zog2-22`,
    runStatus: 'PASSED',
    semanticArtifactPath,
    toolOutputRoot,
    summaryMode: 'none',
    noSummaryReason: 'zog2.22 conformance fixture',
    admittedHarnessFingerprint: 'sha256:test-fp-zog2-22',
    admittedExecutionBoundary: 'bead:bd-zog2-22/state:Implementing/action:code',
    ...overrides,
  };
}

const BASE_CTX: VerifierGateContext = {
  beadId: 'bd-zog2-22',
  stateId: 'Implementing',
  actionId: 'code',
  writeSet: [],
  artifacts: {},
};

// Registry cleanup after each test
const registered: string[] = [];
function registerVerify(
  tool: string,
  fn: (ctx: VerifyContext) => VerifyResult | Promise<VerifyResult>,
): void {
  verifier.register(tool, fn);
  registered.push(tool);
}
afterEach(() => {
  for (const tool of registered.splice(0)) {
    verifier.register(tool, () => ({ verdict: VerifyVerdict.NOT_APPLICABLE, reasons: [] }));
  }
});

// ---------------------------------------------------------------------------
// Diagnostic shape assertion helper
// ---------------------------------------------------------------------------

function assertBoundedDiagnostic(
  diag: LegacyEvidenceQuarantineDiagnostic,
  opts: {
    recordTypeSuffix?: string;
    hasSourceEventId?: string;
    remediationFragment?: string;
    noRawBytes?: boolean;
  } = {},
): void {
  // recordType must be present and non-empty
  expect(typeof diag.recordType).toBe('string');
  expect(diag.recordType.length).toBeGreaterThan(0);
  if (opts.recordTypeSuffix) {
    expect(diag.recordType).toContain(opts.recordTypeSuffix);
  }

  // missingCanonicalFields must be an array (may be empty for some shapes)
  expect(Array.isArray(diag.missingCanonicalFields)).toBe(true);

  // sourceEventId must be a non-empty string
  expect(typeof diag.sourceEventId).toBe('string');
  expect(diag.sourceEventId.length).toBeGreaterThan(0);
  if (opts.hasSourceEventId) {
    expect(diag.sourceEventId).toBe(opts.hasSourceEventId);
  }

  // remediation must be a non-empty string
  expect(typeof diag.remediation).toBe('string');
  expect(diag.remediation.length).toBeGreaterThan(0);
  if (opts.remediationFragment) {
    expect(diag.remediation.toLowerCase()).toContain(opts.remediationFragment.toLowerCase());
  }

  // schemaId is either undefined or a non-empty string (never a schema payload object)
  expect(
    diag.schemaId === undefined || typeof diag.schemaId === 'string'
  ).toBe(true);

  // NO raw output bytes: check diagnostic serialization is bounded
  // (does not contain large blobs or path-content patterns)
  if (opts.noRawBytes !== false) {
    const serialized = JSON.stringify(diag);
    // The serialized diagnostic should not be huge (bounded: < 2000 chars)
    expect(serialized.length).toBeLessThan(2000);
  }
}

// ---------------------------------------------------------------------------
// Test 1: outputFile-only PROJECT_TOOL record
// ---------------------------------------------------------------------------

describe('(1) outputFile-only PROJECT_TOOL record', () => {
  it('gate does NOT satisfy requiredTools AND a bounded quarantine diagnostic is produced', async () => {
    const TOOL = 'legacy_outputfile_zog2_22';
    const EVENT_ID = 'evt-outputfile-only-22';

    const event = makeEvent(
      DomainEventName.PROJECT_TOOL_SUCCEEDED,
      {
        beadId: BASE_CTX.beadId, stateId: BASE_CTX.stateId, actionId: BASE_CTX.actionId,
        tool: TOOL, status: ToolResultStatus.PASSED,
        // outputFile-only — no evidenceHandle
        outputFile: '/proj/.pi/tool-output/bd-zog2-22/Implementing/code/legacy_outputfile/inv/out.json',
        outputFileBytes: 42,
      },
      EVENT_ID,
    );

    const result = await runVerifierGate(BASE_CTX, [TOOL], new SingleEventStore(event));

    // Gate must not pass
    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);

    // Quarantine diagnostic must be attached
    const failure = result.failures[0] as VerifierGateFailure;
    expect(failure.legacyQuarantineDiagnostic).toBeDefined();
    const diag = failure.legacyQuarantineDiagnostic!;

    assertBoundedDiagnostic(diag, {
      recordTypeSuffix: 'outputFile-only',
      hasSourceEventId: EVENT_ID,
      remediationFragment: 'outputFile',
    });

    // Also confirm the classifier directly
    const classifyResult = classifyLegacyToolEvidence(event);
    expect(classifyResult.quarantined).toBe(true);
    if (classifyResult.quarantined) {
      expect(classifyResult.shape).toBe('outputFile-only');
      assertBoundedDiagnostic(classifyResult.diagnostic, { hasSourceEventId: EVENT_ID });
    }
  });
});

// ---------------------------------------------------------------------------
// Test 2: child ToolResultBase TOOL_INVOCATION record
// ---------------------------------------------------------------------------

describe('(2) child ToolResultBase TOOL_INVOCATION record', () => {
  it('gate does NOT satisfy requiredTools AND a bounded quarantine diagnostic is produced', async () => {
    const TOOL = 'legacy_child_toolresult_zog2_22';
    const EVENT_ID = 'evt-child-toolresult-22';

    const event = makeEvent(
      DomainEventName.TOOL_INVOCATION_SUCCEEDED,
      {
        beadId: BASE_CTX.beadId, stateId: BASE_CTX.stateId, actionId: BASE_CTX.actionId,
        tool: TOOL, status: ToolResultStatus.PASSED,
        // child ToolResultBase shape — no top-level evidenceHandle
        toolResult: {
          tool: TOOL,
          status: 'PASSED',
          outputFile: '/proj/.pi/tool-output/inv/out.json',
          outputFileBytes: 128,
        },
      },
      EVENT_ID,
    );

    const result = await runVerifierGate(BASE_CTX, [TOOL], new SingleEventStore(event));

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);

    const failure = result.failures[0] as VerifierGateFailure;
    expect(failure.legacyQuarantineDiagnostic).toBeDefined();
    const diag = failure.legacyQuarantineDiagnostic!;

    assertBoundedDiagnostic(diag, {
      recordTypeSuffix: 'child-ToolResultBase',
      hasSourceEventId: EVENT_ID,
      remediationFragment: 'toolResult',
    });

    const classifyResult = classifyLegacyToolEvidence(event);
    expect(classifyResult.quarantined).toBe(true);
    if (classifyResult.quarantined) {
      expect(classifyResult.shape).toBe('child-ToolResultBase');
    }
  });
});

// ---------------------------------------------------------------------------
// Test 3: command child-artifact payload
// ---------------------------------------------------------------------------

describe('(3) command child-artifact payload', () => {
  it('gate does NOT satisfy requiredTools AND a bounded quarantine diagnostic is produced', async () => {
    const TOOL = 'legacy_cmd_artifact_zog2_22';
    const EVENT_ID = 'evt-cmd-artifact-22';

    const event = makeEvent(
      DomainEventName.PROJECT_TOOL_SUCCEEDED,
      {
        beadId: BASE_CTX.beadId, stateId: BASE_CTX.stateId, actionId: BASE_CTX.actionId,
        tool: TOOL, type: 'command', cwd: '/cwd',
        status: ToolResultStatus.PASSED,
        // command envelope — no evidenceHandle
        outputArchive: { artifactRef: 'project-tool-output:inv-cmd-legacy-22' },
      },
      EVENT_ID,
    );

    const result = await runVerifierGate(BASE_CTX, [TOOL], new SingleEventStore(event));

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);

    const failure = result.failures[0] as VerifierGateFailure;
    expect(failure.legacyQuarantineDiagnostic).toBeDefined();
    const diag = failure.legacyQuarantineDiagnostic!;

    assertBoundedDiagnostic(diag, {
      recordTypeSuffix: 'command-artifact',
      hasSourceEventId: EVENT_ID,
      remediationFragment: 'outputArchive',
    });

    const classifyResult = classifyLegacyToolEvidence(event);
    expect(classifyResult.quarantined).toBe(true);
    if (classifyResult.quarantined) {
      expect(classifyResult.shape).toBe('command-artifact');
    }
  });
});

// ---------------------------------------------------------------------------
// Test 4: synthetic compatibility marker — NOT filtered into success
// ---------------------------------------------------------------------------

describe('(4) synthetic compatibility marker', () => {
  it('data.synthetic:true → NOT filtered into success; deterministically quarantined', async () => {
    const TOOL = 'synthetic_marker_zog2_22';
    const EVENT_ID = 'evt-synthetic-22';

    // data.synthetic would have been an old escape-hatch; must now be quarantined.
    const event = makeEvent(
      DomainEventName.PROJECT_TOOL_SUCCEEDED,
      {
        beadId: BASE_CTX.beadId, stateId: BASE_CTX.stateId, actionId: BASE_CTX.actionId,
        tool: TOOL, status: ToolResultStatus.PASSED,
        synthetic: true,
        outputFile: '/some/path.json',
      },
      EVENT_ID,
    );

    const result = await runVerifierGate(BASE_CTX, [TOOL], new SingleEventStore(event));

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);

    const failure = result.failures[0] as VerifierGateFailure;
    expect(failure.legacyQuarantineDiagnostic).toBeDefined();
    const diag = failure.legacyQuarantineDiagnostic!;

    assertBoundedDiagnostic(diag, {
      recordTypeSuffix: 'synthetic-marker',
      hasSourceEventId: EVENT_ID,
      remediationFragment: 'synthetic',
    });

    const classifyResult = classifyLegacyToolEvidence(event);
    expect(classifyResult.quarantined).toBe(true);
    if (classifyResult.quarantined) {
      expect(classifyResult.shape).toBe('synthetic-marker');
    }
  });

  it('data._migrationDebt:true → NOT filtered into success; deterministically quarantined', async () => {
    const TOOL = 'migration_debt_marker_zog2_22';
    const EVENT_ID = 'evt-migrationdebt-22';

    const event = makeEvent(
      DomainEventName.PROJECT_TOOL_SUCCEEDED,
      {
        beadId: BASE_CTX.beadId, stateId: BASE_CTX.stateId, actionId: BASE_CTX.actionId,
        tool: TOOL, status: ToolResultStatus.PASSED,
        _migrationDebt: true,
        outputFile: '/some/debt.json',
      },
      EVENT_ID,
    );

    const result = await runVerifierGate(BASE_CTX, [TOOL], new SingleEventStore(event));

    expect(result.pass).toBe(false);
    const diag = (result.failures[0] as VerifierGateFailure).legacyQuarantineDiagnostic;
    expect(diag).toBeDefined();
    expect(diag!.recordType).toContain('synthetic-marker');

    const classifyResult = classifyLegacyToolEvidence(event);
    expect(classifyResult.quarantined).toBe(true);
    if (classifyResult.quarantined) {
      expect(classifyResult.shape).toBe('synthetic-marker');
    }
  });
});

// ---------------------------------------------------------------------------
// Test 5: partial evidence (handle present but invalid)
// ---------------------------------------------------------------------------

describe('(5) partial evidence — handle present but structurally invalid', () => {
  it('gate does NOT satisfy requiredTools AND quarantine diagnostic lists missing fields', async () => {
    const TOOL = 'partial_evidence_zog2_22';
    const EVENT_ID = 'evt-partial-evidence-22';

    const event = makeEvent(
      DomainEventName.PROJECT_TOOL_SUCCEEDED,
      {
        beadId: BASE_CTX.beadId, stateId: BASE_CTX.stateId, actionId: BASE_CTX.actionId,
        tool: TOOL, status: ToolResultStatus.PASSED,
        // evidenceHandle present but missing required fields (no schemaVersion, no invocationId, etc.)
        evidenceHandle: {
          toolName: TOOL,
          runStatus: 'PASSED',
          toolOutputRoot: '/root',
          summaryMode: 'none',
          noSummaryReason: 'partial test',
          admittedHarnessFingerprint: 'sha256:fp',
          admittedExecutionBoundary: 'bead:bd-zog2-22/state:Implementing/action:code',
          // schemaVersion intentionally absent
          // invocationId intentionally absent
        },
      },
      EVENT_ID,
    );

    const result = await runVerifierGate(BASE_CTX, [TOOL], new SingleEventStore(event));

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);

    const failure = result.failures[0] as VerifierGateFailure;
    expect(failure.legacyQuarantineDiagnostic).toBeDefined();
    const diag = failure.legacyQuarantineDiagnostic!;

    assertBoundedDiagnostic(diag, {
      recordTypeSuffix: 'partial-evidence',
      hasSourceEventId: EVENT_ID,
    });

    // missingCanonicalFields should include the missing fields
    expect(Array.isArray(diag.missingCanonicalFields)).toBe(true);
    // schemaVersion and invocationId were missing
    expect(
      diag.missingCanonicalFields.some(f => f.toLowerCase().includes('schemaversion') || f === 'schemaVersion')
    ).toBe(true);

    const classifyResult = classifyLegacyToolEvidence(event);
    expect(classifyResult.quarantined).toBe(true);
    if (classifyResult.quarantined) {
      expect(classifyResult.shape).toBe('partial-evidence');
    }
  });
});

// ---------------------------------------------------------------------------
// Test 6: valid canonical handle — NOT quarantined; gate behaves as before
// ---------------------------------------------------------------------------

describe('(6) valid canonical handle — NOT quarantined; gate regression guard', () => {
  it('canonical PASSED handle with verify() PASS → gate passes AND no quarantine diagnostic', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-22-canonical-'));
    const artifactPath = path.join(tmpDir, 'canonical-result.json');
    fs.writeFileSync(artifactPath, JSON.stringify({ verdict: 'PASS', blocking_count: 0 }));

    try {
      const TOOL = 'canonical_tool_zog2_22';
      registerVerify(TOOL, (ctx): VerifyResult => {
        const h = ctx.evidenceHandles[TOOL];
        if (!h?.semanticArtifactPath) {
          return { verdict: VerifyVerdict.NOT_APPLICABLE, reasons: ['no handle'] };
        }
        const content = JSON.parse(fs.readFileSync(h.semanticArtifactPath, 'utf8'));
        return content.blocking_count === 0
          ? { verdict: VerifyVerdict.PASS, reasons: ['canonical: blocking_count=0'] }
          : { verdict: VerifyVerdict.FAIL, reasons: [`blocking_count=${content.blocking_count}`] };
      });

      const handle = makeCanonicalHandle(TOOL, artifactPath, tmpDir);
      const event = makeEvent(DomainEventName.PROJECT_TOOL_SUCCEEDED, {
        beadId: BASE_CTX.beadId, stateId: BASE_CTX.stateId, actionId: BASE_CTX.actionId,
        tool: TOOL, status: ToolResultStatus.PASSED,
        evidenceHandle: handle,
      });

      const result = await runVerifierGate(BASE_CTX, [TOOL], new SingleEventStore(event));

      // Gate must PASS
      expect(result.pass).toBe(true);
      expect(result.failures).toHaveLength(0);

      // No quarantine diagnostic on a valid canonical handle
      expect(result.perTool[0].verdict).toBe(VerifyVerdict.PASS);

      // Direct classifier check: valid canonical handle → quarantined:false
      const classifyResult = classifyLegacyToolEvidence(event);
      expect(classifyResult.quarantined).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('canonical PASSED handle with no verify() and artifact present → NOT_APPLICABLE; no quarantine', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-22-presence-'));
    const artifactPath = path.join(tmpDir, 'presence.json');
    fs.writeFileSync(artifactPath, JSON.stringify({ status: 'written' }));

    try {
      const TOOL = 'canonical_presence_only_zog2_22';
      // No verify() registered — presence-only path.

      const handle = makeCanonicalHandle(TOOL, artifactPath, tmpDir);
      const event = makeEvent(DomainEventName.PROJECT_TOOL_SUCCEEDED, {
        beadId: BASE_CTX.beadId, stateId: BASE_CTX.stateId, actionId: BASE_CTX.actionId,
        tool: TOOL, status: ToolResultStatus.PASSED,
        evidenceHandle: handle,
      });

      const result = await runVerifierGate(BASE_CTX, [TOOL], new SingleEventStore(event));

      expect(result.pass).toBe(true);
      expect(result.failures).toHaveLength(0);

      const classifyResult = classifyLegacyToolEvidence(event);
      expect(classifyResult.quarantined).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Test 7: LOAD-BEARING mutation check
// ---------------------------------------------------------------------------

describe('(7) LOAD-BEARING mutation check: quarantine wiring is not orphaned', () => {
  it('gate failure for outputFile-only event carries legacyQuarantineDiagnostic — proves wiring is live', async () => {
    const TOOL = 'mutation_check_zog2_22';
    const EVENT_ID = 'evt-mutation-check-22';

    const event = makeEvent(
      DomainEventName.PROJECT_TOOL_SUCCEEDED,
      {
        beadId: BASE_CTX.beadId, stateId: BASE_CTX.stateId, actionId: BASE_CTX.actionId,
        tool: TOOL, status: ToolResultStatus.PASSED,
        outputFile: '/path/to/output.json',
        // no evidenceHandle — old outputFile-only shape
      },
      EVENT_ID,
    );

    const result = await runVerifierGate(BASE_CTX, [TOOL], new SingleEventStore(event));

    // (a) Gate must fail closed
    expect(result.pass, 'gate must fail closed for outputFile-only event').toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);

    // (b) LOAD-BEARING assertion: legacyQuarantineDiagnostic MUST be present.
    //     If the quarantine wiring in VerifierGate.ts is removed (i.e. the
    //     classifyLegacyToolEvidence call and the legacyQuarantineDiagnostic
    //     attachment are deleted), this assertion will flip to fail, proving
    //     the seam is genuinely wired.
    const failure = result.failures[0] as VerifierGateFailure;
    expect(
      failure.legacyQuarantineDiagnostic,
      'legacyQuarantineDiagnostic must be present — this assertion fails if quarantine wiring is removed from VerifierGate.ts'
    ).toBeDefined();

    // (c) The diagnostic must have the expected shape
    const diag = failure.legacyQuarantineDiagnostic!;
    expect(diag.sourceEventId).toBe(EVENT_ID);
    expect(diag.recordType).toContain('outputFile-only');
    expect(diag.remediation).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Test 8: Negative-fixture isolation
// ---------------------------------------------------------------------------

describe('(8) negative-fixture isolation: old-shape fixtures are confined to isolated test store', () => {
  it('production EventStore.record() rejects data.synthetic:true (EventStoreSyntheticRejectedError)', async () => {
    // This test proves that production EventStore cannot accept synthetic events.
    // Old-shape fixtures in this suite live only in the isolated SingleEventStore above —
    // they cannot be written through the production write path.
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-22-isolation-'));
    fs.mkdirSync(path.join(tempRoot, '.pi/events'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi/logs'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), `
settings:
  startState: Planning
  worktreePolicy:
    default: always
statechart:
  terminalStates: [completed]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Planning:
    identity: { role: "Planner", expertise: "Planning", constraints: [] }
    baseInstructions: "Plan"
    actions:
      - id: a1
        type: prompt
    transitions: { SUCCESS: "completed", FAILURE: "Planning" }
`);

    const store = new EventStore(
      new ConfigLoader(undefined, tempRoot),
      undefined,
      undefined,
      tempRoot,
    );
    store.setSessionId('zog2-22-isolation');

    try {
      await expect(
        store.record(DomainEventName.PROJECT_TOOL_SUCCEEDED, {
          beadId: 'bd-1', stateId: 'Planning', actionId: 'code',
          tool: 'my_tool', status: 'PASSED',
          outputFile: '/path.json',
          synthetic: true,  // This must be rejected by the production write path
        })
      ).rejects.toBeInstanceOf(EventStoreSyntheticRejectedError);
    } finally {
      Logger.close();
      await new Promise(resolve => setTimeout(resolve, 25));
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('classifyLegacyToolEvidence event objects are pure in-memory — no production store interaction', () => {
    // Old-shape events used in classifier tests are DomainEvent plain objects —
    // they are never written to any EventStore. This test confirms the classifier
    // is a pure function with no side effects.
    const event = makeEvent(
      DomainEventName.PROJECT_TOOL_SUCCEEDED,
      { outputFile: '/path.json', tool: 'my_tool', status: 'PASSED' },
      'evt-isolation-pure',
    );

    // classifyLegacyToolEvidence must be deterministic and side-effect-free.
    const result1 = classifyLegacyToolEvidence(event);
    const result2 = classifyLegacyToolEvidence(event);

    expect(result1.quarantined).toBe(result2.quarantined);
    if (result1.quarantined && result2.quarantined) {
      expect(result1.shape).toBe(result2.shape);
      expect(result1.diagnostic.sourceEventId).toBe(result2.diagnostic.sourceEventId);
    }
  });
});

// ---------------------------------------------------------------------------
// Diagnostic shape tests — all fields present, no raw bodies
// ---------------------------------------------------------------------------

describe('diagnostic shape: all required fields present, NO raw output bodies', () => {
  it('outputFile-only diagnostic includes recordType, missingCanonicalFields, schemaId, sourceEventId, remediation', () => {
    const EVENT_ID = 'evt-diag-shape-22';
    const event = makeEvent(
      DomainEventName.PROJECT_TOOL_SUCCEEDED,
      {
        tool: 'diag_shape_tool', status: 'PASSED',
        outputFile: '/path.json',
        schemaId: 'MyToolSchema',
      },
      EVENT_ID,
    );

    const result = classifyLegacyToolEvidence(event);
    expect(result.quarantined).toBe(true);
    if (!result.quarantined) return;

    const diag = result.diagnostic;

    // All five required fields
    expect(diag.recordType).toBeTruthy();
    expect(Array.isArray(diag.missingCanonicalFields)).toBe(true);
    expect(diag.sourceEventId).toBe(EVENT_ID);
    expect(diag.remediation).toBeTruthy();

    // schemaId is propagated from event data when present
    expect(diag.schemaId).toBe('MyToolSchema');

    // Diagnostic must be bounded — no raw bytes
    const serialized = JSON.stringify(diag);
    expect(serialized.length).toBeLessThan(2000);
    // Must not contain path content or large blobs
    expect(serialized).not.toMatch(/"[A-Za-z0-9+/]{200,}"/); // no base64 blobs
  });

  it('partial-evidence diagnostic includes missingCanonicalFields from validator errors', () => {
    const EVENT_ID = 'evt-partial-diag-22';
    const event = makeEvent(
      DomainEventName.PROJECT_TOOL_SUCCEEDED,
      {
        tool: 'partial_diag_tool', status: 'PASSED',
        evidenceHandle: {
          // Very minimal — missing schemaVersion, invocationId, toolOutputRoot,
          // summaryMode, admittedHarnessFingerprint, admittedExecutionBoundary
          toolName: 'partial_diag_tool',
          runStatus: 'PASSED',
        },
      },
      EVENT_ID,
    );

    const result = classifyLegacyToolEvidence(event);
    expect(result.quarantined).toBe(true);
    if (!result.quarantined) return;

    expect(result.shape).toBe('partial-evidence');
    const diag = result.diagnostic;
    expect(diag.missingCanonicalFields.length).toBeGreaterThan(0);

    // Verify common expected missing fields are listed
    const fieldStr = diag.missingCanonicalFields.join(' ');
    expect(fieldStr).toMatch(/schemaVersion|invocationId|toolOutputRoot|summaryMode|admittedHarnessFingerprint/i);
  });
});
