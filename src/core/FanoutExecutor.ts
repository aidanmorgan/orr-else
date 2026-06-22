/**
 * pi-experiment-6q0y.39: Deterministic fan-out executor and join projection.
 *
 * Provides:
 *   - executeFanout: records replay-critical domain events for fan-out start,
 *     branch spawns, branch completions (keyed by outcome), join evaluation,
 *     and exactly ONE FANOUT_ROUTE_EVENT_SELECTED carrying the selectedRoute.
 *     Computes the joined outcome deterministically via reduceFanoutBranches
 *     using the config-supplied routeEventPrecedence (NOT the default
 *     OUTCOME_PRECEDENCE when the config supplies a precedence list).
 *
 *   - projectFanoutTransition: read-side reducer that replays recorded events
 *     and only admits a join transition when a schema-valid
 *     FANOUT_ROUTE_EVENT_SELECTED record exists. Joined payloads WITHOUT an
 *     emitted selected route event MUST NOT produce a transition (AC5/AC7).
 *
 * DESIGN: pure/deterministic module — no LLM narrative, no randomness, no I/O
 * beyond the injected EventStore-like interface. Running executeFanout twice
 * with the same inputs always produces the same event sequence and selection.
 *
 * NOT wired into extension.ts live loop (deferred to 6q0y.42 consumer,
 * matching the RouteEventContract producer/consumer split).
 */

import { DomainEventName } from '../constants/domain.js';
import {
  validateFanoutBranches,
  reduceFanoutBranches,
  type FanoutBranchResult,
  type FanoutJoinedOutcome,
  type BranchOutcome,
  OUTCOME_PRECEDENCE,
} from './HandoffSchemas.js';
import type { FanoutConfig } from './domain/StateModels.js';

// ---------------------------------------------------------------------------
// EventStore interface
// ---------------------------------------------------------------------------

/**
 * Minimal event-store interface required by executeFanout.
 * Matches RouteEventStore and EventStore.record() shapes.
 */
export interface FanoutEventStore {
  record(eventType: string, data: unknown): Promise<void>;
}

// ---------------------------------------------------------------------------
// executeFanout inputs and result
// ---------------------------------------------------------------------------

/**
 * Input to executeFanout.
 *
 * config          — the FanoutConfig for this fan-out.
 * branchResults   — the validated branch results (one per configured branch).
 *                   Must have already passed validateFanoutBranches; this
 *                   function does NOT re-validate.
 * beadId          — stable bead identity for event payloads.
 * store           — the event store to record into.
 */
export interface FanoutExecutorInput {
  readonly config: FanoutConfig;
  readonly branchResults: readonly FanoutBranchResult[];
  readonly beadId: string;
  readonly store: FanoutEventStore;
}

/**
 * Result of executeFanout.
 *
 * joinedOutcome   — the deterministically computed FanoutJoinedOutcome.
 * selectedRoute   — the selected route event (from routeEventPrecedence or OUTCOME_PRECEDENCE).
 * events          — the ordered list of event types recorded (for test inspection).
 */
export interface FanoutExecutorResult {
  readonly joinedOutcome: FanoutJoinedOutcome;
  readonly selectedRoute: BranchOutcome;
  readonly recordedEventTypes: readonly string[];
}

// ---------------------------------------------------------------------------
// executeFanout
// ---------------------------------------------------------------------------

/**
 * Execute a deterministic fan-out join and record replay-critical domain events.
 *
 * Event sequence (always this order):
 *   1. FANOUT_STARTED
 *   2. FANOUT_BRANCH_SPAWNED × branchCount (sorted branchId order per AC6)
 *   3. FANOUT_BRANCH_COMPLETED | FAILED | BLOCKED | CANCELLED (one per branch, sorted order)
 *   4. FANOUT_JOIN_EVALUATED
 *   5. FANOUT_ROUTE_EVENT_SELECTED (exactly one — the selected route)
 *
 * Route selection:
 *   - Uses the config.join.routeEventPrecedence if non-empty.
 *   - Falls back to OUTCOME_PRECEDENCE when routeEventPrecedence is empty.
 *   - Tie-breaking: sorted branchIds + configured precedence order (AC6).
 *
 * Deterministic: same inputs always produce same outputs and event sequence.
 *
 * @param input  FanoutExecutorInput with config, branchResults, beadId, store.
 * @returns FanoutExecutorResult with joinedOutcome, selectedRoute, recordedEventTypes.
 */
