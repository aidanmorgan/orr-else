/**
 * BudgetLedger — durable budget ledger rollups (pi-experiment-6q0y.19).
 *
 * Aggregates accounting totals across the AC1 dimensions:
 *   session, bead, state, action, worker, provider, model, tool, stableDigest
 *
 * Design:
 *   - reduceToBudgetLedger() is a PURE function over an array of raw accounting
 *     events. No I/O, no Date.now(), no Math.random().
 *   - The rollup key (dimension combination) is the canonical grouping key.
 *   - rollupDigest is a deterministic SHA-256 over (key + numeric totals) so
 *     replaying the same events yields the same digest — idempotent.
 *   - BUDGET_LEDGER_ROLLUP events are REPLAY-CRITICAL (listed in
 *     REPLAY_CRITICAL_EVENT_TYPES in src/constants/domain.ts) so they survive
 *     retention compaction after the verbose accounting events are compacted away.
 */

import * as crypto from 'crypto';
import { DomainEventName } from '../constants/domain.js';
import type { ModelTurnAccountingEvent, ToolPayloadAccountingEvent } from './TokenUsage.js';

// ---------------------------------------------------------------------------
// Dimension key
// ---------------------------------------------------------------------------

/**
 * The grouping key for a single rollup entry. All AC1 dimensions are present;
 * optional dimensions (model, provider, tool, stableDigest) are undefined when
 * not applicable (e.g. tool-payload accounting has no provider/model on all paths).
 */
export interface BudgetLedgerKey {
  sessionId: string;
  beadId: string;
  stateId: string;
  actionId: string;
  workerId: string;
  /** Provider name (e.g. "anthropic"). Absent when not available. */
  provider: string | undefined;
  /** Model identifier (e.g. "claude-sonnet-4-6"). Absent for tool-payload-only slices. */
  model: string | undefined;
  /** Tool name. Absent for model-turn-only slices. */
  tool: string | undefined;
  /** Stable prompt digest id (16-char hex). Absent when no digest was recorded. */
  stableDigest: string | undefined;
}

/**
 * Accumulated numeric totals for one rollup entry.
 * All fields default to 0 and are only incremented — never decremented.
 */
export interface BudgetLedgerTotals {
  /** Sum of provider-reported input tokens across all model turns in this slice. */
  inputTokens: number;
  /** Sum of provider-reported output tokens. */
  outputTokens: number;
  /** Sum of provider-reported cache-read tokens. */
  cacheReadTokens: number;
  /** Sum of provider-reported cache-write tokens. */
  cacheWriteTokens: number;
  /** Sum of total tokens (provider value or derived). */
  totalTokens: number;
  /** Sum of model-facing bytes for all tool invocations in this slice. */
  toolPayloadBytes: number;
  /** Sum of estimated tokens for all tool invocations in this slice. */
  toolPayloadTokens: number;
  /** Sum of USD cost across all model turns in this slice. */
  costTotal: number;
}

/**
 * One rollup entry: a dimension key plus accumulated totals plus a stable digest.
 *
 * This is the payload shape written as a BUDGET_LEDGER_ROLLUP domain event.
 */
export interface BudgetLedgerRollupEvent extends BudgetLedgerKey, BudgetLedgerTotals {
  /**
   * Deterministic SHA-256 (hex, 64 chars) over the canonical dimension key +
   * numeric totals. Computed by buildRollupDigest(). Same raw events → same
   * digest on every replay → idempotent deduplication is possible.
   */
  rollupDigest: string;
}

// ---------------------------------------------------------------------------
// Input shape accepted by the reducer
// ---------------------------------------------------------------------------

/**
 * Minimal accounting event shape the reducer accepts.
 * Mirrors the DomainEvent envelope but only requires the fields the reducer reads.
 */
