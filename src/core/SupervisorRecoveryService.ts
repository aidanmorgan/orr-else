/**
 * SupervisorRecoveryService — owns startup replay, rehydration, and idempotency
 * reconstruction for the coordinator.
 *
 * pi-experiment-amq0.2: extracted from Supervisor so recovery logic is testable
 * in isolation with a fake event store, no tmux, no bd.
 *
 * Responsibilities:
 *   - Rebuild processedSignals set from durable TEAMMATE_EVENT ACCEPT records.
 *   - Reconcile unacknowledged SIGNAL_INTENT_RECORDED entries after restart.
 *   - Restore the capacity-pause state from SCHEDULING_PAUSED events.
 *   - Rebuild projectToolBackpressure from PROJECT_TOOL_STARTED events (dsm2.14).
 */

import { Logger, type LoggerPort } from './Logger.js'
import { DomainEventName, TeammateEventDecisionAction, TeammateEventType } from '../constants/domain.js';
import { Component, ToolDefaults, ProjectToolDefaults } from '../constants/infra.js';
import type { DomainEvent, ProjectionCapableStore } from './EventStoreTypes.js';
import type { InFlightProjectToolCall } from './RuntimeServices.js';

export class SupervisorRecoveryService {
  private readonly logger: LoggerPort;

  constructor(
    private readonly eventStore: ProjectionCapableStore,
    logger?: LoggerPort
  ) {
    this.logger = logger ?? Logger;
  }

  /**
   * Rebuilds `processedSignals` from durable TEAMMATE_EVENT records so that
   * idempotency survives a coordinator restart. Returns the set of rebuilt keys.
   */
  async rebuildProcessedSignalsFromEvents(events?: DomainEvent[]): Promise<Set<string>> {
    const rebuilt = new Set<string>();
    let count = 0;
    try {
      const allEvents = events ?? await this.eventStore.readAll();
      for (const event of allEvents) {
        if (event.type !== DomainEventName.TEAMMATE_EVENT) continue;
        const data = event.data || {};
        if (data.processingDecision !== TeammateEventDecisionAction.ACCEPT) continue;
        const key = String(data.idempotencyKey || '');
        if (!key) continue;
        rebuilt.add(key);
        count++;
      }
      if (count > 0) {
        this.logger.info(Component.SUPERVISOR, 'Rebuilt processed-signal idempotency set from event store', { rebuilt: count });
      }
    } catch (error) {
      this.logger.warn(Component.SUPERVISOR, 'Unable to rebuild processed-signal set from event store; idempotency layer is in-memory only this session', { error: String(error) });
    }
    return rebuilt;
  }

  /**
   * Reconciles SIGNAL_INTENT_RECORDED events that have no corresponding
   * processed TEAMMATE_EVENT (by idempotencyKey). Emits SIGNAL_INTENT_RECONCILED
   * for each unacknowledged intent. Idempotent — skips already-reconciled intents.
   */
  async reconcileUnacknowledgedSignalIntents(events?: DomainEvent[]): Promise<void> {
    try {
      const allEvents = events ?? await this.eventStore.readAll();

      const processedKeys = new Set<string>();
      const reconciledKeys = new Set<string>();
      const intentsByKey = new Map<string, DomainEvent>();

      for (const event of allEvents) {
        const data = event.data || {};
        const key = String(data.idempotencyKey || '');
        if (!key) continue;

        if (event.type === DomainEventName.SIGNAL_INTENT_RECORDED) {
          if (!intentsByKey.has(key)) intentsByKey.set(key, event);
          continue;
        }
        if (event.type === DomainEventName.TEAMMATE_EVENT && data.processingDecision === TeammateEventDecisionAction.ACCEPT) {
          processedKeys.add(key);
          continue;
        }
        if (event.type === DomainEventName.SIGNAL_ACKNOWLEDGED) {
          processedKeys.add(key);
          continue;
        }
        if (event.type === DomainEventName.SIGNAL_INTENT_RECONCILED) {
          reconciledKeys.add(key);
        }
      }

      const unacknowledgedKeys = [...intentsByKey.keys()].filter(
        key => !processedKeys.has(key) && !reconciledKeys.has(key)
      );

      for (const key of unacknowledgedKeys) {
        const intentEvent = intentsByKey.get(key)!;
        const intentData = intentEvent.data || {};
        this.logger.warn(Component.SUPERVISOR, 'Reconciling unacknowledged signal intent on startup', {
          idempotencyKey: key,
          beadId: intentData.beadId,
          type: intentData.type,
          stateId: intentData.stateId
        });
        await this.eventStore.record(DomainEventName.SIGNAL_INTENT_RECONCILED, {
          idempotencyKey: key,
          beadId: intentData.beadId,
          type: intentData.type,
          stateId: intentData.stateId,
          intentTimestamp: intentEvent.timestamp,
          reason: 'No processed TEAMMATE_EVENT or SIGNAL_ACKNOWLEDGED found for this intent after coordinator restart'
        }).catch(() => {});
      }

      if (unacknowledgedKeys.length > 0) {
        this.logger.info(Component.SUPERVISOR, 'Signal intent reconciliation complete', { unacknowledgedCount: unacknowledgedKeys.length });
      }
    } catch (error) {
      this.logger.warn(Component.SUPERVISOR, 'Unable to reconcile unacknowledged signal intents', { error: String(error) });
    }
  }

