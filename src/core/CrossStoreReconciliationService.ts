/**
 * CrossStoreReconciliationService — coordinator-startup cross-store reconciliation sweep.
 *
 * pi-experiment-dsm2.14: The state-transition path (extension.ts) writes
 * STATE_TRANSITION_APPLIED to the JSONL log, then drives bd_update_status (Dolt),
 * then REMOVE_WORKTREE — three independent stores with no saga/compensation.
 * A crash between steps leaves bd/event-log divergence or an orphaned worktree.
 *
 * This service runs on Supervisor.start() after the existing rehydrations, replays
 * the authoritative log, and:
 *
 *   (a) ORPHANED WORKTREE: for each bead with a terminal STATE_TRANSITION_APPLIED
 *       that has NO matching WORKTREE_REMOVED/WORKTREE_AUTO_REMOVED event but whose
 *       worktree dir still exists on disk → re-drives removeWorktree(beadId) and
 *       records WORKTREE_ORPHAN_RECONCILED.
 *
 *   (b) BD DIVERGENCE: for each bead whose authoritative projected status is terminal
 *       or blocked → re-drives updateBeadStatus idempotently and records
 *       BEAD_STATUS_RECONCILED when a repair was applied.
 *
 * Idempotency: presence of a *_RECONCILED event for a given beadId suppresses
 * re-reconciliation on subsequent restarts so the sweep is safe to re-run every
 * coordinator boot.
 */

import { Logger, type LoggerPort } from './Logger.js';
import { DomainEventName, TERMINAL_BEAD_STATUSES } from '../constants/domain.js';
import { Component } from '../constants/infra.js';
import type { DomainEvent, ProjectionCapableStore } from './EventStoreTypes.js';

/** Narrow ports consumed by CrossStoreReconciliationService. */
export interface CrossStoreReconciliationPorts {
  /** Returns true when the worktree directory for beadId exists on disk. */
  worktreeExists(beadId: string): boolean;
  /** Removes the worktree for beadId (may be a no-op if already removed). */
  removeWorktree(beadId: string): Promise<void>;
  /** Updates the bd status for beadId (idempotent — safe to call multiple times). */
  updateBeadStatus(beadId: string, status: string, notes: string): Promise<void>;
}

export class CrossStoreReconciliationService {
  private readonly logger: LoggerPort;

  constructor(
    private readonly eventStore: ProjectionCapableStore,
    private readonly ports: CrossStoreReconciliationPorts,
    private readonly projectRoot: string,
    logger?: LoggerPort
  ) {
    this.logger = logger ?? Logger;
  }

  /**
   * Run the cross-store reconciliation sweep. Accepts a pre-fetched event list
   * so the Supervisor can reuse its single startup readAll() pass.
   */
  async reconcileOnStartup(events?: DomainEvent[]): Promise<void> {
    try {
      const allEvents = events ?? await this.eventStore.readAll();
      await this.reconcileOrphanedWorktrees(allEvents);
      await this.reconcileBeadStatusDivergence(allEvents);
    } catch (error) {
      this.logger.warn(Component.SUPERVISOR, 'Cross-store reconciliation sweep failed; stores may be divergent', { error: String(error) });
    }
  }

  // ---------------------------------------------------------------------------
  // (a) Orphaned-worktree reconciliation
  // ---------------------------------------------------------------------------

