/**
 * VerifierGate — the harness-owned, COORDINATOR-side verifier loop
 * (pi-experiment-0yt5.5).
 *
 * A statechart transition may declare `requiredTools: [t1, t2]`. At the point
 * the coordinator is about to apply the transition (handleTeammateEvent, before
 * STATE_TRANSITION_APPLIED is committed) the harness runs this loop. For each
 * required tool it:
 *
 *  1. Resolves the LATEST tool-result event for (beadId, stateId, actionId,
 *     tool) coordinator-side (EventStore.latestToolResultEvent).
 *  2. Reads the canonical ToolEvidenceHandle from the event. Events that do NOT
 *     carry a validated canonical handle (outputFile-only events, command
 *     envelopes, child ToolResultBase records) are REJECTED — the gate fails
 *     CLOSED. One canonical shape only (pi-experiment-yhec, no-backcompat).
 *  3. Classifies the handle's runStatus. REJECTED/UNAVAILABLE/UNRECOGNIZED all
 *     block immediately, independent of any verify() verdict.
 *  4. For PASSED handles: validates the handle fully (missing/malformed fields,
 *     stale fingerprint, hash mismatch, semanticArtifactPath outside toolOutputRoot).
 *     Fails CLOSED on every violation.
 *  5. Looks up the tool's REGISTERED verify() callback and runs it with the full
 *     VerifyContext { beadId, stateId, actionId, writeSet, artifacts, evidenceHandles }
 *     carrying validated canonical handles — never raw paths.
 *
 * Aggregate routing (by enum, never boolean):
 *  - ANY verdict === FAIL blocks the transition.
 *  - A required tool with status === REJECTED or no event blocks.
 *  - NOT_APPLICABLE is ignored.
 *  - all-PASS / NA advances.
 *
 * Every blocking reason is collected into a structured `failures` array AND a
 * single rendered reject message. `failureOutcome` from a verify() result is
 * ADVISORY only — it is surfaced, NEVER auto-routed (the model picks the
 * recovery edge).
 *
 * The harness imports NO consumer tool code here: verify() callbacks arrive via
 * `verifier.register` (called by the consuming extension at load, or by the
 * harness's own built-in tools, e.g. git_history). No tool-specific gate policy
 * lives in this loop — the per-tool judgement (zero-target-scan etc.) lives
 * inside each tool's OWN verify().
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';

import {
  verifier as defaultVerifier,
  VerifyVerdict,
  type Registry,
  type VerifyCallback,
  type VerifyContext,
  type VerifyEvidenceHandle,
  type VerifyResult,
  type ToolRunStatus
} from '../contract.js';
import { DomainEventName, ToolResultStatus } from '../constants/domain.js';
import { isRecord } from './RecordUtils.js';
import type { DomainEvent } from './EventStoreTypes.js';
import { asToolName, asActionId, type BeadId, type StateId, type ActionId, type ToolName } from '../types/ids.js';
import {
  validateToolEvidenceHandle,
  validateToolEvidenceArtifact,
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
  type ToolEvidenceHandle,
} from './ToolEvidenceHandle.js';
import {
  classifyLegacyToolEvidence,
  type LegacyEvidenceQuarantineDiagnostic,
} from './LegacyToolEvidenceQuarantine.js';
import type { RequiredToolReuse } from './domain/StateModels.js';

/**
 * The narrow EventStore surface the gate reads. Declaring it structurally
 * keeps the gate testable with a lightweight double and free of an EventStore
 * import.
 */
export interface VerifierGateEventStore {
  latestToolResultEvent(beadId: BeadId, stateId: StateId, actionId: ActionId, tool: ToolName): Promise<DomainEvent | undefined>;
}

/** Why a single required tool blocked the transition. */
export enum VerifierGateBlockKind {
  /** The required tool's latest event has status === REJECTED (it ran, failed). */
  TOOL_REJECTED = 'TOOL_REJECTED',
  /**
   * The required tool's latest event has status === UNAVAILABLE (the tool
   * binary was not found / ENOENT, or the MCP server module failed its
   * preflight probe). Always blocks — the tool did not produce usable output.
   */
  TOOL_UNAVAILABLE = 'TOOL_UNAVAILABLE',
  /** The required tool has no tool-result event for this attempt (never invoked). */
  TOOL_NOT_INVOKED = 'TOOL_NOT_INVOKED',
  /**
   * The required tool's latest event carries a status value that is not a
   * member of the known ToolRunStatus union (unknown, missing, or malformed).
   * Gate fails CLOSED on any unrecognized status — this is the exhaustive
   * never-escape-hatch for future or legacy-unmapped status strings.
   */
  TOOL_STATUS_UNRECOGNIZED = 'TOOL_STATUS_UNRECOGNIZED',
  /** The tool's registered verify() callback returned verdict === FAIL. */
  VERIFY_FAIL = 'VERIFY_FAIL',
  /**
   * The required tool ran (PASSED) but recorded no outputFile (no semantic
   * artifact path). Per zog2.8: missing artifact paths are NEVER evidence.
   * A tool with no registered verify() AND no outputFile cannot satisfy the
   * gate — implicit presence-only evidence is removed.
   */
  TOOL_MISSING_ARTIFACT = 'TOOL_MISSING_ARTIFACT',
  /**
   * The tool's semantic artifact or handle failed integrity validation.
   * Covers all forms of evidence tampering, drift, or invalid provenance:
   *   - semanticArtifactPath does not exist on disk (missing file)
   *   - semanticArtifactPath refers to a file outside toolOutputRoot (path escape)
   *   - on-disk sha256 does not match semanticArtifactSha256 (hash mismatch)
   *   - on-disk byte count does not match semanticArtifactBytes (byte mismatch)
   *   - admittedExecutionBoundary does not match the current gate context
   *     (bead:X/state:Y/action:Z) — wrong-boundary / cross-context reuse
   *   - admittedHarnessFingerprint does not match the current harness fingerprint
   *     (stale fingerprint — handle was produced by a different harness version)
   *   - handle schemaVersion does not match TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION
   *   - rawTransportArchivePaths path is being substituted as semanticArtifactPath
   *     (raw archive path substitution — rejected; raw transport is not semantic)
   * The gate FAILS CLOSED on every such integrity violation.
   */
  TOOL_EVIDENCE_INVALID = 'TOOL_EVIDENCE_INVALID'
}