  /**
   * Rebuilds the projectToolBackpressure map from PROJECT_TOOL_STARTED events
   * that have no matching terminal PROJECT_TOOL_SUCCEEDED/PROJECT_TOOL_FAILED
   * for the same (beadId, stateId, actionId, tool) AND whose started timestamp
   * falls within the stale window (ToolDefaults.WRAPPER_TIMEOUT_MS).
   *
   * Mirrors rebuildProcessedSignalsFromEvents — same pattern: accepts an optional
   * pre-fetched event list, scans, returns the rebuilt map. Records a
   * PROJECT_TOOL_RESERVATION_REBUILT audit event when >0 reservations are rebuilt.
   *
   * pi-experiment-dsm2.14: the returned map uses the same composite key as
   * projectToolBackpressureKey (contextHelpers.ts L245): null-separated
   * projectRoot + worktreePath + beadId + stateId + actionId + tool.
   */
  async rebuildBackpressureReservationsFromEvents(
    projectRoot: string,
    nowMs: number,
    events?: DomainEvent[]
  ): Promise<Map<string, InFlightProjectToolCall>> {
    const rebuilt = new Map<string, InFlightProjectToolCall>();
    try {
      const allEvents = events ?? await this.eventStore.readAll();

      // Map from composite key → started entry (beadId, stateId, actionId, tool, timestamp, token)
      const startedByKey = new Map<string, { startedAtMs: number; token: string }>();
      // Set of composite keys that have a terminal event (succeeded or failed)
      const terminatedKeys = new Set<string>();

      for (const event of allEvents) {
        const data = event.data || {};
        const tool = String(data.tool || '');
        const beadId = String(data.beadId || ProjectToolDefaults.UNASSIGNED_BEAD_ID);
        const stateId = String(data.stateId || ProjectToolDefaults.UNSPECIFIED_STATE_ID);
        const actionId = String(data.actionId || ProjectToolDefaults.UNSPECIFIED_ACTION_ID);
        // Use the persisted worktreePath from the event payload (written by projectToolRunEventData
        // since dsm2.14) so the rebuilt key matches the live projectToolBackpressureKey exactly.
        // Fall back to the conventional path for events written before this field was added.
        const worktreePath = typeof data.worktreePath === 'string' && data.worktreePath
          ? data.worktreePath
          : `${projectRoot}/worktrees/${beadId}`;
        const key = [projectRoot, worktreePath, beadId, stateId, actionId, tool].join('\0');

        if (event.type === DomainEventName.PROJECT_TOOL_STARTED) {
          if (!tool) continue;
          const startedAtMs = event.timestamp ? Date.parse(event.timestamp) : 0;
          if (!startedByKey.has(key)) {
            // Use toolInvocationId as the token if available, fallback to event id
            const token = String(data.toolInvocationId || event.id || '');
            startedByKey.set(key, { startedAtMs, token });
          }
          continue;
        }

        if (
          event.type === DomainEventName.PROJECT_TOOL_SUCCEEDED ||
          event.type === DomainEventName.PROJECT_TOOL_FAILED
        ) {
          if (!tool) continue;
          terminatedKeys.add(key);
        }
      }

      for (const [key, entry] of startedByKey) {
        if (terminatedKeys.has(key)) continue; // terminal event found — not in-flight
        const ageMs = nowMs - entry.startedAtMs;
        if (ageMs > ToolDefaults.WRAPPER_TIMEOUT_MS) continue; // stale — do not rebuild
        rebuilt.set(key, { token: entry.token, startedAtMs: entry.startedAtMs, collisionCount: 0 });
      }

      if (rebuilt.size > 0) {
        this.logger.info(Component.SUPERVISOR, 'Rebuilt project-tool backpressure reservations from event store', { rebuiltCount: rebuilt.size });
        await this.eventStore.record(DomainEventName.PROJECT_TOOL_RESERVATION_REBUILT, {
          rebuiltCount: rebuilt.size
        }).catch(() => {});
      }
    } catch (error) {
      this.logger.warn(Component.SUPERVISOR, 'Unable to rebuild project-tool backpressure from event store; backpressure is in-memory only this session', { error: String(error) });
    }
    return rebuilt;
  }

  /**
   * Restore the capacity-pause state from SCHEDULING_PAUSED events.
   * Returns { pauseUntilMs, reason } if an active pause was found, undefined otherwise.
   */
  async restoreCapacityPauseFromStore(clockNow: () => number): Promise<{ pauseUntilMs: number; reason: string } | undefined> {
    const latestPausedEvent = await this.eventStore.latestEventByType(DomainEventName.SCHEDULING_PAUSED).catch((error: unknown) => {
      this.logger.warn(Component.SUPERVISOR, 'Unable to restore capacity pause from event store', { error: String(error) });
      return undefined;
    });
    const pauseUntilMs = Date.parse(String(latestPausedEvent?.data?.pauseUntil || ''));
    if (!Number.isFinite(pauseUntilMs) || pauseUntilMs <= clockNow()) return undefined;

    const reason = String(latestPausedEvent?.data?.reason || 'Scheduling paused');
    this.logger.warn(Component.SUPERVISOR, 'Restored scheduling pause from event store', {
      pauseUntil: new Date(pauseUntilMs).toISOString(),
      reason
    });
    return { pauseUntilMs, reason };
  }
}
