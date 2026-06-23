/**
 * EventLogCompactor — event-JSONL compaction without Logger/EventStore/process dependencies.
 *
 * Uses only fs and readline (no Logger singleton, no EventStore, no process globals).
 * Errors are surfaced via return values and an optional log callback.
 *
 * pi-experiment-amq0.17: extracted from RetentionCleanup.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { DomainEventName, REPLAY_CRITICAL_EVENT_TYPES } from '../../constants/domain.js';
import { TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION } from '../ToolEvidenceHandle.js';
import type { AccountingEventInput } from '../BudgetLedger.js';
import { EventStoreDefaults } from '../../constants/infra.js';
import { BeadEventIndex } from '../BeadEventIndex.js';
import { JsonlEventLog } from '../JsonlEventLog.js';
import type { ReplayEvidenceResult } from './ReplayEvidenceReconstruction.js';
import type { DomainEvent } from '../EventStoreTypes.js';

/**
 * Summary of a single JSONL compaction run.
 * Renamed from the RetentionCleanup-internal CompactionSummary to avoid
 * clashing with the CompactionSummary export in CompactionSummary.ts.
 */
export interface CompactionRunSummary {
  filesProcessed: number;
  eventsKept: number;
  eventsDropped: number;
  bytesReclaimed: number;
  errors: number;
  /** Basenames of primary JSONL files that were successfully rewritten (compacted). */
  compactedFileBasenames: Set<string>;
  /**
   * zog2.21: count of replay-critical handle-bearing tool-result events that were
   * unconditionally retained during this compaction run. Counts only — no path list.
   */
  handleBearingEventsRetained: number;
  /**
   * zog2.21: count of retained handle-bearing events whose replay reconstruction
   * returned QUARANTINE when a replayVerifier was provided. Non-zero means the
   * event was kept (compaction cannot drop it) but the artifact is known-broken
   * (missing, tampered, or hash-mismatched). Zero when no replayVerifier is wired.
   */
  replayQuarantineCount: number;
  /**
   * All accounting events (MODEL_TURN_USAGE_RECORDED, TOOL_PAYLOAD_ACCOUNTED) that
   * were dropped during this compaction run. The caller (RetentionService) reduces
   * these into BUDGET_LEDGER_ROLLUP events before the verbose records are gone.
   */
  droppedAccountingEvents: AccountingEventInput[];
}

/**
 * zog2.21: Optional post-retention replay verifier callback.
 *
 * When provided, called once per handle-bearing event retained by compaction.
 * The verifier reconstructs required-tool satisfaction from the event's canonical
 * ToolEvidenceHandle (see ReplayEvidenceReconstruction.reconstructReplayEvidence).
 * QUARANTINE results are counted in CompactionRunSummary.replayQuarantineCount
 * and logged as warnings — they do NOT prevent event retention (compaction NEVER
 * discards handle-bearing events; the verifier is diagnostic only).
 *
 * The `tool` argument is the tool name extracted from data.tool (or empty string
 * when not present). The `event` argument is the full DomainEvent as parsed from
 * the JSONL line.
 */
export type CompactionReplayVerifier = (
  event: DomainEvent,
  tool: string,
) => ReplayEvidenceResult;

/** Minimal log callback — callers inject Logger.warn / Logger.debug etc. */
export type LogFn = (msg: string, meta?: Record<string, unknown>) => void;

/** No-op log function used when no logger is injected. */
const noop: LogFn = () => {};

/**
 * zog2.21: Return true iff the event data carries a structurally valid canonical
 * ToolEvidenceHandle at data.evidenceHandle.
 *
 * LIGHTWEIGHT structural check only — no disk I/O (no sha256/bytes/artifact reads).
 * Checks required fields + schemaVersion === TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION.
 * Full integrity validation is the verifier gate's responsibility.
 *
 * This is the compaction survival authority (replaces the outputFile-presence
 * check from SAFETY 1.5). Events with outputFile but no valid canonical handle
 * are treated as pure telemetry (compactable).
 */
