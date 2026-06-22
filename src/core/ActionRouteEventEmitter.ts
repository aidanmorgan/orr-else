/**
 * pi-experiment-hutg: v2 action-level route-event emission contract.
 *
 * Provides the CALLABLE emission path:
 *
 *   emitActionRouteEvent(options) → Promise<V2RouteEventResult>
 *
 * Given a deterministic verdict (pass | fail | blocked | preconditionFailed) and an
 * ActionEmitsMapping, this function:
 *   1. Looks up the configured event name for the verdict.
 *   2. Calls applyV2RouteEvent (pi-experiment-6k8e) with the full identity + evidence.
 *   3. Returns the V2RouteEventResult (caller writes STATE_TRANSITION_APPLIED using
 *      result.routeEventId — no separate uuidv7 call needed).
 *
 * ANTI-PROSE ENFORCEMENT:
 *   The event name is chosen ONLY by (ActionEmitsMapping + deterministic verdict).
 *   Tool stdout/stderr, LLM prose, and model-provided args MUST NEVER be passed as
 *   the verdict — they are never inspected here. The caller is responsible for
 *   producing a deterministic verdict via TypeScript logic, NOT by parsing output.
 *
 * PRECONDITION GATE:
 *   When the verdict is 'preconditionFailed', this function emits the configured
 *   preconditionFailed event BEFORE the tool/verifier body is called. The caller
 *   must check for missing artifacts before invoking the tool/verifier body, then
 *   call this function with verdict 'preconditionFailed' if any artifact is missing.
 *   The caller must NOT call the tool/verifier body after a preconditionFailed emit.
 *
 * VERSION GATING: v2-only. Do NOT call for v1 configs (config.version !== 2).
 *
 * DETERMINISM: no Date.now() or Math.random() in the mapping/verdict/event path.
 * uuidv7() runtime IDs are used internally by applyV2RouteEvent for routeEventId.
 */

import {
  applyV2RouteEvent,
  type V2RouteEventResult,
  type RouteEvidenceRef,
  type RouteEventStore,
  type EmitterType,
} from './RouteEventContract.js';
import {
  commitEvidenceBundle,
  type EvidenceBundle,
  type EvidenceBundleDeps,
  type EvidenceBundleStore,
} from './EvidenceBundleCommit.js';

// ---------------------------------------------------------------------------
// Verdict type
// ---------------------------------------------------------------------------

/**
 * Deterministic verdict produced by TypeScript logic in a tool or verifier.
 *
 * 'pass'              — the tool/verifier succeeded.
 * 'fail'              — the tool/verifier failed.
 * 'blocked'           — the tool/verifier is blocked (e.g. dependency not met).
 * 'preconditionFailed'— a required artifact is missing; emitted BEFORE the body runs.
 *
 * The verdict MUST be produced deterministically by TypeScript code — NEVER by
 * parsing tool stdout/stderr, LLM prose, or model-provided arguments.
 */
export type ActionVerdict = 'pass' | 'fail' | 'blocked' | 'preconditionFailed';

// ---------------------------------------------------------------------------
// Emits mapping (re-export for consumers who only import from this module)
// ---------------------------------------------------------------------------

/**
 * Config-owned mapping from ActionVerdict to declared v2 event names.
 * Mirrors the ActionEmitsMapping interface from StateModels.ts — re-declared
 * here to avoid a cross-layer import from RouteEventContract into domain types.
 */
export interface EmitsMapping {
  readonly pass: string;
  readonly fail: string;
  readonly blocked?: string;
  readonly preconditionFailed?: string;
}

// ---------------------------------------------------------------------------
// emitActionRouteEvent options
// ---------------------------------------------------------------------------

/**
 * Options for emitActionRouteEvent.
 *
 * All identity fields (beadId, stateId, actionId, runId, emitterId) must be
 * stable, deterministic identifiers — never runtime-generated values from
 * untrusted sources (tool stdout, model args, prose).
 */
export interface EmitActionRouteEventOptions {
  /** Config-owned emits mapping for this action. */
  readonly emits: EmitsMapping;
  /** Deterministic verdict from TypeScript logic. Never from stdout/model. */
  readonly verdict: ActionVerdict;
  /** Class of emitter: 'tool' or 'verifier'. */
  readonly emitterType: EmitterType;
  /** Stable ID of the specific emitter (tool name, verifier name, etc.). */
  readonly emitterId: string;
  /** Bead ID. */
  readonly beadId: string;
  /** State ID the emitter was completing. */
  readonly stateId: string;
  /** Action ID within the state. */
  readonly actionId: string;
  /** Run ID (worker session / action run). */
  readonly runId: string;
  /** Deterministic fingerprint of the admitted config. */
  readonly configFingerprint: string;
  /** Pre-built v2 vocabulary map (normalized UPPER_SNAKE → category). */
  readonly v2Vocab: ReadonlyMap<string, string>;
  /** Pre-computed next state (from v2ApplyTransition), or null if no transition. */
  readonly v2NextState: string | null;
  /** Artifact evidence refs. Each ref must have semanticPath + byteCount + sha256. */
  readonly evidenceRefs: readonly RouteEvidenceRef[];
  /** Event store to record ROUTE_EVENT_EMITTED into. */
  readonly store: RouteEventStore;
  /**
   * Optional: evidence bundle for cross-check gating (pi-experiment-dsm2.7).
   * When provided, the progress-visible event is ONLY recorded after
   * commitEvidenceBundle() passes crossCheckEvidenceBundle(). If the cross-check
   * fails, EVIDENCE_BUNDLE_QUARANTINED is recorded instead and { emitted:false }
   * is returned. When absent, no bundle check is performed (existing behaviour).
   */
  readonly evidenceBundle?: EvidenceBundle;
  /**
   * Required when evidenceBundle is provided. Cross-check dependencies for
   * commitEvidenceBundle(): current harness fingerprint + execution boundary ref.
   */
  readonly evidenceBundleDeps?: EvidenceBundleDeps;
}

