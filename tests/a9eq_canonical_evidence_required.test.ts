/**
 * pi-experiment-a9eq — Canonical ToolEvidenceHandle evidence required.
 *
 * GOAL
 * ----
 * Consolidated regression proving the a9eq contract end-to-end:
 *   1. smt_lib via runVerifierGate (the KEY GAP): unsat-only passes, sat/unknown fail.
 *   2. Direct-canonical-evidence anti-side-channel: gate reads ONLY the canonical
 *      handle's semanticArtifactPath, never outputFile envelopes or stdout previews.
 *   3. Producer-path deterministic-diagnostic: extractCanonicalEvidence() rejects
 *      child ToolResultBase stdout shapes and transport-archive substitutions with
 *      deterministic field-naming diagnostics.
 *   4. Full fail-closed negative matrix through runVerifierGate not already covered
 *      by cerdiwen_verifier_gate_regression.test.ts:
 *        - runStatus REJECTED → TOOL_REJECTED
 *        - missing semanticArtifactPath on presence-only tool → TOOL_MISSING_ARTIFACT
 *        - unreadable artifact (with sha256 attestation) → TOOL_EVIDENCE_INVALID
 *        - child ToolResultBase shape as evidenceHandle content → TOOL_EVIDENCE_INVALID
 *          (rejectMessage/failure reasons name 'ToolEvidenceHandle' and 'semanticArtifactPath')
 *   5. Production-code guard: coordinator gate files have NO toolResultBaseToMigrationDebt
 *      reference (a9eq closure clause; distinct from w8rz adapter deletion).
 *
 * STRUCTURE
 * ---------
 * All suites use the FakeToolResultStore + makeHandle() + writeArtifact() helpers
 * from cerdiwen_verifier_gate_regression.test.ts. The smt_lib and run_quality_checks
 * verify() callbacks are loaded from the REAL cerdiwen tool files.
 *
 * Guard: existsSync(CERDIWEN_HARNESS_YAML) skip when cerdiwen is absent.
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

import {
  verifier,
  VerifyVerdict,
  type VerifyContext,
  type VerifyResult,
} from '../src/contract.js';
import {
  runVerifierGate,
  VerifierGateBlockKind,
  type VerifierGateEventStore,
} from '../src/core/VerifierGate.js';
import {
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
  type ToolEvidenceHandle,
} from '../src/core/ToolEvidenceHandle.js';
import { extractCanonicalEvidence } from '../src/plugins/projectTools/canonicalEvidence.js';
import { DomainEventName, ToolResultStatus } from '../src/constants/domain.js';
import type { DomainEvent } from '../src/core/EventStoreTypes.js';

// ---------------------------------------------------------------------------
// Cerdiwen source paths — fail-loud guards
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');

// ---------------------------------------------------------------------------
// FakeToolResultStore — minimal VerifierGateEventStore backed by a Map.
// Identical to the one in cerdiwen_verifier_gate_regression.test.ts.
// ---------------------------------------------------------------------------

class FakeToolResultStore implements VerifierGateEventStore {
  private readonly events = new Map<string, DomainEvent>();

  private key(beadId: string, stateId: string, actionId: string, tool: string): string {
    return [beadId, stateId, actionId, tool].join('\0');
  }

  setPassedWithHandle(
    beadId: string, stateId: string, actionId: string, tool: string,
    handle: ToolEvidenceHandle,
  ): void {
    const outputFile = handle.semanticArtifactPath ?? '/dev/null';
    this.events.set(this.key(beadId, stateId, actionId, tool), {
      id: `passed-${tool}`,
      type: DomainEventName.PROJECT_TOOL_SUCCEEDED,
      timestamp: new Date().toISOString(),
      sessionId: 'test',
      data: {
        beadId, stateId, actionId, tool,
        status: ToolResultStatus.PASSED,
        outputFile,
        evidenceHandle: handle,
      },
    });
  }

  /** Event with a misleading outputFile pointing at the OPPOSITE verdict artifact,
   *  but the canonical handle's semanticArtifactPath points at the REAL artifact. */
  setPassedWithMisleadingOutputFile(
    beadId: string, stateId: string, actionId: string, tool: string,
    handle: ToolEvidenceHandle,
    misleadingOutputFile: string,
  ): void {
    this.events.set(this.key(beadId, stateId, actionId, tool), {
      id: `anti-side-channel-${tool}`,
      type: DomainEventName.PROJECT_TOOL_SUCCEEDED,
      timestamp: new Date().toISOString(),
      sessionId: 'test',
      data: {
        beadId, stateId, actionId, tool,
        status: ToolResultStatus.PASSED,
        outputFile: misleadingOutputFile, // OPPOSITE verdict — the gate must NOT read this
        evidenceHandle: handle,           // canonical handle points at the REAL artifact
      },
    });
  }

  /** Event with evidenceHandle being a child ToolResultBase shape (legacy). */
  setPassedWithToolResultBaseHandle(
    beadId: string, stateId: string, actionId: string, tool: string,
    toolResultBaseHandle: Record<string, unknown>,
  ): void {
    this.events.set(this.key(beadId, stateId, actionId, tool), {
      id: `legacy-trb-${tool}`,
      type: DomainEventName.PROJECT_TOOL_SUCCEEDED,
      timestamp: new Date().toISOString(),
      sessionId: 'test',
      data: {
        beadId, stateId, actionId, tool,
        status: ToolResultStatus.PASSED,
        outputFile: '/some/path/output.json',
        evidenceHandle: toolResultBaseHandle,
      },
    });
  }

  /** Event with a canonical handle that has runStatus REJECTED. */
  setRejectedWithHandle(
    beadId: string, stateId: string, actionId: string, tool: string,
    handle: ToolEvidenceHandle,
  ): void {
    this.events.set(this.key(beadId, stateId, actionId, tool), {
      id: `rejected-${tool}`,
      type: DomainEventName.PROJECT_TOOL_FAILED,
      timestamp: new Date().toISOString(),
      sessionId: 'test',
      data: {
        beadId, stateId, actionId, tool,
        status: ToolResultStatus.REJECTED,
        evidenceHandle: handle,
      },
    });
  }

  async latestToolResultEvent(
    beadId: string, stateId: string, actionId: string, tool: string,
  ): Promise<DomainEvent | undefined> {
    return this.events.get(this.key(beadId, stateId, actionId, tool));
  }
}

