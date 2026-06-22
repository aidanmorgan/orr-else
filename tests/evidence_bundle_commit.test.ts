/**
 * pi-experiment-dsm2.7 — EvidenceBundleCommit contract tests.
 *
 * Proves the evidence-bundle commit protocol:
 *   1. commitEvidenceBundle() records a progress-visible event ONLY after the
 *      artifact + manifest are durable and ALL cross-checks pass.
 *   2. A crash at EACH persistence step yields a non-progress
 *      EVIDENCE_BUNDLE_QUARANTINED diagnostic (not a progress event).
 *   3. isEvidenceBundleComplete() returns false for each incomplete/mismatched
 *      case and true only for a fully durable cross-checked bundle.
 *   4. The EVIDENCE_BUNDLE_QUARANTINED event is INFORMATIONAL and NOT in
 *      REPLAY_CRITICAL_EVENT_TYPES.
 *   5. Mutation-provable sentinel: removing the cross-check call from
 *      crossCheckEvidenceBundle() would flip the hash-mismatch, stale-fingerprint,
 *      and boundary-mismatch tests from quarantined→committed.
 *
 * Load-bearing: each crash-simulation test fails if the cross-check is removed
 * (the event would be committed instead of quarantined).
 *
 * Style mirrors tests/tool_evidence_integrity.test.ts and
 * tests/v2_replay_quarantine.test.ts.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  commitEvidenceBundle,
  crossCheckEvidenceBundle,
  isEvidenceBundleComplete,
  type EvidenceBundle,
  type EvidenceBundleDeps,
  type EvidenceBundleStore,
  type EvidenceBundleQuarantinedPayload,
} from '../src/core/EvidenceBundleCommit.js';

import {
  buildArtifactManifest,
  writeArtifactManifest,
} from '../src/core/ArtifactManifest.js';

import {
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
  type ToolEvidenceHandle,
} from '../src/core/ToolEvidenceHandle.js';

import { DomainEventName } from '../src/constants/domain.js';
import { REPLAY_CRITICAL_EVENT_TYPES } from '../src/constants/domain.js';
import { DOMAIN_EVENT_SCHEMA_METADATA } from '../src/core/DomainEventSchemas.js';

// ---------------------------------------------------------------------------
// Minimal fake event store
// ---------------------------------------------------------------------------

interface RecordedCall {
  event: string;
  data: unknown;
}

class CapturingStore implements EvidenceBundleStore {
  readonly calls: RecordedCall[] = [];
  async record(event: string, data: unknown): Promise<void> {
    this.calls.push({ event, data });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ebc-test-'));
}

function writeArtifactFile(dir: string, name: string, content: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

const CURRENT_FINGERPRINT = 'sha256:abc123currentfingerprint';
const MATCHING_BOUNDARY = 'bead:B1/state:Planning/action:formulate-plan';

function makeValidHandle(artifactPath: string): ToolEvidenceHandle {
  return {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: 'plan_tool',
    invocationId: 'inv-001',
    runStatus: 'PASSED',
    semanticArtifactPath: artifactPath,
    toolOutputRoot: path.dirname(artifactPath),
    summaryMode: 'none',
    noSummaryReason: 'no summary needed for tests',
    admittedHarnessFingerprint: CURRENT_FINGERPRINT,
    admittedExecutionBoundary: MATCHING_BOUNDARY,
  };
}

function makeDeps(overrides: Partial<EvidenceBundleDeps> = {}): EvidenceBundleDeps {
  return {
    currentHarnessFingerprint: CURRENT_FINGERPRINT,
    executionBoundaryRef: MATCHING_BOUNDARY,
    ...overrides,
  };
}

function makeBundle(
  artifactPath: string,
  overrides: Partial<EvidenceBundle> = {}
): EvidenceBundle {
  return {
    bundleId: 'bundle-001',
    handle: makeValidHandle(artifactPath),
    artifactPath,
    ...overrides,
  };
}

/** Write artifact + manifest sidecar. Returns bundle for the written artifact. */
function writeFullBundle(
  dir: string,
  content: string = '{"hello":"world"}'
): { artifactPath: string; bundle: EvidenceBundle } {
  const artifactPath = writeArtifactFile(dir, 'artifact.json', content);
  const manifest = buildArtifactManifest({
    artifactId: 'planContract',
    producingTool: 'plan_tool',
    producingAction: 'verify',
    runId: 'run-001',
    beadId: 'B1',
    stateId: 'Planning',
    actionId: 'formulate-plan',
    semanticType: 'planContract',
    contentSchemaId: 'test.schema.unused',
    contentSchemaVersion: '1.0.0',
    artifactPath,
    retentionClass: 'semantic',
    replayCritical: true,
    verifierConsumptionPolicy: 'required',
  });
  writeArtifactManifest(manifest);
  const bundle = makeBundle(artifactPath);
  return { artifactPath, bundle };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  tmpDirs.length = 0;
});