/** One failing required tool, with its verdict (when a verify() ran) + reasons. */
export interface VerifierGateFailure {
  tool: string;
  kind: VerifierGateBlockKind;
  /** The verify() verdict when a callback ran; absent for did-not-run blocks. */
  verdict?: VerifyVerdict;
  reasons: string[];
  /** ADVISORY only — surfaced, never auto-routed. */
  failureOutcome?: string;
  /**
   * Structured quarantine diagnostic when this failure was produced by a
   * legacy/partial evidence record classified by LegacyToolEvidenceQuarantine.
   * Present only when classifyLegacyToolEvidence returned quarantined:true for
   * the event. Bounded — contains identifiers and remediation hints, no raw bytes.
   * (pi-experiment-zog2.22)
   */
  legacyQuarantineDiagnostic?: LegacyEvidenceQuarantineDiagnostic;
}

/**
 * Bounded canonical evidence snapshot for one required tool, sourced exclusively
 * from the validated ToolEvidenceHandle read by runVerifierGate (zog2.20).
 *
 * NEVER includes raw handle fields, artifact body, sha256, rtkSummary.summary
 * content, rawTransportArchivePaths, or any path-only / telemetry / tmux / log
 * fields.  The only per-invocation identifiers surfaced are invocationId and
 * admittedExecutionBoundary (parsed to stateId/actionId).
 *
 * Present on every VerifierGatePerTool entry, including failure branches.
 * When no valid canonical handle was found the fields are safe defaults and
 * `diagnostic` carries a single bounded error string.
 */
export interface CanonicalToolEvidence {
  /** Unique per-invocation id from the handle's invocationId field. */
  invocationId: string;
  /** Execution status from the handle (PASSED | REJECTED | UNAVAILABLE). */
  runStatus: string;
  /** True when handle.semanticArtifactPath is present and non-empty. */
  semanticArtifactPresent: boolean;
  /** State id parsed from handle.admittedExecutionBoundary ('bead:X/state:Y/action:Z'). */
  sourceStateId?: string;
  /** Action id parsed from handle.admittedExecutionBoundary ('bead:X/state:Y/action:Z'). */
  sourceActionId?: string;
  /**
   * True when handle.summaryMode === 'summary' AND handle.rtkSummary is present.
   * Never inspects or inlines the summary content.
   */
  summaryPresent: boolean;
  /**
   * True when summaryPresent AND rtkSummary.owningFile ends with '.ts' AND
   * rtkSummary.schemaTypeName is non-empty.  Validate-only; never synthesize.
   */
  summaryValid: boolean;
  /**
   * Set when no valid canonical handle was available (no-handle, invalid-handle,
   * tool-not-invoked, etc.).  Single bounded diagnostic string — no raw handle dump.
   * Absent when a valid handle was read.
   */
  diagnostic?: string;
  /**
   * pi-experiment-yp1w: Present when this tool's evidence was satisfied via a
   * requiredToolReuse rule — the handle was produced in a different action than
   * the currently executing one. Contains the sourceActionId from the reuse rule.
   * Absent when the handle's admittedExecutionBoundary matches the current gate
   * context (normal same-action satisfaction).
   */
  suppliedByActionId?: string;
}

/**
 * Per-tool diagnostic for the VERIFY_EVALUATED observability event (0yt5.20 AC6).
 * One entry per required tool the loop considered, in tool order.
 */
export interface VerifierGatePerTool {
  tool: string;
  /** The verify() verdict, when a callback ran. Absent for did-not-run blocks. */
  verdict?: VerifyVerdict;
  reasons: string[];
  /** Wall-clock duration of the verify() callback (0 when no callback ran). */
  durationMs: number;
  /** True when the verify() callback exceeded the per-verify timeout. */
  timedOut?: boolean;
  /** True when the verify() callback threw (converted to FAIL). */
  threw?: boolean;
  /**
   * Bounded canonical evidence snapshot sourced from the validated
   * ToolEvidenceHandle (zog2.20).  Never includes raw handle body,
   * artifact content, sha256, or path-only / telemetry fields.
   */
  canonicalEvidence: CanonicalToolEvidence;
}

/** The aggregate result of running the verifier loop over the required tools. */
export interface VerifierGateResult {
  /** True when the transition may proceed (all-PASS / NA, every tool ran). */
  pass: boolean;
  /** Every blocking failure, in tool order. Empty when `pass` is true. */
  failures: VerifierGateFailure[];
  /** A single rendered reject message; empty string when `pass` is true. */
  rejectMessage: string;
  /** Per-tool diagnostics (verdict/reasons/timing) for the VERIFY_EVALUATED event. */
  perTool: VerifierGatePerTool[];
  /**
   * Validated ToolEvidenceHandle instances keyed by tool name (dsm2.7).
   * Only tools whose handle passed structural + provenance + integrity validation
   * appear here. Callers use this to construct EvidenceBundle for bundle-gate wiring
   * (emitActionRouteEvent evidenceBundle option).
   */
  readonly validatedHandles: ReadonlyMap<string, ToolEvidenceHandle>;
}