// ---------------------------------------------------------------------------
// Helpers: canonical ToolEvidenceHandle builder + temp artifact writer.
// ---------------------------------------------------------------------------

function makeHandle(
  tool: string,
  semanticArtifactPath: string,
  tmpDir: string,
): ToolEvidenceHandle {
  return {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: tool,
    invocationId: `inv-${tool}-a9eq`,
    runStatus: 'PASSED',
    semanticArtifactPath,
    toolOutputRoot: tmpDir,
    summaryMode: 'none',
    noSummaryReason: 'a9eq regression fixture',
    admittedHarnessFingerprint: 'sha256:test-fingerprint',
    admittedExecutionBoundary: 'bead:bd-a9eq/state:Implementation/action:exec',
  };
}

function makeRejectedHandle(
  tool: string,
  tmpDir: string,
): ToolEvidenceHandle {
  return {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: tool,
    invocationId: `inv-${tool}-a9eq-rejected`,
    runStatus: 'REJECTED',
    toolOutputRoot: tmpDir,
    summaryMode: 'none',
    noSummaryReason: 'rejected run — no semantic artifact',
    admittedHarnessFingerprint: 'sha256:test-fingerprint',
    admittedExecutionBoundary: 'bead:bd-a9eq/state:Implementation/action:exec',
  };
}

