/**
 * dsm2_7_replay_bundle_wiring.test.ts
 *
 * pi-experiment-dsm2.7 finding 2: Wire isEvidenceBundleComplete() into the real
 * replay/projection path (replayProjectV2Transitions) via the isBundleComplete
 * option so replay actually ignores progress events whose bundle is incomplete.
 *
 * LOAD-BEARING: each test in the 'LOAD-BEARING' describe block fails if the
 * isBundleComplete gate is removed from replayProjectV2Transitions (the event
 * would advance state instead of being quarantined with INCOMPLETE_BUNDLE).
 *
 * The tests call the production replayProjectV2Transitions() function directly —
 * NOT a direct call to isEvidenceBundleComplete() in isolation.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  replayProjectV2Transitions,
  ROUTE_EVENT_EMITTED_SCHEMA_ID,
  ROUTE_EVENT_EMITTED_SCHEMA_VERSION,
  type ProjectableEvent,
  type V2ReplayProjectionOptions,
} from '../src/core/RouteEventContract.js';
import { DomainEventName } from '../src/constants/domain.js';
import {
  isEvidenceBundleComplete,
  type EvidenceBundle,
  type EvidenceBundleDeps,
} from '../src/core/EvidenceBundleCommit.js';
import {
  buildArtifactManifest,
  writeArtifactManifest,
} from '../src/core/ArtifactManifest.js';
import {
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
  type ToolEvidenceHandle,
} from '../src/core/ToolEvidenceHandle.js';

// ---------------------------------------------------------------------------
// Replay fixture
// ---------------------------------------------------------------------------

const VOCAB = new Map<string, string>([
  ['PLAN_ACCEPTED', 'advance'],
  ['POST_REVIEW_ACCEPTED', 'advance'],
  ['FAILURE', 'failure'],
]);

const STATES: Record<string, { transitions: Record<string, string> }> = {
  Planning: {
    transitions: {
      PLAN_ACCEPTED: 'Implementing',
      FAILURE: 'Planning',
    }
  },
  Implementing: {
    transitions: {
      POST_REVIEW_ACCEPTED: 'completed',
      FAILURE: 'Implementing',
    }
  },
  completed: { transitions: {} },
};

const TERMINAL_STATES = new Set(['completed']);

function stateFor(stateId: string): { transitions: Record<string, string> } | undefined {
  return STATES[stateId];
}

function isTerminalState(stateId: string): boolean {
  return TERMINAL_STATES.has(stateId);
}

const DEFAULT_FINGERPRINT = 'dsm2-7-test-replay-fingerprint';

function makeRouteEvent(overrides: Partial<{
  routeEventId: string;
  eventName: string;
  stateId: string;
  beadId: string;
}>): ProjectableEvent {
  const eventName = overrides.eventName ?? 'PLAN_ACCEPTED';
  const category = VOCAB.get(eventName.toUpperCase()) ?? 'advance';
  return {
    type: DomainEventName.ROUTE_EVENT_EMITTED,
    data: {
      schemaId: ROUTE_EVENT_EMITTED_SCHEMA_ID,
      schemaVersion: ROUTE_EVENT_EMITTED_SCHEMA_VERSION,
      configVersion: 2,
      configFingerprint: DEFAULT_FINGERPRINT,
      beadId: overrides.beadId ?? 'bead-dsm2-7-001',
      stateId: overrides.stateId ?? 'Planning',
      actionId: 'formulate-plan',
      runId: 'run-dsm2-7-001',
      emitterType: 'verifier',
      emitterId: 'plan_verifier',
      eventName,
      category,
      evidenceRefs: [],
      routeEventId: overrides.routeEventId ?? `evt-${eventName.toLowerCase()}-001`,
    }
  };
}

// ---------------------------------------------------------------------------
// Bundle helpers
// ---------------------------------------------------------------------------

const CURRENT_FINGERPRINT = 'sha256:dsm2-7-replay-bundle-fingerprint';
const MATCHING_BOUNDARY = 'bead:bead-dsm2-7-001/state:Planning/action:formulate-plan';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  tmpDirs.length = 0;
});

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsm2-7-replay-'));
}

function makeValidHandle(artifactPath: string): ToolEvidenceHandle {
  return {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: 'plan_tool',
    invocationId: 'inv-dsm2-7',
    runStatus: 'PASSED',
    semanticArtifactPath: artifactPath,
    toolOutputRoot: path.dirname(artifactPath),
    summaryMode: 'none',
    noSummaryReason: 'test',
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

function writeFullBundle(dir: string): { artifactPath: string; bundle: EvidenceBundle } {
  const artifactPath = path.join(dir, 'artifact.json');
  fs.writeFileSync(artifactPath, '{"hello":"world"}', 'utf8');
  const manifest = buildArtifactManifest({
    artifactId: 'planContract',
    producingTool: 'plan_tool',
    producingAction: 'verify',
    runId: 'run-dsm2-7',
    beadId: 'bead-dsm2-7-001',
    stateId: 'Planning',
    actionId: 'formulate-plan',
    semanticType: 'planContract',
    contentSchemaId: 'test.schema',
    contentSchemaVersion: '1.0.0',
    artifactPath,
    retentionClass: 'semantic',
    replayCritical: true,
    verifierConsumptionPolicy: 'required',
  });
  writeArtifactManifest(manifest);
  const bundle: EvidenceBundle = {
    bundleId: 'bundle-dsm2-7-001',
    handle: makeValidHandle(artifactPath),
    artifactPath,
  };
  return { artifactPath, bundle };
}

/**
 * Build a bundleResolver-style isBundleComplete predicate that maps a fixed
 * routeEventId to the supplied bundle (all other events return null = no check).
 *
 * Callers inject isEvidenceBundleComplete() from EvidenceBundleCommit — this is
 * the production predicate, not a stub.
 */
