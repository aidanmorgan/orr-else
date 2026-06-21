/**
 * vocabulary_exhaustiveness.test.ts — pi-experiment-amq0.7
 *
 * Enforces closed-vocabulary exhaustiveness and duplicate-enum-value guards
 * for the Orr Else harness vocabulary module (src/core/vocabulary.ts) and
 * the domain enum constants (src/constants/domain.ts).
 *
 * Tests:
 *  1. All vocabulary objects from src/core/vocabulary.ts are present with the
 *     expected member keys.
 *  2. No duplicate values exist within any vocabulary object or domain enum.
 *  3. `satisfies Record<Vocab, ...>` pattern — a vocabulary object that adds a
 *     spurious key would be caught at compile time; this test guards the runtime
 *     value mapping.
 *  4. A simulated violation (deliberate duplicate value) confirms the duplicate
 *     guard would fire.
 */

import { describe, it, expect } from 'vitest';
import {
  ArtifactQueryStatus,
  PathContextStatus,
  GateOutcomeKind,
  RequiredToolAuditState,
  ProbeStatus,
  GateDecision,
  RetryDecision,
  RetryNextRoute,
  ToolEvidenceSummaryMode
} from '../src/core/vocabulary.js';
import {
  BeadStatus,
  BeadsIssueStatus,
  EventName,
  DomainEventName,
  TeammateEventType,
  ActionType,
  BuiltInToolName,
  PluginToolName
} from '../src/constants/domain.js';

// ---------------------------------------------------------------------------
// Helper: detect duplicate values in any object / enum
// ---------------------------------------------------------------------------

function findDuplicateValues(obj: Record<string, string>): string[] {
  const seen = new Map<string, string>();
  const duplicates: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (seen.has(value)) {
      duplicates.push(`"${value}" appears as both ${seen.get(value)} and ${key}`);
    } else {
      seen.set(value, key);
    }
  }
  return duplicates;
}

// ---------------------------------------------------------------------------
// 1. Vocabulary member presence
// ---------------------------------------------------------------------------