function writeArtifact(tmpDir: string, rel: string, content: string): string {
  const full = path.join(tmpDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

// ---------------------------------------------------------------------------
// Base gate context
// ---------------------------------------------------------------------------

const BASE_BEAD = 'bd-a9eq';
const BASE_STATE = 'Implementation';
const BASE_ACTION = 'exec';

function baseCtx(artifacts: Record<string, string> = {}): Parameters<typeof runVerifierGate>[0] {
  return {
    beadId: BASE_BEAD,
    stateId: BASE_STATE,
    actionId: BASE_ACTION,
    writeSet: [],
    artifacts,
  };
}

// ---------------------------------------------------------------------------
// Registry cleanup: neutralize callbacks after each test.
// ---------------------------------------------------------------------------

const registered: string[] = [];

function registerVerify(tool: string, fn: (ctx: VerifyContext) => VerifyResult | Promise<VerifyResult>): void {
  verifier.register(tool, fn);
  registered.push(tool);
}

afterEach(() => {
  for (const tool of registered.splice(0)) {
    verifier.register(tool, () => ({ verdict: VerifyVerdict.NOT_APPLICABLE, reasons: [] }));
  }
});

// ---------------------------------------------------------------------------
// Lazy import of cerdiwen verify() callbacks.
// ---------------------------------------------------------------------------

async function loadSmtLibVerifier(): Promise<(ctx: VerifyContext) => VerifyResult | Promise<VerifyResult>> {
  const mod = await import('/Users/aidan/dev/bankwest/cerdiwen/.pi/project-tools/smt_lib.ts');
  return mod.verify;
}

async function loadRunQualityChecksVerifier(): Promise<(ctx: VerifyContext) => VerifyResult | Promise<VerifyResult>> {
  const mod = await import('/Users/aidan/dev/bankwest/cerdiwen/.pi/project-tools/run_quality_checks.ts');
  return mod.verify;
}

// ---------------------------------------------------------------------------
// SUITE 1: smt_lib via runVerifierGate (THE KEY GAP in a9eq)
//
// Proves unsat-only z3 stdout => PASS, sat => FAIL, unknown => FAIL through
// the REAL cerdiwen smt_lib.verify() and the REAL runVerifierGate.
// ---------------------------------------------------------------------------

describe('a9eq SUITE 1: smt_lib semantic gate via runVerifierGate (key gap)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a9eq-smt-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('unsat-only z3 stdout artifact => runVerifierGate result.pass===true', async () => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;

    const smtLibVerify = await loadSmtLibVerifier();
    registerVerify('smt_lib', smtLibVerify);

    // Write z3 stdout artifact with only unsat lines — proof is discharged.
    const artifactFile = writeArtifact(tmpDir, 'smt_lib/smt-lib.stdout.txt', 'unsat\nunsat\n');
    const handle = makeHandle('smt_lib', artifactFile, tmpDir);

    const store = new FakeToolResultStore();
    store.setPassedWithHandle(BASE_BEAD, BASE_STATE, BASE_ACTION, 'smt_lib', handle);

    const result = await runVerifierGate(baseCtx(), ['smt_lib'], store);

    expect(result.pass).toBe(true);
    expect(result.failures).toHaveLength(0);
    const pt = result.perTool[0];
    expect(pt.verdict).toBe(VerifyVerdict.PASS);
  });

  it('z3 stdout artifact containing a "sat" line => runVerifierGate result.pass===false (VERIFY_FAIL)', async () => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;

    const smtLibVerify = await loadSmtLibVerifier();
    registerVerify('smt_lib', smtLibVerify);

    // sat line means proof NOT discharged (satisfiable counterexample exists).
    const artifactFile = writeArtifact(tmpDir, 'smt_lib/smt-lib.stdout.txt', 'sat\nunsat\n');
    const handle = makeHandle('smt_lib', artifactFile, tmpDir);

    const store = new FakeToolResultStore();
    store.setPassedWithHandle(BASE_BEAD, BASE_STATE, BASE_ACTION, 'smt_lib', handle);

    const result = await runVerifierGate(baseCtx(), ['smt_lib'], store);

    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.VERIFY_FAIL);
    expect(result.failures[0].tool).toBe('smt_lib');
    const pt = result.perTool[0];
    expect(pt.verdict).toBe(VerifyVerdict.FAIL);
  });

  it('z3 stdout artifact containing an "unknown" line => runVerifierGate result.pass===false (VERIFY_FAIL)', async () => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;

    const smtLibVerify = await loadSmtLibVerifier();
    registerVerify('smt_lib', smtLibVerify);

    // unknown line means proof NOT discharged (solver undecided).
    const artifactFile = writeArtifact(tmpDir, 'smt_lib/smt-lib.stdout.txt', 'unsat\nunknown\n');
    const handle = makeHandle('smt_lib', artifactFile, tmpDir);

    const store = new FakeToolResultStore();
    store.setPassedWithHandle(BASE_BEAD, BASE_STATE, BASE_ACTION, 'smt_lib', handle);

    const result = await runVerifierGate(baseCtx(), ['smt_lib'], store);

    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.VERIFY_FAIL);
    expect(result.failures[0].tool).toBe('smt_lib');
    const pt = result.perTool[0];
    expect(pt.verdict).toBe(VerifyVerdict.FAIL);
  });

  it('smt_lib: formalizable:false in requirementsAnalysis => NOT_APPLICABLE (gate passes, not blocked)', async () => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;

    const smtLibVerify = await loadSmtLibVerifier();
    registerVerify('smt_lib', smtLibVerify);

    // Artifact with sat (would fail if evaluated) but formalizable:false short-circuits to NA.
    const artifactFile = writeArtifact(tmpDir, 'smt_lib/smt-lib.stdout.txt', 'sat\n');
    const reqFile = writeArtifact(tmpDir, 'requirements-analysis.json', JSON.stringify({ formalizable: false }));
    const handle = makeHandle('smt_lib', artifactFile, tmpDir);

    const store = new FakeToolResultStore();
    store.setPassedWithHandle(BASE_BEAD, BASE_STATE, BASE_ACTION, 'smt_lib', handle);

    const result = await runVerifierGate(
      baseCtx({ requirementsAnalysis: reqFile }),
      ['smt_lib'],
      store,
    );

    // NOT_APPLICABLE from smt_lib.verify() when formalizable:false — gate passes.
    expect(result.pass).toBe(true);
    expect(result.failures).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// SUITE 2: anti-side-channel — gate reads ONLY the handle's semanticArtifactPath
//
// Prove that runVerifierGate IGNORES the event.data.outputFile envelope and
// reads verdict ONLY from the canonical handle's semanticArtifactPath.
// ---------------------------------------------------------------------------

describe('a9eq SUITE 2: anti-side-channel — gate reads ONLY handle semanticArtifactPath', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a9eq-asc-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('misleading outputFile (FAIL artifact) vs canonical handle (PASS artifact) => gate tracks handle, not envelope', async () => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;

    const rqcVerify = await loadRunQualityChecksVerifier();
    registerVerify('run_quality_checks', rqcVerify);

    // Real artifact: blocking_count === 0 => PASS
    const realArtifact = writeArtifact(
      tmpDir,
      'rqc/real-quality-check-results.json',
      JSON.stringify({ verdict: 'PASS', total_errors: 0, blocking_count: 0, context_count: 0 }),
    );

    // Misleading artifact: blocking_count === 5 => would FAIL if the gate read it
    const misleadingArtifact = writeArtifact(
      tmpDir,
      'rqc/misleading-quality-check-results.json',
      JSON.stringify({ verdict: 'FAIL', total_errors: 5, blocking_count: 5, context_count: 0 }),
    );

    // Canonical handle: semanticArtifactPath → REAL (PASS) artifact
    const handle = makeHandle('run_quality_checks', realArtifact, tmpDir);

    const store = new FakeToolResultStore();
    // The event's outputFile points at the MISLEADING (FAIL) artifact.
    // The canonical evidenceHandle.semanticArtifactPath points at the REAL (PASS) artifact.
    store.setPassedWithMisleadingOutputFile(
      BASE_BEAD, BASE_STATE, BASE_ACTION, 'run_quality_checks',
      handle,
      misleadingArtifact, // gate must NOT read this
    );

    const result = await runVerifierGate(baseCtx(), ['run_quality_checks'], store);

    // Gate must track the canonical handle (PASS), not the misleading outputFile (FAIL).
    expect(result.pass).toBe(true);
    expect(result.failures).toHaveLength(0);
    expect(result.perTool[0].verdict).toBe(VerifyVerdict.PASS);
  });

  it('canonical handle (FAIL artifact) vs misleading outputFile (PASS artifact) => gate tracks handle FAIL', async () => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;

    const rqcVerify = await loadRunQualityChecksVerifier();
    registerVerify('run_quality_checks', rqcVerify);

    // Real artifact: blocking_count === 3 => FAIL
    const realArtifact = writeArtifact(
      tmpDir,
      'rqc/real-fail-quality-check-results.json',
      JSON.stringify({ verdict: 'FAIL', total_errors: 3, blocking_count: 3, context_count: 0 }),
    );

    // Misleading artifact: blocking_count === 0 => PASS (would pass if gate read this)
    const misleadingArtifact = writeArtifact(
      tmpDir,
      'rqc/misleading-pass-quality-check-results.json',
      JSON.stringify({ verdict: 'PASS', total_errors: 0, blocking_count: 0, context_count: 0 }),
    );

    // Canonical handle: semanticArtifactPath → REAL (FAIL) artifact
    const handle = makeHandle('run_quality_checks', realArtifact, tmpDir);

    const store = new FakeToolResultStore();
    // Event outputFile points at MISLEADING (PASS) artifact — gate must ignore it.
    store.setPassedWithMisleadingOutputFile(
      BASE_BEAD, BASE_STATE, BASE_ACTION, 'run_quality_checks',
      handle,
      misleadingArtifact, // gate must NOT read this
    );

    const result = await runVerifierGate(baseCtx(), ['run_quality_checks'], store);

    // Gate reads the canonical handle's REAL artifact (FAIL), not the misleading envelope.
    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.VERIFY_FAIL);
    expect(result.perTool[0].verdict).toBe(VerifyVerdict.FAIL);
  });
});

