/**
 * RetentionService — orchestrates retention cleanup via injected adapters.
 *
 * Coordinates RetentionScanner, EventLogCompactor, RetentionReporter, and
 * RetentionPlanner. Accepts injected ports for EventStore (event recording)
 * and the live-bead resolver.
 *
 * Constructed directly by RetentionScheduler (pi-experiment-amq0.17 removed
 * the RetentionCleanup pass-through layer — no-backcompat).
 *
 * pi-experiment-amq0.17: extracted from RetentionCleanup; pass-through deleted.
 */

import { Logger, type LoggerPort } from '../Logger.js'
import { Component, OperationalArtifactPath } from '../../constants/infra.js';
import { resolveProjectFrom } from '../Paths.js';
import {
  scanArea,
  scanOtelMaxBytesArea,
  scanToolOutputArea,
  type ToolOutputBudget
} from './RetentionScanner.js';
import {
  runEventStoreCompaction,
  invalidateBeadIndexAfterCompaction,
  type CompactionRunSummary,
  type CompactionReplayVerifier,
} from './EventLogCompactor.js';
import { reduceToBudgetLedger } from '../BudgetLedger.js';
import { reconstructReplayEvidence } from './ReplayEvidenceReconstruction.js';
import {
  reportRetentionResult,
  logCompactionResult,
  type RetentionEventRecorder
} from './RetentionReporter.js';
import {
  STANDARD_RETENTION_AREAS,
  TOOL_OUTPUT_AREA_PATH,
  type ResolvedRetentionConfig
} from './RetentionPlanner.js';
import type { RetentionAreaSummary, RetentionCleanupResult } from './RetentionTypes.js';
import type { Clock } from '../Clock.js';
import type { BeadId } from '../../types/ids.js';

/** Port for projecting the current bead state/action (gate-before-reclaim carve-out). */
export interface BeadStateProjectionPort {
  projectBeadStateChart(beadId: BeadId): Promise<{
    currentState?: string;
    activeActionId?: string;
  }>;
}

/** Combined event port for RetentionService. */
export interface RetentionServiceEventPort extends RetentionEventRecorder {
  projectBeadStateChart(beadId: BeadId): Promise<{
    currentState?: string;
    activeActionId?: string;
  }>;
}

/**
 * Injected log adapter so the scanner/compactor receive a plain function
 * rather than a direct Logger reference.
 */
function makeLogAdapter(logger: LoggerPort) {
  return (level: 'debug' | 'warn' | 'info', msg: string, meta?: Record<string, unknown>) => {
    if (level === 'debug') logger.debug(Component.RETENTION, msg, meta);
    else if (level === 'warn') logger.warn(Component.RETENTION, msg, meta);
    else logger.info(Component.RETENTION, msg, meta);
  };
}

/**
 * RetentionService — the central coordinator for a single retention run.
 *
 * Constructed per-run from config; stateless across runs (all state is local
 * to `run()`).
 */
export class RetentionService {
  private readonly logger: LoggerPort;

  constructor(
    private readonly projectRoot: string,
    private readonly clock: Clock,
    private readonly eventPort: RetentionServiceEventPort,
    private readonly config: ResolvedRetentionConfig,
    private readonly liveBeadIds: (() => Set<string> | Promise<Set<string>>) | null,
    logger?: LoggerPort
  ) {
    this.logger = logger ?? Logger;
  }

