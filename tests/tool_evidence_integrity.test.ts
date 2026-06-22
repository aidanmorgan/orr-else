/**
 * pi-experiment-zog2.11 — ToolEvidenceHandle integrity validation tests.
 *
 * Proves the TOOL_EVIDENCE_INVALID enforcement added by zog2.11:
 *   - Forged outputFile event (outputFile-only, no evidenceHandle)
 *   - Deleted artifact (file removed after handle written)
 *   - Path escape (semanticArtifactPath outside toolOutputRoot)
 *   - Hash mismatch (sha256 declared but file was tampered)
 *   - Byte mismatch (semanticArtifactBytes declared but file was replaced)
 *   - Stale fingerprint (admittedHarnessFingerprint != currentHarnessFingerprint)
 *   - Wrong execution boundary (admittedExecutionBoundary != gate context)
 *   - Malformed summary (summaryMode='summary' but no rtkSummary)
 *   - Missing noSummaryReason (summaryMode='none' but no noSummaryReason)
 *   - Raw archive substitution (semanticArtifactPath is a rawTransportArchivePaths entry)
 *   - Valid evidence pass (all checks pass → gate advances)
 *   - Schema version mismatch
 *
 * MUTATION-PROVABLE: This test file contains a "sentinel" test that verifies
 * TOOL_EVIDENCE_INVALID is actually emitted by the gate (not a pass).
 * Removing the `validateHandleIntegrity` call from VerifierGate.ts
 * would cause at minimum the hash-mismatch / boundary / fingerprint / raw-archive
 * tests to return `pass:true` instead of `pass:false`, failing this suite.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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
  evaluateCoordinatorGate,
  type CoordinatorVerifierGateDeps,
  type CoordinatorGateEventStore,
  type CoordinatorGateArtifactPaths,
  type CoordinatorGateRequiredToolResolver,
} from '../src/core/CoordinatorVerifierGate.js';
import {
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
  type ToolEvidenceHandle,
} from '../src/core/ToolEvidenceHandle.js';
import { DomainEventName, ToolResultStatus } from '../src/constants/domain.js';
import type { DomainEvent } from '../src/core/EventStoreTypes.js';

// ---------------------------------------------------------------------------
// Fake store
// ---------------------------------------------------------------------------

class SingleEventStore implements VerifierGateEventStore {
  constructor(private readonly event: DomainEvent | undefined) {}
  async latestToolResultEvent(): Promise<DomainEvent | undefined> {
    return this.event;
  }
}

function makeEvent(tool: string, evidenceHandle: ToolEvidenceHandle | undefined, outputFile?: string): DomainEvent {
  return {
    id: `evt-${tool}`,
    type: DomainEventName.PROJECT_TOOL_SUCCEEDED,
    timestamp: new Date().toISOString(),
    sessionId: 'test',
    data: {
      beadId: 'bd-zog2-11', stateId: 'Implementation', actionId: 'exec',
      tool,
      status: ToolResultStatus.PASSED,
      ...(outputFile ? { outputFile } : {}),
      ...(evidenceHandle ? { evidenceHandle } : {}),
    }
  };
}

// Base gate context (matches the handles' admittedExecutionBoundary).
const BASE_BEAD = 'bd-zog2-11';
const BASE_STATE = 'Implementation';
const BASE_ACTION = 'exec';

// Registry cleanup.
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

// Helper to compute sha256 of a buffer.
function sha256(content: string): string {
  return 'sha256:' + crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

// Build a minimal valid PASSED handle that points to a file inside tmpDir.
function makeValidHandle(tool: string, artifactPath: string, tmpDir: string, overrides: Partial<ToolEvidenceHandle> = {}): ToolEvidenceHandle {
  return {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: tool,
    invocationId: `inv-${tool}-zog2-11`,
    runStatus: 'PASSED',
    semanticArtifactPath: artifactPath,
    toolOutputRoot: tmpDir,
    summaryMode: 'none',
    noSummaryReason: 'zog2.11 integrity test fixture',
    admittedHarnessFingerprint: 'sha256:current-fingerprint',
    admittedExecutionBoundary: `bead:${BASE_BEAD}/state:${BASE_STATE}/action:${BASE_ACTION}`,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Forged outputFile event (no evidenceHandle) → TOOL_EVIDENCE_INVALID
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: forged outputFile event (no evidenceHandle)', () => {
  it('outputFile-only event (no canonical evidenceHandle) → TOOL_EVIDENCE_INVALID', async () => {
    const forgedEvent = makeEvent('forged_tool', undefined, '/some/forged/output.json');
    registerVerify('forged_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: ['would pass'] }));

    const result = await runVerifierGate(
      { beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION, writeSet: [], artifacts: {} },
      ['forged_tool'],
      new SingleEventStore(forgedEvent)
    );

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
    expect(result.failures[0].tool).toBe('forged_tool');
  });
});

// ---------------------------------------------------------------------------
// 2. Deleted artifact → TOOL_EVIDENCE_INVALID (hash/bytes attestation required)
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: deleted artifact (file removed after handle written)', () => {
  it('handle with sha256 attesting to a deleted file → TOOL_EVIDENCE_INVALID', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-del-')));
    const content = '{"verdict":"PASS"}';
    const artifactPath = path.join(tmpDir, 'result.json');
    fs.writeFileSync(artifactPath, content);
    const hash = sha256(content);

    // Build a handle with sha256 attesting to the file, then DELETE the file.
    const handle = makeValidHandle('del_tool', artifactPath, tmpDir, {
      semanticArtifactSha256: hash,
      semanticArtifactBytes: Buffer.byteLength(content, 'utf8'),
    });
    fs.rmSync(artifactPath); // delete after handle written

    try {
      registerVerify('del_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));
      const result = await runVerifierGate(
        { beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION, writeSet: [], artifacts: {} },
        ['del_tool'],
        new SingleEventStore(makeEvent('del_tool', handle))
      );

      expect(result.pass).toBe(false);
      expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
      expect(result.failures[0].reasons.join(' ')).toMatch(/does not exist|deleted|never written/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Path escape (semanticArtifactPath outside toolOutputRoot) → TOOL_EVIDENCE_INVALID
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: path escape (semanticArtifactPath outside toolOutputRoot)', () => {
  it('semanticArtifactPath outside toolOutputRoot → TOOL_EVIDENCE_INVALID', async () => {
    // Use a path outside the declared toolOutputRoot.
    const handle: ToolEvidenceHandle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'escape_tool',
      invocationId: 'inv-escape',
      runStatus: 'PASSED',
      semanticArtifactPath: '/outside/etc/passwd', // OUTSIDE toolOutputRoot
      toolOutputRoot: '/inside-root',
      summaryMode: 'none',
      noSummaryReason: 'path escape test',
      admittedHarnessFingerprint: 'sha256:fp',
      admittedExecutionBoundary: `bead:${BASE_BEAD}/state:${BASE_STATE}/action:${BASE_ACTION}`,
    };

    registerVerify('escape_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: ['would pass'] }));
    const result = await runVerifierGate(
      { beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION, writeSet: [], artifacts: {} },
      ['escape_tool'],
      new SingleEventStore(makeEvent('escape_tool', handle))
    );

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
    expect(result.failures[0].reasons.join(' ')).toMatch(/toolOutputRoot|inside-root|outside/i);
  });
});

// ---------------------------------------------------------------------------
// 4. Hash mismatch (file tampered after handle written) → TOOL_EVIDENCE_INVALID
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: hash mismatch (file content tampered)', () => {
  it('on-disk sha256 differs from semanticArtifactSha256 → TOOL_EVIDENCE_INVALID', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-hash-')));
    const artifactPath = path.join(tmpDir, 'result.json');

    // Write original content, record its hash, then OVERWRITE the file.
    const originalContent = '{"verdict":"PASS"}';
    const tamperedContent = '{"verdict":"FAIL","injected":true}';
    fs.writeFileSync(artifactPath, originalContent);
    const originalHash = sha256(originalContent);

    // Build handle with the ORIGINAL hash, then overwrite the file (tamper).
    const handle = makeValidHandle('hash_tool', artifactPath, tmpDir, {
      semanticArtifactSha256: originalHash,
      semanticArtifactBytes: Buffer.byteLength(originalContent, 'utf8'),
    });
    fs.writeFileSync(artifactPath, tamperedContent); // tamper AFTER handle written

    try {
      registerVerify('hash_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));
      const result = await runVerifierGate(
        { beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION, writeSet: [], artifacts: {} },
        ['hash_tool'],
        new SingleEventStore(makeEvent('hash_tool', handle))
      );

      expect(result.pass).toBe(false);
      expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
      expect(result.failures[0].reasons.join(' ')).toMatch(/sha256|mismatch|tampered|modified/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Byte mismatch (file replaced with different-length content) → TOOL_EVIDENCE_INVALID
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: byte mismatch (file replaced with different-size content)', () => {
  it('on-disk byte count differs from semanticArtifactBytes → TOOL_EVIDENCE_INVALID', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-bytes-')));
    const artifactPath = path.join(tmpDir, 'result.json');

    const originalContent = '{"x":1}'; // 7 bytes
    fs.writeFileSync(artifactPath, originalContent);

    const handle = makeValidHandle('bytes_tool', artifactPath, tmpDir, {
      // Only attest to bytes (not sha256) — still triggers the integrity check path.
      semanticArtifactBytes: Buffer.byteLength(originalContent, 'utf8'),
    });

    // Replace with a longer file (different byte count).
    fs.writeFileSync(artifactPath, '{"x":1,"injected":"extra-content-padding-xxxxxxxxxx"}');

    try {
      registerVerify('bytes_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));
      const result = await runVerifierGate(
        { beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION, writeSet: [], artifacts: {} },
        ['bytes_tool'],
        new SingleEventStore(makeEvent('bytes_tool', handle))
      );

      expect(result.pass).toBe(false);
      expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
      expect(result.failures[0].reasons.join(' ')).toMatch(/bytes|mismatch|modified/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Stale fingerprint → TOOL_EVIDENCE_INVALID
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: stale harness fingerprint', () => {
  it('admittedHarnessFingerprint != currentHarnessFingerprint → TOOL_EVIDENCE_INVALID', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-fp-')));
    const artifactPath = path.join(tmpDir, 'result.json');
    fs.writeFileSync(artifactPath, '{"ok":true}');

    // Handle claims it was produced by fingerprint A, but gate runs with fingerprint B.
    const handle = makeValidHandle('fp_tool', artifactPath, tmpDir, {
      admittedHarnessFingerprint: 'sha256:old-fingerprint-from-previous-version',
    });

    try {
      registerVerify('fp_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));
      const result = await runVerifierGate(
        {
          beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION,
          writeSet: [], artifacts: {},
          currentHarnessFingerprint: 'sha256:new-fingerprint-different-version',
        },
        ['fp_tool'],
        new SingleEventStore(makeEvent('fp_tool', handle))
      );

      expect(result.pass).toBe(false);
      expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
      expect(result.failures[0].reasons.join(' ')).toMatch(/fingerprint|stale|mismatch/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Wrong execution boundary → TOOL_EVIDENCE_INVALID
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: wrong execution boundary (cross-context reuse)', () => {
  it('admittedExecutionBoundary != gate context boundary → TOOL_EVIDENCE_INVALID', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-bnd-')));
    const artifactPath = path.join(tmpDir, 'result.json');
    fs.writeFileSync(artifactPath, '{"ok":true}');

    // Handle claims a DIFFERENT bead/state/action than the current gate context.
    const handle = makeValidHandle('bnd_tool', artifactPath, tmpDir, {
      admittedExecutionBoundary: 'bead:DIFFERENT-BEAD/state:WrongState/action:wrongAction',
    });

    try {
      registerVerify('bnd_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));
      const result = await runVerifierGate(
        {
          beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION,
          writeSet: [], artifacts: {},
          enforceExecutionBoundary: true, // explicitly enable boundary enforcement
        },
        ['bnd_tool'],
        new SingleEventStore(makeEvent('bnd_tool', handle))
      );

      expect(result.pass).toBe(false);
      expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
      expect(result.failures[0].reasons.join(' ')).toMatch(/boundary|context|cross-context/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Malformed summary (summaryMode='summary' but no rtkSummary) → TOOL_EVIDENCE_INVALID
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: malformed summary declaration', () => {
  it('summaryMode="summary" with no rtkSummary (structural validation) → TOOL_EVIDENCE_INVALID', async () => {
    // This is caught at the validateEventHandle level (structural validation):
    // summaryMode='summary' without rtkSummary fails validateToolEvidenceHandle.
    const handle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'summary_tool',
      invocationId: 'inv-summary',
      runStatus: 'PASSED',
      semanticArtifactPath: '/root/result.json',
      toolOutputRoot: '/root',
      summaryMode: 'summary', // summaryMode=summary but NO rtkSummary field
      // rtkSummary intentionally absent
      admittedHarnessFingerprint: 'sha256:fp',
      admittedExecutionBoundary: `bead:${BASE_BEAD}/state:${BASE_STATE}/action:${BASE_ACTION}`,
    };

    registerVerify('summary_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));
    const result = await runVerifierGate(
      { beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION, writeSet: [], artifacts: {} },
      ['summary_tool'],
      new SingleEventStore(makeEvent('summary_tool', handle as unknown as ToolEvidenceHandle))
    );

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
    expect(result.failures[0].reasons.join(' ')).toMatch(/rtkSummary|summaryMode|required/i);
  });
});

// ---------------------------------------------------------------------------
// 9. Missing noSummaryReason (summaryMode='none' but absent) → TOOL_EVIDENCE_INVALID
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: missing noSummaryReason', () => {
  it('summaryMode="none" with no noSummaryReason → TOOL_EVIDENCE_INVALID', async () => {
    const handle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'noreason_tool',
      invocationId: 'inv-noreason',
      runStatus: 'PASSED',
      semanticArtifactPath: '/root/result.json',
      toolOutputRoot: '/root',
      summaryMode: 'none', // summaryMode=none but NO noSummaryReason
      // noSummaryReason intentionally absent
      admittedHarnessFingerprint: 'sha256:fp',
      admittedExecutionBoundary: `bead:${BASE_BEAD}/state:${BASE_STATE}/action:${BASE_ACTION}`,
    };

    registerVerify('noreason_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));
    const result = await runVerifierGate(
      { beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION, writeSet: [], artifacts: {} },
      ['noreason_tool'],
      new SingleEventStore(makeEvent('noreason_tool', handle as unknown as ToolEvidenceHandle))
    );

    expect(result.pass).toBe(false);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
    expect(result.failures[0].reasons.join(' ')).toMatch(/noSummaryReason|required|summaryMode/i);
  });
});

// ---------------------------------------------------------------------------
// 10. Raw archive substitution → TOOL_EVIDENCE_INVALID
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: raw archive path substitution', () => {
  it('semanticArtifactPath is one of rawTransportArchivePaths → TOOL_EVIDENCE_INVALID', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-raw-')));
    const archivePath = path.join(tmpDir, 'stdout.archive');
    fs.writeFileSync(archivePath, 'raw stdout content');

    // The handle uses a raw transport archive path as the semanticArtifactPath — forbidden.
    const handle = makeValidHandle('raw_tool', archivePath, tmpDir, {
      rawTransportArchivePaths: [archivePath], // archive is listed here too
      // semanticArtifactPath points to the SAME archive (substitution)
    });

    try {
      registerVerify('raw_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));
      const result = await runVerifierGate(
        { beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION, writeSet: [], artifacts: {} },
        ['raw_tool'],
        new SingleEventStore(makeEvent('raw_tool', handle))
      );

      expect(result.pass).toBe(false);
      expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
      expect(result.failures[0].reasons.join(' ')).toMatch(/archive|substitution|rawTransport/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 11. Schema version mismatch → TOOL_EVIDENCE_INVALID
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: schema version mismatch', () => {
  it('handle schemaVersion != TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION → TOOL_EVIDENCE_INVALID', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-sv-')));
    const artifactPath = path.join(tmpDir, 'result.json');
    fs.writeFileSync(artifactPath, '{"ok":true}');

    const handle = makeValidHandle('sv_tool', artifactPath, tmpDir, {
      schemaVersion: '0.0.1', // WRONG version — does not match TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION
    });

    try {
      registerVerify('sv_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));
      const result = await runVerifierGate(
        { beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION, writeSet: [], artifacts: {} },
        ['sv_tool'],
        new SingleEventStore(makeEvent('sv_tool', handle))
      );

      expect(result.pass).toBe(false);
      expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
      expect(result.failures[0].reasons.join(' ')).toMatch(/schemaVersion|mismatch/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 12. Valid evidence pass (all checks pass → gate advances)
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: valid evidence pass (all checks pass)', () => {
  it('valid handle with matching sha256, bytes, boundary, fingerprint → gate passes', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-pass-')));
    const content = '{"verdict":"PASS","result":"clean"}';
    const artifactPath = path.join(tmpDir, 'result.json');
    fs.writeFileSync(artifactPath, content);

    const contentHash = sha256(content);
    const contentBytes = Buffer.byteLength(content, 'utf8');
    const currentFingerprint = 'sha256:known-good-fingerprint';

    const handle = makeValidHandle('pass_tool', artifactPath, tmpDir, {
      semanticArtifactSha256: contentHash,
      semanticArtifactBytes: contentBytes,
      admittedHarnessFingerprint: currentFingerprint,
    });

    try {
      registerVerify('pass_tool', (ctx) => {
        // Verify we can read the artifact via evidenceHandles (canonical path).
        const h = ctx.evidenceHandles['pass_tool'];
        if (!h || !h.semanticArtifactPath) {
          return { verdict: VerifyVerdict.FAIL, reasons: ['no canonical handle'] };
        }
        const fileContent = fs.readFileSync(h.semanticArtifactPath, 'utf8');
        const parsed = JSON.parse(fileContent) as { verdict?: string };
        if (parsed.verdict === 'PASS') {
          return { verdict: VerifyVerdict.PASS, reasons: ['valid evidence'] };
        }
        return { verdict: VerifyVerdict.FAIL, reasons: ['unexpected content'] };
      });

      const result = await runVerifierGate(
        {
          beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION,
          writeSet: [], artifacts: {},
          currentHarnessFingerprint: currentFingerprint,
          enforceExecutionBoundary: true,
        },
        ['pass_tool'],
        new SingleEventStore(makeEvent('pass_tool', handle))
      );

      expect(result.pass).toBe(true);
      expect(result.failures).toHaveLength(0);
      expect(result.perTool[0].verdict).toBe(VerifyVerdict.PASS);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 13. MUTATION-PROVABLE sentinel: verify that integrity enforcement actually blocks
// ---------------------------------------------------------------------------

describe('zog2.11 integrity: mutation-provable sentinel', () => {
  it('SENTINEL: hash mismatch is blocked with TOOL_EVIDENCE_INVALID (not pass:true)', async () => {
    // This test MUST fail if validateHandleIntegrity is removed or bypassed from the gate.
    // If the enforcement is removed, the gate would return pass:true (verify() returns PASS).
    // This is the mutation-provability requirement from finding 6.
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-sentinel-')));
    const artifactPath = path.join(tmpDir, 'sentinel.json');

    const original = '{"sentinel":"original"}';
    const tampered = '{"sentinel":"TAMPERED_content_that_is_longer"}';
    fs.writeFileSync(artifactPath, original);
    const goodHash = sha256(original);
    const goodBytes = Buffer.byteLength(original, 'utf8');

    const handle = makeValidHandle('sentinel_tool', artifactPath, tmpDir, {
      semanticArtifactSha256: goodHash,
      semanticArtifactBytes: goodBytes,
    });

    // Tamper the file AFTER writing the handle.
    fs.writeFileSync(artifactPath, tampered);

    try {
      // Register a verify() that would PASS if called — proving the gate blocks BEFORE verify().
      let verifyWasCalled = false;
      registerVerify('sentinel_tool', () => {
        verifyWasCalled = true;
        return { verdict: VerifyVerdict.PASS, reasons: ['should not reach here'] };
      });

      const result = await runVerifierGate(
        { beadId: BASE_BEAD, stateId: BASE_STATE, actionId: BASE_ACTION, writeSet: [], artifacts: {} },
        ['sentinel_tool'],
        new SingleEventStore(makeEvent('sentinel_tool', handle))
      );

      // MUST be blocked: tampered artifact should fail integrity check.
      expect(result.pass).toBe(false);
      expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);

      // The gate must NOT have consulted verify() — it must block before that.
      // This proves the integrity check fires BEFORE the verify() callback.
      expect(verifyWasCalled).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 14. END-TO-END via evaluateCoordinatorGate (production seam)
//
// These tests exercise the REAL coordinator path (not runVerifierGate directly)
// to prove that currentHarnessFingerprint and enforceExecutionBoundary are
// threaded through CoordinatorVerifierGateDeps → VerifierGateContext →
// validateHandleIntegrity. Removing the wiring from evaluateCoordinatorGate
// would cause these tests to return ran:true, pass:true instead of
// ran:true, pass:false — mutation-provable through the production seam.
// ---------------------------------------------------------------------------

/** Minimal CoordinatorGateEventStore double. */
class CoordSingleEventStore implements CoordinatorGateEventStore {
  private readonly event: DomainEvent;
  constructor(event: DomainEvent) { this.event = event; }
  async latestToolResultEvent(): Promise<DomainEvent | undefined> { return this.event; }
  async record(): Promise<void> { /* no-op */ }
}