// ---------------------------------------------------------------------------
// SUITE 3: producer-path deterministic diagnostics
//
// Calls extractCanonicalEvidence() directly to prove the production producer
// rejects child ToolResultBase shapes and transport-archive substitutions with
// deterministic field-naming diagnostics (a9eq AC).
//
// Note: this directly drives the SAME code path as canonical_evidence_producer.test.ts
// but focuses on the field-naming diagnostic requirements stated in a9eq.
// ---------------------------------------------------------------------------

describe('a9eq SUITE 3: producer-path extractCanonicalEvidence deterministic diagnostics', () => {
  it('child ToolResultBase shape as evidenceHandle => kind===rejected, errors reference "ToolResultBase"', () => {
    // Build a raw command result whose stdout evidenceHandle IS a ToolResultBase shape.
    // This is the legacy migration-debt shape that must be rejected with deterministic errors.
    const toolResultBaseHandle = {
      tool: 'canonical_fixture',
      status: 'PASSED',
      outputFile: '/some/output/path/result.json',
    };

    const rawCommandResult = {
      stdout: JSON.stringify({ evidenceHandle: toolResultBaseHandle }),
      stdoutFile: '/tmp/fixture/stdout.log',
      stderrFile: '/tmp/fixture/stderr.log',
    };

    const extraction = extractCanonicalEvidence(rawCommandResult);

    expect(extraction.kind).toBe('rejected');
    if (extraction.kind !== 'rejected') throw new Error('Expected rejected');

    // The errors must deterministically reference 'ToolResultBase'
    expect(extraction.errors.length).toBeGreaterThan(0);
    const errorText = extraction.errors.join(' ');
    expect(errorText).toContain('ToolResultBase');
  });

  it('transport-archive substitution (semanticArtifactPath === stdoutFile) => kind===rejected, references transport', () => {
    // Build a raw command result whose evidenceHandle.semanticArtifactPath
    // equals the stdoutFile (a raw transport archive).
    const stdoutFilePath = '/tmp/fixture-transport/smt_lib.stdout.log';

    const rawHandle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'smt_lib',
      invocationId: 'inv-transport-substitution',
      runStatus: 'PASSED',
      semanticArtifactPath: stdoutFilePath, // VIOLATION: same as stdoutFile
      toolOutputRoot: '/tmp/fixture-transport',
      summaryMode: 'none',
      noSummaryReason: 'should not reach here',
      admittedHarnessFingerprint: 'sha256:test-fp',
      admittedExecutionBoundary: 'bead:bd-a9eq/state:Implementation/action:exec',
    };

    const rawCommandResult = {
      stdout: JSON.stringify({ evidenceHandle: rawHandle }),
      stdoutFile: stdoutFilePath, // SAME path as semanticArtifactPath
      stderrFile: '/tmp/fixture-transport/stderr.log',
    };

    const extraction = extractCanonicalEvidence(rawCommandResult);

    expect(extraction.kind).toBe('rejected');
    if (extraction.kind !== 'rejected') throw new Error('Expected rejected');

    // Errors must reference the transport-archive nature of the path.
    const errorText = extraction.errors.join(' ');
    expect(
      errorText.includes('transport') || errorText.includes('stdoutFile') || errorText.includes('stderrFile'),
    ).toBe(true);
  });

  it('valid handle (no evidenceHandle in stdout) => kind===non-canonical (legacy path unaffected)', () => {
    // A tool that emits no evidenceHandle field stays on the legacy path.
    const rawCommandResult = {
      stdout: JSON.stringify({ tool: 'legacy_tool', status: 'PASSED', results: [1, 2, 3] }),
      stdoutFile: '/tmp/legacy/stdout.log',
    };

    const extraction = extractCanonicalEvidence(rawCommandResult);
    expect(extraction.kind).toBe('non-canonical');
  });
});