  /**
   * Run retention cleanup across all configured harness areas.
   * Returns an aggregate result with per-area summaries.
   */
  public async run(): Promise<RetentionCleanupResult> {
    const nowMs = this.clock.now();
    const log = makeLogAdapter(this.logger);
    const areas: RetentionAreaSummary[] = [];

    // Resolve live bead IDs once for the whole run.  Errors are caught here so
    // individual area scanners can receive null (fail-safe skip for tool-output).
    let resolvedLiveBeadIds: Set<string> | null = null;
    if (this.liveBeadIds !== null) {
      try {
        resolvedLiveBeadIds = await this.liveBeadIds();
      } catch (error) {
        this.logger.warn(Component.RETENTION, 'Failed to resolve live bead IDs for retention cleanup; tool-output area will be skipped', {
          error: String(error)
        });
        // resolvedLiveBeadIds stays null — scanToolOutputArea will skip
      }
    }

    for (const area of STANDARD_RETENTION_AREAS) {
      const areaRoot = resolveProjectFrom(this.projectRoot, area.relativePath);
      const summary = scanArea(areaRoot, area.name, nowMs, this.config.maxAgeMs, log);
      // Bound OTEL traces by size as well as age: a recent-but-huge traces-*.jsonl
      // is rotated even though the age scan above would keep it.
      if (area.otelMaxBytesPass) {
        scanOtelMaxBytesArea(areaRoot, this.config.otelMaxBytes, summary, log);
      }
      areas.push(summary);
    }

    // Resolve the CURRENT (latest) state/action for each live bead so the
    // tool-output scan can exempt the in-flight transition subtree from reclaim
    // (gate-before-reclaim carve-out). Failures per bead leave the entry absent,
    // which makes scanToolOutputArea preserve that whole live bead dir (safe).
    const currentTransitions = await this.resolveCurrentTransitions(resolvedLiveBeadIds);

    // 0yt5.27: the single PROJECT-scoped tool-output archive (.pi/tool-output) is
    // scanned per-bead with live-bead awareness — its first path segment is the
    // beadId. For a live bead, only AGED PRIOR-transition subtrees are reclaimed;
    // the CURRENT state/action subtree is exempt. If liveBeadIds resolution failed
    // (resolvedLiveBeadIds === null) the whole area is skipped.
    //
    // cp8u: batch ceilings bound the number of files/dirs removed per run to
    // prevent million-file cleanup spikes from legacy scratch accumulation.
    const toolOutputBudget: ToolOutputBudget = {
      filesRemaining: this.config.maxToolCallFilesPerRun,
      dirsRemaining: this.config.maxToolCallDirsPerRun,
      ceilingHit: false
    };
    const toolOutputRoot = resolveProjectFrom(this.projectRoot, TOOL_OUTPUT_AREA_PATH);
    areas.push(scanToolOutputArea(toolOutputRoot, nowMs, this.config.maxAgeMs, resolvedLiveBeadIds, currentTransitions, toolOutputBudget, log));

    const totalFilesRemoved = areas.reduce((acc, a) => acc + a.filesRemoved, 0);
    const totalDirsRemoved = areas.reduce((acc, a) => acc + a.dirsRemoved, 0);
    const totalBytesReclaimed = areas.reduce((acc, a) => acc + a.bytesReclaimed, 0);
    const totalErrors = areas.reduce((acc, a) => acc + a.errors, 0);

    // ── Event-JSONL compaction ──────────────────────────────────────────────
    let compactionSummary: CompactionRunSummary = {
      filesProcessed: 0,
      eventsKept: 0,
      eventsDropped: 0,
      bytesReclaimed: 0,
      errors: 0,
      compactedFileBasenames: new Set<string>(),
      handleBearingEventsRetained: 0,
      replayQuarantineCount: 0,
      droppedAccountingEvents: [],
    };

    if (this.config.compactionEnabled) {
      const eventsDir = resolveProjectFrom(this.projectRoot, OperationalArtifactPath.PI_EVENTS_DIR);

      // zog2.21: wire reconstructReplayEvidence as the production replay verifier.
      // Each handle-bearing event retained by compaction is verified against its
      // canonical ToolEvidenceHandle. QUARANTINE results are counted in
      // compactionSummary.replayQuarantineCount and warned; the event is NOT dropped
      // (compaction never discards handle-bearing events — the verifier is diagnostic).
      // Boundary enforcement is disabled for the compaction context because the
      // compactor has no per-event beadId/stateId/actionId context available; full
      // integrity (sha256/bytes/artifact-presence) is checked when the artifact path
      // and attestation are present in the handle.
      const replayVerifier: CompactionReplayVerifier = (event, tool) =>
        reconstructReplayEvidence(event, tool, {
          beadId: typeof (event.data as Record<string, unknown>)?.['beadId'] === 'string'
            ? (event.data as Record<string, unknown>)['beadId'] as string
            : 'unknown',
          stateId: typeof (event.data as Record<string, unknown>)?.['stateId'] === 'string'
            ? (event.data as Record<string, unknown>)['stateId'] as string
            : 'unknown',
          actionId: typeof (event.data as Record<string, unknown>)?.['actionId'] === 'string'
            ? (event.data as Record<string, unknown>)['actionId'] as string
            : 'unknown',
          enforceExecutionBoundary: false,
        });

      compactionSummary = await runEventStoreCompaction(
        eventsDir,
        nowMs,
        this.config.compactionWindowMs,
        resolvedLiveBeadIds,
        (msg, meta) => this.logger.warn(Component.RETENTION, msg, meta),
        replayVerifier,
      );

      // MUST-FIX 2: After compaction rewrites primary JSONL files, the by-bead
      // index markers store stale byte offsets. Invalidate every affected bead index.
      await invalidateBeadIndexAfterCompaction(
        eventsDir,
        compactionSummary.compactedFileBasenames,
        (msg, meta) => this.logger.warn(Component.RETENTION, msg, meta)
      );

      // ── Budget ledger rollup emit ─────────────────────────────────────────
      // Reduce the accounting events that were just compacted away into
      // BUDGET_LEDGER_ROLLUP records and persist them. This is the live emit
      // path: totals become durable before the verbose events are gone.
      //
      // Idempotency: on re-run the accounting events are already absent (dropped
      // in the previous pass). BUDGET_LEDGER_ROLLUP is REPLAY_CRITICAL so it is
      // never dropped. No double-counting is possible across runs.
      if (compactionSummary.droppedAccountingEvents.length > 0) {
        const rollups = reduceToBudgetLedger(compactionSummary.droppedAccountingEvents);
        for (const rollup of rollups.values()) {
          await this.eventPort.record('BUDGET_LEDGER_ROLLUP', rollup as unknown as Record<string, unknown>).catch((error: unknown) => {
            this.logger.warn(Component.RETENTION, 'Failed to record BUDGET_LEDGER_ROLLUP event', { error: String(error) });
          });
        }
      }

      logCompactionResult(compactionSummary, this.logger);
    }

    const result: RetentionCleanupResult = {
      areas,
      totalFilesRemoved,
      totalDirsRemoved,
      totalBytesReclaimed,
      totalErrors,
      eventsCompacted: compactionSummary.eventsDropped,
      backpressureActive: toolOutputBudget.ceilingHit
    };

    await reportRetentionResult(
      result,
      compactionSummary,
      this.config.diskHealthWarnBytes,
      this.config.maxToolCallFilesPerRun,
      this.config.maxToolCallDirsPerRun,
      this.eventPort,
      this.logger
    );

    return result;
  }