// ---------------------------------------------------------------------------
// AC4 (also check AC4 first — registration check)
// ---------------------------------------------------------------------------

describe('AC4: EVIDENCE_BUNDLE_QUARANTINED is INFORMATIONAL and NOT in REPLAY_CRITICAL', () => {
  it('is registered in DOMAIN_EVENT_SCHEMA_METADATA', () => {
    const meta = DOMAIN_EVENT_SCHEMA_METADATA[DomainEventName.EVIDENCE_BUNDLE_QUARANTINED];
    expect(meta).toBeDefined();
  });

  it('has replayImpact INFORMATIONAL', () => {
    const meta = DOMAIN_EVENT_SCHEMA_METADATA[DomainEventName.EVIDENCE_BUNDLE_QUARANTINED];
    expect(meta?.replayImpact).toBe('INFORMATIONAL');
  });

  it('is NOT in REPLAY_CRITICAL_EVENT_TYPES (must never be treated as progress)', () => {
    expect(REPLAY_CRITICAL_EVENT_TYPES.has(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// AC1: commitEvidenceBundle — progress event only after complete bundle
// ---------------------------------------------------------------------------

describe('AC1: commitEvidenceBundle() records progress event only after full bundle is durable+cross-checked', () => {
  it('records the progress event when all checks pass', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    const store = new CapturingStore();
    const deps = makeDeps();

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', { foo: 'bar' }, store, deps
    );

    expect(result.committed).toBe(true);
    expect(store.calls).toHaveLength(1);
    expect(store.calls[0]?.event).toBe('ROUTE_EVENT_EMITTED');
    expect(store.calls[0]?.data).toEqual({ foo: 'bar' });
  });

  it('does NOT record the progress event when bundle is incomplete', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const bundle = makeBundle('/nonexistent/path/artifact.json');
    const store = new CapturingStore();

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', { foo: 'bar' }, store, makeDeps()
    );

    expect(result.committed).toBe(false);
    // Only the quarantine diagnostic, not the progress event
    expect(store.calls).toHaveLength(1);
    expect(store.calls[0]?.event).toBe(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
  });
});

// ---------------------------------------------------------------------------
// AC2: Crash simulation — each persistence step yields QUARANTINED diagnostic
// ---------------------------------------------------------------------------

describe('AC2: crash simulation — each failure produces exactly one QUARANTINED diagnostic', () => {

  it('CRASH: artifact written but manifest absent → MISSING_MANIFEST quarantine', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    // Write artifact but NO manifest
    const artifactPath = writeArtifactFile(dir, 'artifact.json', '{"hello":"world"}');
    const bundle = makeBundle(artifactPath);
    const store = new CapturingStore();

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', {}, store, makeDeps()
    );

    expect(result.committed).toBe(false);
    expect(result.reason).toBe('MISSING_MANIFEST');
    expect(store.calls).toHaveLength(1);
    const payload = store.calls[0]?.data as EvidenceBundleQuarantinedPayload;
    expect(store.calls[0]?.event).toBe(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
    expect(payload.reason).toBe('MISSING_MANIFEST');
    expect(payload.bundleId).toBe('bundle-001');
    expect(payload.eventType).toBe('ROUTE_EVENT_EMITTED');
  });

  it('CRASH: artifact missing entirely → MISSING_ARTIFACT quarantine', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const bundle = makeBundle(path.join(dir, 'no-such-file.json'));
    const store = new CapturingStore();

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', {}, store, makeDeps()
    );

    expect(result.committed).toBe(false);
    expect(result.reason).toBe('MISSING_ARTIFACT');
    expect(store.calls[0]?.event).toBe(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
    const payload = store.calls[0]?.data as EvidenceBundleQuarantinedPayload;
    expect(payload.reason).toBe('MISSING_ARTIFACT');
  });

  it('CRASH: manifest written but artifact content tampered (hash mismatch) → HASH_MISMATCH quarantine', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { artifactPath, bundle } = writeFullBundle(dir);
    // Tamper the artifact AFTER manifest is written — SAME byte length, different content
    // Original: '{"hello":"world"}' = 17 bytes
    // Tampered: '{"hello":"XXXXX"}' = 17 bytes (same length, different hash)
    fs.writeFileSync(artifactPath, '{"hello":"XXXXX"}', 'utf8');
    const store = new CapturingStore();

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', {}, store, makeDeps()
    );

    expect(result.committed).toBe(false);
    expect(result.reason).toBe('HASH_MISMATCH');
    expect(store.calls[0]?.event).toBe(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
    const payload = store.calls[0]?.data as EvidenceBundleQuarantinedPayload;
    expect(payload.reason).toBe('HASH_MISMATCH');
  });

  it('CRASH: stale admittedHarnessFingerprint → STALE_FINGERPRINT quarantine', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    // Use a DIFFERENT current fingerprint — stale
    const store = new CapturingStore();
    const deps = makeDeps({ currentHarnessFingerprint: 'sha256:differentfingerprintnow' });

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', {}, store, deps
    );

    expect(result.committed).toBe(false);
    expect(result.reason).toBe('STALE_FINGERPRINT');
    expect(store.calls[0]?.event).toBe(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
    const payload = store.calls[0]?.data as EvidenceBundleQuarantinedPayload;
    expect(payload.reason).toBe('STALE_FINGERPRINT');
  });

  it('CRASH: wrong admittedExecutionBoundary → BOUNDARY_MISMATCH quarantine', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    // Use a DIFFERENT expected boundary
    const store = new CapturingStore();
    const deps = makeDeps({ executionBoundaryRef: 'bead:B99/state:OtherState/action:other' });

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', {}, store, deps
    );

    expect(result.committed).toBe(false);
    expect(result.reason).toBe('BOUNDARY_MISMATCH');
    expect(store.calls[0]?.event).toBe(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
    const payload = store.calls[0]?.data as EvidenceBundleQuarantinedPayload;
    expect(payload.reason).toBe('BOUNDARY_MISMATCH');
  });

  it('CRASH: missing verifierVerdict when requireVerifierPass → MISSING_VERDICT quarantine', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    // handle has no verifierVerdict — requireVerifierPass:true should quarantine
    const store = new CapturingStore();
    const deps = makeDeps({ requireVerifierPass: true });

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', {}, store, deps
    );

    expect(result.committed).toBe(false);
    expect(result.reason).toBe('MISSING_VERDICT');
    expect(store.calls[0]?.event).toBe(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
    const payload = store.calls[0]?.data as EvidenceBundleQuarantinedPayload;
    expect(payload.reason).toBe('MISSING_VERDICT');
  });

  it('CRASH: verifierVerdict FAIL when requireVerifierPass → MISSING_VERDICT quarantine', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { artifactPath } = writeFullBundle(dir);
    // Create handle with FAIL verdict
    const handle: ToolEvidenceHandle = {
      ...makeValidHandle(artifactPath),
      verifierVerdict: 'FAIL',
    };
    const bundle = makeBundle(artifactPath, { handle });
    const store = new CapturingStore();
    const deps = makeDeps({ requireVerifierPass: true });

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', {}, store, deps
    );

    expect(result.committed).toBe(false);
    expect(result.reason).toBe('MISSING_VERDICT');
    const payload = store.calls[0]?.data as EvidenceBundleQuarantinedPayload;
    expect(payload.reason).toBe('MISSING_VERDICT');
  });

  it('passes when verifierVerdict PASS and requireVerifierPass:true', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { artifactPath } = writeFullBundle(dir);
    const handle: ToolEvidenceHandle = {
      ...makeValidHandle(artifactPath),
      verifierVerdict: 'PASS',
    };
    const bundle = makeBundle(artifactPath, { handle });
    const store = new CapturingStore();
    const deps = makeDeps({ requireVerifierPass: true });

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', { ok: true }, store, deps
    );

    expect(result.committed).toBe(true);
    expect(store.calls[0]?.event).toBe('ROUTE_EVENT_EMITTED');
  });

  it('diagnostic payload contains correct executionBoundaryRef', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const bundle = makeBundle(path.join(dir, 'no-file.json'));
    const store = new CapturingStore();
    const deps = makeDeps();

    await commitEvidenceBundle(bundle, 'MY_PROGRESS_EVENT', {}, store, deps);

    const payload = store.calls[0]?.data as EvidenceBundleQuarantinedPayload;
    expect(payload.executionBoundaryRef).toBe(MATCHING_BOUNDARY);
  });
});

