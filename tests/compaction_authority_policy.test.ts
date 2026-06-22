/**
 * pi-experiment-dsm2.10: Compaction authority policy unit tests.
 *
 * (a) Policy integrity — three authority terms present, Pi LLM compaction +
 *     branch summaries are authoritative:false, retention is storage-policy,
 *     each row's guardFile/guardSymbol exists on disk.
 *
 * (b) NON_AUTHORITATIVE_PI_ENTRY_KINDS includes compaction_start/end,
 *     branch_summary, custom_message, handoff_summary.
 *
 * (c) buildCompactionEndContext always stamps nonAuthoritative:true and maps
 *     real Pi compactionEntry fields.
 *
 * Compile-time completeness is covered by tsc (the _policyCompleteness check
 * in CompactionAuthorityPolicy.ts).
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  COMPACTION_AUTHORITY_POLICY,
  COMPACTION_AUTHORITY_MAP,
  NON_AUTHORITATIVE_PI_ENTRY_KINDS,
  buildCompactionEndContext,
  type CompactionAuthorityKind,
} from '../src/core/CompactionAuthorityPolicy.js';

// Repo root (worktree root): one level above tests/
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// ===========================================================================
// PART (a): Policy integrity
// ===========================================================================

describe('pi-experiment-dsm2.10 — compaction authority policy integrity', () => {
  it('policy is non-empty and all three authority terms are present', () => {
    const expectedKinds: CompactionAuthorityKind[] = [
      'PI_LLM_COMPACTION_OR_BRANCH_SUMMARY',
      'TOOL_LOCAL_RTK_SUMMARY',
      'EVENT_ARTIFACT_RETENTION_COMPACTION',
    ];
    expect(COMPACTION_AUTHORITY_POLICY.length).toBe(3);
    for (const kind of expectedKinds) {
      expect(COMPACTION_AUTHORITY_MAP.has(kind), `missing policy entry for kind: ${kind}`).toBe(true);
    }
  });

  it('all three authority label strings are present in policy rows', () => {
    const labels = COMPACTION_AUTHORITY_POLICY.map(e => e.authorityLabel);
    expect(labels).toContain('context-aid-only');
    expect(labels).toContain('deterministic-tool-summary');
    expect(labels).toContain('storage-policy-over-validated-evidence');
  });

  it('PI_LLM_COMPACTION_OR_BRANCH_SUMMARY is authoritative:false (context-aid-only)', () => {
    const entry = COMPACTION_AUTHORITY_MAP.get('PI_LLM_COMPACTION_OR_BRANCH_SUMMARY');
    expect(entry).toBeDefined();
    expect(entry!.authoritative).toBe(false);
    expect(entry!.authorityLabel).toBe('context-aid-only');
  });

  it('TOOL_LOCAL_RTK_SUMMARY is authoritative:true (deterministic-tool-summary)', () => {
    const entry = COMPACTION_AUTHORITY_MAP.get('TOOL_LOCAL_RTK_SUMMARY');
    expect(entry).toBeDefined();
    expect(entry!.authoritative).toBe(true);
    expect(entry!.authorityLabel).toBe('deterministic-tool-summary');
  });

  it('EVENT_ARTIFACT_RETENTION_COMPACTION is authoritative:false (storage-policy-over-validated-evidence)', () => {
    const entry = COMPACTION_AUTHORITY_MAP.get('EVENT_ARTIFACT_RETENTION_COMPACTION');
    expect(entry).toBeDefined();
    expect(entry!.authoritative).toBe(false);
    expect(entry!.authorityLabel).toBe('storage-policy-over-validated-evidence');
  });

  it('all policy entries have non-empty note, guardFile, guardSymbol', () => {
    for (const entry of COMPACTION_AUTHORITY_POLICY) {
      expect(entry.note, `${entry.kind}: note is empty`).toBeTruthy();
      expect(entry.guardFile, `${entry.kind}: guardFile is empty`).toBeTruthy();
      expect(entry.guardSymbol, `${entry.kind}: guardSymbol is empty`).toBeTruthy();
    }
  });

  it('each policy entry guardFile exists on disk', () => {
    for (const entry of COMPACTION_AUTHORITY_POLICY) {
      const guardPath = path.join(REPO_ROOT, entry.guardFile);
      expect(
        fs.existsSync(guardPath),
        `${entry.kind}: guardFile does not exist on disk: ${guardPath}`
      ).toBe(true);
    }
  });
});

// ===========================================================================
// PART (b): NON_AUTHORITATIVE_PI_ENTRY_KINDS
// ===========================================================================

describe('pi-experiment-dsm2.10 — NON_AUTHORITATIVE_PI_ENTRY_KINDS', () => {
  it('set includes compaction_start', () => {
    expect(NON_AUTHORITATIVE_PI_ENTRY_KINDS.has('compaction_start')).toBe(true);
  });

  it('set includes compaction_end', () => {
    expect(NON_AUTHORITATIVE_PI_ENTRY_KINDS.has('compaction_end')).toBe(true);
  });

  it('set includes branch_summary', () => {
    expect(NON_AUTHORITATIVE_PI_ENTRY_KINDS.has('branch_summary')).toBe(true);
  });

  it('set includes custom_message', () => {
    expect(NON_AUTHORITATIVE_PI_ENTRY_KINDS.has('custom_message')).toBe(true);
  });

  it('set includes handoff_summary', () => {
    expect(NON_AUTHORITATIVE_PI_ENTRY_KINDS.has('handoff_summary')).toBe(true);
  });

  it('set has exactly the 5 non-authoritative entry kinds', () => {
    expect(NON_AUTHORITATIVE_PI_ENTRY_KINDS.size).toBe(5);
  });
});

// ===========================================================================
// PART (c): buildCompactionEndContext
// ===========================================================================

describe('pi-experiment-dsm2.10 — buildCompactionEndContext', () => {
  it('always stamps nonAuthoritative:true with empty input', () => {
    const ctx = buildCompactionEndContext({});
    expect(ctx.nonAuthoritative).toBe(true);
  });

  it('always stamps nonAuthoritative:true regardless of input contents', () => {
    const ctx = buildCompactionEndContext({
      summary: 'some summary',
      fromHook: false,
      tokensBefore: 12345,
    });
    expect(ctx.nonAuthoritative).toBe(true);
  });

  it('maps summary → result (capped preview)', () => {
    const ctx = buildCompactionEndContext({
      summary: 'Completed analysis of the codebase.',
    });
    expect(ctx.result).toBe('Completed analysis of the codebase.');
  });

  it('caps result preview at 200 characters', () => {
    const longSummary = 'x'.repeat(300);
    const ctx = buildCompactionEndContext({ summary: longSummary });
    expect(ctx.result).toContain('[truncated]');
    // Should be 200 chars + the truncation marker
    expect(ctx.result!.length).toBeLessThan(300);
  });

  it('maps fromHook:true → reason:"hook"', () => {
    const ctx = buildCompactionEndContext({ fromHook: true });
    expect(ctx.reason).toBe('hook');
  });

  it('maps fromHook:false → reason:"auto"', () => {
    const ctx = buildCompactionEndContext({ fromHook: false });
    expect(ctx.reason).toBe('auto');
  });

  it('maps fromHook:undefined → reason:"auto"', () => {
    const ctx = buildCompactionEndContext({});
    expect(ctx.reason).toBe('auto');
  });

  it('maps aborted:true', () => {
    const ctx = buildCompactionEndContext({ aborted: true });
    expect(ctx.aborted).toBe(true);
  });

  it('omits aborted when not true', () => {
    const ctx = buildCompactionEndContext({});
    expect(ctx.aborted).toBeUndefined();
  });

  it('maps willRetry:true', () => {
    const ctx = buildCompactionEndContext({ willRetry: true });
    expect(ctx.willRetry).toBe(true);
  });

  it('omits willRetry when not true', () => {
    const ctx = buildCompactionEndContext({ willRetry: false });
    expect(ctx.willRetry).toBeUndefined();
  });

  it('maps errorMessage string', () => {
    const ctx = buildCompactionEndContext({ errorMessage: 'out of memory' });
    expect(ctx.errorMessage).toBe('out of memory');
  });

  it('omits errorMessage when absent', () => {
    const ctx = buildCompactionEndContext({});
    expect(ctx.errorMessage).toBeUndefined();
  });

  it('ignores tokensBefore and firstKeptEntryId (internal session pointers not exposed)', () => {
    const ctx = buildCompactionEndContext({
      tokensBefore: 99999,
      firstKeptEntryId: 'entry-abc-123',
    });
    // These fields should not appear in the output
    expect((ctx as Record<string, unknown>)['tokensBefore']).toBeUndefined();
    expect((ctx as Record<string, unknown>)['firstKeptEntryId']).toBeUndefined();
  });

  it('real Pi CompactionEntry shape (all fields) → context is non-authoritative', () => {
    // Simulate a real Pi CompactionEntry (from CompactionEntry<T> in session-manager.d.ts)
    const realEntry = {
      type: 'compaction',
      id: 'entry-001',
      parentId: 'entry-000',
      summary: 'Context compacted after 100k tokens. Key decisions: implemented auth flow.',
      firstKeptEntryId: 'entry-050',
      tokensBefore: 105000,
      fromHook: true,
    };
    const ctx = buildCompactionEndContext(realEntry);
    expect(ctx.nonAuthoritative).toBe(true);
    expect(ctx.reason).toBe('hook');
    expect(ctx.result).toBe('Context compacted after 100k tokens. Key decisions: implemented auth flow.');
    // Internal session pointers not exposed
    expect((ctx as Record<string, unknown>)['firstKeptEntryId']).toBeUndefined();
    expect((ctx as Record<string, unknown>)['tokensBefore']).toBeUndefined();
  });
});
