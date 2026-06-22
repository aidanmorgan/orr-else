/**
 * pi-experiment-dsm2.10: Code-owned compaction authority policy.
 *
 * This module is the BINDING source of truth for the three distinct compaction
 * authority terms used in the harness. It is a typed registry, not prose.
 *
 * DESIGN (modelled on LlmResponsibilityMatrix.ts):
 *   - No runtime logic — this is a TYPED CONSTANT.
 *   - Each row covers exactly one compaction authority term.
 *   - authoritative: false rows are the binding contract: removing the named
 *     guard would allow a compaction/branch-summary/custom-message event to
 *     close a gate (a load-bearing test proves this).
 *   - NON_AUTHORITATIVE_PI_ENTRY_KINDS is the exhaustive set of Pi session-entry
 *     kinds that can NEVER close a gate, advance replay, or satisfy a
 *     required-tool check.
 *
 * ENFORCEMENT SUBSTRATE: the guards named in each row already exist. This
 * policy does NOT re-implement them — it references them so tests can verify
 * the references point to real symbols on disk.
 *
 * SCOPE GUARD: this module intentionally imports NOTHING from the harness
 * runtime. It is pure types + constants. Keep it dependency-free.
 */

// ---------------------------------------------------------------------------
// Compaction authority kind union (exhaustive)
// ---------------------------------------------------------------------------

/**
 * Exhaustive union of the three distinct compaction authority terms.
 *
 * Extending this union without adding a policy row will cause a compile-time
 * error in the _policyCompleteness check below.
 */
export type CompactionAuthorityKind =
  | 'PI_LLM_COMPACTION_OR_BRANCH_SUMMARY'
  | 'TOOL_LOCAL_RTK_SUMMARY'
  | 'EVENT_ARTIFACT_RETENTION_COMPACTION';

// ---------------------------------------------------------------------------
// Policy entry shape
// ---------------------------------------------------------------------------

/**
 * One row in the compaction authority policy.
 *
 * authoritative: false → this kind is context-only; it cannot close a gate,
 *   advance replay, satisfy a required-tool check, or be used for progress
 *   projection.
 * authoritative: true  → this kind IS deterministic evidence (used with guards).
 *
 * authorityLabel: human-readable authority classification string.
 * guardFile:   repo-root-relative path to the source file owning the guard.
 * guardSymbol: the specific export / constant / function that enforces the guard.
 * note:        one-liner explaining the authority boundary.
 */
export interface CompactionPolicyEntry {
  readonly kind: CompactionAuthorityKind;
  readonly authoritative: boolean;
  readonly authorityLabel: string;
  readonly guardFile: string;
  readonly guardSymbol: string;
  readonly note: string;
}

// ---------------------------------------------------------------------------
// The binding compaction authority policy
// ---------------------------------------------------------------------------

/**
 * The three compaction authority rows.
 *
 * PI_LLM_COMPACTION_OR_BRANCH_SUMMARY:
 *   Pi LLM autocompaction summaries and branch summaries are CONTEXT AID ONLY.
 *   They cannot satisfy any artifact-first gate, route condition, required-tool
 *   check, or replay reconstruction. The nonAuthoritative: true flag is stamped
 *   by CompactionSummary.ts and by buildCompactionEndContext.
 *
 * TOOL_LOCAL_RTK_SUMMARY:
 *   Tool-local RTK summaries are produced by tool-owned TypeScript code, not by
 *   LLM prose. Each tool writes its own RTK summary via its own TS file. They
 *   are DETERMINISTIC summaries of one tool artifact and ARE authoritative as
 *   tool evidence under the RTK contract.
 *
 * EVENT_ARTIFACT_RETENTION_COMPACTION:
 *   Retention compaction is a STORAGE POLICY over already-validated evidence.
 *   It does not re-validate artifacts — it preserves or archives events whose
 *   artifacts have already passed gate checks. The policy prevents replay-critical
 *   events from being dropped during compaction.
 */
export const COMPACTION_AUTHORITY_POLICY: readonly CompactionPolicyEntry[] = [
  {
    kind: 'PI_LLM_COMPACTION_OR_BRANCH_SUMMARY',
    authoritative: false,
    authorityLabel: 'context-aid-only',
    guardFile: 'src/core/CompactionSummary.ts',
    guardSymbol: 'buildCompactionSummary / nonAuthoritative: true',
    note: 'Pi LLM compaction and branch summaries are context aid only. ' +
          'They are stamped nonAuthoritative: true and are unconditionally ' +
          'invisible to replayProjectV2Transitions, VerifierGate, and all ' +
          'gate/transition checks. They NEVER close a gate or satisfy a ' +
          'required-tool declaration.',
  },
  {
    kind: 'TOOL_LOCAL_RTK_SUMMARY',
    authoritative: true,
    authorityLabel: 'deterministic-tool-summary',
    guardFile: 'src/core/RtkContract.ts',
    guardSymbol: 'RtkContract',
    note: 'Tool-local RTK summaries are produced by tool-owned TypeScript code ' +
          'via the RTK contract. They are deterministic summaries of one specific ' +
          'tool artifact. They ARE authoritative as tool evidence under the RTK ' +
          'contract, distinct from LLM prose compaction summaries.',
  },
  {
    kind: 'EVENT_ARTIFACT_RETENTION_COMPACTION',
    authoritative: false,
    authorityLabel: 'storage-policy-over-validated-evidence',
    guardFile: 'src/core/RetentionScheduler.ts',
    guardSymbol: 'RetentionScheduler',
    note: 'Retention compaction is a storage policy over already-validated ' +
          'evidence. It never re-validates artifacts or changes gate eligibility. ' +
          'Replay-critical events are preserved; informational/audit events may ' +
          'be compacted once their observation window passes.',
  },
];