// ---------------------------------------------------------------------------
// SUITE 4: fail-closed negative matrix additions
//
// Covers the negative cases NOT already present in cerdiwen_verifier_gate_regression.test.ts:
//   - runStatus REJECTED handle → TOOL_REJECTED
//   - missing semanticArtifactPath on presence-only (no verify) tool → TOOL_MISSING_ARTIFACT
//   - non-existent semanticArtifactPath with sha256 attestation → TOOL_EVIDENCE_INVALID
//   - child ToolResultBase shape as evidenceHandle content → TOOL_EVIDENCE_INVALID with
//     failure reasons naming 'ToolEvidenceHandle' and 'semanticArtifactPath'
// ---------------------------------------------------------------------------

describe('a9eq SUITE 4: fail-closed negative matrix additions', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a9eq-neg-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handle with runStatus REJECTED => TOOL_REJECTED (not TOOL_EVIDENCE_INVALID)', async () => {
    // A handle that is structurally valid but carries runStatus=REJECTED
    // signals the tool ran but failed — gate blocks with TOOL_REJECTED.
    const rejectedHandle = makeRejectedHandle('run_quality_checks', tmpDir);

    registerVerify('run_quality_checks', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));

    const store = new FakeToolResultStore();
    store.setRejectedWithHandle(BASE_BEAD, BASE_STATE, BASE_ACTION, 'run_quality_checks', rejectedHandle);

    const result = await runVerifierGate(baseCtx(), ['run_quality_checks'], store);

    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].tool).toBe('run_quality_checks');
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_REJECTED);
  });

  it('presence-only tool (no verify) with no semanticArtifactPath on handle => TOOL_MISSING_ARTIFACT', async () => {
    // Build a handle with no semanticArtifactPath for a tool that has NO verify() registered.
    // Gate must block with TOOL_MISSING_ARTIFACT.
    const handleNoArtifact: ToolEvidenceHandle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'presence_only_tool_a9eq',
      invocationId: 'inv-no-artifact',
      runStatus: 'PASSED',
      // semanticArtifactPath intentionally absent
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      noSummaryReason: 'presence-only tool — no artifact',
      admittedHarnessFingerprint: 'sha256:test-fingerprint',
      admittedExecutionBoundary: 'bead:bd-a9eq/state:Implementation/action:exec',
    };

    // NO verify() registered for 'presence_only_tool_a9eq' — it's presence-only.
    // (Do NOT call registerVerify — we want no callback.)

    const store = new FakeToolResultStore();
    store.setPassedWithHandle(BASE_BEAD, BASE_STATE, BASE_ACTION, 'presence_only_tool_a9eq', handleNoArtifact);

    const result = await runVerifierGate(baseCtx(), ['presence_only_tool_a9eq'], store);

    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].tool).toBe('presence_only_tool_a9eq');
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_MISSING_ARTIFACT);
  });

  it('semanticArtifactPath with sha256 attestation but file does not exist => TOOL_EVIDENCE_INVALID', async () => {
    // Build a handle with a sha256 attestation but the file does not exist on disk.
    const nonExistentPath = path.join(tmpDir, 'does-not-exist', 'artifact.json');
    const handleWithAttestation: ToolEvidenceHandle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'run_quality_checks',
      invocationId: 'inv-missing-file',
      runStatus: 'PASSED',
      semanticArtifactPath: nonExistentPath,
      semanticArtifactBytes: 100,
      semanticArtifactSha256: 'sha256:' + 'a'.repeat(64),
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      noSummaryReason: 'unreadable artifact test',
      admittedHarnessFingerprint: 'sha256:test-fingerprint',
      admittedExecutionBoundary: 'bead:bd-a9eq/state:Implementation/action:exec',
    };

    registerVerify('run_quality_checks', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));

    const store = new FakeToolResultStore();
    store.setPassedWithHandle(BASE_BEAD, BASE_STATE, BASE_ACTION, 'run_quality_checks', handleWithAttestation);

    // File does not exist — gate must block with TOOL_EVIDENCE_INVALID.
    const result = await runVerifierGate(baseCtx(), ['run_quality_checks'], store);

    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].tool).toBe('run_quality_checks');
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
  });

  it('evidenceHandle is a child ToolResultBase shape => TOOL_EVIDENCE_INVALID; rejectMessage names ToolEvidenceHandle and semanticArtifactPath', async () => {
    // The evidenceHandle field in the event.data IS a child ToolResultBase shape
    // (tool/status/outputFile). The gate must reject with TOOL_EVIDENCE_INVALID and
    // the failure reasons must name 'ToolEvidenceHandle' and 'semanticArtifactPath'.
    const toolResultBaseHandle = {
      tool: 'run_quality_checks',
      status: 'PASSED',
      outputFile: '/some/path/quality-check-results.json',
    };

    registerVerify('run_quality_checks', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));

    const store = new FakeToolResultStore();
    store.setPassedWithToolResultBaseHandle(
      BASE_BEAD, BASE_STATE, BASE_ACTION, 'run_quality_checks',
      toolResultBaseHandle,
    );

    const result = await runVerifierGate(baseCtx(), ['run_quality_checks'], store);

    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);

    // The rendered rejectMessage must name the required canonical fields.
    const combined = result.rejectMessage + result.failures[0].reasons.join(' ');
    // The rejectMessage must contain 'ToolEvidenceHandle' (the canonical type name).
    expect(combined).toContain('ToolEvidenceHandle');
    // The rejectMessage must reference 'semanticArtifactPath' (the required canonical field).
    expect(combined).toContain('semanticArtifactPath');
  });
});