// ---------------------------------------------------------------------------
// AC3: isEvidenceBundleComplete — false for each incomplete case, true for complete
// ---------------------------------------------------------------------------

describe('AC3: isEvidenceBundleComplete() predicate', () => {
  it('returns true for a fully durable, cross-checked bundle', () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    expect(isEvidenceBundleComplete(bundle, makeDeps())).toBe(true);
  });

  it('returns false when artifact is missing', () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const bundle = makeBundle(path.join(dir, 'no-such-file.json'));
    expect(isEvidenceBundleComplete(bundle, makeDeps())).toBe(false);
  });

  it('returns false when manifest is missing (artifact exists, no manifest)', () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const artifactPath = writeArtifactFile(dir, 'artifact.json', '{"data":1}');
    const bundle = makeBundle(artifactPath);
    expect(isEvidenceBundleComplete(bundle, makeDeps())).toBe(false);
  });

  it('returns false when artifact is tampered (hash mismatch)', () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { artifactPath, bundle } = writeFullBundle(dir);
    // Same byte length as original '{"hello":"world"}' = 17 bytes → triggers hash_mismatch
    fs.writeFileSync(artifactPath, '{"hello":"XXXXX"}', 'utf8');
    expect(isEvidenceBundleComplete(bundle, makeDeps())).toBe(false);
  });

  it('returns false when fingerprint is stale', () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    const deps = makeDeps({ currentHarnessFingerprint: 'sha256:staleXYZ' });
    expect(isEvidenceBundleComplete(bundle, deps)).toBe(false);
  });

  it('returns false when boundary mismatches', () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    const deps = makeDeps({ executionBoundaryRef: 'bead:OTHER/state:X/action:Y' });
    expect(isEvidenceBundleComplete(bundle, deps)).toBe(false);
  });

  it('returns false when verifierVerdict absent and requireVerifierPass', () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    const deps = makeDeps({ requireVerifierPass: true });
    expect(isEvidenceBundleComplete(bundle, deps)).toBe(false);
  });

  it('returns false when handle is structurally invalid (missing invocationId)', () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { artifactPath } = writeFullBundle(dir);
    const handle = { ...makeValidHandle(artifactPath), invocationId: '' };
    const bundle = makeBundle(artifactPath, { handle: handle as ToolEvidenceHandle });
    expect(isEvidenceBundleComplete(bundle, makeDeps())).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Mutation-provable sentinel
// ---------------------------------------------------------------------------

describe('Mutation-provable sentinel: cross-check call is load-bearing', () => {
  it('HASH_MISMATCH: tampered artifact → committed:false (removing crossCheck would flip to true)', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { artifactPath, bundle } = writeFullBundle(dir);
    // Tamper after manifest written — SAME byte length, different content (ensures HASH_MISMATCH not BYTE_MISMATCH)
    // Original: '{"hello":"world"}' = 17 bytes
    fs.writeFileSync(artifactPath, '{"hello":"XXXXX"}', 'utf8');
    const store = new CapturingStore();

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', {}, store, makeDeps()
    );
    // LOAD-BEARING: if crossCheck call removed, this would be committed:true
    expect(result.committed).toBe(false);
    expect(result.reason).toBe('HASH_MISMATCH');
    expect(store.calls[0]?.event).toBe(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
  });

  it('STALE_FINGERPRINT: stale fingerprint → committed:false (removing crossCheck would flip to true)', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    const deps = makeDeps({ currentHarnessFingerprint: 'sha256:DIFFERENT' });
    const store = new CapturingStore();

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', {}, store, deps
    );
    // LOAD-BEARING: if crossCheck call removed, this would be committed:true
    expect(result.committed).toBe(false);
    expect(result.reason).toBe('STALE_FINGERPRINT');
    expect(store.calls[0]?.event).toBe(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
  });

  it('BOUNDARY_MISMATCH: wrong boundary → committed:false (removing crossCheck would flip to true)', async () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    const deps = makeDeps({ executionBoundaryRef: 'bead:WRONG/state:WRONG/action:WRONG' });
    const store = new CapturingStore();

    const result = await commitEvidenceBundle(
      bundle, 'ROUTE_EVENT_EMITTED', {}, store, deps
    );
    // LOAD-BEARING: if crossCheck call removed, this would be committed:true
    expect(result.committed).toBe(false);
    expect(result.reason).toBe('BOUNDARY_MISMATCH');
    expect(store.calls[0]?.event).toBe(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
  });
});