  /**
   * Project the CURRENT (latest) state/action for each live bead from the event
   * store. This is the load-bearing input to the gate-before-reclaim carve-out:
   * the returned state/action identifies the in-flight transition subtree that
   * tool-output reclaim must EXEMPT (its coordinator gate may not have run yet).
   *
   * Per-bead projection errors are isolated — a missing entry causes
   * scanToolOutputArea to preserve that live bead's entire dir (fail-safe).
   * Returns an empty map when there are no live beads or the live set is null.
   */
  private async resolveCurrentTransitions(
    liveBeadIds: Set<string> | null
  ): Promise<Map<string, { currentState?: string; currentActionId?: string }>> {
    const map = new Map<string, { currentState?: string; currentActionId?: string }>();
    if (!liveBeadIds || liveBeadIds.size === 0) return map;

    for (const beadId of liveBeadIds) {
      try {
        const projection = await this.eventPort.projectBeadStateChart(beadId as BeadId);
        map.set(beadId, {
          currentState: projection.currentState,
          currentActionId: projection.activeActionId
        });
      } catch (error) {
        this.logger.debug(Component.RETENTION, 'Failed to project current transition for live bead; its tool-output dir will be fully preserved', {
          beadId,
          error: String(error)
        });
        // Leave the entry absent — scanToolOutputArea preserves the whole dir.
      }
    }

    return map;
  }
}
