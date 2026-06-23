/**
 * pi-experiment-dsm2.14: Unit tests for CrossStoreReconciliationService and
 * SupervisorRecoveryService.rebuildBackpressureReservationsFromEvents.
 *
 * All tests use fake ports — no tmux, no bd, no full RuntimeServices bag.
 *
 * Covered:
 *   (a) Orphaned-worktree reclaim — terminal STATE_TRANSITION_APPLIED with no
 *       WORKTREE_REMOVED + worktree-exists fake → removeWorktree called + event recorded.
 *   (b) Already-removed worktree → no-op.
 *   (c) BD status divergence — projected terminal status + bd stale → updateBeadStatus
 *       re-driven + BEAD_STATUS_RECONCILED recorded.
 *   (d) Idempotency — reconcileOnStartup twice records reconciliation events only once /
 *       drives no second repair.
 *   (e) Backpressure rebuild — PROJECT_TOOL_STARTED with no terminal within stale window
 *       → reservation rebuilt; with later PROJECT_TOOL_SUCCEEDED → NOT rebuilt;
 *       stale (older than WRAPPER_TIMEOUT_MS) → NOT rebuilt.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DomainEventName } from '../src/constants/domain.js';
import { ToolDefaults } from '../src/constants/infra.js';
import type { DomainEvent } from '../src/core/EventStore.js';
import { CrossStoreReconciliationService } from '../src/core/CrossStoreReconciliationService.js';
import { SupervisorRecoveryService } from '../src/core/SupervisorRecoveryService.js';

// ---------------------------------------------------------------------------
// Shared test helpers
// ---------------------------------------------------------------------------

function domainEvent(id: string, type: string, timestampMs: number, data: Record<string, unknown> = {}): DomainEvent {
  return {
    id: id as any,
    type,
    timestamp: new Date(timestampMs).toISOString(),
    sessionId: 'session-1' as any,
    data
  };
}

const NOW_MS = Date.parse('2026-01-02T03:04:05.000Z');
const PROJECT_ROOT = '/fake/project';

function fakeEventStore(events: DomainEvent[] = []) {
  const records: Array<{ event: string; data: unknown }> = [];
  return {
    records,
    store: {
      record: vi.fn(async (event: string, data: unknown) => { records.push({ event, data }); }),
      readAll: vi.fn(async () => events),
      latestEventByType: vi.fn(async () => undefined),
      eventsForBeads: vi.fn(async () => new Map()),
      latestEventsForBeads: vi.fn(async () => new Map()),
      eventsForBead: vi.fn(async () => []),
      projectBead: vi.fn(async () => ({})),
      latestProjectToolFailureLimitEvent: vi.fn(async () => undefined),
      latestToolResultEvent: vi.fn(async () => undefined),
    }
  };
}

function fakePorts(worktreeExistsResult = true) {
  return {
    removeWorktree: vi.fn(async (_beadId: string) => {}),
    updateBeadStatus: vi.fn(async (_beadId: string, _status: string, _notes: string) => {}),
    worktreeExists: vi.fn((_beadId: string) => worktreeExistsResult),
  };
}

// ===========================================================================
// CrossStoreReconciliationService — orphaned-worktree tests
// ===========================================================================

describe('CrossStoreReconciliationService — orphaned worktree reconciliation (dsm2.14)', () => {
  it('(a) terminal STATE_TRANSITION_APPLIED + no WORKTREE_REMOVED + worktree exists → removeWorktree called + WORKTREE_ORPHAN_RECONCILED recorded', async () => {
    const beadId = 'bead-orphan-1';
    const events: DomainEvent[] = [
      domainEvent('e1', DomainEventName.STATE_TRANSITION_APPLIED, NOW_MS - 1000, {
        beadId,
        fromState: 'Implementing',
        nextState: 'completed',
        transitionEvent: 'SUCCESS'
      })
    ];

    const { store, records } = fakeEventStore(events);
    const ports = fakePorts(true); // worktree exists

    const svc = new CrossStoreReconciliationService(store as any, ports, PROJECT_ROOT);
    await svc.reconcileOnStartup(events);

    expect(ports.removeWorktree).toHaveBeenCalledTimes(1);
    expect(ports.removeWorktree).toHaveBeenCalledWith(beadId);

    const reconciled = records.find(r => r.event === DomainEventName.WORKTREE_ORPHAN_RECONCILED);
    expect(reconciled).toBeDefined();
    expect((reconciled!.data as any).beadId).toBe(beadId);
    expect((reconciled!.data as any).worktreePath).toBe(`${PROJECT_ROOT}/worktrees/${beadId}`);
  });

  it('(b) WORKTREE_REMOVED present → removeWorktree NOT called (no orphan)', async () => {
    const beadId = 'bead-already-removed';
    const events: DomainEvent[] = [
      domainEvent('e1', DomainEventName.STATE_TRANSITION_APPLIED, NOW_MS - 2000, {
        beadId,
        fromState: 'Implementing',
        nextState: 'completed',
        transitionEvent: 'SUCCESS'
      }),
      domainEvent('e2', DomainEventName.WORKTREE_REMOVED, NOW_MS - 1000, {
        beadId,
        path: `${PROJECT_ROOT}/worktrees/${beadId}`
      })
    ];

    const { store } = fakeEventStore(events);
    const ports = fakePorts(true);

    const svc = new CrossStoreReconciliationService(store as any, ports, PROJECT_ROOT);
    await svc.reconcileOnStartup(events);

    expect(ports.removeWorktree).not.toHaveBeenCalled();
  });

  it('(b) WORKTREE_AUTO_REMOVED present → removeWorktree NOT called (no orphan)', async () => {
    const beadId = 'bead-auto-removed';
    const events: DomainEvent[] = [
      domainEvent('e1', DomainEventName.STATE_TRANSITION_APPLIED, NOW_MS - 2000, {
        beadId,
        fromState: 'Implementing',
        nextState: 'completed',
        transitionEvent: 'SUCCESS'
      }),
      domainEvent('e2', DomainEventName.WORKTREE_AUTO_REMOVED, NOW_MS - 1000, {
        beadId,
        path: `${PROJECT_ROOT}/worktrees/${beadId}`
      })
    ];

    const { store } = fakeEventStore(events);
    const ports = fakePorts(true);

    const svc = new CrossStoreReconciliationService(store as any, ports, PROJECT_ROOT);
    await svc.reconcileOnStartup(events);

    expect(ports.removeWorktree).not.toHaveBeenCalled();
  });

  it('worktree dir absent (worktreeExists returns false) → removeWorktree NOT called', async () => {
    const beadId = 'bead-no-dir';
    const events: DomainEvent[] = [
      domainEvent('e1', DomainEventName.STATE_TRANSITION_APPLIED, NOW_MS - 1000, {
        beadId,
        fromState: 'Planning',
        nextState: 'failed',
        transitionEvent: 'FAILURE'
      })
    ];

    const { store } = fakeEventStore(events);
    const ports = fakePorts(false); // worktree dir absent

    const svc = new CrossStoreReconciliationService(store as any, ports, PROJECT_ROOT);
    await svc.reconcileOnStartup(events);

    expect(ports.removeWorktree).not.toHaveBeenCalled();
  });

  it('(d) idempotency — WORKTREE_ORPHAN_RECONCILED already present → removeWorktree NOT called on second run', async () => {
    const beadId = 'bead-already-reconciled';
    const eventsFirstRun: DomainEvent[] = [
      domainEvent('e1', DomainEventName.STATE_TRANSITION_APPLIED, NOW_MS - 2000, {
        beadId,
        fromState: 'Planning',
        nextState: 'completed',
        transitionEvent: 'SUCCESS'
      })
    ];

    const { store: store1, records: records1 } = fakeEventStore(eventsFirstRun);
    const ports1 = fakePorts(true);

    // First run: should reconcile
    const svc1 = new CrossStoreReconciliationService(store1 as any, ports1, PROJECT_ROOT);
    await svc1.reconcileOnStartup(eventsFirstRun);
    expect(ports1.removeWorktree).toHaveBeenCalledTimes(1);

    // Second run: include the WORKTREE_ORPHAN_RECONCILED event from the first run
    const eventsSecondRun: DomainEvent[] = [
      ...eventsFirstRun,
      domainEvent('r1', DomainEventName.WORKTREE_ORPHAN_RECONCILED, NOW_MS - 1000, {
        beadId,
        worktreePath: `${PROJECT_ROOT}/worktrees/${beadId}`
      })
    ];

    const { store: store2 } = fakeEventStore(eventsSecondRun);
    const ports2 = fakePorts(true);

    const svc2 = new CrossStoreReconciliationService(store2 as any, ports2, PROJECT_ROOT);
    await svc2.reconcileOnStartup(eventsSecondRun);

    // Must NOT call removeWorktree again on the second run
    expect(ports2.removeWorktree).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// CrossStoreReconciliationService — BD divergence tests
// ===========================================================================

describe('CrossStoreReconciliationService — BD status divergence reconciliation (dsm2.14)', () => {
  it('(c) bead with terminal projected status → updateBeadStatus re-driven + BEAD_STATUS_RECONCILED recorded', async () => {
    const beadId = 'bead-bd-stale';
    const events: DomainEvent[] = [
      domainEvent('e1', DomainEventName.STATE_TRANSITION_APPLIED, NOW_MS - 1000, {
        beadId,
        fromState: 'Implementing',
        nextState: 'completed',
        transitionEvent: 'SUCCESS'
      })
    ];

    const { store, records } = fakeEventStore(events);
    const ports = fakePorts(false); // worktree absent so no orphan repair

    const svc = new CrossStoreReconciliationService(store as any, ports, PROJECT_ROOT);
    await svc.reconcileOnStartup(events);

    expect(ports.updateBeadStatus).toHaveBeenCalledTimes(1);
    expect(ports.updateBeadStatus).toHaveBeenCalledWith(
      beadId,
      'completed',
      expect.stringContaining('completed')
    );

    const reconciled = records.find(r => r.event === DomainEventName.BEAD_STATUS_RECONCILED);
    expect(reconciled).toBeDefined();
    expect((reconciled!.data as any).beadId).toBe(beadId);
    expect((reconciled!.data as any).status).toBe('completed');
  });

  it('bead with blocked status (from BEAD_STATUS_UPDATED) → updateBeadStatus re-driven', async () => {
    const beadId = 'bead-blocked';
    const events: DomainEvent[] = [
      domainEvent('e1', DomainEventName.BEAD_STATUS_UPDATED, NOW_MS - 1000, {
        beadId,
        status: 'blocked'
      })
    ];

    const { store } = fakeEventStore(events);
    const ports = fakePorts(false);

    const svc = new CrossStoreReconciliationService(store as any, ports, PROJECT_ROOT);
    await svc.reconcileOnStartup(events);

    expect(ports.updateBeadStatus).toHaveBeenCalledWith(beadId, 'blocked', expect.any(String));
  });

  it('(d) idempotency — BEAD_STATUS_RECONCILED already present → updateBeadStatus NOT called on second run', async () => {
    const beadId = 'bead-status-already-reconciled';
    const eventsWithReconciled: DomainEvent[] = [
      domainEvent('e1', DomainEventName.STATE_TRANSITION_APPLIED, NOW_MS - 2000, {
        beadId,
        fromState: 'Implementing',
        nextState: 'completed',
        transitionEvent: 'SUCCESS'
      }),
      domainEvent('r1', DomainEventName.BEAD_STATUS_RECONCILED, NOW_MS - 1000, {
        beadId,
        status: 'completed',
        notes: 'already reconciled'
      })
    ];

    const { store } = fakeEventStore(eventsWithReconciled);
    const ports = fakePorts(false);

    const svc = new CrossStoreReconciliationService(store as any, ports, PROJECT_ROOT);
    await svc.reconcileOnStartup(eventsWithReconciled);

    // Must NOT re-drive bd update on second run
    expect(ports.updateBeadStatus).not.toHaveBeenCalled();
  });

  it('non-terminal status (in_progress) → no reconciliation', async () => {
    const beadId = 'bead-in-progress';
    const events: DomainEvent[] = [
      domainEvent('e1', DomainEventName.BEAD_STATUS_UPDATED, NOW_MS - 1000, {
        beadId,
        status: 'in_progress'
      })
    ];

    const { store } = fakeEventStore(events);
    const ports = fakePorts(false);

    const svc = new CrossStoreReconciliationService(store as any, ports, PROJECT_ROOT);
    await svc.reconcileOnStartup(events);

    expect(ports.updateBeadStatus).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// SupervisorRecoveryService — rebuildBackpressureReservationsFromEvents
// ===========================================================================

describe('SupervisorRecoveryService — rebuildBackpressureReservationsFromEvents (dsm2.14)', () => {
  const STALE_WINDOW_MS = ToolDefaults.WRAPPER_TIMEOUT_MS;
  // A "fresh" event is started 1 minute before now — within the stale window.
  const FRESH_START_MS = NOW_MS - 60_000;
  // A "stale" event is started beyond the stale window.
  const STALE_START_MS = NOW_MS - (STALE_WINDOW_MS + 60_000);

  const TOOL = 'my-tool';
  const BEAD_ID = 'bead-dsm2-1';
  const STATE_ID = 'Planning';
  const ACTION_ID = 'plan_action';

  function makeStartedEvent(overrides: Partial<{
    id: string;
    timestampMs: number;
    beadId: string;
    stateId: string;
    actionId: string;
    tool: string;
    toolInvocationId: string;
  }> = {}): DomainEvent {
    return domainEvent(
      overrides.id ?? 'start-1',
      DomainEventName.PROJECT_TOOL_STARTED,
      overrides.timestampMs ?? FRESH_START_MS,
      {
        beadId: overrides.beadId ?? BEAD_ID,
        stateId: overrides.stateId ?? STATE_ID,
        actionId: overrides.actionId ?? ACTION_ID,
        tool: overrides.tool ?? TOOL,
        toolInvocationId: overrides.toolInvocationId ?? 'inv-1'
      }
    );
  }

  function makeTerminalEvent(type: string, overrides: Partial<{
    id: string;
    timestampMs: number;
    beadId: string;
    stateId: string;
    actionId: string;
    tool: string;
  }> = {}): DomainEvent {
    return domainEvent(
      overrides.id ?? 'term-1',
      type,
      overrides.timestampMs ?? FRESH_START_MS + 30_000,
      {
        beadId: overrides.beadId ?? BEAD_ID,
        stateId: overrides.stateId ?? STATE_ID,
        actionId: overrides.actionId ?? ACTION_ID,
        tool: overrides.tool ?? TOOL
      }
    );
  }

  it('(e) PROJECT_TOOL_STARTED with no terminal within stale window → reservation rebuilt', async () => {
    const events: DomainEvent[] = [makeStartedEvent()];
    const { store, records } = fakeEventStore(events);
    const svc = new SupervisorRecoveryService(store as any);

    const rebuilt = await svc.rebuildBackpressureReservationsFromEvents(PROJECT_ROOT, NOW_MS, events);

    expect(rebuilt.size).toBe(1);

    const auditEvent = records.find(r => r.event === DomainEventName.PROJECT_TOOL_RESERVATION_REBUILT);
    expect(auditEvent).toBeDefined();
    expect((auditEvent!.data as any).rebuiltCount).toBe(1);
  });

  it('(e) PROJECT_TOOL_STARTED with later PROJECT_TOOL_SUCCEEDED → NOT rebuilt', async () => {
    const events: DomainEvent[] = [
      makeStartedEvent(),
      makeTerminalEvent(DomainEventName.PROJECT_TOOL_SUCCEEDED)
    ];
    const { store } = fakeEventStore(events);
    const svc = new SupervisorRecoveryService(store as any);

    const rebuilt = await svc.rebuildBackpressureReservationsFromEvents(PROJECT_ROOT, NOW_MS, events);

    expect(rebuilt.size).toBe(0);
  });

  it('(e) PROJECT_TOOL_STARTED with later PROJECT_TOOL_FAILED → NOT rebuilt', async () => {
    const events: DomainEvent[] = [
      makeStartedEvent(),
      makeTerminalEvent(DomainEventName.PROJECT_TOOL_FAILED)
    ];
    const { store } = fakeEventStore(events);
    const svc = new SupervisorRecoveryService(store as any);

    const rebuilt = await svc.rebuildBackpressureReservationsFromEvents(PROJECT_ROOT, NOW_MS, events);

    expect(rebuilt.size).toBe(0);
  });

  it('(e) stale PROJECT_TOOL_STARTED (older than WRAPPER_TIMEOUT_MS) → NOT rebuilt', async () => {
    const events: DomainEvent[] = [makeStartedEvent({ timestampMs: STALE_START_MS })];
    const { store } = fakeEventStore(events);
    const svc = new SupervisorRecoveryService(store as any);

    const rebuilt = await svc.rebuildBackpressureReservationsFromEvents(PROJECT_ROOT, NOW_MS, events);

    expect(rebuilt.size).toBe(0);
  });

  it('rebuilt map key matches projectToolBackpressureKey format (projectRoot + worktreePath + beadId + stateId + actionId + tool)', async () => {
    const events: DomainEvent[] = [makeStartedEvent()];
    const { store } = fakeEventStore(events);
    const svc = new SupervisorRecoveryService(store as any);

    const rebuilt = await svc.rebuildBackpressureReservationsFromEvents(PROJECT_ROOT, NOW_MS, events);

    expect(rebuilt.size).toBe(1);
    const expectedKey = [
      PROJECT_ROOT,
      `${PROJECT_ROOT}/worktrees/${BEAD_ID}`,
      BEAD_ID,
      STATE_ID,
      ACTION_ID,
      TOOL
    ].join('\0');
    expect(rebuilt.has(expectedKey)).toBe(true);

    const entry = rebuilt.get(expectedKey)!;
    expect(entry.token).toBe('inv-1'); // toolInvocationId used as token
    expect(entry.collisionCount).toBe(0);
  });

  it('multiple in-flight tools → all rebuilt (only those without terminal events)', async () => {
    const events: DomainEvent[] = [
      // Tool 1: in-flight
      makeStartedEvent({ id: 'start-tool1', tool: 'tool-1', toolInvocationId: 'inv-1' }),
      // Tool 2: completed → not rebuilt
      makeStartedEvent({ id: 'start-tool2', tool: 'tool-2', toolInvocationId: 'inv-2' }),
      makeTerminalEvent(DomainEventName.PROJECT_TOOL_SUCCEEDED, { id: 'term-tool2', tool: 'tool-2' }),
      // Tool 3: in-flight
      makeStartedEvent({ id: 'start-tool3', tool: 'tool-3', toolInvocationId: 'inv-3' }),
    ];
    const { store } = fakeEventStore(events);
    const svc = new SupervisorRecoveryService(store as any);

    const rebuilt = await svc.rebuildBackpressureReservationsFromEvents(PROJECT_ROOT, NOW_MS, events);

    expect(rebuilt.size).toBe(2);
    // tool-1 and tool-3 are in-flight; tool-2 is completed
    const keys = [...rebuilt.keys()];
    const toolsRebuilt = keys.map(k => k.split('\0').at(-1));
    expect(toolsRebuilt).toContain('tool-1');
    expect(toolsRebuilt).toContain('tool-3');
    expect(toolsRebuilt).not.toContain('tool-2');
  });

  it('uses pre-fetched events (no readAll call when events provided)', async () => {
    const { store } = fakeEventStore([]); // readAll returns empty but should NOT be called
    const svc = new SupervisorRecoveryService(store as any);

    const preloaded: DomainEvent[] = [makeStartedEvent()];
    await svc.rebuildBackpressureReservationsFromEvents(PROJECT_ROOT, NOW_MS, preloaded);

    expect(store.readAll).not.toHaveBeenCalled();
  });

  it('no PROJECT_TOOL_RESERVATION_REBUILT event when nothing was rebuilt', async () => {
    const events: DomainEvent[] = [];
    const { store, records } = fakeEventStore(events);
    const svc = new SupervisorRecoveryService(store as any);

    await svc.rebuildBackpressureReservationsFromEvents(PROJECT_ROOT, NOW_MS, events);

    const auditEvent = records.find(r => r.event === DomainEventName.PROJECT_TOOL_RESERVATION_REBUILT);
    expect(auditEvent).toBeUndefined();
  });

  it('(dsm2.14 key alignment) rebuilt key uses persisted worktreePath from event payload — matches live projectToolBackpressureKey', async () => {
    // Simulate an event written by projectToolRunEventData (dsm2.14+) which persists
    // the real worktreePath in the event payload.  The rebuilt key must use that value
    // exactly so it matches the live backpressure map key.
    const persistedWorktreePath = `${PROJECT_ROOT}/worktrees/${BEAD_ID}`;
    const events: DomainEvent[] = [
      {
        ...makeStartedEvent(),
        data: {
          beadId: BEAD_ID,
          stateId: STATE_ID,
          actionId: ACTION_ID,
          tool: TOOL,
          toolInvocationId: 'inv-1',
          worktreePath: persistedWorktreePath // written by projectToolRunEventData since dsm2.14
        }
      }
    ];
    const { store } = fakeEventStore(events);
    const svc = new SupervisorRecoveryService(store as any);

    const rebuilt = await svc.rebuildBackpressureReservationsFromEvents(PROJECT_ROOT, NOW_MS, events);

    expect(rebuilt.size).toBe(1);
    // The live key uses: [projectRoot, worktreePath, beadId, stateId, actionId, tool].join('\0')
    // (see contextHelpers.ts projectToolBackpressureKey)
    const expectedLiveKey = [PROJECT_ROOT, persistedWorktreePath, BEAD_ID, STATE_ID, ACTION_ID, TOOL].join('\0');
    expect(rebuilt.has(expectedLiveKey)).toBe(true);
  });
});