// ---------------------------------------------------------------------------
// AC4 replay: progress event with incomplete bundle cannot advance
// ---------------------------------------------------------------------------

describe('AC4 replay: progress event ignored when bundle is incomplete (replay predicate)', () => {
  it('a tampered bundle cannot be used as authoritative evidence by replay', () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { artifactPath, bundle } = writeFullBundle(dir);
    // Tamper the artifact — same length so HASH_MISMATCH (not BYTE_MISMATCH)
    fs.writeFileSync(artifactPath, '{"hello":"XXXXX"}', 'utf8');

    // The replay predicate must return false — the tampered bundle cannot satisfy
    // requiredTools/gate/terminal. No replay projection should accept it.
    const complete = isEvidenceBundleComplete(bundle, makeDeps());
    expect(complete).toBe(false);
  });

  it('a freshly written complete bundle IS accepted by replay', () => {
    const dir = makeTmpDir(); tmpDirs.push(dir);
    const { bundle } = writeFullBundle(dir);
    const complete = isEvidenceBundleComplete(bundle, makeDeps());
    expect(complete).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// NOT in REPLAY_CRITICAL: sentinel block (acceptance criteria check)
// ---------------------------------------------------------------------------

describe('NOT in REPLAY_CRITICAL', () => {
  it('EVIDENCE_BUNDLE_QUARANTINED is NOT in REPLAY_CRITICAL_EVENT_TYPES (load-bearing registration check)', () => {
    expect(REPLAY_CRITICAL_EVENT_TYPES.has(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Wiring: emitActionRouteEvent + bundle gate (finding 1)
// ---------------------------------------------------------------------------
// These tests prove commitEvidenceBundle() is wired into the real emitter path.
// A ROUTE_EVENT_EMITTED cannot be recorded until the referenced bundle passes
// crossCheckEvidenceBundle. Removing the wiring would flip tampered-bundle
// tests from quarantined→committed.
// ---------------------------------------------------------------------------

import {
  emitActionRouteEvent,
  type EmitsMapping,
} from '../src/core/ActionRouteEventEmitter.js';
import { computeConfigFingerprint } from '../src/core/RouteEventContract.js';

const TEST_VOCAB = new Map([
  ['PLAN_ACCEPTED', 'advance'],
  ['PLAN_REJECTED', 'failure'],
]);

const EMIT_FINGERPRINT = computeConfigFingerprint('test-dsm2.7-wiring');

const EMITS: EmitsMapping = { pass: 'PLAN_ACCEPTED', fail: 'PLAN_REJECTED' };

describe('Wiring: emitActionRouteEvent() gated by commitEvidenceBundle() (finding 1)', () => {
  it(
    'LOAD-BEARING: complete bundle → ROUTE_EVENT_EMITTED is recorded (wiring pass path)',
    async () => {
      const dir = makeTmpDir(); tmpDirs.push(dir);
      const { bundle } = writeFullBundle(dir);

      const recorded: Array<{ event: string; data: unknown }> = [];
      const store = {
        async record(event: string, data: unknown) { recorded.push({ event, data }); }
      };

      const result = await emitActionRouteEvent({
        emits: EMITS,
        verdict: 'pass',
        emitterType: 'verifier',
        emitterId: 'plan-verifier',
        beadId: 'B1',
        stateId: 'Planning',
        actionId: 'formulate-plan',
        runId: 'run-001',
        configFingerprint: EMIT_FINGERPRINT,
        v2Vocab: TEST_VOCAB,
        v2NextState: 'Implementing',
        evidenceRefs: [],
        store,
        evidenceBundle: bundle,
        evidenceBundleDeps: makeDeps(),
      });

      // Bundle passed — ROUTE_EVENT_EMITTED must be written
      expect(result.emitted).toBe(true);
      // The ROUTE_EVENT_EMITTED must be in the store (written by commitEvidenceBundle→store.record)
      const routeEvt = recorded.find(r => r.event === DomainEventName.ROUTE_EVENT_EMITTED);
      expect(routeEvt).toBeDefined();
      const quarantineEvt = recorded.find(r => r.event === DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
      expect(quarantineEvt).toBeUndefined();
    }
  );

  it(
    'LOAD-BEARING: tampered bundle (HASH_MISMATCH) → EVIDENCE_BUNDLE_QUARANTINED, NOT ROUTE_EVENT_EMITTED',
    async () => {
      const dir = makeTmpDir(); tmpDirs.push(dir);
      const { artifactPath, bundle } = writeFullBundle(dir);
      // Tamper — same byte count, different content
      fs.writeFileSync(artifactPath, '{"hello":"XXXXX"}', 'utf8');

      const recorded: Array<{ event: string; data: unknown }> = [];
      const store = {
        async record(event: string, data: unknown) { recorded.push({ event, data }); }
      };

      const result = await emitActionRouteEvent({
        emits: EMITS,
        verdict: 'pass',
        emitterType: 'verifier',
        emitterId: 'plan-verifier',
        beadId: 'B1',
        stateId: 'Planning',
        actionId: 'formulate-plan',
        runId: 'run-001',
        configFingerprint: EMIT_FINGERPRINT,
        v2Vocab: TEST_VOCAB,
        v2NextState: 'Implementing',
        evidenceRefs: [],
        store,
        evidenceBundle: bundle,
        evidenceBundleDeps: makeDeps(),
      });

      // LOAD-BEARING: removing the commitEvidenceBundle wiring would flip this to emitted:true
      expect(result.emitted).toBe(false);
      const quarantineEvt = recorded.find(r => r.event === DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
      expect(quarantineEvt).toBeDefined();
      const routeEvt = recorded.find(r => r.event === DomainEventName.ROUTE_EVENT_EMITTED);
      expect(routeEvt).toBeUndefined();
    }
  );

  it(
    'LOAD-BEARING: stale fingerprint → EVIDENCE_BUNDLE_QUARANTINED, NOT ROUTE_EVENT_EMITTED',
    async () => {
      const dir = makeTmpDir(); tmpDirs.push(dir);
      const { bundle } = writeFullBundle(dir);

      const recorded: Array<{ event: string; data: unknown }> = [];
      const store = {
        async record(event: string, data: unknown) { recorded.push({ event, data }); }
      };

      const result = await emitActionRouteEvent({
        emits: EMITS,
        verdict: 'pass',
        emitterType: 'verifier',
        emitterId: 'plan-verifier',
        beadId: 'B1',
        stateId: 'Planning',
        actionId: 'formulate-plan',
        runId: 'run-001',
        configFingerprint: EMIT_FINGERPRINT,
        v2Vocab: TEST_VOCAB,
        v2NextState: 'Implementing',
        evidenceRefs: [],
        store,
        evidenceBundle: bundle,
        // STALE: different fingerprint
        evidenceBundleDeps: makeDeps({ currentHarnessFingerprint: 'sha256:DIFFERENT_FINGERPRINT' }),
      });

      // LOAD-BEARING: removing the wiring would flip this to emitted:true
      expect(result.emitted).toBe(false);
      const quarantineEvt = recorded.find(r => r.event === DomainEventName.EVIDENCE_BUNDLE_QUARANTINED);
      expect(quarantineEvt).toBeDefined();
    }
  );

  it(
    'no evidenceBundle provided → emitActionRouteEvent falls through to applyV2RouteEvent (existing behaviour)',
    async () => {
      // Without a bundle, emitActionRouteEvent must behave as before (no bundle check).
      const recorded: Array<{ event: string; data: unknown }> = [];
      const store = {
        async record(event: string, data: unknown) { recorded.push({ event, data }); }
      };

      const result = await emitActionRouteEvent({
        emits: EMITS,
        verdict: 'pass',
        emitterType: 'verifier',
        emitterId: 'plan-verifier',
        beadId: 'B1',
        stateId: 'Planning',
        actionId: 'formulate-plan',
        runId: 'run-001',
        configFingerprint: EMIT_FINGERPRINT,
        v2Vocab: TEST_VOCAB,
        v2NextState: 'Implementing',
        evidenceRefs: [],
        store,
        // No evidenceBundle — existing behaviour
      });

      expect(result.emitted).toBe(true);
      expect(recorded.find(r => r.event === DomainEventName.ROUTE_EVENT_EMITTED)).toBeDefined();
    }
  );
});