describe('vocabulary member presence (amq0.7 exhaustiveness guard)', () => {
  it('ArtifactQueryStatus has all expected members', () => {
    expect(ArtifactQueryStatus.OK).toBe('ok');
    expect(ArtifactQueryStatus.REJECTED).toBe('rejected');
    expect(ArtifactQueryStatus.SUMMARY).toBe('summary');
    expect(ArtifactQueryStatus.SCHEMA).toBe('schema');
    expect(Object.keys(ArtifactQueryStatus)).toHaveLength(4);
  });

  it('PathContextStatus has all expected members', () => {
    expect(PathContextStatus.FOUND).toBe('found');
    expect(PathContextStatus.NOT_FOUND).toBe('not_found');
    expect(PathContextStatus.OUT_OF_SCOPE).toBe('out_of_scope');
    expect(Object.keys(PathContextStatus)).toHaveLength(3);
  });

  it('GateOutcomeKind has all expected members', () => {
    expect(GateOutcomeKind.ADVANCED).toBe('advanced');
    expect(GateOutcomeKind.BLOCKED_ABSENT).toBe('blocked_absent');
    expect(GateOutcomeKind.BLOCKED_FAIL).toBe('blocked_fail');
    expect(Object.keys(GateOutcomeKind)).toHaveLength(3);
  });

  it('RequiredToolAuditState has all expected members', () => {
    expect(RequiredToolAuditState.PASSED).toBe('passed');
    expect(RequiredToolAuditState.FAILED).toBe('failed');
    expect(RequiredToolAuditState.NEVER_INVOKED).toBe('never_invoked');
    expect(RequiredToolAuditState.UNAVAILABLE).toBe('unavailable');
    expect(Object.keys(RequiredToolAuditState)).toHaveLength(4);
  });

  it('ProbeStatus has all expected members', () => {
    expect(ProbeStatus.PASSED).toBe('PASSED');
    expect(ProbeStatus.REJECTED).toBe('REJECTED');
    expect(ProbeStatus.UNSAFE).toBe('UNSAFE');
    expect(ProbeStatus.TIMEOUT).toBe('TIMEOUT');
    expect(ProbeStatus.OVERSIZE).toBe('OVERSIZE');
    expect(Object.keys(ProbeStatus)).toHaveLength(5);
  });

  it('GateDecision has all expected members', () => {
    expect(GateDecision.ADMIT).toBe('ADMIT');
    expect(GateDecision.DENY).toBe('DENY');
    expect(Object.keys(GateDecision)).toHaveLength(2);
  });

  it('RetryDecision has all expected members', () => {
    expect(RetryDecision.RETRY).toBe('RETRY');
    expect(RetryDecision.SUPPRESS).toBe('SUPPRESS');
    expect(RetryDecision.EXHAUSTED).toBe('EXHAUSTED');
    expect(RetryDecision.REJECT_NO_IDEMPOTENCY_CLASS).toBe('REJECT_NO_IDEMPOTENCY_CLASS');
    expect(Object.keys(RetryDecision)).toHaveLength(4);
  });

  it('RetryNextRoute has all expected members', () => {
    expect(RetryNextRoute.RETRY).toBe('retry');
    expect(RetryNextRoute.FAIL).toBe('fail');
    expect(Object.keys(RetryNextRoute)).toHaveLength(2);
  });

  it('ToolEvidenceSummaryMode has all expected members', () => {
    expect(ToolEvidenceSummaryMode.SUMMARY).toBe('summary');
    expect(ToolEvidenceSummaryMode.NONE).toBe('none');
    expect(Object.keys(ToolEvidenceSummaryMode)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 2. Duplicate value guard for vocabulary objects
// ---------------------------------------------------------------------------

describe('no duplicate values in vocabulary objects (amq0.7)', () => {
  it('ArtifactQueryStatus has no duplicate values', () => {
    expect(findDuplicateValues(ArtifactQueryStatus)).toEqual([]);
  });

  it('PathContextStatus has no duplicate values', () => {
    expect(findDuplicateValues(PathContextStatus)).toEqual([]);
  });

  it('GateOutcomeKind has no duplicate values', () => {
    expect(findDuplicateValues(GateOutcomeKind)).toEqual([]);
  });

  it('RequiredToolAuditState has no duplicate values', () => {
    expect(findDuplicateValues(RequiredToolAuditState)).toEqual([]);
  });

  it('ProbeStatus has no duplicate values', () => {
    expect(findDuplicateValues(ProbeStatus)).toEqual([]);
  });

  it('GateDecision has no duplicate values', () => {
    expect(findDuplicateValues(GateDecision)).toEqual([]);
  });

  it('RetryDecision has no duplicate values', () => {
    expect(findDuplicateValues(RetryDecision)).toEqual([]);
  });

  it('RetryNextRoute has no duplicate values', () => {
    expect(findDuplicateValues(RetryNextRoute)).toEqual([]);
  });

  it('ToolEvidenceSummaryMode has no duplicate values', () => {
    expect(findDuplicateValues(ToolEvidenceSummaryMode)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. Duplicate value guard for domain enums
// ---------------------------------------------------------------------------

describe('no duplicate values in domain enums (amq0.7)', () => {
  // TypeScript enums have reverse mappings for numeric values; filter to
  // string values only (skip reverse mapping keys which are numbers or
  // the reverse name-to-value entries for string enums they don't add).
  function enumStringValues(e: Record<string, string | number>): Record<string, string> {
    return Object.fromEntries(
      Object.entries(e).filter(([, v]) => typeof v === 'string')
    ) as Record<string, string>;
  }

  it('BeadStatus has no duplicate values', () => {
    expect(findDuplicateValues(enumStringValues(BeadStatus as unknown as Record<string, string>))).toEqual([]);
  });

  it('BeadsIssueStatus has no duplicate values', () => {
    expect(findDuplicateValues(enumStringValues(BeadsIssueStatus as unknown as Record<string, string>))).toEqual([]);
  });

  it('EventName has no duplicate values', () => {
    expect(findDuplicateValues(enumStringValues(EventName as unknown as Record<string, string>))).toEqual([]);
  });

  it('DomainEventName has no duplicate values', () => {
    expect(findDuplicateValues(enumStringValues(DomainEventName as unknown as Record<string, string>))).toEqual([]);
  });

  it('TeammateEventType has no duplicate values', () => {
    expect(findDuplicateValues(enumStringValues(TeammateEventType as unknown as Record<string, string>))).toEqual([]);
  });

  it('ActionType has no duplicate values', () => {
    expect(findDuplicateValues(enumStringValues(ActionType as unknown as Record<string, string>))).toEqual([]);
  });

  it('BuiltInToolName has no duplicate values', () => {
    expect(findDuplicateValues(enumStringValues(BuiltInToolName as unknown as Record<string, string>))).toEqual([]);
  });

  it('PluginToolName has no duplicate values', () => {
    expect(findDuplicateValues(enumStringValues(PluginToolName as unknown as Record<string, string>))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. Self-check: simulated violation — duplicate value detection fires
// ---------------------------------------------------------------------------

describe('self-check: duplicate value guard fires on deliberate collision (amq0.7)', () => {
  it('findDuplicateValues detects a duplicate entry', () => {
    const withDuplicate = {
      PASSED: 'passed',
      SUCCEEDED: 'passed', // deliberate duplicate value
      FAILED: 'failed'
    };
    const duplicates = findDuplicateValues(withDuplicate);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toContain('"passed"');
  });

  it('findDuplicateValues reports clean for distinct values', () => {
    const clean = { A: 'alpha', B: 'beta', C: 'gamma' };
    expect(findDuplicateValues(clean)).toEqual([]);
  });

  it('findDuplicateValues detects multiple duplicates', () => {
    const multiDup = {
      X: 'x',
      Y: 'y',
      X2: 'x',
      Z: 'z',
      Y2: 'y'
    };
    const duplicates = findDuplicateValues(multiDup);
    expect(duplicates).toHaveLength(2);
  });
});
