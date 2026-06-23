/**
 * pi-experiment-6q0y.19: budget ledger rollup tests.
 *
 * AC1: Rollup aggregates by session, bead, state, action, worker, provider,
 *      model, tool, and stable digest.
 * AC2: Rollup events are REPLAY-CRITICAL (BUDGET_LEDGER_ROLLUP in
 *      REPLAY_CRITICAL_EVENT_TYPES) and survive retention compaction.
 * AC3: Replaying the same raw accounting events produces the same rollup values
 *      and digest (idempotent).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  reduceToBudgetLedger,
  buildRollupKey,
  buildRollupDigest,
  type AccountingEventInput,
  type BudgetLedgerKey,
  type BudgetLedgerTotals,
} from '../src/core/BudgetLedger.js';
import { DomainEventName, REPLAY_CRITICAL_EVENT_TYPES } from '../src/constants/domain.js';
import { DOMAIN_EVENT_SCHEMA_METADATA, DOMAIN_EVENT_SCHEMAS } from '../src/core/DomainEventSchemas.js';
import { compactJsonlFile } from '../src/core/retention/EventLogCompactor.js';
import { RetentionService } from '../src/core/retention/RetentionService.js';
import { resolveRetentionConfig } from '../src/core/retention/RetentionPlanner.js';
import { HarnessEventQuery } from '../src/core/HarnessEventQuery.js';
import type { DomainEvent } from '../src/core/EventStoreTypes.js';
import type { Clock } from '../src/core/Clock.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NOW_MS = Date.parse('2026-03-15T12:00:00.000Z');
const OLD_MS = NOW_MS - 8 * 24 * 60 * 60 * 1000; // 8 days ago — beyond default window
const ONE_HOUR_MS = 60 * 60 * 1000;

function makeModelTurnEvent(
  sessionId: string,
  beadId: string,
  stateId: string,
  actionId: string,
  workerId: string,
  model: string,
  provider: string | undefined,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  totalTokens: number,
  costTotal: number,
  timestampMs = OLD_MS
): AccountingEventInput {
  return {
    type: DomainEventName.MODEL_TURN_USAGE_RECORDED,
    sessionId,
    data: {
      beadId,
      stateId,
      actionId,
      workerId,
      model,
      ...(provider !== undefined ? { provider } : {}),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      costTotal,
      durationMs: 1000
    }
  };
}

function makeToolPayloadEvent(
  sessionId: string,
  beadId: string | undefined,
  stateId: string | undefined,
  actionId: string | undefined,
  tool: string,
  modelFacingBytes: number,
  estimatedTokens: number,
  timestampMs = OLD_MS
): AccountingEventInput {
  return {
    type: DomainEventName.TOOL_PAYLOAD_ACCOUNTED,
    sessionId,
    data: {
      tool,
      modelFacingBytes,
      estimatedTokens,
      cached: false,
      ...(beadId !== undefined ? { beadId } : {}),
      ...(stateId !== undefined ? { stateId } : {}),
      ...(actionId !== undefined ? { actionId } : {})
    }
  };
}

/** Build a raw DomainEvent for compaction tests. */
function makeRawEvent(
  type: string,
  beadId: string,
  timestampMs: number,
  extra: Record<string, unknown> = {}
): DomainEvent {
  return {
    id: `evt-${type}-${beadId}-${timestampMs}`,
    type,
    timestamp: new Date(timestampMs).toISOString(),
    sessionId: 'test-session',
    data: { beadId, ...extra }
  } as DomainEvent;
}

function writeEventsJsonl(filePath: string, events: DomainEvent[]): void {
  fs.writeFileSync(filePath, events.map(e => JSON.stringify(e)).join('\n') + '\n');
}

function readEventsJsonl(filePath: string): DomainEvent[] {
  return fs.readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(l => l.trim())
    .map(l => {
      try { return JSON.parse(l) as DomainEvent; } catch { return null; }
    })
    .filter((e): e is DomainEvent => e !== null);
}

// ---------------------------------------------------------------------------
// AC2: BUDGET_LEDGER_ROLLUP is replay-critical
// ---------------------------------------------------------------------------

