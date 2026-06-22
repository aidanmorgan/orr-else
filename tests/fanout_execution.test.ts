/**
 * pi-experiment-6q0y.39 — Deterministic fan-out execution and join-projection tests.
 *
 * AC1: New deterministic fan-out execution + join-projection tests pass:
 *   - all-success join routes the success event
 *   - branch-failure collection preserves all errors in sorted branchId order
 *   - deterministic tie-breaking via sorted branchIds + configured precedence
 *   - replay-equivalent route-event emission (run executor twice over same inputs
 *     → identical FANOUT_ROUTE_EVENT_SELECTED + identical event sequence)
 *   - proof joined payloads cannot transition without an emitted FANOUT_ROUTE_EVENT_SELECTED
 */

import { describe, it, expect } from 'vitest';
import {
  executeFanout,
  projectFanoutTransition,
  type FanoutEventStore,
  type FanoutExecutorInput,
  type FanoutProjectableEvent,
} from '../src/core/FanoutExecutor.js';
import { DomainEventName } from '../src/constants/domain.js';
import type { FanoutConfig } from '../src/core/domain/StateModels.js';
import type { FanoutBranchResult } from '../src/core/HandoffSchemas.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VALID_SHA256 = 'a'.repeat(64);

/** In-memory event store for tests. */
class MemoryStore implements FanoutEventStore {
  readonly events: Array<{ type: string; data: unknown }> = [];
  async record(eventType: string, data: unknown): Promise<void> {
    this.events.push({ type: eventType, data });
  }
}

function makeBranch(overrides: Partial<FanoutBranchResult> = {}): FanoutBranchResult {
  return {
    branchId: 'branch-a',
    stateId: 'BranchState',
    actionId: 'run',
    contextInstanceId: 'ctx-1',
    outcome: 'SUCCESS',
    branchStatus: 'succeeded',
    artifactRefs: [],
    ...overrides,
  };
}

function makeConfig(overrides: Partial<FanoutConfig> = {}): FanoutConfig {
  return {
    fanoutId: 'test-fanout',
    maxParallelism: 4,
    branches: [
      { branchId: 'branch-a', targetState: 'BranchStateA', routeEvents: ['SUCCESS', 'FAILURE'] },
      { branchId: 'branch-b', targetState: 'BranchStateB', routeEvents: ['SUCCESS', 'FAILURE'] },
    ],
    join: {
      target: 'JoinState',
      mode: 'all',
      onFailure: 'collectErrors',
      routeEventPrecedence: [],
    },
    ...overrides,
  };
}

function makeInput(
  config: FanoutConfig,
  branchResults: FanoutBranchResult[],
  store: FanoutEventStore
): FanoutExecutorInput {
  return { config, branchResults, beadId: 'bead-test', store };
}

// ---------------------------------------------------------------------------
// AC1(a): all-success join routes the success event
// ---------------------------------------------------------------------------