function eventCarriesCanonicalEvidenceHandle(data: Record<string, unknown> | undefined): boolean {
  if (!data) return false;
  const h = data['evidenceHandle'];
  if (typeof h !== 'object' || h === null || Array.isArray(h)) return false;
  const handle = h as Record<string, unknown>;
  // Required fields: schemaVersion, toolName, invocationId, runStatus,
  // toolOutputRoot, summaryMode, admittedHarnessFingerprint, admittedExecutionBoundary.
  if (typeof handle['schemaVersion'] !== 'string' || handle['schemaVersion'].length === 0) return false;
  if (handle['schemaVersion'] !== TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION) return false;
  if (typeof handle['toolName'] !== 'string' || handle['toolName'].length === 0) return false;
  if (typeof handle['invocationId'] !== 'string' || handle['invocationId'].length === 0) return false;
  const validRunStatuses = ['PASSED', 'REJECTED', 'UNAVAILABLE'];
  if (!validRunStatuses.includes(handle['runStatus'] as string)) return false;
  if (typeof handle['toolOutputRoot'] !== 'string' || handle['toolOutputRoot'].length === 0) return false;
  const validSummaryModes = ['summary', 'none'];
  if (!validSummaryModes.includes(handle['summaryMode'] as string)) return false;
  if (typeof handle['admittedHarnessFingerprint'] !== 'string' || handle['admittedHarnessFingerprint'].length === 0) return false;
  if (typeof handle['admittedExecutionBoundary'] !== 'string' || handle['admittedExecutionBoundary'].length === 0) return false;
  return true;
}

/**
 * Compact a single JSONL event file in-place.
 *
 * Reads the file line-by-line, drops events that are:
 *   1. NOT in REPLAY_CRITICAL_EVENT_TYPES, AND
 *   2. Older than `compactionWindowMs` milliseconds ago.
 *
 * Replay-critical events are NEVER dropped regardless of age.
 * Live-bead events are NEVER dropped (the beadId appears in `liveBeadIds`).
 *
 * SAFETY:
 * - Writes to a `.tmp` sibling first, then renames atomically (best-effort).
 * - If the source file is a symlink, uses lstatSync to detect and skips it
 *   entirely (never follow or rewrite symlink targets).
 * - If any error occurs, the original file is preserved (no partial writes).
 * - The by-bead index files (by-bead/*.jsonl) are NOT touched — they are
 *   append-only indexes managed by EventStore/BeadEventIndex.
 *
 * Returns counts for the caller to aggregate.
 */