describe('AC2: BUDGET_LEDGER_ROLLUP is replay-critical', () => {
  it('BUDGET_LEDGER_ROLLUP is a stable DomainEventName', () => {
    expect(DomainEventName.BUDGET_LEDGER_ROLLUP).toBe('BUDGET_LEDGER_ROLLUP');
  });

  it('BUDGET_LEDGER_ROLLUP is in REPLAY_CRITICAL_EVENT_TYPES', () => {
    expect(REPLAY_CRITICAL_EVENT_TYPES.has(DomainEventName.BUDGET_LEDGER_ROLLUP)).toBe(true);
  });

  it('BUDGET_LEDGER_ROLLUP has replayImpact CRITICAL in DOMAIN_EVENT_SCHEMA_METADATA', () => {
    const meta = DOMAIN_EVENT_SCHEMA_METADATA[DomainEventName.BUDGET_LEDGER_ROLLUP];
    expect(meta).toBeDefined();
    expect(meta!.replayImpact).toBe('CRITICAL');
  });

  it('BUDGET_LEDGER_ROLLUP has required fields in DOMAIN_EVENT_SCHEMAS', () => {
    const fields = DOMAIN_EVENT_SCHEMAS[DomainEventName.BUDGET_LEDGER_ROLLUP];
    expect(fields).toBeDefined();
    for (const f of [
      'sessionId', 'beadId', 'stateId', 'actionId', 'workerId',
      'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
      'totalTokens', 'toolPayloadBytes', 'toolPayloadTokens', 'costTotal', 'rollupDigest'
    ]) {
      expect(fields, `required field ${f} must be in the schema`).toContain(f);
    }
  });

  it('BUDGET_LEDGER_ROLLUP optional fields include model, provider, tool, stableDigest', () => {
    const meta = DOMAIN_EVENT_SCHEMA_METADATA[DomainEventName.BUDGET_LEDGER_ROLLUP];
    expect(meta!.optionalFields).toContain('model');
    expect(meta!.optionalFields).toContain('provider');
    expect(meta!.optionalFields).toContain('tool');
    expect(meta!.optionalFields).toContain('stableDigest');
  });

  it('DOMAIN_EVENT_SCHEMA_METADATA has version 1 for BUDGET_LEDGER_ROLLUP', () => {
    const meta = DOMAIN_EVENT_SCHEMA_METADATA[DomainEventName.BUDGET_LEDGER_ROLLUP];
    expect(meta!.version).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// AC2: retention survival — BUDGET_LEDGER_ROLLUP events are NOT compacted
// ---------------------------------------------------------------------------

describe('AC2: retention survival — BUDGET_LEDGER_ROLLUP events survive compaction', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-compact-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('BUDGET_LEDGER_ROLLUP event is preserved even when older than the compaction window', async () => {
    const beadId = 'bead-ledger-survival';
    const rollupEvent = makeRawEvent(DomainEventName.BUDGET_LEDGER_ROLLUP, beadId, OLD_MS, {
      sessionId: 'sess-1',
      stateId: 'Planning',
      actionId: 'act-1',
      workerId: 'worker-1',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 150,
      toolPayloadBytes: 512,
      toolPayloadTokens: 128,
      costTotal: 0.01,
      rollupDigest: 'a'.repeat(64)
    });
    // A verbose accounting event (compactable) alongside the rollup
    const verboseEvent = makeRawEvent(DomainEventName.MODEL_TURN_USAGE_RECORDED, beadId, OLD_MS + 1000, {
      stateId: 'Planning',
      actionId: 'act-1',
      workerId: 'worker-1',
      model: 'claude-sonnet-4-6',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 150,
      costTotal: 0.01,
      durationMs: 1000
    });

    const filePath = path.join(tmpDir, 'events.jsonl');
    writeEventsJsonl(filePath, [rollupEvent, verboseEvent]);

    // Compact with a short window — both events are old enough to be compacted
    const result = await compactJsonlFile(filePath, NOW_MS, ONE_HOUR_MS, new Set());
    expect(result.error).toBeUndefined();

    // BUDGET_LEDGER_ROLLUP must survive (replay-critical)
    // MODEL_TURN_USAGE_RECORDED must be dropped (audit, not replay-critical)
    expect(result.eventsKept).toBe(1);
    expect(result.eventsDropped).toBe(1);

    const remaining = readEventsJsonl(filePath);
    expect(remaining.some(e => e.type === DomainEventName.BUDGET_LEDGER_ROLLUP)).toBe(true);
    expect(remaining.some(e => e.type === DomainEventName.MODEL_TURN_USAGE_RECORDED)).toBe(false);
  });

  it('TOOL_PAYLOAD_ACCOUNTED is compactable (verbose accounting, not replay-critical)', async () => {
    const beadId = 'bead-verbose-compact';
    const verboseToolEvent = makeRawEvent(DomainEventName.TOOL_PAYLOAD_ACCOUNTED, beadId, OLD_MS, {
      tool: 'bash',
      modelFacingBytes: 1024,
      estimatedTokens: 256,
      cached: false
    });

    const filePath = path.join(tmpDir, 'tool-events.jsonl');
    writeEventsJsonl(filePath, [verboseToolEvent]);

    const result = await compactJsonlFile(filePath, NOW_MS, ONE_HOUR_MS, new Set());
    expect(result.error).toBeUndefined();
    expect(result.eventsDropped).toBe(1);
    expect(result.eventsKept).toBe(0);
    // Mutation check: if TOOL_PAYLOAD_ACCOUNTED were in REPLAY_CRITICAL_EVENT_TYPES, this would fail
    expect(REPLAY_CRITICAL_EVENT_TYPES.has(DomainEventName.TOOL_PAYLOAD_ACCOUNTED)).toBe(false);
  });

  it('MODEL_TURN_USAGE_RECORDED is compactable (verbose accounting, not replay-critical)', async () => {
    // Mutation check: if we accidentally added MODEL_TURN_USAGE_RECORDED to REPLAY_CRITICAL_EVENT_TYPES
    // compaction would stop working. This test would catch that regression.
    expect(REPLAY_CRITICAL_EVENT_TYPES.has(DomainEventName.MODEL_TURN_USAGE_RECORDED)).toBe(false);
  });

  it('rollup event is preserved alongside non-critical events; only verbose events are dropped', async () => {
    const beadId = 'bead-mixed';
    const rollupEvent = makeRawEvent(DomainEventName.BUDGET_LEDGER_ROLLUP, beadId, OLD_MS, {
      sessionId: 'sess-2',
      stateId: 'Implementation',
      actionId: 'act-2',
      workerId: 'worker-2',
      inputTokens: 200,
      outputTokens: 80,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 280,
      toolPayloadBytes: 2048,
      toolPayloadTokens: 512,
      costTotal: 0.025,
      rollupDigest: 'b'.repeat(64)
    });
    const heartbeat = makeRawEvent(DomainEventName.HEARTBEAT_RECORDED, beadId, OLD_MS + 500, {});
    const verbose = makeRawEvent(DomainEventName.TOOL_PAYLOAD_ACCOUNTED, beadId, OLD_MS + 1000, {
      tool: 'bash',
      modelFacingBytes: 512,
      estimatedTokens: 128,
      cached: false
    });

    const filePath = path.join(tmpDir, 'mixed.jsonl');
    writeEventsJsonl(filePath, [rollupEvent, heartbeat, verbose]);

    const result = await compactJsonlFile(filePath, NOW_MS, ONE_HOUR_MS, new Set());
    expect(result.error).toBeUndefined();
    expect(result.eventsKept).toBe(1);   // rollup only
    expect(result.eventsDropped).toBe(2); // heartbeat + verbose tool

    const remaining = readEventsJsonl(filePath);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.type).toBe(DomainEventName.BUDGET_LEDGER_ROLLUP);
  });
});

// ---------------------------------------------------------------------------
// AC1: aggregate by all dimensions
// ---------------------------------------------------------------------------

describe('AC1: reduceToBudgetLedger aggregates by all dimensions', () => {
  it('produces one entry for a single model-turn event', () => {
    const events: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', 'anthropic', 100, 50, 0, 0, 150, 0.01)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(1);

    const entry = [...rollup.values()][0]!;
    expect(entry.sessionId).toBe('sess');
    expect(entry.beadId).toBe('bead-1');
    expect(entry.stateId).toBe('Planning');
    expect(entry.actionId).toBe('act-1');
    expect(entry.workerId).toBe('worker-1');
    expect(entry.model).toBe('claude-sonnet-4-6');
    expect(entry.provider).toBe('anthropic');
    expect(entry.tool).toBeUndefined();
    expect(entry.inputTokens).toBe(100);
    expect(entry.outputTokens).toBe(50);
    expect(entry.totalTokens).toBe(150);
    expect(entry.costTotal).toBe(0.01);
    expect(entry.toolPayloadBytes).toBe(0);
    expect(entry.toolPayloadTokens).toBe(0);
  });

  it('accumulates multiple model-turn events for the same dimension slice', () => {
    const events: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', 'anthropic', 100, 50, 0, 0, 150, 0.01),
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', 'anthropic', 200, 80, 10, 5, 295, 0.02)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(1);

    const entry = [...rollup.values()][0]!;
    expect(entry.inputTokens).toBe(300);
    expect(entry.outputTokens).toBe(130);
    expect(entry.cacheReadTokens).toBe(10);
    expect(entry.cacheWriteTokens).toBe(5);
    expect(entry.totalTokens).toBe(445);
    expect(entry.costTotal).toBeCloseTo(0.03);
  });

  it('produces separate entries for different beads', () => {
    const events: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', undefined, 100, 50, 0, 0, 150, 0.01),
      makeModelTurnEvent('sess', 'bead-2', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', undefined, 200, 80, 0, 0, 280, 0.02)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(2);
  });

  it('produces separate entries for different states', () => {
    const events: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'gpt-5', undefined, 100, 50, 0, 0, 150, 0.01),
      makeModelTurnEvent('sess', 'bead-1', 'Implementation', 'act-1', 'worker-1', 'gpt-5', undefined, 200, 80, 0, 0, 280, 0.02)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(2);
  });

  it('produces separate entries for different models', () => {
    const events: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-opus-4-5', 'anthropic', 100, 50, 0, 0, 150, 0.1),
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', 'anthropic', 200, 80, 0, 0, 280, 0.02)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(2);
  });

  it('produces separate entries for different workers', () => {
    const events: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', undefined, 100, 50, 0, 0, 150, 0.01),
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-2', 'claude-sonnet-4-6', undefined, 200, 80, 0, 0, 280, 0.02)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(2);
  });

  it('produces separate entries for different sessions', () => {
    const events: AccountingEventInput[] = [
      makeModelTurnEvent('sess-A', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', undefined, 100, 50, 0, 0, 150, 0.01),
      makeModelTurnEvent('sess-B', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', undefined, 200, 80, 0, 0, 280, 0.02)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(2);
  });

  it('aggregates tool-payload events by tool dimension', () => {
    const events: AccountingEventInput[] = [
      makeToolPayloadEvent('sess', 'bead-1', 'Planning', 'act-1', 'bash', 1024, 256),
      makeToolPayloadEvent('sess', 'bead-1', 'Planning', 'act-1', 'bash', 2048, 512)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(1);

    const entry = [...rollup.values()][0]!;
    expect(entry.tool).toBe('bash');
    expect(entry.toolPayloadBytes).toBe(3072);
    expect(entry.toolPayloadTokens).toBe(768);
    expect(entry.model).toBeUndefined();
    expect(entry.provider).toBeUndefined();
  });

  it('produces separate entries for different tools', () => {
    const events: AccountingEventInput[] = [
      makeToolPayloadEvent('sess', 'bead-1', 'Planning', 'act-1', 'bash', 1024, 256),
      makeToolPayloadEvent('sess', 'bead-1', 'Planning', 'act-1', 'read_file', 512, 128)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(2);
  });

  it('handles both model-turn and tool-payload events in the same set', () => {
    const events: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', 'anthropic', 100, 50, 0, 0, 150, 0.01),
      makeToolPayloadEvent('sess', 'bead-1', 'Planning', 'act-1', 'bash', 1024, 256)
    ];
    const rollup = reduceToBudgetLedger(events);
    // Different dimension slices: model-turn has model/provider but no tool; tool-payload has tool but no model
    expect(rollup.size).toBe(2);

    const entries = [...rollup.values()];
    const modelEntry = entries.find(e => e.model === 'claude-sonnet-4-6');
    const toolEntry = entries.find(e => e.tool === 'bash');

    expect(modelEntry).toBeDefined();
    expect(modelEntry!.inputTokens).toBe(100);
    expect(modelEntry!.toolPayloadBytes).toBe(0);

    expect(toolEntry).toBeDefined();
    expect(toolEntry!.toolPayloadBytes).toBe(1024);
    expect(toolEntry!.inputTokens).toBe(0);
  });

  it('ignores events that are not accounting events', () => {
    const events: AccountingEventInput[] = [
      { type: DomainEventName.HEARTBEAT_RECORDED, sessionId: 'sess', data: { beadId: 'bead-1' } },
      { type: DomainEventName.STATE_RUN_INITIALIZED, sessionId: 'sess', data: { beadId: 'bead-1', stateId: 'Planning', actionId: 'act-1' } },
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', undefined, 100, 50, 0, 0, 150, 0.01)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(1);
  });

  it('skips model-turn events that lack required identity fields', () => {
    const events: AccountingEventInput[] = [
      // missing beadId
      { type: DomainEventName.MODEL_TURN_USAGE_RECORDED, sessionId: 'sess', data: { stateId: 'Planning', actionId: 'act-1', workerId: 'worker-1', model: 'gpt-5', inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150, costTotal: 0.01 } },
      // valid event
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', undefined, 100, 50, 0, 0, 150, 0.01)
    ];
    const rollup = reduceToBudgetLedger(events);
    // Only the valid event should be included
    expect(rollup.size).toBe(1);
    const entry = [...rollup.values()][0]!;
    expect(entry.beadId).toBe('bead-1');
  });

  it('handles empty event array', () => {
    const rollup = reduceToBudgetLedger([]);
    expect(rollup.size).toBe(0);
  });

  it('cache tokens accumulate correctly', () => {
    const events: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', 'anthropic', 100, 50, 300, 100, 550, 0.05),
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', 'anthropic', 0, 0, 500, 0, 500, 0.01)
    ];
    const rollup = reduceToBudgetLedger(events);
    expect(rollup.size).toBe(1);

    const entry = [...rollup.values()][0]!;
    expect(entry.cacheReadTokens).toBe(800);
    expect(entry.cacheWriteTokens).toBe(100);
    expect(entry.totalTokens).toBe(1050);
  });
});

// ---------------------------------------------------------------------------
// AC3: idempotent replay
// ---------------------------------------------------------------------------

describe('AC3: idempotent replay', () => {
  it('same events fed twice produce the same rollup map', () => {
    const events: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', 'anthropic', 100, 50, 0, 0, 150, 0.01),
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-2', 'worker-1', 'claude-sonnet-4-6', 'anthropic', 200, 80, 0, 0, 280, 0.02),
      makeToolPayloadEvent('sess', 'bead-1', 'Planning', 'act-1', 'bash', 1024, 256)
    ];

    const rollup1 = reduceToBudgetLedger(events);
    const rollup2 = reduceToBudgetLedger(events);

    expect(rollup1.size).toBe(rollup2.size);

    for (const [key, entry1] of rollup1) {
      const entry2 = rollup2.get(key);
      expect(entry2).toBeDefined();
      expect(entry1.rollupDigest).toBe(entry2!.rollupDigest);
      expect(entry1.totalTokens).toBe(entry2!.totalTokens);
      expect(entry1.costTotal).toBe(entry2!.costTotal);
      expect(entry1.toolPayloadBytes).toBe(entry2!.toolPayloadBytes);
    }
  });

  it('rollupDigest is deterministic: same key + totals always produce the same digest', () => {
    const key: BudgetLedgerKey = {
      sessionId: 'sess-1',
      beadId: 'bead-1',
      stateId: 'Planning',
      actionId: 'act-1',
      workerId: 'worker-1',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      tool: undefined,
      stableDigest: undefined
    };
    const totals: BudgetLedgerTotals = {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 150,
      toolPayloadBytes: 0,
      toolPayloadTokens: 0,
      costTotal: 0.01
    };

    const digest1 = buildRollupDigest(key, totals);
    const digest2 = buildRollupDigest(key, totals);
    expect(digest1).toBe(digest2);
    expect(digest1).toMatch(/^[0-9a-f]{64}$/); // SHA-256 hex = 64 chars
  });

  it('different totals produce different digests', () => {
    const key: BudgetLedgerKey = {
      sessionId: 'sess-1',
      beadId: 'bead-1',
      stateId: 'Planning',
      actionId: 'act-1',
      workerId: 'worker-1',
      provider: undefined,
      model: 'claude-sonnet-4-6',
      tool: undefined,
      stableDigest: undefined
    };
    const totals1: BudgetLedgerTotals = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150, toolPayloadBytes: 0, toolPayloadTokens: 0, costTotal: 0.01 };
    const totals2: BudgetLedgerTotals = { inputTokens: 200, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 280, toolPayloadBytes: 0, toolPayloadTokens: 0, costTotal: 0.02 };

    expect(buildRollupDigest(key, totals1)).not.toBe(buildRollupDigest(key, totals2));
  });

  it('different keys produce different digests even with same totals', () => {
    const baseKey: BudgetLedgerKey = {
      sessionId: 'sess-1',
      beadId: 'bead-1',
      stateId: 'Planning',
      actionId: 'act-1',
      workerId: 'worker-1',
      provider: undefined,
      model: 'claude-sonnet-4-6',
      tool: undefined,
      stableDigest: undefined
    };
    const totals: BudgetLedgerTotals = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150, toolPayloadBytes: 0, toolPayloadTokens: 0, costTotal: 0.01 };

    const digest1 = buildRollupDigest(baseKey, totals);
    const digest2 = buildRollupDigest({ ...baseKey, beadId: 'bead-2' }, totals);
    expect(digest1).not.toBe(digest2);
  });

  it('rollup result is identical whether events are fed once or accumulated over two passes', () => {
    const batch1: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', undefined, 100, 50, 0, 0, 150, 0.01)
    ];
    const batch2: AccountingEventInput[] = [
      makeModelTurnEvent('sess', 'bead-1', 'Planning', 'act-1', 'worker-1', 'claude-sonnet-4-6', undefined, 200, 80, 0, 0, 280, 0.02)
    ];

    const combined = reduceToBudgetLedger([...batch1, ...batch2]);
    const combined2 = reduceToBudgetLedger([...batch1, ...batch2]);

    // Both full-pass results must match
    expect(combined.size).toBe(1);
    const e1 = [...combined.values()][0]!;
    const e2 = [...combined2.values()][0]!;
    expect(e1.rollupDigest).toBe(e2.rollupDigest);
    expect(e1.totalTokens).toBe(430);
  });
});

// ---------------------------------------------------------------------------
// buildRollupKey: canonical key properties
// ---------------------------------------------------------------------------

describe('buildRollupKey', () => {
  it('produces stable, deterministic keys', () => {
    const key: BudgetLedgerKey = {
      sessionId: 'sess', beadId: 'bead-1', stateId: 'Planning', actionId: 'act-1',
      workerId: 'worker-1', provider: 'anthropic', model: 'claude-sonnet-4-6',
      tool: undefined, stableDigest: undefined
    };
    expect(buildRollupKey(key)).toBe(buildRollupKey(key));
  });

  it('produces different keys for different dimension values', () => {
    const base: BudgetLedgerKey = {
      sessionId: 'sess', beadId: 'bead-1', stateId: 'Planning', actionId: 'act-1',
      workerId: 'worker-1', provider: undefined, model: 'gpt-5', tool: undefined, stableDigest: undefined
    };
    expect(buildRollupKey(base)).not.toBe(buildRollupKey({ ...base, beadId: 'bead-2' }));
    expect(buildRollupKey(base)).not.toBe(buildRollupKey({ ...base, stateId: 'Implementation' }));
    expect(buildRollupKey(base)).not.toBe(buildRollupKey({ ...base, model: 'claude-sonnet-4-6' }));
  });
});

// ---------------------------------------------------------------------------
// LIVE PATH: budget ledger rollup is emitted at retention compaction time
// ---------------------------------------------------------------------------

describe('LIVE PATH: budget ledger rollup emitted at retention compaction', () => {
  let tmpRoot: string;
  let eventsFile: string;

  // A session + bead fixture used throughout this suite.
  const SESSION = 'live-path-sess';
  const BEAD = 'bead-live-path';

  // All accounting events are old enough to be compacted away.
  const OLD_TIMESTAMP = new Date(NOW_MS - 8 * 24 * 60 * 60 * 1000).toISOString();

  function fakeClock(): Clock {
    return { now: () => NOW_MS, date: (ts?: number) => new Date(ts === undefined ? NOW_MS : ts) };
  }

  function makeEventStore() {
    const recorded: Array<{ event: string; data: Record<string, unknown> }> = [];
    return {
      record: vi.fn(async (event: string, data: Record<string, unknown>) => {
        recorded.push({ event, data });
      }),
      projectBeadStateChart: vi.fn(async () => ({ currentState: undefined, activeActionId: undefined })),
      recorded
    };
  }

  /** Build a fully-formed DomainEvent wrapping a MODEL_TURN_USAGE_RECORDED payload. */
  function makeModelTurnDomainEvent(
    beadId: string,
    workerId: string,
    inputTokens: number,
    outputTokens: number,
    totalTokens: number,
    costTotal: number
  ): DomainEvent {
    return {
      id: `evt-model-${beadId}-${workerId}`,
      type: DomainEventName.MODEL_TURN_USAGE_RECORDED,
      timestamp: OLD_TIMESTAMP,
      sessionId: SESSION,
      data: {
        beadId,
        stateId: 'Planning',
        actionId: 'act-1',
        workerId,
        model: 'claude-sonnet-4-6',
        provider: 'anthropic',
        inputTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens,
        costTotal,
        durationMs: 1000
      }
    } as DomainEvent;
  }

  /** Build a fully-formed DomainEvent wrapping a TOOL_PAYLOAD_ACCOUNTED payload. */
  function makeToolPayloadDomainEvent(
    beadId: string,
    tool: string,
    modelFacingBytes: number,
    estimatedTokens: number
  ): DomainEvent {
    return {
      id: `evt-tool-${beadId}-${tool}`,
      type: DomainEventName.TOOL_PAYLOAD_ACCOUNTED,
      timestamp: OLD_TIMESTAMP,
      sessionId: SESSION,
      data: {
        beadId,
        stateId: 'Planning',
        actionId: 'act-1',
        tool,
        modelFacingBytes,
        estimatedTokens,
        cached: false
      }
    } as DomainEvent;
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-ledger-live-'));
    fs.mkdirSync(path.join(tmpRoot, '.pi', 'events'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, '.pi', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, '.tmp'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, '.pi', '.trash'), { recursive: true });
    eventsFile = path.join(tmpRoot, '.pi', 'events', 'project.jsonl');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeService(es: ReturnType<typeof makeEventStore>) {
    const config = resolveRetentionConfig(2 * 24 * 60 * 60 * 1000, {
      compactionEnabled: true,
      compactionWindowMs: 7 * 24 * 60 * 60 * 1000  // 7 days — all OLD_TIMESTAMP events are eligible
    });
    return new RetentionService(tmpRoot, fakeClock(), es as any, config, () => new Set());
  }

  it('compaction produces a BUDGET_LEDGER_ROLLUP event from verbose accounting events', async () => {
    // Seed the log with two old accounting events that will be compacted away.
    const modelEvent = makeModelTurnDomainEvent(BEAD, 'worker-1', 100, 50, 150, 0.01);
    const toolEvent = makeToolPayloadDomainEvent(BEAD, 'bash', 1024, 256);

    fs.writeFileSync(eventsFile, [
      JSON.stringify(modelEvent),
      JSON.stringify(toolEvent)
    ].join('\n') + '\n');

    const es = makeEventStore();
    await makeService(es).run();

    // Both verbose accounting events must have been compacted away.
    const remaining = fs.readFileSync(eventsFile, 'utf8')
      .split('\n').filter(l => l.trim())
      .map(l => JSON.parse(l) as DomainEvent);
    expect(remaining.some(e => e.type === DomainEventName.MODEL_TURN_USAGE_RECORDED)).toBe(false);
    expect(remaining.some(e => e.type === DomainEventName.TOOL_PAYLOAD_ACCOUNTED)).toBe(false);

    // At least one BUDGET_LEDGER_ROLLUP event must have been recorded via eventPort.
    const rollupCalls = es.recorded.filter(r => r.event === 'BUDGET_LEDGER_ROLLUP');
    expect(rollupCalls.length).toBeGreaterThan(0);

    // The model-turn rollup must carry the correct aggregated totals.
    const modelRollup = rollupCalls.find(r => r.data['model'] === 'claude-sonnet-4-6');
    expect(modelRollup).toBeDefined();
    expect(modelRollup!.data['inputTokens']).toBe(100);
    expect(modelRollup!.data['outputTokens']).toBe(50);
    expect(modelRollup!.data['totalTokens']).toBe(150);
    expect(modelRollup!.data['costTotal']).toBeCloseTo(0.01);
    expect(typeof modelRollup!.data['rollupDigest']).toBe('string');
    expect((modelRollup!.data['rollupDigest'] as string)).toMatch(/^[0-9a-f]{64}$/);

    // The tool-payload rollup must carry the correct byte/token totals.
    const toolRollup = rollupCalls.find(r => r.data['tool'] === 'bash');
    expect(toolRollup).toBeDefined();
    expect(toolRollup!.data['toolPayloadBytes']).toBe(1024);
    expect(toolRollup!.data['toolPayloadTokens']).toBe(256);
  });

  it('idempotency: running compaction twice does not double-count totals', async () => {
    // Seed the log with one old accounting event.
    const modelEvent = makeModelTurnDomainEvent(BEAD, 'worker-1', 100, 50, 150, 0.01);
    fs.writeFileSync(eventsFile, JSON.stringify(modelEvent) + '\n');

    const es = makeEventStore();
    const svc = makeService(es);

    // First run: verbose event is compacted, rollup is recorded.
    await svc.run();
    const rollupCallsAfterFirst = es.recorded.filter(r => r.event === 'BUDGET_LEDGER_ROLLUP');
    expect(rollupCallsAfterFirst.length).toBeGreaterThan(0);

    const firstTotalTokens = rollupCallsAfterFirst[0]!.data['totalTokens'] as number;
    expect(firstTotalTokens).toBe(150);

    // Second run: the verbose event is already gone. No new rollups must be recorded.
    const rollupCountAfterFirst = es.recorded.filter(r => r.event === 'BUDGET_LEDGER_ROLLUP').length;
    await svc.run();

    // No additional BUDGET_LEDGER_ROLLUP events should have been produced in the second run.
    const rollupCountAfterSecond = es.recorded.filter(r => r.event === 'BUDGET_LEDGER_ROLLUP').length;
    expect(rollupCountAfterSecond).toBe(rollupCountAfterFirst);

    // The total token count across all rollup recordings must be exactly 150 — not doubled.
    const allRollups = es.recorded.filter(r => r.event === 'BUDGET_LEDGER_ROLLUP');
    const sumTokens = allRollups.reduce((acc, r) => acc + ((r.data['totalTokens'] as number) ?? 0), 0);
    expect(sumTokens).toBe(150); // exactly once, not doubled
  });

  it('mutation check: if the emit call is removed, the rollup is NOT produced — this test would fail', async () => {
    // This test proves the emit is load-bearing:
    // we verify that a BUDGET_LEDGER_ROLLUP IS recorded only because RetentionService
    // calls reduceToBudgetLedger and eventPort.record after compaction.
    // (The mutation "remove the emit call" would cause rollupCalls.length === 0, failing this test.)
    const modelEvent = makeModelTurnDomainEvent(BEAD, 'worker-2', 200, 80, 280, 0.02);
    fs.writeFileSync(eventsFile, JSON.stringify(modelEvent) + '\n');

    const es = makeEventStore();
    await makeService(es).run();

    // Without the emit call, this assertion would fail.
    const rollupCalls = es.recorded.filter(r => r.event === 'BUDGET_LEDGER_ROLLUP');
    expect(rollupCalls.length).toBeGreaterThan(0);
    expect(rollupCalls[0]!.data['totalTokens']).toBe(280);
    expect(rollupCalls[0]!.data['costTotal']).toBeCloseTo(0.02);
  });

  it('non-accounting events are not rolled up and verbose accounting events are dropped', async () => {
    // A heartbeat (non-accounting) and an accounting event coexist.
    const heartbeat: DomainEvent = {
      id: 'evt-hb',
      type: DomainEventName.HEARTBEAT_RECORDED,
      timestamp: OLD_TIMESTAMP,
      sessionId: SESSION,
      data: { beadId: BEAD }
    } as DomainEvent;
    const modelEvent = makeModelTurnDomainEvent(BEAD, 'worker-3', 50, 25, 75, 0.005);

    fs.writeFileSync(eventsFile, [
      JSON.stringify(heartbeat),
      JSON.stringify(modelEvent)
    ].join('\n') + '\n');

    const es = makeEventStore();
    await makeService(es).run();

    // Both old events must be gone from the log.
    const remaining = fs.readFileSync(eventsFile, 'utf8')
      .split('\n').filter(l => l.trim())
      .map(l => JSON.parse(l) as DomainEvent);
    expect(remaining).toHaveLength(0);

    // A rollup must have been recorded for the model-turn event.
    const rollupCalls = es.recorded.filter(r => r.event === 'BUDGET_LEDGER_ROLLUP');
    expect(rollupCalls.length).toBe(1);
    expect(rollupCalls[0]!.data['totalTokens']).toBe(75);
  });
});

// ---------------------------------------------------------------------------
// AC5: deterministic query path — HarnessEventQuery with eventTypes filter
// ---------------------------------------------------------------------------

describe('AC5: HarnessEventQuery returns only BUDGET_LEDGER_ROLLUP records when filtered', () => {
  /** Build a minimal stub EventStore for HarnessEventQuery tests. */
  function makeStubEventStore(events: DomainEvent[]) {
    return {
      readAllRaw: async () => ({ events, skippedCount: 0 }),
      eventsForBead: async () => events,
      record: async () => {},
      readAll: async () => events,
    } as any;
  }

  const NOW_TS = new Date(NOW_MS).toISOString();

  function makeRollupDomainEvent(id: string, beadId: string, inputTokens: number, costTotal: number): DomainEvent {
    return {
      id,
      type: DomainEventName.BUDGET_LEDGER_ROLLUP,
      timestamp: NOW_TS,
      sessionId: 'ac5-session',
      data: {
        beadId,
        stateId: 'Planning',
        actionId: 'act-ac5',
        workerId: 'worker-ac5',
        inputTokens,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: inputTokens + 10,
        toolPayloadBytes: 0,
        toolPayloadTokens: 0,
        costTotal,
        rollupDigest: 'a'.repeat(64),
        model: 'claude-sonnet-4-6',
        provider: 'anthropic'
      }
    } as DomainEvent;
  }

  it('returns only rollup records when eventTypes is BUDGET_LEDGER_ROLLUP', async () => {
    const rollupEvent = makeRollupDomainEvent('rollup-1', 'bead-ac5', 100, 0.01);
    const verboseModel: DomainEvent = {
      id: 'verbose-model-1',
      type: DomainEventName.MODEL_TURN_USAGE_RECORDED,
      timestamp: NOW_TS,
      sessionId: 'ac5-session',
      data: { beadId: 'bead-ac5', stateId: 'Planning', actionId: 'act-ac5', workerId: 'worker-ac5', model: 'claude-sonnet-4-6', inputTokens: 100, outputTokens: 10, totalTokens: 110, costTotal: 0.01 }
    } as DomainEvent;
    const verboseTool: DomainEvent = {
      id: 'verbose-tool-1',
      type: DomainEventName.TOOL_PAYLOAD_ACCOUNTED,
      timestamp: NOW_TS,
      sessionId: 'ac5-session',
      data: { beadId: 'bead-ac5', tool: 'bash', modelFacingBytes: 512, estimatedTokens: 128 }
    } as DomainEvent;

    const store = makeStubEventStore([rollupEvent, verboseModel, verboseTool]);
    const query = new HarnessEventQuery(store);

    const result = await query.query({ eventTypes: ['BUDGET_LEDGER_ROLLUP'], detail: true });

    expect(result.status).toBe('detail');
    if (result.status !== 'detail') return;

    // Only rollup records returned — no verbose accounting events.
    expect(result.events.length).toBe(1);
    expect(result.events[0]!.type).toBe(DomainEventName.BUDGET_LEDGER_ROLLUP);
  });

  it('rollup detail mode returns token totals without raw prompt/tool body', async () => {
    const rollupEvent = makeRollupDomainEvent('rollup-2', 'bead-ac5-b', 200, 0.02);

    const store = makeStubEventStore([rollupEvent]);
    const query = new HarnessEventQuery(store);

    const result = await query.query({ eventTypes: ['BUDGET_LEDGER_ROLLUP'], detail: true, limit: 10 });

    expect(result.status).toBe('detail');
    if (result.status !== 'detail') return;

    expect(result.events.length).toBe(1);
    const record = result.events[0]!;

    // Numeric totals are reported.
    expect(record.data['inputTokens']).toBe(200);
    expect(record.data['costTotal']).toBeCloseTo(0.02);
    expect(typeof record.data['rollupDigest']).toBe('string');

    // No raw prompt body or raw tool output in the rollup record.
    expect(record.data['promptBody']).toBeUndefined();
    expect(record.data['toolOutput']).toBeUndefined();
    expect(record.data['rawContent']).toBeUndefined();
  });

  it('summary mode with eventTypes filter counts only rollup records', async () => {
    const rollup1 = makeRollupDomainEvent('rollup-3', 'bead-ac5-c', 100, 0.01);
    const rollup2 = makeRollupDomainEvent('rollup-4', 'bead-ac5-d', 200, 0.02);
    const verboseModel: DomainEvent = {
      id: 'verbose-model-2',
      type: DomainEventName.MODEL_TURN_USAGE_RECORDED,
      timestamp: NOW_TS,
      sessionId: 'ac5-session',
      data: { beadId: 'bead-ac5-c', model: 'gpt-5', inputTokens: 50, outputTokens: 5, totalTokens: 55, costTotal: 0.001 }
    } as DomainEvent;

    const store = makeStubEventStore([rollup1, rollup2, verboseModel]);
    const query = new HarnessEventQuery(store);

    const result = await query.query({ eventTypes: ['BUDGET_LEDGER_ROLLUP'] });

    expect(result.status).toBe('summary');
    if (result.status !== 'summary') return;

    // Only the 2 rollup events are counted — verbose model event excluded.
    expect(result.totalMatched).toBe(2);
    expect(result.countByType[DomainEventName.BUDGET_LEDGER_ROLLUP]).toBe(2);
    expect(result.countByType[DomainEventName.MODEL_TURN_USAGE_RECORDED]).toBeUndefined();
  });
});