export async function executeFanout(input: FanoutExecutorInput): Promise<FanoutExecutorResult> {
  const { config, branchResults, beadId, store } = input;
  const { fanoutId, branches, join } = config;
  const recordedEventTypes: string[] = [];

  // Helper: record an event and track its type.
  async function rec(eventType: string, data: unknown): Promise<void> {
    await store.record(eventType, data);
    recordedEventTypes.push(eventType);
  }

  // 1. FANOUT_STARTED
  await rec(DomainEventName.FANOUT_STARTED, {
    beadId,
    fanoutId,
    stateId: '',  // fan-out is config-level; stateId from the parent state is not required here
    branchCount: branches.length,
  });

  // Sort branches deterministically by branchId for AC6 ordering.
  const sortedBranches = [...branches].sort((a, b) => a.branchId.localeCompare(b.branchId));

  // 2. FANOUT_BRANCH_SPAWNED — one per branch in sorted branchId order.
  for (const branchCfg of sortedBranches) {
    await rec(DomainEventName.FANOUT_BRANCH_SPAWNED, {
      beadId,
      fanoutId,
      branchId: branchCfg.branchId,
      targetState: branchCfg.targetState,
    });
  }

  // Build a lookup from branchId → result for keyed completion events.
  const resultMap = new Map<string, FanoutBranchResult>();
  for (const r of branchResults) {
    resultMap.set(r.branchId, r);
  }

  // 3. Per-branch completion events in sorted branchId order.
  for (const branchCfg of sortedBranches) {
    const result = resultMap.get(branchCfg.branchId);
    const branchId = branchCfg.branchId;
    const stateId = result?.stateId ?? branchCfg.targetState;

    if (!result) {
      // Branch has no result — treat as FAILURE.
      await rec(DomainEventName.FANOUT_BRANCH_FAILED, { beadId, fanoutId, branchId, stateId });
      continue;
    }

    switch (result.outcome) {
      case 'SUCCESS':
        await rec(DomainEventName.FANOUT_BRANCH_COMPLETED, { beadId, fanoutId, branchId, stateId });
        break;
      case 'FAILURE':
        await rec(DomainEventName.FANOUT_BRANCH_FAILED, { beadId, fanoutId, branchId, stateId });
        break;
      case 'BLOCKED':
        await rec(DomainEventName.FANOUT_BRANCH_BLOCKED, { beadId, fanoutId, branchId, stateId });
        break;
      case 'CANCELLED':
        await rec(DomainEventName.FANOUT_BRANCH_CANCELLED, { beadId, fanoutId, branchId, stateId });
        break;
      default: {
        // Unknown outcome — treat as FAILURE.
        await rec(DomainEventName.FANOUT_BRANCH_FAILED, { beadId, fanoutId, branchId, stateId });
        break;
      }
    }
  }

  // 4. Compute the joined outcome deterministically via reduceFanoutBranches.
  //    Only pass branches that have results (missing branches were treated as FAILURE above,
  //    but we still pass all results for the reducer to handle correctly).
  const joinedOutcome = reduceFanoutBranches(branchResults, { mode: 'collect' });

  // Apply the config-supplied routeEventPrecedence when non-empty (AC6).
  // If the config has a non-empty precedence list, use it; otherwise fall back
  // to OUTCOME_PRECEDENCE. This overrides the reduceFanoutBranches default when
  // the config explicitly declares a precedence table.
  let selectedRoute: BranchOutcome = joinedOutcome.selectedRoute;
  if (join.routeEventPrecedence.length > 0) {
    // Build an outcome set from the branch results.
    const outcomeSet = new Set(branchResults.map(b => b.outcome));
    // Walk the config precedence list; map route event strings to outcome vocab.
    // The config precedence table may contain any of the OUTCOME_PRECEDENCE members.
    const configPrecedence = join.routeEventPrecedence as BranchOutcome[];
    for (const candidate of configPrecedence) {
      if (outcomeSet.has(candidate)) {
        selectedRoute = candidate;
        break;
      }
    }
  }

  // 5. FANOUT_JOIN_EVALUATED
  await rec(DomainEventName.FANOUT_JOIN_EVALUATED, {
    beadId,
    fanoutId,
    succeededCount: joinedOutcome.succeededCount,
    failedCount: joinedOutcome.failedCount,
  });

  // 6. FANOUT_ROUTE_EVENT_SELECTED — exactly one; the authoritative gating event.
  await rec(DomainEventName.FANOUT_ROUTE_EVENT_SELECTED, {
    beadId,
    fanoutId,
    selectedRoute,
    joinTarget: join.target,
  });

  return {
    joinedOutcome: { ...joinedOutcome, selectedRoute },
    selectedRoute,
    recordedEventTypes,
  };
}