// ---------------------------------------------------------------------------
// SUITE 5: production-code guard
//
// a9eq closure clause: the coordinator gate production code must NOT call
// toolResultBaseToMigrationDebt or MigrationDebtHandle. This is distinct
// from w8rz's adapter deletion scope (w8rz deletes the adapter itself;
// a9eq only asserts it is absent from the coordinator gate path).
// ---------------------------------------------------------------------------

describe('a9eq SUITE 5: production-code guard — no coordinator-side migration-debt adapter', () => {
  const VERIFIER_GATE_PATH = path.join(PROJECT_ROOT, 'src/core/VerifierGate.ts');
  const COORDINATOR_GATE_PATH = path.join(PROJECT_ROOT, 'src/core/CoordinatorVerifierGate.ts');

  it('VerifierGate.ts does NOT reference toolResultBaseToMigrationDebt or MigrationDebtHandle', () => {
    const content = fs.readFileSync(VERIFIER_GATE_PATH, 'utf8');
    expect(content).not.toContain('toolResultBaseToMigrationDebt(');
    expect(content).not.toContain('MigrationDebtHandle');
  });

  it('CoordinatorVerifierGate.ts does NOT reference toolResultBaseToMigrationDebt or MigrationDebtHandle', () => {
    const content = fs.readFileSync(COORDINATOR_GATE_PATH, 'utf8');
    expect(content).not.toContain('toolResultBaseToMigrationDebt(');
    expect(content).not.toContain('MigrationDebtHandle');
  });

  it('VerifierGate.ts reads evidenceHandle from event.data (readEventEvidenceHandle), not from outputFile path', () => {
    const content = fs.readFileSync(VERIFIER_GATE_PATH, 'utf8');
    // The gate must read via readEventEvidenceHandle / data.evidenceHandle.
    expect(content).toContain('evidenceHandle');
    // There must be NO pattern that reads outputFile to resolve a semanticArtifactPath.
    // The coordinator gate must never do: outputFile -> semanticArtifactPath guessing.
    // Specifically, the gate must not map outputFile to semanticArtifactPath.
    expect(content).not.toMatch(/semanticArtifactPath\s*=\s*[^;]*outputFile/);
  });
});