export async function compactJsonlFile(
  filePath: string,
  nowMs: number,
  compactionWindowMs: number,
  liveBeadIds: Set<string>,
  warn: LogFn = noop,
  replayVerifier?: CompactionReplayVerifier,
): Promise<{ eventsKept: number; eventsDropped: number; bytesReclaimed: number; handleBearingEventsRetained: number; replayQuarantineCount: number; droppedAccountingEvents: AccountingEventInput[]; error?: string }> {
  // Symlink safety: never rewrite through a symlink.
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return { eventsKept: 0, eventsDropped: 0, bytesReclaimed: 0, handleBearingEventsRetained: 0, replayQuarantineCount: 0, droppedAccountingEvents: [], error: 'stat failed' };
  }
  if (stat.isSymbolicLink()) {
    return { eventsKept: 0, eventsDropped: 0, bytesReclaimed: 0, handleBearingEventsRetained: 0, replayQuarantineCount: 0, droppedAccountingEvents: [] };
  }
  if (!stat.isFile()) {
    return { eventsKept: 0, eventsDropped: 0, bytesReclaimed: 0, handleBearingEventsRetained: 0, replayQuarantineCount: 0, droppedAccountingEvents: [] };
  }

  const originalBytes = stat.size;
  const tmpPath = `${filePath}.compact.tmp`;

  let eventsKept = 0;
  let eventsDropped = 0;
  let handleBearingEventsRetained = 0;
  let replayQuarantineCount = 0;
  const droppedAccountingEvents: AccountingEventInput[] = [];

  try {
    const writeStream = fs.createWriteStream(tmpPath, { encoding: 'utf8' });
    const rl = readline.createInterface({
      input: fs.createReadStream(filePath, { encoding: 'utf8' }),
      crlfDelay: Infinity
    });

    await new Promise<void>((resolve, reject) => {
      writeStream.on('error', reject);

      rl.on('line', (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return; // skip blank lines

        let event: { type?: string; timestamp?: string; data?: Record<string, unknown> };
        try {
          event = JSON.parse(trimmed);
        } catch {
          // Malformed line: keep it (do not silently drop data we cannot parse).
          writeStream.write(`${trimmed}\n`);
          eventsKept++;
          return;
        }

        const eventType = event.type;
        const beadId = typeof event.data?.beadId === 'string' ? event.data.beadId : undefined;

        // SAFETY 1: never drop replay-critical events.
        if (eventType && REPLAY_CRITICAL_EVENT_TYPES.has(eventType)) {
          writeStream.write(`${trimmed}\n`);
          eventsKept++;
          return;
        }

        // SAFETY 1.5 (zog2.21): never drop handle-bearing tool-result events.
        //
        // Compaction protection is based on the CANONICAL evidenceHandle, not on
        // outputFile path-layout. An event is "handle-bearing" iff it carries a
        // structurally valid ToolEvidenceHandle at data.evidenceHandle (the shape
        // established by zog2.4 / yhec). Both flat PROJECT_TOOL_* and nested
        // TOOL_INVOCATION_* event shapes can carry evidenceHandle at the top level
        // of data — the check is identical for both.
        //
        // Events with outputFile but NO valid canonical handle are treated as pure
        // telemetry (compactable). outputFile path-layout is no longer the survival
        // authority (zog2.21).
        //
        // The structural check is LIGHTWEIGHT (no disk I/O): required fields +
        // schemaVersion match only. Full integrity (sha256/bytes) is NOT run here
        // — that is the verifier gate's job. The goal is to avoid compacting an event
        // the gate would otherwise need for replay reconstruction.
        if (
          (eventType === DomainEventName.TOOL_INVOCATION_SUCCEEDED ||
           eventType === DomainEventName.TOOL_INVOCATION_FAILED ||
           eventType === DomainEventName.PROJECT_TOOL_SUCCEEDED ||
           eventType === DomainEventName.PROJECT_TOOL_FAILED) &&
          eventCarriesCanonicalEvidenceHandle(event.data)
        ) {
          writeStream.write(`${trimmed}\n`);
          eventsKept++;
          handleBearingEventsRetained++;

          // zog2.21 production replay verification: if a verifier was wired in,
          // call it to reconstruct required-tool satisfaction from the canonical
          // ToolEvidenceHandle. QUARANTINE results are counted and warned — the
          // event is NOT dropped (compaction never discards handle-bearing events;
          // the verifier is diagnostic only, not a retention gate).
          if (replayVerifier !== undefined) {
            const tool = typeof event.data?.['tool'] === 'string' ? event.data['tool'] : '';
            const domainEvent = event as unknown as DomainEvent;
            try {
              const verifyResult = replayVerifier(domainEvent, tool);
              if (verifyResult.kind === 'QUARANTINE') {
                replayQuarantineCount++;
                warn(
                  `[zog2.21 replay-verify] retained handle-bearing event for tool "${tool}" ` +
                  `reconstructed QUARANTINE — artifact may be missing or tampered: ` +
                  verifyResult.errors.join('; ')
                );
              }
            } catch {
              // Verifier errors are non-fatal — they must not abort compaction.
            }
          }

          return;
        }

        // SAFETY 2: never drop events for live beads.
        if (beadId && liveBeadIds.has(beadId)) {
          writeStream.write(`${trimmed}\n`);
          eventsKept++;
          return;
        }

        // Age check: only drop if old enough.
        const ts = event.timestamp;
        if (ts) {
          const eventMs = Date.parse(ts);
          if (!isNaN(eventMs) && nowMs - eventMs >= compactionWindowMs) {
            // Old non-critical event — compact away.
            // Collect accounting events so the caller can fold them into a
            // BUDGET_LEDGER_ROLLUP before the verbose records are gone.
            if (
              eventType === DomainEventName.MODEL_TURN_USAGE_RECORDED ||
              eventType === DomainEventName.TOOL_PAYLOAD_ACCOUNTED
            ) {
              // The outer DomainEvent carries sessionId at the top level;
              // AccountingEventInput mirrors that shape.
              const rawEvent = event as { type: string; sessionId?: string; data?: Record<string, unknown> };
              droppedAccountingEvents.push({
                type: eventType,
                sessionId: rawEvent.sessionId ?? '',
                data: (rawEvent.data ?? {}) as Record<string, unknown>
              });
            }
            eventsDropped++;
            return;
          }
        }

        // Recent or unparseable timestamp — keep.
        writeStream.write(`${trimmed}\n`);
        eventsKept++;
      });

      rl.on('close', () => {
        writeStream.end(() => resolve());
      });

      rl.on('error', reject);
    });

    // Atomic rename: replace original with compacted version.
    fs.renameSync(tmpPath, filePath);

    let newStat: fs.Stats;
    try {
      newStat = fs.lstatSync(filePath);
    } catch {
      newStat = { size: 0 } as fs.Stats;
    }
    const bytesReclaimed = Math.max(0, originalBytes - newStat.size);

    return { eventsKept, eventsDropped, bytesReclaimed, handleBearingEventsRetained, replayQuarantineCount, droppedAccountingEvents };
  } catch (error) {
    // Cleanup temp file if it exists.
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    return { eventsKept: 0, eventsDropped: 0, bytesReclaimed: 0, handleBearingEventsRetained: 0, replayQuarantineCount: 0, droppedAccountingEvents: [], error: String(error) };
  }
}