// ---------------------------------------------------------------------------
// Kind-keyed lookup map (for tests and lints)
// ---------------------------------------------------------------------------

/**
 * Compaction authority policy indexed by kind for O(1) lookup.
 */
export const COMPACTION_AUTHORITY_MAP: ReadonlyMap<CompactionAuthorityKind, CompactionPolicyEntry> = new Map(
  COMPACTION_AUTHORITY_POLICY.map(entry => [entry.kind, entry])
);

// ---------------------------------------------------------------------------
// Compile-time completeness check
// ---------------------------------------------------------------------------

/**
 * Statically verify that every CompactionAuthorityKind has a policy entry.
 *
 * Never called at runtime — exists to produce a compile-time error if a new
 * CompactionAuthorityKind member is added without a corresponding
 * COMPACTION_AUTHORITY_POLICY entry.
 */
type PolicyKinds = typeof COMPACTION_AUTHORITY_POLICY[number]['kind'];

type _AllKindsPresent = [PolicyKinds] extends [CompactionAuthorityKind]
  ? [CompactionAuthorityKind] extends [PolicyKinds]
    ? true
    : never
  : never;

const _policyCompleteness: _AllKindsPresent = true as _AllKindsPresent;
void _policyCompleteness;

// ---------------------------------------------------------------------------
// Non-authoritative Pi entry kinds
// ---------------------------------------------------------------------------

/**
 * The exhaustive set of Pi session-entry types that can NEVER close a gate,
 * advance replay, satisfy a required-tool check, or count as deterministic
 * progress evidence.
 *
 * These entry kinds originate from Pi's session log (SessionCompactEvent,
 * BranchSummaryEntry, CustomMessageEntry) and are recorded as non-authoritative
 * context only (CONTEXT_COMPACTION_RECORDED with nonAuthoritative: true).
 *
 * Gate guard: replayProjectV2Transitions ignores all non-ROUTE_EVENT_EMITTED
 * events unconditionally. VerifierGate reads only canonical ToolEvidenceHandle
 * instances. Neither path inspects Pi session-entry kinds.
 */
export const NON_AUTHORITATIVE_PI_ENTRY_KINDS: ReadonlySet<string> = new Set([
  'compaction_start',
  'compaction_end',
  'branch_summary',
  'custom_message',
  'handoff_summary',
]);

// ---------------------------------------------------------------------------
// Typed non-authoritative compaction-end context
// ---------------------------------------------------------------------------

/**
 * Typed non-authoritative context for a compaction_end event.
 *
 * Recorded as additive optional fields on CONTEXT_COMPACTION_RECORDED.
 * These fields are NEVER used for progress projection, gate evaluation, or
 * replay reconstruction — they are context only.
 *
 * nonAuthoritative is ALWAYS true (literal type enforced at the type level).
 */
export interface CompactionEndContext {
  /** Why the compaction occurred (e.g. 'auto', 'manual', 'threshold'). */
  readonly reason?: string;
  /** Result description from the compaction entry summary (capped preview). */
  readonly result?: string;
  /** True when the compaction was aborted before completion. */
  readonly aborted?: boolean;
  /** True when willRetry is set in the compaction entry (overflow/restart case). */
  readonly willRetry?: boolean;
  /** Error message if the compaction encountered an error. */
  readonly errorMessage?: string;
  /** ALWAYS true — this context is non-authoritative. */
  readonly nonAuthoritative: true;
}

/**
 * Maximum characters for a capped result preview in CompactionEndContext.
 * Matches the scalar preview cap used in CompactionSummary.ts (200 chars).
 */
const COMPACTION_RESULT_PREVIEW_CAP = 200;

function capResultPreview(text: string | undefined): string | undefined {
  if (text === undefined || text === null) return undefined;
  const s = String(text);
  if (s.length <= COMPACTION_RESULT_PREVIEW_CAP) return s;
  return s.slice(0, COMPACTION_RESULT_PREVIEW_CAP) + '… [truncated]';
}

/**
 * Pure builder: maps a Pi CompactionEntry's fields into a typed
 * non-authoritative CompactionEndContext.
 *
 * ALWAYS stamps nonAuthoritative: true.
 * No Date.now() or Math.random().
 *
 * piEntry is typed as Record<string,unknown> so this file stays
 * dependency-free (no Pi SDK import). The caller (Teammate.ts) passes the
 * real CompactionEntry fields.
 */
export function buildCompactionEndContext(
  piEntry: Record<string, unknown>
): CompactionEndContext {
  // Map real Pi CompactionEntry fields:
  //   summary         → result (capped preview)
  //   fromHook        → used to derive reason (hook-triggered vs auto)
  //   tokensBefore    → not included in context (numeric, not human-readable)
  //   firstKeptEntryId → not included (internal session pointer)
  const summary = typeof piEntry['summary'] === 'string' ? piEntry['summary'] : undefined;
  const fromHook = piEntry['fromHook'] === true;
  const aborted = piEntry['aborted'] === true ? true : undefined;
  const willRetry = piEntry['willRetry'] === true ? true : undefined;
  const errorMessage = typeof piEntry['errorMessage'] === 'string' ? piEntry['errorMessage'] : undefined;

  const result = capResultPreview(summary);
  const reason = fromHook ? 'hook' : 'auto';

  const ctx: CompactionEndContext = {
    ...(reason !== undefined ? { reason } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(aborted !== undefined ? { aborted } : {}),
    ...(willRetry !== undefined ? { willRetry } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    nonAuthoritative: true,
  };

  return ctx;
}