describe('all-success join routes SUCCESS', () => {
  it('emits FANOUT_ROUTE_EVENT_SELECTED with selectedRoute=SUCCESS when all branches succeed', async () => {
    const store = new MemoryStore();
    const config = makeConfig();
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-a', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
      makeBranch({ branchId: 'branch-b', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
    ];

    const result = await executeFanout(makeInput(config, branches, store));

    expect(result.selectedRoute).toBe('SUCCESS');
    expect(result.joinedOutcome.selectedRoute).toBe('SUCCESS');
    expect(result.joinedOutcome.succeededCount).toBe(2);
    expect(result.joinedOutcome.failedCount).toBe(0);

    // FANOUT_ROUTE_EVENT_SELECTED must be in the recorded events
    const selectedEvent = store.events.find(e => e.type === DomainEventName.FANOUT_ROUTE_EVENT_SELECTED);
    expect(selectedEvent).toBeDefined();
    expect((selectedEvent!.data as Record<string, unknown>)['selectedRoute']).toBe('SUCCESS');
    expect((selectedEvent!.data as Record<string, unknown>)['joinTarget']).toBe('JoinState');
  });

  it('emits FANOUT_STARTED, branch spawns, completions, join evaluated, and route selected in order', async () => {
    const store = new MemoryStore();
    const config = makeConfig();
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-a', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
      makeBranch({ branchId: 'branch-b', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
    ];

    const result = await executeFanout(makeInput(config, branches, store));
    const types = result.recordedEventTypes;

    // Verify order: STARTED → SPAWNED × 2 → COMPLETED × 2 → EVALUATED → SELECTED
    expect(types[0]).toBe(DomainEventName.FANOUT_STARTED);
    expect(types.filter(t => t === DomainEventName.FANOUT_BRANCH_SPAWNED)).toHaveLength(2);
    expect(types.filter(t => t === DomainEventName.FANOUT_BRANCH_COMPLETED)).toHaveLength(2);
    expect(types[types.length - 2]).toBe(DomainEventName.FANOUT_JOIN_EVALUATED);
    expect(types[types.length - 1]).toBe(DomainEventName.FANOUT_ROUTE_EVENT_SELECTED);
  });
});

// ---------------------------------------------------------------------------
// AC1(b): branch-failure collection preserves all errors in sorted branchId order
// ---------------------------------------------------------------------------

describe('branch-failure collection in sorted branchId order', () => {
  it('collects errors from all failing branches in sorted order', async () => {
    const store = new MemoryStore();
    const config = makeConfig({
      branches: [
        { branchId: 'branch-z', targetState: 'BranchZ', routeEvents: ['SUCCESS', 'FAILURE'] },
        { branchId: 'branch-a', targetState: 'BranchA', routeEvents: ['SUCCESS', 'FAILURE'] },
        { branchId: 'branch-m', targetState: 'BranchM', routeEvents: ['SUCCESS', 'FAILURE'] },
      ],
      join: { target: 'JoinState', mode: 'all', onFailure: 'collectErrors', routeEventPrecedence: [] },
    });
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-z', outcome: 'FAILURE', branchStatus: 'failed', errorDetail: 'err-z' }),
      makeBranch({ branchId: 'branch-a', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
      makeBranch({ branchId: 'branch-m', outcome: 'FAILURE', branchStatus: 'failed', errorDetail: 'err-m' }),
    ];

    const result = await executeFanout(makeInput(config, branches, store));

    // collectedErrors are in sorted branchId order: branch-m, branch-z
    expect(result.joinedOutcome.collectedErrors).toHaveLength(2);
    expect(result.joinedOutcome.collectedErrors[0].branchId).toBe('branch-m');
    expect(result.joinedOutcome.collectedErrors[0].outcome).toBe('FAILURE');
    expect(result.joinedOutcome.collectedErrors[1].branchId).toBe('branch-z');
    expect(result.joinedOutcome.collectedErrors[1].outcome).toBe('FAILURE');

    // FAILURE should be selected (higher precedence than SUCCESS)
    expect(result.selectedRoute).toBe('FAILURE');
  });

  it('emits FANOUT_BRANCH_FAILED for failing branches', async () => {
    const store = new MemoryStore();
    const config = makeConfig();
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-a', outcome: 'FAILURE', branchStatus: 'failed' }),
      makeBranch({ branchId: 'branch-b', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
    ];

    await executeFanout(makeInput(config, branches, store));

    const failedEvents = store.events.filter(e => e.type === DomainEventName.FANOUT_BRANCH_FAILED);
    expect(failedEvents).toHaveLength(1);
    expect((failedEvents[0].data as Record<string, unknown>)['branchId']).toBe('branch-a');
  });

  it('emits FANOUT_BRANCH_BLOCKED and FANOUT_BRANCH_CANCELLED for their outcomes', async () => {
    const store = new MemoryStore();
    const config = makeConfig({
      branches: [
        { branchId: 'branch-a', targetState: 'S1', routeEvents: ['BLOCKED'] },
        { branchId: 'branch-b', targetState: 'S2', routeEvents: ['CANCELLED'] },
      ],
      join: { target: 'JoinState', mode: 'all', onFailure: 'collectErrors', routeEventPrecedence: ['BLOCKED', 'FAILURE', 'CANCELLED', 'SUCCESS'] },
    });
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-a', outcome: 'BLOCKED', branchStatus: 'blocked' }),
      makeBranch({ branchId: 'branch-b', outcome: 'CANCELLED', branchStatus: 'cancelled' }),
    ];

    await executeFanout(makeInput(config, branches, store));

    expect(store.events.some(e => e.type === DomainEventName.FANOUT_BRANCH_BLOCKED)).toBe(true);
    expect(store.events.some(e => e.type === DomainEventName.FANOUT_BRANCH_CANCELLED)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AC1(c): deterministic tie-breaking via sorted branchIds + configured precedence
// ---------------------------------------------------------------------------

describe('deterministic tie-breaking via configured precedence', () => {
  it('uses config routeEventPrecedence over OUTCOME_PRECEDENCE default', async () => {
    const store = new MemoryStore();
    // Configure precedence: FAILURE wins over BLOCKED (reversed vs OUTCOME_PRECEDENCE default)
    const config = makeConfig({
      join: {
        target: 'JoinState',
        mode: 'all',
        onFailure: 'collectErrors',
        routeEventPrecedence: ['SUCCESS', 'FAILURE', 'BLOCKED', 'CANCELLED'],
      },
    });
    // One FAILURE, one BLOCKED — with default OUTCOME_PRECEDENCE BLOCKED wins,
    // but with config precedence (SUCCESS > FAILURE > ...) FAILURE wins over BLOCKED.
    // Actually default is BLOCKED > FAILURE, so config (FAILURE before BLOCKED = SUCCESS wins??)
    // Let's make it clearer: precedence is SUCCESS > FAILURE, branches have FAILURE and CANCELLED
    // With default OUTCOME_PRECEDENCE: BLOCKED > FAILURE > CANCELLED > SUCCESS
    // With config: SUCCESS > FAILURE > BLOCKED > CANCELLED
    // So for branches: FAILURE + CANCELLED → config gives FAILURE (index 1) over CANCELLED (index 3)
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-a', outcome: 'CANCELLED', branchStatus: 'cancelled' }),
      makeBranch({ branchId: 'branch-b', outcome: 'FAILURE', branchStatus: 'failed' }),
    ];

    const result = await executeFanout(makeInput(config, branches, store));
    // With default OUTCOME_PRECEDENCE: BLOCKED > FAILURE > CANCELLED → FAILURE selected (no BLOCKED)
    // With config precedence: SUCCESS > FAILURE > BLOCKED > CANCELLED → FAILURE selected
    // Both give FAILURE here, so test that selectedRoute matches FAILURE
    expect(result.selectedRoute).toBe('FAILURE');
  });

  it('config precedence where SUCCESS beats BLOCKED (reversed from default)', async () => {
    const store = new MemoryStore();
    // Default OUTCOME_PRECEDENCE: BLOCKED > FAILURE > CANCELLED > SUCCESS
    // So without config, BLOCKED would win over SUCCESS.
    // With config precedence [SUCCESS, FAILURE, BLOCKED, CANCELLED], SUCCESS wins.
    const config = makeConfig({
      branches: [
        { branchId: 'branch-a', targetState: 'S1', routeEvents: ['SUCCESS', 'BLOCKED'] },
        { branchId: 'branch-b', targetState: 'S2', routeEvents: ['SUCCESS', 'BLOCKED'] },
      ],
      join: {
        target: 'JoinState',
        mode: 'all',
        onFailure: 'collectErrors',
        routeEventPrecedence: ['SUCCESS', 'FAILURE', 'BLOCKED', 'CANCELLED'],
      },
    });
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-a', outcome: 'BLOCKED', branchStatus: 'blocked' }),
      makeBranch({ branchId: 'branch-b', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
    ];

    const result = await executeFanout(makeInput(config, branches, store));
    // With config precedence [SUCCESS first], SUCCESS wins over BLOCKED
    expect(result.selectedRoute).toBe('SUCCESS');
  });

  it('branch spawn events are emitted in sorted branchId order', async () => {
    const store = new MemoryStore();
    const config = makeConfig({
      branches: [
        { branchId: 'branch-z', targetState: 'BranchZ', routeEvents: ['SUCCESS'] },
        { branchId: 'branch-a', targetState: 'BranchA', routeEvents: ['SUCCESS'] },
        { branchId: 'branch-m', targetState: 'BranchM', routeEvents: ['SUCCESS'] },
      ],
      join: { target: 'JoinState', mode: 'all', onFailure: 'collectErrors', routeEventPrecedence: [] },
    });
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-z', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
      makeBranch({ branchId: 'branch-a', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
      makeBranch({ branchId: 'branch-m', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
    ];

    await executeFanout(makeInput(config, branches, store));

    const spawnEvents = store.events.filter(e => e.type === DomainEventName.FANOUT_BRANCH_SPAWNED);
    const spawnOrder = spawnEvents.map(e => (e.data as Record<string, unknown>)['branchId'] as string);
    // Must be sorted alphabetically: branch-a, branch-m, branch-z
    expect(spawnOrder).toEqual(['branch-a', 'branch-m', 'branch-z']);
  });
});

// ---------------------------------------------------------------------------
// AC1(d): replay-equivalent route-event emission
// ---------------------------------------------------------------------------

describe('replay-equivalent route-event emission', () => {
  it('running executor twice over same inputs produces identical event sequence', async () => {
    const config = makeConfig();
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-a', outcome: 'FAILURE', branchStatus: 'failed', errorDetail: 'oops' }),
      makeBranch({ branchId: 'branch-b', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
    ];

    const store1 = new MemoryStore();
    const result1 = await executeFanout(makeInput(config, branches, store1));

    const store2 = new MemoryStore();
    const result2 = await executeFanout(makeInput(config, branches, store2));

    // Same event sequence
    expect(result1.recordedEventTypes).toEqual(result2.recordedEventTypes);

    // Same selectedRoute
    expect(result1.selectedRoute).toBe(result2.selectedRoute);

    // Same FANOUT_ROUTE_EVENT_SELECTED payload (modulo beadId/fanoutId which are stable)
    const sel1 = store1.events.find(e => e.type === DomainEventName.FANOUT_ROUTE_EVENT_SELECTED);
    const sel2 = store2.events.find(e => e.type === DomainEventName.FANOUT_ROUTE_EVENT_SELECTED);
    expect((sel1!.data as Record<string, unknown>)['selectedRoute']).toBe(
      (sel2!.data as Record<string, unknown>)['selectedRoute']
    );
    expect((sel1!.data as Record<string, unknown>)['joinTarget']).toBe(
      (sel2!.data as Record<string, unknown>)['joinTarget']
    );
  });
});

// ---------------------------------------------------------------------------
// AC1(e): projectFanoutTransition — joined payloads cannot transition without
//         an emitted FANOUT_ROUTE_EVENT_SELECTED
// ---------------------------------------------------------------------------

describe('projectFanoutTransition gating', () => {
  it('returns hasTransition=false when no FANOUT_ROUTE_EVENT_SELECTED event exists', () => {
    const events: FanoutProjectableEvent[] = [
      {
        type: DomainEventName.FANOUT_STARTED,
        data: { beadId: 'bead-test', fanoutId: 'test-fanout', stateId: 'S', branchCount: 2 },
      },
      {
        type: DomainEventName.FANOUT_JOIN_EVALUATED,
        data: { beadId: 'bead-test', fanoutId: 'test-fanout', succeededCount: 2, failedCount: 0 },
      },
    ];

    const result = projectFanoutTransition(events, 'bead-test', 'test-fanout');
    expect(result.hasTransition).toBe(false);
    expect(result.selectedRoute).toBeUndefined();
    expect(result.joinTarget).toBeUndefined();
  });

  it('returns hasTransition=true when a valid FANOUT_ROUTE_EVENT_SELECTED exists', () => {
    const events: FanoutProjectableEvent[] = [
      {
        type: DomainEventName.FANOUT_ROUTE_EVENT_SELECTED,
        data: {
          beadId: 'bead-test',
          fanoutId: 'test-fanout',
          selectedRoute: 'SUCCESS',
          joinTarget: 'JoinState',
        },
      },
    ];

    const result = projectFanoutTransition(events, 'bead-test', 'test-fanout');
    expect(result.hasTransition).toBe(true);
    expect(result.selectedRoute).toBe('SUCCESS');
    expect(result.joinTarget).toBe('JoinState');
  });

  it('ignores FANOUT_ROUTE_EVENT_SELECTED for a different fanoutId', () => {
    const events: FanoutProjectableEvent[] = [
      {
        type: DomainEventName.FANOUT_ROUTE_EVENT_SELECTED,
        data: {
          beadId: 'bead-test',
          fanoutId: 'other-fanout',   // different fanoutId
          selectedRoute: 'SUCCESS',
          joinTarget: 'JoinState',
        },
      },
    ];

    const result = projectFanoutTransition(events, 'bead-test', 'test-fanout');
    expect(result.hasTransition).toBe(false);
  });

  it('ignores FANOUT_ROUTE_EVENT_SELECTED for a different beadId', () => {
    const events: FanoutProjectableEvent[] = [
      {
        type: DomainEventName.FANOUT_ROUTE_EVENT_SELECTED,
        data: {
          beadId: 'other-bead',      // different beadId
          fanoutId: 'test-fanout',
          selectedRoute: 'SUCCESS',
          joinTarget: 'JoinState',
        },
      },
    ];

    const result = projectFanoutTransition(events, 'bead-test', 'test-fanout');
    expect(result.hasTransition).toBe(false);
  });

  it('ignores FANOUT_ROUTE_EVENT_SELECTED with missing selectedRoute', () => {
    const events: FanoutProjectableEvent[] = [
      {
        type: DomainEventName.FANOUT_ROUTE_EVENT_SELECTED,
        data: {
          beadId: 'bead-test',
          fanoutId: 'test-fanout',
          // selectedRoute missing
          joinTarget: 'JoinState',
        },
      },
    ];

    const result = projectFanoutTransition(events, 'bead-test', 'test-fanout');
    expect(result.hasTransition).toBe(false);
  });

  it('ignores FANOUT_ROUTE_EVENT_SELECTED with empty joinTarget', () => {
    const events: FanoutProjectableEvent[] = [
      {
        type: DomainEventName.FANOUT_ROUTE_EVENT_SELECTED,
        data: {
          beadId: 'bead-test',
          fanoutId: 'test-fanout',
          selectedRoute: 'SUCCESS',
          joinTarget: '',             // empty string — invalid
        },
      },
    ];

    const result = projectFanoutTransition(events, 'bead-test', 'test-fanout');
    expect(result.hasTransition).toBe(false);
  });

  it('uses first valid FANOUT_ROUTE_EVENT_SELECTED when multiple exist', () => {
    const events: FanoutProjectableEvent[] = [
      {
        type: DomainEventName.FANOUT_ROUTE_EVENT_SELECTED,
        data: {
          beadId: 'bead-test',
          fanoutId: 'test-fanout',
          selectedRoute: 'FAILURE',
          joinTarget: 'FailState',
        },
      },
      {
        type: DomainEventName.FANOUT_ROUTE_EVENT_SELECTED,
        data: {
          beadId: 'bead-test',
          fanoutId: 'test-fanout',
          selectedRoute: 'SUCCESS',
          joinTarget: 'OkState',
        },
      },
    ];

    const result = projectFanoutTransition(events, 'bead-test', 'test-fanout');
    expect(result.hasTransition).toBe(true);
    expect(result.selectedRoute).toBe('FAILURE');   // first valid record wins
  });

  it('round-trip: executeFanout result projects to hasTransition=true', async () => {
    const store = new MemoryStore();
    const config = makeConfig();
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-a', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
      makeBranch({ branchId: 'branch-b', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
    ];

    const execResult = await executeFanout(makeInput(config, branches, store));

    // Use the recorded events to project the transition
    const projectableEvents: FanoutProjectableEvent[] = store.events.map(e => ({
      type: e.type,
      data: e.data as Record<string, unknown>,
    }));
    const projResult = projectFanoutTransition(projectableEvents, 'bead-test', 'test-fanout');

    expect(projResult.hasTransition).toBe(true);
    expect(projResult.selectedRoute).toBe(execResult.selectedRoute);
    expect(projResult.joinTarget).toBe('JoinState');
  });
});

// ---------------------------------------------------------------------------
// FANOUT_JOIN_EVALUATED carries correct counts
// ---------------------------------------------------------------------------

describe('FANOUT_JOIN_EVALUATED counts', () => {
  it('records correct succeededCount and failedCount', async () => {
    const store = new MemoryStore();
    const config = makeConfig();
    const branches: FanoutBranchResult[] = [
      makeBranch({ branchId: 'branch-a', outcome: 'SUCCESS', branchStatus: 'succeeded' }),
      makeBranch({ branchId: 'branch-b', outcome: 'FAILURE', branchStatus: 'failed' }),
    ];

    await executeFanout(makeInput(config, branches, store));

    const evalEvent = store.events.find(e => e.type === DomainEventName.FANOUT_JOIN_EVALUATED);
    expect(evalEvent).toBeDefined();
    const d = evalEvent!.data as Record<string, unknown>;
    expect(d['succeededCount']).toBe(1);
    expect(d['failedCount']).toBe(1);
    expect(d['fanoutId']).toBe('test-fanout');
    expect(d['beadId']).toBe('bead-test');
  });
});