function makeBundleCheck(
  routeEventId: string,
  bundle: EvidenceBundle,
  deps: EvidenceBundleDeps
): (eventData: Record<string, unknown>) => boolean | null {
  return (eventData: Record<string, unknown>): boolean | null => {
    if (eventData['routeEventId'] !== routeEventId) return null;
    // Delegate to the production isEvidenceBundleComplete predicate.
    return isEvidenceBundleComplete(bundle, deps);
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const BASE_OPTIONS: V2ReplayProjectionOptions = {
  initialState: 'Planning',
  expectedConfigFingerprint: DEFAULT_FINGERPRINT,
  isTerminalState,
};

describe('dsm2.7 replay: isBundleComplete wired into replayProjectV2Transitions (finding 2)', () => {
  it(
    'LOAD-BEARING: complete bundle → event advances state normally',
    () => {
      const dir = makeTmpDir(); tmpDirs.push(dir);
      const { bundle } = writeFullBundle(dir);
      const event = makeRouteEvent({ routeEventId: 'evt-plan-001', eventName: 'PLAN_ACCEPTED' });

      const options: V2ReplayProjectionOptions = {
        ...BASE_OPTIONS,
        isBundleComplete: makeBundleCheck('evt-plan-001', bundle, makeDeps()),
      };

      const result = replayProjectV2Transitions([event], VOCAB, stateFor, options);

      // Complete bundle → event applies → state advances
      expect(result.appliedTransitions).toHaveLength(1);
      expect(result.finalState).toBe('Implementing');
      expect(result.quarantineDiagnostics).toHaveLength(0);
    }
  );

  it(
    'LOAD-BEARING: tampered bundle (HASH_MISMATCH) → event quarantined INCOMPLETE_BUNDLE, state does NOT advance',
    () => {
      const dir = makeTmpDir(); tmpDirs.push(dir);
      const { artifactPath, bundle } = writeFullBundle(dir);
      // Tamper — same byte count, different content → HASH_MISMATCH
      fs.writeFileSync(artifactPath, '{"hello":"XXXXX"}', 'utf8');

      const event = makeRouteEvent({ routeEventId: 'evt-plan-001', eventName: 'PLAN_ACCEPTED' });

      const options: V2ReplayProjectionOptions = {
        ...BASE_OPTIONS,
        isBundleComplete: makeBundleCheck('evt-plan-001', bundle, makeDeps()),
      };

      const result = replayProjectV2Transitions([event], VOCAB, stateFor, options);

      // LOAD-BEARING: removing isBundleComplete gate would let this event advance state.
      // With the gate: event is quarantined; state stays Planning.
      expect(result.appliedTransitions).toHaveLength(0);
      expect(result.finalState).toBe('Planning');
      expect(result.quarantineDiagnostics).toHaveLength(1);
      expect(result.quarantineDiagnostics[0]!.reason).toBe('INCOMPLETE_BUNDLE');
    }
  );

  it(
    'LOAD-BEARING: stale fingerprint → event quarantined INCOMPLETE_BUNDLE, state does NOT advance',
    () => {
      const dir = makeTmpDir(); tmpDirs.push(dir);
      const { bundle } = writeFullBundle(dir);

      const event = makeRouteEvent({ routeEventId: 'evt-plan-001', eventName: 'PLAN_ACCEPTED' });

      const options: V2ReplayProjectionOptions = {
        ...BASE_OPTIONS,
        isBundleComplete: makeBundleCheck(
          'evt-plan-001',
          bundle,
          // STALE fingerprint — different from the one the bundle was admitted with
          makeDeps({ currentHarnessFingerprint: 'sha256:STALE_DIFFERENT_FINGERPRINT' })
        ),
      };

      const result = replayProjectV2Transitions([event], VOCAB, stateFor, options);

      // LOAD-BEARING: without the gate, state would advance; with it, quarantined.
      expect(result.appliedTransitions).toHaveLength(0);
      expect(result.finalState).toBe('Planning');
      expect(result.quarantineDiagnostics).toHaveLength(1);
      expect(result.quarantineDiagnostics[0]!.reason).toBe('INCOMPLETE_BUNDLE');
    }
  );

  it(
    'LOAD-BEARING: missing manifest → event quarantined INCOMPLETE_BUNDLE, state does NOT advance',
    () => {
      const dir = makeTmpDir(); tmpDirs.push(dir);
      // Write artifact but NO manifest sidecar
      const artifactPath = path.join(dir, 'artifact.json');
      fs.writeFileSync(artifactPath, '{"hello":"world"}', 'utf8');
      const bundle: EvidenceBundle = {
        bundleId: 'bundle-no-manifest',
        handle: makeValidHandle(artifactPath),
        artifactPath,
      };

      const event = makeRouteEvent({ routeEventId: 'evt-plan-no-manifest', eventName: 'PLAN_ACCEPTED' });

      const options: V2ReplayProjectionOptions = {
        ...BASE_OPTIONS,
        isBundleComplete: makeBundleCheck('evt-plan-no-manifest', bundle, makeDeps()),
      };

      const result = replayProjectV2Transitions([event], VOCAB, stateFor, options);

      // No manifest → INCOMPLETE_BUNDLE → quarantined; state unchanged
      expect(result.appliedTransitions).toHaveLength(0);
      expect(result.finalState).toBe('Planning');
      expect(result.quarantineDiagnostics).toHaveLength(1);
      expect(result.quarantineDiagnostics[0]!.reason).toBe('INCOMPLETE_BUNDLE');
    }
  );

  it(
    'events without a matching bundle (null from isBundleComplete) pass through normally',
    () => {
      const dir = makeTmpDir(); tmpDirs.push(dir);
      const { bundle } = writeFullBundle(dir);

      // Two events: only 'evt-plan-001' has a bundle check;
      // 'evt-review-001' returns null (no bundle for this event).
      const event1 = makeRouteEvent({ routeEventId: 'evt-plan-001', eventName: 'PLAN_ACCEPTED', stateId: 'Planning' });
      const event2 = makeRouteEvent({ routeEventId: 'evt-review-001', eventName: 'POST_REVIEW_ACCEPTED', stateId: 'Implementing' });

      const options: V2ReplayProjectionOptions = {
        ...BASE_OPTIONS,
        isBundleComplete: makeBundleCheck('evt-plan-001', bundle, makeDeps()),
      };

      const result = replayProjectV2Transitions([event1, event2], VOCAB, stateFor, options);

      // Both events apply: evt-plan-001 passes bundle check; evt-review-001 returns null (no check).
      expect(result.appliedTransitions).toHaveLength(2);
      expect(result.finalState).toBe('completed');
      expect(result.quarantineDiagnostics).toHaveLength(0);
      expect(result.isTerminal).toBe(true);
    }
  );

  it(
    'no isBundleComplete option → existing behaviour, all schema-valid events apply',
    () => {
      // Without isBundleComplete, the gate is absent — existing behaviour unchanged.
      const event = makeRouteEvent({ routeEventId: 'evt-plan-001', eventName: 'PLAN_ACCEPTED' });

      const result = replayProjectV2Transitions([event], VOCAB, stateFor, BASE_OPTIONS);

      expect(result.appliedTransitions).toHaveLength(1);
      expect(result.finalState).toBe('Implementing');
      expect(result.quarantineDiagnostics).toHaveLength(0);
    }
  );
});