/** Minimal ArtifactPaths double (returns empty). */
const emptyArtifactPaths: CoordinatorGateArtifactPaths = {
  resolve: async () => ({ artifactPaths: {} }),
};

/** Minimal RequiredToolResolver double (returns tool names as-is). */
function makeResolver(toolNames: string[]): CoordinatorGateRequiredToolResolver {
  return {
    resolve: async () => ({ toolNames }),
  };
}

/** Minimal HarnessConfig double (no states, no tools — resolver provides the tool list). */
const minimalConfig = { states: {}, tools: [] } as unknown as Parameters<typeof evaluateCoordinatorGate>[0]['config'];

function makeCoordEvent(tool: string, handle: ToolEvidenceHandle): DomainEvent {
  return {
    id: `coord-evt-${tool}`,
    type: DomainEventName.PROJECT_TOOL_SUCCEEDED,
    timestamp: new Date().toISOString(),
    sessionId: 'coord-test',
    data: {
      beadId: 'bd-coord-test', stateId: 'Implementation', actionId: 'exec',
      tool,
      status: ToolResultStatus.PASSED,
      evidenceHandle: handle,
    },
  };
}

describe('zog2.11 end-to-end via evaluateCoordinatorGate: stale fingerprint blocked', () => {
  it('MUTATION-PROVABLE: stale admittedHarnessFingerprint is blocked through evaluateCoordinatorGate', async () => {
    // This test proves that currentHarnessFingerprint wiring in evaluateCoordinatorGate
    // actually reaches validateHandleIntegrity. Removing the wiring (not passing
    // currentHarnessFingerprint to VerifierGateContext) would make this return pass:true.
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-coord-fp-')));
    const artifactPath = path.join(tmpDir, 'result.json');
    fs.writeFileSync(artifactPath, '{"ok":true}');

    const CURRENT_FP = 'sha256:current-coordinator-fingerprint';
    const STALE_FP = 'sha256:stale-old-fingerprint';

    const handle: ToolEvidenceHandle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'coord_fp_tool',
      invocationId: 'inv-coord-fp',
      runStatus: 'PASSED',
      semanticArtifactPath: artifactPath,
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      noSummaryReason: 'coordinator fingerprint test',
      admittedHarnessFingerprint: STALE_FP,   // stale — does not match current
      admittedExecutionBoundary: 'bead:bd-coord-test/state:Implementation/action:exec',
    };

    try {
      let verifyWasCalled = false;
      verifier.register('coord_fp_tool', () => {
        verifyWasCalled = true;
        return { verdict: VerifyVerdict.PASS, reasons: ['should not reach'] };
      });
      registered.push('coord_fp_tool');

      const deps: CoordinatorVerifierGateDeps = {
        eventStore: new CoordSingleEventStore(makeCoordEvent('coord_fp_tool', handle)),
        artifactPaths: emptyArtifactPaths,
        requiredToolResolver: makeResolver(['coord_fp_tool']),
        projectRoot: tmpDir,
        config: minimalConfig,
        currentHarnessFingerprint: CURRENT_FP,   // injected via deps
        enforceExecutionBoundary: true,
      };

      const outcome = await evaluateCoordinatorGate(deps, {
        beadId: 'bd-coord-test',
        stateId: 'Implementation',
        actionId: 'exec',
        requiredTools: undefined, // resolver provides names directly
      });

      // Gate must have run and blocked on stale fingerprint.
      expect(outcome.ran).toBe(true);
      expect(outcome.pass).toBe(false);
      expect(outcome.failures).toHaveLength(1);
      expect(outcome.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
      expect(outcome.failures[0].reasons.join(' ')).toMatch(/fingerprint|stale|mismatch/i);

      // verify() must NOT have been called — blocked before it.
      expect(verifyWasCalled).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('zog2.11 end-to-end via evaluateCoordinatorGate: wrong boundary blocked', () => {
  it('MUTATION-PROVABLE: wrong admittedExecutionBoundary is blocked through evaluateCoordinatorGate', async () => {
    // This test proves that enforceExecutionBoundary wiring in evaluateCoordinatorGate
    // actually reaches validateHandleIntegrity. Removing the wiring (not passing
    // enforceExecutionBoundary:true to VerifierGateContext) would make this return pass:true.
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-11-coord-bnd-')));
    const artifactPath = path.join(tmpDir, 'result.json');
    fs.writeFileSync(artifactPath, '{"ok":true}');

    const handle: ToolEvidenceHandle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'coord_bnd_tool',
      invocationId: 'inv-coord-bnd',
      runStatus: 'PASSED',
      semanticArtifactPath: artifactPath,
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      noSummaryReason: 'coordinator boundary test',
      admittedHarnessFingerprint: 'sha256:fp',
      admittedExecutionBoundary: 'bead:WRONG-BEAD/state:WrongState/action:wrongAction',  // wrong
    };

    try {
      let verifyWasCalled = false;
      verifier.register('coord_bnd_tool', () => {
        verifyWasCalled = true;
        return { verdict: VerifyVerdict.PASS, reasons: ['should not reach'] };
      });
      registered.push('coord_bnd_tool');

      const deps: CoordinatorVerifierGateDeps = {
        eventStore: new CoordSingleEventStore(makeCoordEvent('coord_bnd_tool', handle)),
        artifactPaths: emptyArtifactPaths,
        requiredToolResolver: makeResolver(['coord_bnd_tool']),
        projectRoot: tmpDir,
        config: minimalConfig,
        enforceExecutionBoundary: true,   // injected via deps
      };

      const outcome = await evaluateCoordinatorGate(deps, {
        beadId: 'bd-coord-test',
        stateId: 'Implementation',
        actionId: 'exec',
        requiredTools: undefined,
      });

      // Gate must have run and blocked on wrong boundary.
      expect(outcome.ran).toBe(true);
      expect(outcome.pass).toBe(false);
      expect(outcome.failures).toHaveLength(1);
      expect(outcome.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
      expect(outcome.failures[0].reasons.join(' ')).toMatch(/boundary|context|cross-context/i);

      // verify() must NOT have been called — blocked before it.
      expect(verifyWasCalled).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