/** The PATHS-ONLY inputs the caller already knows for this transition. */
export interface VerifierGateContext {
  beadId: BeadId;
  stateId: StateId;
  actionId: ActionId;
  /** The write-set paths for this transition. */
  writeSet: string[];
  /** Declared-artifact name → artifact PATH. */
  artifacts: Record<string, string>;
  /**
   * Absolute path to the project root (6q0y.13). When provided, project-tool
   * rtkSummary.owningFile paths are validated to exist on disk at
   * path.join(projectRoot, owningFile). Passed through to validateToolEvidenceHandle
   * so that canonical evidence handle validation can check project-tool owning files.
   */
  projectRoot?: string;
  /**
   * The current harness fingerprint (e.g. from computeHarnessFingerprint).
   * When provided, the gate compares each handle's admittedHarnessFingerprint
   * against this value and rejects handles with a stale or mismatched fingerprint
   * with TOOL_EVIDENCE_INVALID. When absent, the fingerprint check is skipped.
   */
  currentHarnessFingerprint?: string;
  /**
   * When true, the gate enforces that each handle's admittedExecutionBoundary
   * matches the current gate context (`bead:${beadId}/state:${stateId}/action:${actionId}`).
   * Defaults to false for backward compatibility with test fixtures that do not
   * set this field. The production coordinator and worker gate always set this to
   * true (via CoordinatorVerifierGateDeps.enforceExecutionBoundary) so that
   * cross-context handle reuse is rejected in production.
   * When the currentHarnessFingerprint is provided, boundary enforcement is
   * automatically implied (both checks come together).
   */
  enforceExecutionBoundary?: boolean;
  /**
   * pi-experiment-yp1w: Optional prelude-tool reuse rules for this state.
   *
   * When a required tool's handle has a different admittedExecutionBoundary
   * (a cross-action boundary mismatch), the gate checks this map for a matching
   * RequiredToolReuse rule. If a matching rule is found (tool + targetActionId
   * matches the current actionId), the gate re-resolves the event using the
   * sourceActionId and validates against the source boundary instead of the
   * current boundary. `suppliedByActionId` is set in the per-tool diagnostic.
   *
   * When absent or empty, boundary mismatches always fail TOOL_EVIDENCE_INVALID.
   */
  reuseRules?: RequiredToolReuse[];
}

/** Optional dependency injection for tests. */
export interface VerifierGateOptions {
  /** Override the verify() registry (defaults to the module-level singleton). */
  registry?: Pick<Registry<VerifyCallback>, 'get'>;
  /**
   * Per-verify ISOLATION timeout in milliseconds (0yt5.20 AC5). When set and a
   * verify() callback does not settle within this window, the gate ABANDONS the
   * in-flight promise (attaching a no-op .catch so a late rejection never raises
   * unhandledRejection) and records the tool as a FAIL with timedOut:true. When
   * unset (the default), the gate awaits the callback indefinitely (the prior
   * 0yt5.5 behaviour). A throwing verify() is always caught and converted to a
   * FAIL regardless of this option.
   */
  verifyTimeoutMs?: number;
}

/** Sentinel resolved by the timeout race when a verify() exceeds verifyTimeoutMs. */
const VERIFY_TIMEOUT = Symbol('verify-timeout');

/**
 * Run a single verify() callback under per-verify ISOLATION (0yt5.20 AC5):
 *  - a THROW (sync or async rejection) is caught and converted to a FAIL;
 *  - a TIMEOUT (when verifyTimeoutMs is set) abandons the in-flight promise with
 *    a no-op .catch so a late resolve/reject never surfaces as unhandledRejection,
 *    and yields a FAIL with timedOut:true.
 * Returns the verify result plus timing/threw/timedOut diagnostics.
 */