export interface AccountingEventInput {
  type: string;
  /** The DomainEvent.sessionId carried on the outer envelope. */
  sessionId: string;
  data: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Canonical key serialization
// ---------------------------------------------------------------------------

/**
 * Build the canonical string key for a rollup dimension slice.
 *
 * Pure function. Stable: same inputs → same output across Node.js versions
 * (no locale-dependent sorting, no runtime-specific serialization).
 */
export function buildRollupKey(key: BudgetLedgerKey): string {
  return [
    key.sessionId,
    key.beadId,
    key.stateId,
    key.actionId,
    key.workerId,
    key.provider ?? '',
    key.model ?? '',
    key.tool ?? '',
    key.stableDigest ?? ''
  ].join('\x00');
}

/**
 * Build a deterministic SHA-256 digest over a rollup key + totals.
 *
 * Inputs are all stable scalars — no Date.now(), no Math.random().
 * The same (key, totals) pair always produces the same hex string.
 */
export function buildRollupDigest(key: BudgetLedgerKey, totals: BudgetLedgerTotals): string {
  const canonicalKey = buildRollupKey(key);
  const totalsString = [
    totals.inputTokens,
    totals.outputTokens,
    totals.cacheReadTokens,
    totals.cacheWriteTokens,
    totals.totalTokens,
    totals.toolPayloadBytes,
    totals.toolPayloadTokens,
    totals.costTotal
  ].join(',');
  return crypto.createHash('sha256').update(`${canonicalKey}|${totalsString}`).digest('hex');
}

// ---------------------------------------------------------------------------
// Pure reducer
// ---------------------------------------------------------------------------

/**
 * Reduce a flat array of raw accounting events into a map of rollup entries.
 *
 * Consumes:
 *   - MODEL_TURN_USAGE_RECORDED events (one per assistant turn)
 *   - TOOL_PAYLOAD_ACCOUNTED events (one per tool invocation)
 *
 * Ignores all other event types.
 *
 * Returns a Map from canonical rollup key → BudgetLedgerRollupEvent.
 *
 * Guarantees:
 *   1. Pure: no I/O, no side effects, deterministic output.
 *   2. Idempotent: passing the same events twice produces the same totals
 *      (same digest) — callers must deduplicate before calling if they feed
 *      from a live log that may have retried writes.
 *   3. Extensible: unknown event types are skipped without error.
 */
export function reduceToBudgetLedger(
  events: AccountingEventInput[]
): Map<string, BudgetLedgerRollupEvent> {
  const accumulator = new Map<string, BudgetLedgerTotals & { key: BudgetLedgerKey }>();

  for (const event of events) {
    if (event.type === DomainEventName.MODEL_TURN_USAGE_RECORDED) {
      const d = event.data as Partial<ModelTurnAccountingEvent>;
      if (!d.beadId || !d.stateId || !d.actionId || !d.workerId || !d.model) continue;

      const key: BudgetLedgerKey = {
        sessionId: event.sessionId,
        beadId: d.beadId,
        stateId: d.stateId,
        actionId: d.actionId,
        workerId: d.workerId,
        provider: d.provider,
        model: d.model,
        tool: undefined,
        // ModelTurnAccountingEvent carries no stable prompt-digest field —
        // idempotencyKey is per-turn not a content hash — so this dimension
        // is genuinely not applicable for this event type.
        stableDigest: undefined
      };
      const k = buildRollupKey(key);
      const entry = accumulator.get(k) ?? { key, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, toolPayloadBytes: 0, toolPayloadTokens: 0, costTotal: 0 };
      entry.inputTokens += d.inputTokens ?? 0;
      entry.outputTokens += d.outputTokens ?? 0;
      entry.cacheReadTokens += d.cacheReadTokens ?? 0;
      entry.cacheWriteTokens += d.cacheWriteTokens ?? 0;
      entry.totalTokens += d.totalTokens ?? 0;
      entry.costTotal += d.costTotal ?? 0;
      accumulator.set(k, entry);

    } else if (event.type === DomainEventName.TOOL_PAYLOAD_ACCOUNTED) {
      const d = event.data as Partial<ToolPayloadAccountingEvent>;
      if (!d.tool) continue;

      // Tool-payload events may lack bead/state/action context — use empty string
      // as the dimension value when absent so the rollup still aggregates correctly.
      const key: BudgetLedgerKey = {
        sessionId: event.sessionId,
        beadId: d.beadId ?? '',
        stateId: d.stateId ?? '',
        actionId: d.actionId ?? '',
        workerId: '',
        provider: undefined,
        model: undefined,
        tool: d.tool,
        // ToolPayloadAccountingEvent carries no stable prompt-digest field,
        // so this dimension is genuinely not applicable for this event type.
        stableDigest: undefined
      };
      const k = buildRollupKey(key);
      const entry = accumulator.get(k) ?? { key, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, toolPayloadBytes: 0, toolPayloadTokens: 0, costTotal: 0 };
      entry.toolPayloadBytes += d.modelFacingBytes ?? 0;
      entry.toolPayloadTokens += d.estimatedTokens ?? 0;
      accumulator.set(k, entry);
    }
  }

  const result = new Map<string, BudgetLedgerRollupEvent>();
  for (const [k, entry] of accumulator) {
    const { key, ...totals } = entry;
    const rollupDigest = buildRollupDigest(key, totals);
    result.set(k, { ...key, ...totals, rollupDigest });
  }
  return result;
}