// ---------------------------------------------------------------------------
// projectFanoutTransition
// ---------------------------------------------------------------------------

/**
 * Minimal event shape required by projectFanoutTransition.
 */
export interface FanoutProjectableEvent {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

/**
 * Result of projectFanoutTransition.
 *
 * hasTransition   — true when a schema-valid FANOUT_ROUTE_EVENT_SELECTED record
 *                   was found in the event set. Only then is a join transition admitted.
 * selectedRoute   — the selectedRoute field from the first valid record found.
 *                   undefined when hasTransition is false.
 * joinTarget      — the joinTarget field from the first valid record found.
 *                   undefined when hasTransition is false.
 */
export interface FanoutProjectionResult {
  readonly hasTransition: boolean;
  readonly selectedRoute?: string;
  readonly joinTarget?: string;
}

/**
 * Read-side projection reducer for fan-out joins.
 *
 * Replays a list of recorded domain events and only admits a join transition
 * when a schema-valid FANOUT_ROUTE_EVENT_SELECTED record is found for the
 * given fanoutId. Joined payloads / branch summaries WITHOUT an emitted
 * selected route event MUST NOT produce a transition (AC5/AC7).
 *
 * GATES:
 *   - Event type must be FANOUT_ROUTE_EVENT_SELECTED.
 *   - data.fanoutId must match the requested fanoutId.
 *   - data.beadId must match the requested beadId.
 *   - data.selectedRoute must be a non-empty string.
 *   - data.joinTarget must be a non-empty string.
 *
 * Mirrors projectV2Transitions semantics: ignores all other event types,
 * returns the first valid matching record.
 *
 * DETERMINISTIC: pure function of the event list. No Date.now() or Math.random().
 *
 * @param events  - Recorded domain events (from event store or test fixture).
 * @param beadId  - The bead to project for.
 * @param fanoutId - The fanout to project for.
 * @returns FanoutProjectionResult — check .hasTransition before using other fields.
 */
export function projectFanoutTransition(
  events: readonly FanoutProjectableEvent[],
  beadId: string,
  fanoutId: string
): FanoutProjectionResult {
  for (const event of events) {
    // GATE 1: must be FANOUT_ROUTE_EVENT_SELECTED.
    if (event.type !== DomainEventName.FANOUT_ROUTE_EVENT_SELECTED) {
      continue;
    }

    const d = event.data;

    // GATE 2: fanoutId must match.
    if (d['fanoutId'] !== fanoutId) {
      continue;
    }

    // GATE 3: beadId must match.
    if (d['beadId'] !== beadId) {
      continue;
    }

    // GATE 4: selectedRoute must be a non-empty string.
    const selectedRoute = d['selectedRoute'];
    if (typeof selectedRoute !== 'string' || selectedRoute.length === 0) {
      continue;
    }

    // GATE 5: joinTarget must be a non-empty string.
    const joinTarget = d['joinTarget'];
    if (typeof joinTarget !== 'string' || joinTarget.length === 0) {
      continue;
    }

    // Valid record found — admit the transition.
    return { hasTransition: true, selectedRoute, joinTarget };
  }

  // No valid FANOUT_ROUTE_EVENT_SELECTED record found — no transition admitted.
  return { hasTransition: false };
}