// ---------------------------------------------------------------------------
// Callable emission function (AC1 + AC2 load-bearing contract)
// ---------------------------------------------------------------------------

/**
 * Emit a route event for a v2 tool or verifier action.
 *
 * This is the load-bearing callable emission path introduced by pi-experiment-hutg.
 * It wires the ActionEmitsMapping + deterministic verdict through applyV2RouteEvent
 * (pi-experiment-6k8e) to produce a ROUTE_EVENT_EMITTED record.
 *
 * Steps:
 *   1. Look up the configured event name for the verdict in emits mapping.
 *   2. If no event is configured for this verdict (e.g. blocked without emits.blocked),
 *      return { emitted: false, rejectReason: 'NOT_IN_VOCABULARY' }.
 *   3a. If options.evidenceBundle is provided: call commitEvidenceBundle(). If the bundle
 *       cross-check fails, EVIDENCE_BUNDLE_QUARANTINED is recorded (by commitEvidenceBundle)
 *       and { emitted:false } is returned immediately.
 *   3b. If no evidenceBundle: call applyV2RouteEvent directly (existing behaviour).
 *   4. Return the V2RouteEventResult (with routeEventId for STATE_TRANSITION_APPLIED linkage).
 *
 * ANTI-PROSE GUARANTEE:
 *   The event name comes ONLY from the emits mapping keyed by verdict. The verdict
 *   MUST be a deterministic TypeScript value — this function has no access to and
 *   NEVER reads tool stdout, LLM prose, or model-provided arguments.
 *
 * PRECONDITION GATE:
 *   Call with verdict = 'preconditionFailed' BEFORE running the tool/verifier body
 *   when a required artifact is missing. Do NOT call the body after this returns.
 *
 * @param options - All required identity, evidence, and config-owned routing fields.
 * @returns V2RouteEventResult — check .emitted before using other fields.
 */
export async function emitActionRouteEvent(
  options: EmitActionRouteEventOptions
): Promise<V2RouteEventResult> {
  const {
    emits,
    verdict,
    emitterType,
    emitterId,
    beadId,
    stateId,
    actionId,
    runId,
    configFingerprint,
    v2Vocab,
    v2NextState,
    evidenceRefs,
    store,
    evidenceBundle,
    evidenceBundleDeps,
  } = options;

  // Step 1: look up the configured event name for this verdict.
  let eventName: string | undefined;
  switch (verdict) {
    case 'pass':              eventName = emits.pass; break;
    case 'fail':              eventName = emits.fail; break;
    case 'blocked':           eventName = emits.blocked; break;
    case 'preconditionFailed': eventName = emits.preconditionFailed; break;
  }

  // Step 2: if no event configured for this verdict, return not-in-vocabulary.
  if (!eventName || !eventName.trim()) {
    return { emitted: false, rejectReason: 'NOT_IN_VOCABULARY' };
  }

  // Step 3a: evidence-bundle cross-check gate (dsm2.7).
  // When a bundle is provided, ROUTE_EVENT_EMITTED is ONLY written after
  // commitEvidenceBundle() passes crossCheckEvidenceBundle(). On failure,
  // EVIDENCE_BUNDLE_QUARANTINED is written to store instead.
  //
  // Implementation: applyV2RouteEvent first builds + validates the payload and
  // writes to a capturing store (no side effects). commitEvidenceBundle then
  // either forwards the captured write to the real store (pass) or writes
  // EVIDENCE_BUNDLE_QUARANTINED to the real store (fail).
  if (evidenceBundle !== undefined && evidenceBundleDeps !== undefined) {
    // Capture the validated payload from applyV2RouteEvent without writing it.
    let capturedEventType: string | undefined;
    let capturedPayload: unknown;
    const capturingStore: EvidenceBundleStore = {
      async record(evtType: string, payload: unknown): Promise<void> {
        capturedEventType = evtType;
        capturedPayload = payload;
      }
    };

    const routeResult = await applyV2RouteEvent(
      {
        beadId,
        stateId,
        actionId,
        runId,
        emitterType,
        emitterId,
        eventName,
        evidenceRefs,
        configFingerprint,
        v2Vocab,
        v2NextState,
      },
      capturingStore
    );

    // If applyV2RouteEvent rejected (vocab/evidence check), nothing was captured;
    // return its result directly without a bundle check (no event to gate).
    if (!routeResult.emitted || capturedEventType === undefined) {
      return routeResult;
    }

    // commitEvidenceBundle runs crossCheckEvidenceBundle:
    //   - pass  → writes the captured ROUTE_EVENT_EMITTED to the real store.
    //   - fail  → writes EVIDENCE_BUNDLE_QUARANTINED to the real store.
    const bundleResult = await commitEvidenceBundle(
      evidenceBundle,
      capturedEventType,
      capturedPayload,
      store,
      evidenceBundleDeps
    );

    if (bundleResult.committed) {
      return routeResult;
    }
    // Bundle failed; EVIDENCE_BUNDLE_QUARANTINED already written by commitEvidenceBundle.
    return { emitted: false };
  }

  // Step 3b: no bundle check — delegate to applyV2RouteEvent directly (existing
  // behaviour). This is the ONLY path that produces ROUTE_EVENT_EMITTED for
  // tool/verifier actions without bundle gating.
  return applyV2RouteEvent(
    {
      beadId,
      stateId,
      actionId,
      runId,
      emitterType,
      emitterId,
      eventName,
      evidenceRefs,
      configFingerprint,
      v2Vocab,
      v2NextState,
    },
    store
  );
}