  private async reconcileOrphanedWorktrees(allEvents: DomainEvent[]): Promise<void> {
    // Collect per-bead state: last STATE_TRANSITION_APPLIED that was terminal+advance,
    // whether a WORKTREE_REMOVED/WORKTREE_AUTO_REMOVED event exists, and whether
    // a WORKTREE_ORPHAN_RECONCILED event already exists (idempotency guard).
    const terminalTransition = new Map<string, { fromState: string; nextState: string }>();
    const worktreeRemoved = new Set<string>();
    const alreadyReconciled = new Set<string>();

    for (const event of allEvents) {
      const data = event.data || {};
      const beadId = String(data.beadId || '');
      if (!beadId) continue;

      if (event.type === DomainEventName.STATE_TRANSITION_APPLIED) {
        const fromState = String(data.fromState || '');
        const nextState = String(data.nextState || '');
        if (!fromState || !nextState) continue;
        // A terminal STATE_TRANSITION_APPLIED means nextState is a terminal/coarse-sink.
        // We track it so we can check if WORKTREE_REMOVED follows.
        if (TERMINAL_BEAD_STATUSES.has(nextState)) {
          terminalTransition.set(beadId, { fromState, nextState });
        }
        continue;
      }

      if (
        event.type === DomainEventName.WORKTREE_REMOVED ||
        event.type === DomainEventName.WORKTREE_AUTO_REMOVED
      ) {
        worktreeRemoved.add(beadId);
        continue;
      }

      if (event.type === DomainEventName.WORKTREE_ORPHAN_RECONCILED) {
        alreadyReconciled.add(beadId);
      }
    }

    let reconciled = 0;
    for (const [beadId, transition] of terminalTransition) {
      if (worktreeRemoved.has(beadId)) continue;        // already removed — no-op
      if (alreadyReconciled.has(beadId)) continue;     // idempotency: already reconciled

      const worktreePath = `${this.projectRoot}/worktrees/${beadId}`;
      if (!this.ports.worktreeExists(beadId)) continue; // worktree dir absent — no orphan

      this.logger.warn(Component.SUPERVISOR, 'Orphaned worktree detected; reclaiming on startup', {
        beadId,
        worktreePath,
        fromState: transition.fromState,
        nextState: transition.nextState
      });

      try {
        await this.ports.removeWorktree(beadId);
      } catch (error) {
        this.logger.warn(Component.SUPERVISOR, 'Failed to remove orphaned worktree during reconciliation', {
          beadId,
          worktreePath,
          error: String(error)
        });
        continue; // don't record the reconciliation event if removal failed
      }

      await this.eventStore.record(DomainEventName.WORKTREE_ORPHAN_RECONCILED, {
        beadId,
        worktreePath,
        fromState: transition.fromState,
        toState: transition.nextState
      }).catch(() => {});
      reconciled++;
    }

    if (reconciled > 0) {
      this.logger.info(Component.SUPERVISOR, 'Orphaned-worktree reconciliation complete', { reconciled });
    }
  }

  // ---------------------------------------------------------------------------
  // (b) BD status divergence reconciliation
  // ---------------------------------------------------------------------------

  private async reconcileBeadStatusDivergence(allEvents: DomainEvent[]): Promise<void> {
    // For each bead, track the last projected terminal/blocked status from the
    // authoritative event log, and whether a BEAD_STATUS_RECONCILED event already
    // exists (idempotency guard).
    const terminalStatus = new Map<string, string>();
    const alreadyReconciled = new Set<string>();

    for (const event of allEvents) {
      const data = event.data || {};
      const beadId = String(data.beadId || '');
      if (!beadId) continue;

      if (event.type === DomainEventName.STATE_TRANSITION_APPLIED) {
        const nextState = String(data.nextState || '');
        if (nextState && TERMINAL_BEAD_STATUSES.has(nextState)) {
          terminalStatus.set(beadId, nextState);
        }
        continue;
      }

      if (event.type === DomainEventName.BEAD_STATUS_UPDATED) {
        const status = String(data.status || '');
        if (status && TERMINAL_BEAD_STATUSES.has(status)) {
          terminalStatus.set(beadId, status);
        }
        continue;
      }

      if (event.type === DomainEventName.BEAD_STATUS_RECONCILED) {
        alreadyReconciled.add(beadId);
      }
    }

    let reconciled = 0;
    for (const [beadId, status] of terminalStatus) {
      if (alreadyReconciled.has(beadId)) continue; // idempotency

      const notes = `Coordinator-startup cross-store reconciliation: event-log authoritative status is '${status}'; re-driving bd update idempotently.`;

      try {
        await this.ports.updateBeadStatus(beadId, status, notes);
      } catch (error) {
        this.logger.warn(Component.SUPERVISOR, 'Failed to re-drive bd status during reconciliation', {
          beadId,
          status,
          error: String(error)
        });
        continue;
      }

      await this.eventStore.record(DomainEventName.BEAD_STATUS_RECONCILED, {
        beadId,
        status,
        notes
      }).catch(() => {});
      reconciled++;
    }

    if (reconciled > 0) {
      this.logger.info(Component.SUPERVISOR, 'BD status divergence reconciliation complete', { reconciled });
    }
  }
}