async function runIsolatedVerify(
  verify: VerifyCallback,
  verifyContext: VerifyContext,
  verifyTimeoutMs: number | undefined
): Promise<{ result: VerifyResult; durationMs: number; timedOut: boolean; threw: boolean }> {
  const startedAt = Date.now();
  // Invoke inside try/catch so a SYNC throw is captured the same as an async one.
  let pending: Promise<VerifyResult>;
  try {
    pending = Promise.resolve(verify(verifyContext));
  } catch (error) {
    return {
      result: { verdict: VerifyVerdict.FAIL, reasons: [`verify() threw: ${String(error)}`] },
      durationMs: Date.now() - startedAt,
      timedOut: false,
      threw: true
    };
  }

  if (verifyTimeoutMs === undefined || verifyTimeoutMs <= 0) {
    try {
      const result = await pending;
      return { result, durationMs: Date.now() - startedAt, timedOut: false, threw: false };
    } catch (error) {
      return {
        result: { verdict: VerifyVerdict.FAIL, reasons: [`verify() threw: ${String(error)}`] },
        durationMs: Date.now() - startedAt,
        timedOut: false,
        threw: true
      };
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof VERIFY_TIMEOUT>(resolve => {
    timer = setTimeout(() => resolve(VERIFY_TIMEOUT), verifyTimeoutMs);
  });

  try {
    const settled = await Promise.race([
      pending.then(result => ({ result }), (error: unknown) => ({ error })),
      timeout
    ]);

    if (settled === VERIFY_TIMEOUT) {
      // ABANDON the in-flight verify: attach a no-op .catch so a late rejection
      // cannot surface as an unhandledRejection. A late resolve is simply ignored.
      pending.catch(() => { /* abandoned: late result is intentionally discarded */ });
      return {
        result: {
          verdict: VerifyVerdict.FAIL,
          reasons: [`verify() did not settle within ${verifyTimeoutMs}ms (timed out; result abandoned).`]
        },
        durationMs: Date.now() - startedAt,
        timedOut: true,
        threw: false
      };
    }

    if ('error' in settled) {
      return {
        result: { verdict: VerifyVerdict.FAIL, reasons: [`verify() threw: ${String(settled.error)}`] },
        durationMs: Date.now() - startedAt,
        timedOut: false,
        threw: true
      };
    }

    return { result: settled.result, durationMs: Date.now() - startedAt, timedOut: false, threw: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Read the canonical ToolEvidenceHandle from a tool-result event.
 *
 * One canonical shape only (pi-experiment-yhec, no-backcompat). Both
 * PROJECT_TOOL and TOOL_INVOCATION events may carry an `evidenceHandle` field
 * at the top level of event.data. If absent, returns undefined (outputFile-only
 * event — gate fails CLOSED).
 */
function readEventEvidenceHandle(event: DomainEvent): unknown {
  const data = isRecord(event.data) ? event.data : {};
  // Both flat (PROJECT_TOOL_*) and nested (TOOL_INVOCATION_*) events carry
  // evidenceHandle at the top level of data when emitted by canonical tools.
  return data.evidenceHandle;
}

/**
 * Exhaustive status classifier for the verifier gate.
 *
 * Returns:
 *   'PASSED'       — tool ran to completion; proceed to verify().
 *   'REJECTED'     — tool ran but failed (REJECTED); block with TOOL_REJECTED.
 *   'UNAVAILABLE'  — tool binary / MCP server not found; block with TOOL_UNAVAILABLE.
 *   'UNRECOGNIZED' — status is missing, undefined, or an unknown future value;
 *                    gate fails CLOSED with TOOL_STATUS_UNRECOGNIZED.
 *
 * This function is the SINGLE place that classifies a raw status string into
 * gate action. Adding a new ToolRunStatus value in contract.ts requires adding
 * a branch here — the TypeScript exhaustiveness check below enforces this.
 */
function classifyRunStatus(rawStatus: string | undefined): 'PASSED' | 'REJECTED' | 'UNAVAILABLE' | 'UNRECOGNIZED' {
  // Map through the known ToolRunStatus values explicitly.
  // The local variable forces TypeScript to check the switch is exhaustive
  // when ToolRunStatus gains new members.
  const known: ToolRunStatus[] = ['PASSED', 'REJECTED', 'UNAVAILABLE'];
  if (rawStatus === undefined || rawStatus === null) return 'UNRECOGNIZED';
  if (known.includes(rawStatus as ToolRunStatus)) {
    const status = rawStatus as ToolRunStatus;
    switch (status) {
      case 'PASSED': return 'PASSED';
      case 'REJECTED': return 'REJECTED';
      case 'UNAVAILABLE': return 'UNAVAILABLE';
      default: {
        // TypeScript exhaustiveness check: if ToolRunStatus gains a new member
        // and this switch is not updated, this line becomes unreachable AND
        // TypeScript raises a type error (never assignment). This is the
        // compile-time gate that enforces exhaustive handling.
        const _exhaustive: never = status;
        void _exhaustive;
        return 'UNRECOGNIZED';
      }
    }
  }
  return 'UNRECOGNIZED';
}

/**
 * Validate and extract a canonical ToolEvidenceHandle from a raw event value.
 *
 * Returns { valid: true, handle } on success, or { valid: false, errors } on
 * any validation failure. Used by runVerifierGate to reject events that do not
 * carry a valid canonical handle (outputFile-only events, command envelopes,
 * child ToolResultBase records, stale fingerprints, hash mismatches, out-of-root).
 */
function validateEventHandle(
  rawHandle: unknown,
  tool: string,
  projectRoot?: string
): { valid: true; handle: ToolEvidenceHandle } | { valid: false; errors: string[] } {
  if (rawHandle === undefined || rawHandle === null) {
    return {
      valid: false,
      errors: [
        `Required tool "${tool}" event carries no canonical ToolEvidenceHandle ` +
        `(outputFile-only event, command envelope, or child ToolResultBase record). ` +
        `Only events with a validated evidenceHandle field are admissible (pi-experiment-yhec).`
      ]
    };
  }

  // Validate the handle against the full ToolEvidenceHandle contract.
  // The gate does NOT enforce semanticArtifactPath presence here for PASSED runs —
  // that is the responsibility of the per-tool TOOL_MISSING_ARTIFACT check (zog2.8).
  // Tools with registered verify() callbacks handle absent artifacts themselves.
  const result = validateToolEvidenceHandle(rawHandle, { expectedToolName: tool, projectRoot });
  if (!result.valid) {
    // Filter out the semanticArtifactPath-required-for-PASSED error: the gate uses
    // TOOL_MISSING_ARTIFACT (for presence-only tools) for clearer diagnostics.
    const relevantErrors = result.errors.filter(e =>
      !e.startsWith('semanticArtifactPath: required for PASSED runs')
    );
    if (relevantErrors.length > 0) {
      return {
        valid: false,
        errors: [
          `Required tool "${tool}" evidenceHandle failed ToolEvidenceHandle validation ` +
          `(canonical fields required: schemaVersion, toolName, invocationId, runStatus, ` +
          `semanticArtifactPath, toolOutputRoot, summaryMode, admittedHarnessFingerprint, ` +
          `admittedExecutionBoundary): ` +
          relevantErrors.join('; ')
        ]
      };
    }
    // The only error was the semanticArtifactPath-required one — construct the
    // handle manually from the raw object (safe since all other fields validated).
    const raw = rawHandle as Record<string, unknown>;
    const handle: ToolEvidenceHandle = {
      schemaVersion: raw['schemaVersion'] as string,
      toolName: raw['toolName'] as string,
      invocationId: raw['invocationId'] as string,
      runStatus: raw['runStatus'] as ToolEvidenceHandle['runStatus'],
      ...(raw['failureCategory'] !== undefined ? { failureCategory: raw['failureCategory'] as ToolEvidenceHandle['failureCategory'] } : {}),
      // semanticArtifactPath intentionally absent (TOOL_MISSING_ARTIFACT handles this)
      toolOutputRoot: raw['toolOutputRoot'] as string,
      summaryMode: raw['summaryMode'] as ToolEvidenceHandle['summaryMode'],
      ...(raw['noSummaryReason'] !== undefined ? { noSummaryReason: raw['noSummaryReason'] as string } : {}),
      admittedHarnessFingerprint: raw['admittedHarnessFingerprint'] as string,
      admittedExecutionBoundary: raw['admittedExecutionBoundary'] as string,
    };
    return { valid: true, handle };
  }

  return { valid: true, handle: result.handle };
}

/**
 * Compute SHA-256 of a file's contents. Returns 'sha256:<hex>' format.
 * Used for integrity validation of semanticArtifactPath.
 */
function computeFileSha256(filePath: string): string {
  const contents = fs.readFileSync(filePath);
  return 'sha256:' + crypto.createHash('sha256').update(contents).digest('hex');
}

/**
 * Validate the INTEGRITY of a canonical ToolEvidenceHandle for a given gate context.
 *
 * Checks performed (all fail-closed — any violation returns errors):
 *   1. schemaVersion must match TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION.
 *   2. admittedExecutionBoundary must match `bead:${beadId}/state:${stateId}/action:${actionId}`.
 *   3. admittedHarnessFingerprint must match currentHarnessFingerprint (when provided).
 *   4. semanticArtifactPath (when present) must exist on disk (file not deleted).
 *   5. On-disk sha256 must match semanticArtifactSha256 (when both present).
 *   6. On-disk byte count must match semanticArtifactBytes (when both present).
 *   7. rawTransportArchivePaths must not overlap semanticArtifactPath (raw archive substitution).
 *
 * Diagnostics are BOUNDED: file content is never included; only path names and
 * short hash prefixes appear. No raw artifact dumps in error messages.
 *
 * Returns `{ valid: true }` when all checks pass, or `{ valid: false; errors }` otherwise.
 */
function validateHandleIntegrity(
  handle: ToolEvidenceHandle,
  tool: string,
  beadId: string,
  stateId: string,
  actionId: string,
  currentHarnessFingerprint: string | undefined,
  enforceExecutionBoundary: boolean
): { valid: true } | { valid: false; errors: string[] } {
  const errors: string[] = [];

  // (1) Schema version check
  if (handle.schemaVersion !== TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION) {
    errors.push(
      `[TOOL_EVIDENCE_INVALID] tool "${tool}" handle schemaVersion mismatch: ` +
      `expected "${TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION}", got "${handle.schemaVersion}". ` +
      `The handle was produced by an incompatible schema version; reject.`
    );
  }

  // (2) Execution boundary check — when enforced, must match the current gate context exactly.
  // Enforcement is opt-in (enforceExecutionBoundary or currentHarnessFingerprint implies it).
  const shouldCheckBoundary = enforceExecutionBoundary || currentHarnessFingerprint !== undefined;
  if (shouldCheckBoundary) {
    const expectedBoundary = `bead:${beadId}/state:${stateId}/action:${actionId}`;
    if (handle.admittedExecutionBoundary !== expectedBoundary) {
      errors.push(
        `[TOOL_EVIDENCE_INVALID] tool "${tool}" handle admittedExecutionBoundary mismatch: ` +
        `expected "${expectedBoundary}", got "${handle.admittedExecutionBoundary}". ` +
        `The handle was produced in a different execution context (cross-context reuse); reject.`
      );
    }
  }

  // (3) Harness fingerprint check — when the current fingerprint is known.
  if (currentHarnessFingerprint !== undefined && handle.admittedHarnessFingerprint !== currentHarnessFingerprint) {
    errors.push(
      `[TOOL_EVIDENCE_INVALID] tool "${tool}" handle admittedHarnessFingerprint mismatch: ` +
      `handle was produced by fingerprint "${handle.admittedHarnessFingerprint.slice(0, 20)}..." ` +
      `but current harness fingerprint is "${currentHarnessFingerprint.slice(0, 20)}...". ` +
      `Stale fingerprint — the handle was produced by a different harness version; reject.`
    );
  }

  // (4)–(7) Artifact integrity checks (only when semanticArtifactPath is present).
  if (handle.semanticArtifactPath) {
    const artifactPath = handle.semanticArtifactPath;

    // (7) Raw archive path substitution check: reject if semanticArtifactPath is one of
    //     the rawTransportArchivePaths (raw archive being used as a semantic artifact).
    if (
      handle.rawTransportArchivePaths !== undefined &&
      handle.rawTransportArchivePaths.includes(artifactPath)
    ) {
      errors.push(
        `[TOOL_EVIDENCE_INVALID] tool "${tool}" semanticArtifactPath is a raw transport archive path. ` +
        `rawTransportArchivePaths must not be used as the semantic artifact path (raw archive substitution rejected). ` +
        `The semantic artifact must be a distinct schema-owned output file.`
      );
      // Return immediately — no point checking hash/bytes of a substituted archive.
      return { valid: false, errors };
    }

    // (4)–(6) On-disk integrity checks: only run when the handle attests to sha256 or bytes.
    // If neither is declared, skip these checks — the verify() callback (for tools with verify())
    // handles artifact validation itself. The separate validateToolEvidenceArtifact call (for
    // presence-only tools) handles readability. This avoids failing tools that legitimately
    // omit these optional fields (they haven't declared an integrity attestation to check against).
    const hasIntegrityAttestation = handle.semanticArtifactSha256 !== undefined || handle.semanticArtifactBytes !== undefined;
    if (hasIntegrityAttestation) {
      // (4) File existence check — required before sha256/bytes can be verified.
      let fileStats: { size: number } | undefined;
      try {
        fileStats = fs.statSync(artifactPath);
      } catch {
        errors.push(
          `[TOOL_EVIDENCE_INVALID] tool "${tool}" semanticArtifactPath does not exist on disk: ` +
          `"${artifactPath}". The artifact was deleted or never written; reject.`
        );
        // Can't check hash/bytes if file doesn't exist.
        return { valid: false, errors };
      }

      if (fileStats) {
        // (6) Byte count check.
        if (handle.semanticArtifactBytes !== undefined) {
          const actualBytes = fileStats.size;
          if (actualBytes !== handle.semanticArtifactBytes) {
            errors.push(
              `[TOOL_EVIDENCE_INVALID] tool "${tool}" semanticArtifactBytes mismatch: ` +
              `handle declares ${handle.semanticArtifactBytes} bytes but on-disk file is ${actualBytes} bytes. ` +
              `The artifact was modified after the handle was produced; reject.`
            );
          }
        }

        // (5) SHA-256 check.
        if (handle.semanticArtifactSha256 !== undefined) {
          try {
            const actualSha256 = computeFileSha256(artifactPath);
            if (actualSha256 !== handle.semanticArtifactSha256) {
              errors.push(
                `[TOOL_EVIDENCE_INVALID] tool "${tool}" semanticArtifactSha256 mismatch: ` +
                `handle declares sha256 "...${handle.semanticArtifactSha256.slice(-8)}" ` +
                `but on-disk hash is "...${actualSha256.slice(-8)}". ` +
                `The artifact content was modified after the handle was produced; reject.`
              );
            }
          } catch {
            errors.push(
              `[TOOL_EVIDENCE_INVALID] tool "${tool}" failed to compute sha256 of semanticArtifactPath ` +
              `"${artifactPath}"; cannot verify integrity; reject.`
            );
          }
        }
      }
    }
  }

  if (errors.length > 0) return { valid: false, errors };
  return { valid: true };
}

function renderRejectMessage(failures: VerifierGateFailure[]): string {
  if (failures.length === 0) return '';
  const header = failures.length === 1
    ? 'Verifier gate BLOCKED the transition (1 required tool failed):'
    : `Verifier gate BLOCKED the transition (${failures.length} required tools failed):`;
  const lines = failures.map(failure => {
    const verdictLabel = failure.verdict ? ` verdict=${failure.verdict}` : '';
    const reasons = failure.reasons.length > 0 ? failure.reasons.join('; ') : '(no reasons reported)';
    const advisory = failure.failureOutcome ? ` [advisory failureOutcome=${failure.failureOutcome}]` : '';
    return `- ${failure.tool} [${failure.kind}]${verdictLabel}: ${reasons}${advisory}`;
  });
  return [header, ...lines].join('\n');
}

/**
 * Parse the sourceStateId and sourceActionId from an admittedExecutionBoundary string.
 * Format: 'bead:X/state:Y/action:Z'. Returns undefined fields on any parse failure.
 */
function parseExecutionBoundary(boundary: string): { stateId?: string; actionId?: string } {
  // Expected format: 'bead:BEADID/state:STATEID/action:ACTIONID'
  const stateMatch = boundary.match(/\/state:([^/]+)/);
  const actionMatch = boundary.match(/\/action:([^/]+)/);
  return {
    stateId: stateMatch ? stateMatch[1] : undefined,
    actionId: actionMatch ? actionMatch[1] : undefined,
  };
}

/**
 * Build a CanonicalToolEvidence from a validated ToolEvidenceHandle (zog2.20).
 * Never inlines the rtkSummary content, artifact body, sha256, or raw paths.
 * When suppliedByActionId is provided, it is set on the result (yp1w reuse).
 */
function buildCanonicalEvidence(handle: ToolEvidenceHandle, suppliedByActionId?: string): CanonicalToolEvidence {
  const boundary = parseExecutionBoundary(handle.admittedExecutionBoundary);
  const summaryPresent = handle.summaryMode === 'summary' && handle.rtkSummary != null;
  const summaryValid = summaryPresent &&
    typeof handle.rtkSummary!.owningFile === 'string' &&
    handle.rtkSummary!.owningFile.endsWith('.ts') &&
    typeof handle.rtkSummary!.schemaTypeName === 'string' &&
    handle.rtkSummary!.schemaTypeName.length > 0;
  return {
    invocationId: handle.invocationId,
    runStatus: handle.runStatus,
    semanticArtifactPresent: typeof handle.semanticArtifactPath === 'string' && handle.semanticArtifactPath.length > 0,
    ...(boundary.stateId !== undefined ? { sourceStateId: boundary.stateId } : {}),
    ...(boundary.actionId !== undefined ? { sourceActionId: boundary.actionId } : {}),
    summaryPresent,
    summaryValid,
    ...(suppliedByActionId !== undefined ? { suppliedByActionId } : {}),
  };
}

/**
 * Build a CanonicalToolEvidence for the no-handle / invalid-handle / not-invoked branches.
 * Safe defaults with a single bounded diagnostic string.
 */
function buildMissingEvidence(diagnostic: string): CanonicalToolEvidence {
  return {
    invocationId: '',
    runStatus: '',
    semanticArtifactPresent: false,
    summaryPresent: false,
    summaryValid: false,
    diagnostic,
  };
}

/**
 * Run the coordinator-side verifier loop over the (already write-set-resolved)
 * required tool names. The loop resolves each tool's latest tool-result event
 * coordinator-side, runs its registered verify() callback when the tool ran,
 * and aggregates by enum.
 *
 * @param ctx           The transition's paths-only context (beadId, stateId,
 *                      actionId, writeSet, declared artifacts).
 * @param requiredTools The resolved tool NAMES this transition requires.
 * @param store         Coordinator-readable EventStore surface.
 * @param options       Optional registry injection (tests).
 */
/**
 * Build a lookup map from (tool, targetActionId) → RequiredToolReuse rule.
 * Used by runVerifierGate to find the reuse rule for a cross-action boundary mismatch.
 */
function buildReuseMap(
  reuseRules: RequiredToolReuse[] | undefined,
  currentActionId: string
): Map<string, RequiredToolReuse> {
  const map = new Map<string, RequiredToolReuse>();
  if (!reuseRules || reuseRules.length === 0) return map;
  for (const rule of reuseRules) {
    if (rule.targetActionId === currentActionId) {
      // Key by tool name — only one rule per tool/targetAction combination is expected.
      map.set(rule.tool, rule);
    }
  }
  return map;
}

export async function runVerifierGate(
  ctx: VerifierGateContext,
  requiredTools: string[],
  store: VerifierGateEventStore,
  options: VerifierGateOptions = {}
): Promise<VerifierGateResult> {
  const registry = options.registry ?? defaultVerifier;
  const failures: VerifierGateFailure[] = [];
  const perTool: VerifierGatePerTool[] = [];
  // Validated handles for bundle-gate wiring (dsm2.7): populated for each tool
  // whose handle passes structural + provenance + integrity validation.
  const validatedHandles = new Map<string, ToolEvidenceHandle>();

  // De-duplicate tool names while preserving first-seen order.
  const tools = [...new Set(requiredTools.filter(Boolean))];

  // Build reuse rule lookup (yp1w): maps tool name to the matching rule for the current action.
  const reuseByTool = buildReuseMap(ctx.reuseRules, ctx.actionId);

  // Resolve every required tool's latest event up front so the VerifyContext
  // evidenceHandles map exposes ALL validated canonical handles to every callback.
  const latestByTool = new Map<string, DomainEvent | undefined>();
  for (const tool of tools) {
    // First, try to resolve from the current action. If no event found and there
    // is a reuse rule for this tool, fall back to the source action's event.
    let event = await store.latestToolResultEvent(ctx.beadId, ctx.stateId, ctx.actionId, asToolName(tool));
    if (!event) {
      const reuseRule = reuseByTool.get(tool);
      if (reuseRule) {
        event = await store.latestToolResultEvent(ctx.beadId, ctx.stateId, asActionId(reuseRule.sourceActionId), asToolName(tool));
      }
    }
    latestByTool.set(tool, event);
  }

  // Build the validated evidenceHandles map. Only tools with valid canonical
  // ToolEvidenceHandle instances appear here. Tools without a valid handle are
  // not included — they are blocked below with TOOL_EVIDENCE_INVALID.
  const evidenceHandles: Record<string, VerifyEvidenceHandle> = {};
  for (const [tool, event] of latestByTool) {
    if (!event) continue;
    const rawHandle = readEventEvidenceHandle(event);
    const validation = validateEventHandle(rawHandle, tool, ctx.projectRoot);
    if (validation.valid) {
      // Cast to VerifyEvidenceHandle — ToolEvidenceHandle is a structural superset.
      evidenceHandles[tool] = validation.handle as VerifyEvidenceHandle;
    }
    // Invalid handles are excluded; the per-tool loop below will block with TOOL_EVIDENCE_INVALID.
  }

  const verifyContext: VerifyContext = {
    beadId: ctx.beadId,
    stateId: ctx.stateId,
    actionId: ctx.actionId,
    writeSet: ctx.writeSet,
    artifacts: ctx.artifacts,
    evidenceHandles
  };

  for (const tool of tools) {
    const event = latestByTool.get(tool);

    // (1) Did the tool RUN at all this attempt? No event ⇒ not invoked ⇒ block.
    if (!event) {
      const reasons = [`Required tool "${tool}" has no tool-result event for this attempt (it was not invoked).`];
      failures.push({ tool, kind: VerifierGateBlockKind.TOOL_NOT_INVOKED, reasons });
      perTool.push({
        tool, reasons, durationMs: 0,
        canonicalEvidence: buildMissingEvidence(`Required tool "${tool}" was not invoked; no canonical handle available.`)
      });
      continue;
    }

    // (2) Validate the canonical ToolEvidenceHandle from the event.
    //     Fail CLOSED if no handle or invalid handle (pi-experiment-yhec).
    //     Emits TOOL_EVIDENCE_INVALID for all handle-validation failures.
    const rawHandle = readEventEvidenceHandle(event);
    const handleValidation = validateEventHandle(rawHandle, tool, ctx.projectRoot);
    if (!handleValidation.valid) {
      // Wire in the legacy quarantine classifier (zog2.22): classify the shape and
      // attach a bounded structured diagnostic to the failure when the event is a
      // recognised legacy/partial shape. This DOES NOT change the pass/fail outcome —
      // the gate still fails closed with TOOL_EVIDENCE_INVALID.
      const quarantineResult = classifyLegacyToolEvidence(event);
      const legacyQuarantineDiagnostic = quarantineResult.quarantined
        ? quarantineResult.diagnostic
        : undefined;
      failures.push({
        tool,
        kind: VerifierGateBlockKind.TOOL_EVIDENCE_INVALID,
        reasons: handleValidation.errors,
        ...(legacyQuarantineDiagnostic !== undefined ? { legacyQuarantineDiagnostic } : {}),
      });
      perTool.push({
        tool, reasons: handleValidation.errors, durationMs: 0,
        canonicalEvidence: buildMissingEvidence(`Required tool "${tool}" event carries no valid canonical ToolEvidenceHandle (outputFile-only or invalid handle; pi-experiment-yhec).`)
      });
      continue;
    }

    const handle = handleValidation.handle;

    // (3) Classify the handle's runStatus exhaustively + fail closed on non-PASSED.
    const statusClass = classifyRunStatus(handle.runStatus);

    if (statusClass === 'REJECTED') {
      const reasons = [`Required tool "${tool}" did not run to completion (latest tool-result status === REJECTED).`];
      failures.push({ tool, kind: VerifierGateBlockKind.TOOL_REJECTED, reasons });
      perTool.push({ tool, reasons, durationMs: 0, canonicalEvidence: buildCanonicalEvidence(handle) });
      continue;
    }

    if (statusClass === 'UNAVAILABLE') {
      const reasons = [
        `Required tool "${tool}" is UNAVAILABLE (tool binary not found or MCP server module probe failed; status === UNAVAILABLE). ` +
        `The tool did not produce usable output; required-tool satisfaction cannot be met.`
      ];
      failures.push({ tool, kind: VerifierGateBlockKind.TOOL_UNAVAILABLE, reasons });
      perTool.push({ tool, reasons, durationMs: 0, canonicalEvidence: buildCanonicalEvidence(handle) });
      continue;
    }

    if (statusClass === 'UNRECOGNIZED') {
      // Fail CLOSED: unknown, missing, or malformed status — never allow gate passage.
      const statusDisplay = JSON.stringify(handle.runStatus);
      const reasons = [
        `Required tool "${tool}" has an unrecognized run status: ${statusDisplay}. ` +
        `Gate fails closed on any non-PASSED or unknown status (zog2.15 exhaustive handling).`
      ];
      failures.push({ tool, kind: VerifierGateBlockKind.TOOL_STATUS_UNRECOGNIZED, reasons });
      perTool.push({ tool, reasons, durationMs: 0, canonicalEvidence: buildCanonicalEvidence(handle) });
      continue;
    }

    // statusClass === 'PASSED': the tool ran to completion.

    // (4) Integrity validation: schema version, execution boundary, harness
    //     fingerprint, artifact hash/bytes, raw-archive substitution.
    //     Fail CLOSED on any integrity violation with TOOL_EVIDENCE_INVALID.
    //
    //     yp1w reuse: when boundary enforcement is on and the handle's
    //     admittedExecutionBoundary references a different actionId than the
    //     current one, check for a matching requiredToolReuse rule. If found,
    //     validate against the SOURCE action's boundary instead and set
    //     suppliedByActionId on the canonical evidence.
    let effectiveActionId = ctx.actionId;
    let suppliedByActionId: string | undefined;
    const reuseRule = reuseByTool.get(tool);

    if (reuseRule) {
      // A reuse rule is declared for this tool targeting the current action.
      // The event was resolved from the source action — validate against source boundary.
      effectiveActionId = asActionId(reuseRule.sourceActionId);
      suppliedByActionId = reuseRule.sourceActionId;

      // Validate against source action boundary (always strict fingerprint enforcement).
      const reuseIntegrityCheck = validateHandleIntegrity(
        handle,
        tool,
        ctx.beadId,
        ctx.stateId,
        effectiveActionId,
        ctx.currentHarnessFingerprint,
        ctx.enforceExecutionBoundary ?? false
      );
      if (!reuseIntegrityCheck.valid) {
        failures.push({ tool, kind: VerifierGateBlockKind.TOOL_EVIDENCE_INVALID, reasons: reuseIntegrityCheck.errors });
        perTool.push({ tool, reasons: reuseIntegrityCheck.errors, durationMs: 0, canonicalEvidence: buildCanonicalEvidence(handle) });
        continue;
      }
    } else {
      // No reuse rule — validate against the current action boundary (normal path).
      const integrityCheck = validateHandleIntegrity(
        handle,
        tool,
        ctx.beadId,
        ctx.stateId,
        ctx.actionId,
        ctx.currentHarnessFingerprint,
        ctx.enforceExecutionBoundary ?? false
      );
      if (!integrityCheck.valid) {
        failures.push({ tool, kind: VerifierGateBlockKind.TOOL_EVIDENCE_INVALID, reasons: integrityCheck.errors });
        perTool.push({ tool, reasons: integrityCheck.errors, durationMs: 0, canonicalEvidence: buildCanonicalEvidence(handle) });
        continue;
      }
    }

    // Handle passed structural + provenance + integrity validation — record for
    // bundle-gate wiring (dsm2.7: used by callers to construct EvidenceBundle).
    validatedHandles.set(tool, handle);

    // (5) Proceed to verify() lookup. For PRESENCE_ONLY tools (no verify()), the
    //     gate enforces artifact presence. For tools WITH verify(), the verify()
    //     callback is responsible for artifact checks.
    const verify = registry.get(tool);
    if (!verify) {
      // No registered verify() callback (presence-only tool per zog2.8).
      // Implicit presence-only evidence is REMOVED: a durable semantic artifact
      // path (semanticArtifactPath on the handle) is now REQUIRED. Missing artifact
      // paths are NEVER evidence — gate fails CLOSED.
      if (!handle.semanticArtifactPath) {
        const reasons = [
          `Required tool "${tool}" ran (PASSED) but recorded no semantic artifact path (semanticArtifactPath is absent). ` +
          `Implicit presence-only evidence is not admissible (zog2.8). ` +
          `The tool must persist a minimal semantic artifact and record its path in the ToolEvidenceHandle.`
        ];
        failures.push({ tool, kind: VerifierGateBlockKind.TOOL_MISSING_ARTIFACT, reasons });
        perTool.push({ tool, reasons, durationMs: 0, canonicalEvidence: buildCanonicalEvidence(handle, suppliedByActionId) });
        continue;
      }
      // For presence-only tools: validate the semantic artifact is readable on disk.
      const artifactCheck = validateToolEvidenceArtifact(handle);
      if (!artifactCheck.readable) {
        const reasons = [
          `[TOOL_EVIDENCE_INVALID] Required tool "${tool}" semantic artifact path is not readable: ${artifactCheck.error}. ` +
          `Gate fails closed on unreadable artifact paths (pi-experiment-yhec).`
        ];
        failures.push({ tool, kind: VerifierGateBlockKind.TOOL_EVIDENCE_INVALID, reasons });
        perTool.push({ tool, reasons, durationMs: 0, canonicalEvidence: buildCanonicalEvidence(handle, suppliedByActionId) });
        continue;
      }
      // The tool ran and recorded a readable semantic artifact path — presence satisfied with artifact.
      const naReason = suppliedByActionId !== undefined
        ? `no registered verify() callback; semantic artifact present (reused from action "${suppliedByActionId}")`
        : 'no registered verify() callback; semantic artifact present';
      perTool.push({
        tool, verdict: VerifyVerdict.NOT_APPLICABLE,
        reasons: [naReason],
        durationMs: 0,
        canonicalEvidence: buildCanonicalEvidence(handle, suppliedByActionId)
      });
      continue;
    }

    // Run under per-verify isolation: a throw or timeout becomes a FAIL without
    // hanging or crashing the gate (AC5).
    const { result, durationMs, timedOut, threw } = await runIsolatedVerify(verify, verifyContext, options.verifyTimeoutMs);
    perTool.push({
      tool,
      verdict: result.verdict,
      reasons: result.reasons,
      durationMs,
      ...(timedOut ? { timedOut: true } : {}),
      ...(threw ? { threw: true } : {}),
      canonicalEvidence: buildCanonicalEvidence(handle, suppliedByActionId)
    });
    if (result.verdict === VerifyVerdict.FAIL) {
      failures.push({
        tool,
        kind: VerifierGateBlockKind.VERIFY_FAIL,
        verdict: result.verdict,
        reasons: result.reasons,
        failureOutcome: result.failureOutcome
      });
    }
    // PASS / NOT_APPLICABLE: nothing to collect — NOT_APPLICABLE is ignored.
  }

  return {
    pass: failures.length === 0,
    failures,
    rejectMessage: renderRejectMessage(failures),
    perTool,
    validatedHandles,
  };
}