/**
 * Run event-JSONL compaction across all JSONL files in the events directory.
 *
 * ONLY compacts the primary JSONL files (*.jsonl in the events root).
 * The by-bead index directory (by-bead/) is NOT touched — index files are
 * append-only and managed by BeadEventIndex; compacting them would break
 * the index and corrupt single-bead projection reads.
 *
 * Live bead IDs passed in `liveBeadIds` are fully protected: events belonging
 * to any live bead are kept regardless of age or event type.
 *
 * Fail-safe: if `liveBeadIds` is null (resolution failed), compaction is
 * skipped entirely.
 */
export async function runEventStoreCompaction(
  eventsDir: string,
  nowMs: number,
  compactionWindowMs: number,
  liveBeadIds: Set<string> | null,
  warn: LogFn = noop,
  replayVerifier?: CompactionReplayVerifier,
): Promise<CompactionRunSummary> {
  const summary: CompactionRunSummary = {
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

  // Fail-safe: skip if live-bead resolution failed.
  if (liveBeadIds === null) {
    warn('Skipping event-JSONL compaction: live bead IDs unavailable');
    return summary;
  }

  if (!fs.existsSync(eventsDir)) return summary;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(eventsDir, { withFileTypes: true });
  } catch (error) {
    summary.errors++;
    warn('Failed to read events directory for compaction', { error: String(error) });
    return summary;
  }

  // The BEAD_INDEX_DIR sub-directory must never be touched.
  const indexDirName = EventStoreDefaults.BEAD_INDEX_DIR;

  for (const entry of entries) {
    // Skip sub-directories (including the by-bead index dir).
    if (entry.isDirectory()) continue;
    // Skip non-JSONL files.
    if (!entry.name.endsWith('.jsonl')) continue;
    // Extra guard: never descend into the index dir even if it somehow appears as a file.
    if (entry.name === indexDirName) continue;

    const filePath = path.join(eventsDir, entry.name);
    summary.filesProcessed++;

    const result = await compactJsonlFile(filePath, nowMs, compactionWindowMs, liveBeadIds, warn, replayVerifier);
    if (result.error) {
      summary.errors++;
      warn('Event-JSONL compaction failed for file', {
        file: entry.name,
        error: result.error
      });
    } else {
      summary.eventsKept += result.eventsKept;
      summary.eventsDropped += result.eventsDropped;
      summary.bytesReclaimed += result.bytesReclaimed;
      summary.handleBearingEventsRetained += result.handleBearingEventsRetained;
      summary.replayQuarantineCount += result.replayQuarantineCount;
      // Accumulate dropped accounting events so RetentionService can fold them
      // into BUDGET_LEDGER_ROLLUP entries before the verbose records are gone.
      for (const ae of result.droppedAccountingEvents) {
        summary.droppedAccountingEvents.push(ae);
      }
      // Track which primary files were successfully rewritten so the caller can
      // invalidate any stale by-bead index markers that reference them.
      if (result.eventsDropped > 0) {
        summary.compactedFileBasenames.add(entry.name);
      }
    }
  }

  return summary;
}

/**
 * Invalidate by-bead index markers for compacted primary files.
 *
 * After compaction rewrites primary JSONL files, the by-bead index markers
 * store stale byte offsets (the primary shrank, so the stored offset may point
 * past EOF or into wrong bytes). Invalidate every affected bead index so the
 * next eventsForBead call rebuilds from offset 0 of the compacted file.
 */
export async function invalidateBeadIndexAfterCompaction(
  eventsDir: string,
  compactedFileBasenames: Set<string>,
  warn: LogFn = noop
): Promise<void> {
  if (compactedFileBasenames.size === 0) return;
  try {
    const beadIndex = new BeadEventIndex(new JsonlEventLog());
    await beadIndex.invalidateForSources(
      { dir: eventsDir },
      compactedFileBasenames
    );
  } catch (error) {
    warn('Failed to invalidate by-bead index after compaction', { error: String(error) });
  }
}
