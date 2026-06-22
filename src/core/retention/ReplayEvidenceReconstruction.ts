/**
 * ReplayEvidenceReconstruction — deterministic replay reconstruction for
 * canonical ToolEvidenceHandle-bearing tool-result events (zog2.21).
 *
 * PURPOSE
 * -------
 * Provides a standalone reconstruction function for determining whether a
 * tool-result event's canonical ToolEvidenceHandle still attests to a valid,
 * intact artifact on disk. Intended for replay and retention consumers (e.g.
 * post-compaction replay pipelines) that need to evaluate event-store snapshots
 * without going through the full verifier gate. This module is NOT called by
 * the verifier gate itself; the gate performs its own integrity checks via
 * validateHandleIntegrity in VerifierGate.ts.
 *
 * AUTHORITY
 * ---------
 * ONLY the canonical ToolEvidenceHandle (data.evidenceHandle) is authoritative.
 * telemetry, log files, tmux transcripts, raw command envelopes, child
 * ToolResultBase payloads, and outputFile path-layout are ALL IGNORED.
 *
 * DETERMINISM
 * -----------
 * The result is fully deterministic — no Date.now(), Math.random(), or
 * non-deterministic ordering. Two calls with the same inputs always produce
 * the same output, making the function safe for replay oracles.
 *
 * QUARANTINE
 * ----------
 * On missing artifact, hash-mismatch, or structural invalidity, the function
 * returns a DETERMINISTIC ReplayEvidenceQuarantine value mirroring
 * VerifierGateBlockKind.TOOL_EVIDENCE_INVALID. The required tool is NOT
 * marked satisfied and is NOT silently dropped.
 *
 * INTEGRITY REUSE
 * ---------------
 * Integrity checks mirror those in VerifierGate (validateHandleIntegrity /
 * validateToolEvidenceHandle) to avoid drift between gate and replay logic.
 */

import * as crypto from 'node:crypto';
import * as nodeFs from 'node:fs';
import {
  validateToolEvidenceHandle,
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
  type ToolEvidenceHandle,
} from '../ToolEvidenceHandle.js';
import type { DomainEvent } from '../EventStoreTypes.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * The required tool was reconstructed as SATISFIED from the canonical handle.
 * The handle passed structural validation and all on-disk integrity checks.
 */
export interface ReplayEvidenceSatisfied {
  readonly kind: 'SATISFIED';
  readonly tool: string;
  readonly handle: ToolEvidenceHandle;
}

/**
 * The required tool could NOT be reconstructed — the handle is invalid, the
 * artifact is missing, or an integrity check failed. The tool is NOT satisfied.
 *
 * Mirrors VerifierGateBlockKind.TOOL_EVIDENCE_INVALID.
 * All diagnostics are BOUNDED (no raw artifact bytes, deterministic ordering).
 */
export interface ReplayEvidenceQuarantine {
  readonly kind: 'QUARANTINE';
  readonly tool: string;
  /** Deterministic, bounded diagnostics (no raw bytes, sorted for determinism). */
  readonly errors: readonly string[];
  /**
   * Reason code mirroring VerifierGateBlockKind for callers that need to
   * map this back to gate classification.
   */
  readonly gateBlockKind: 'TOOL_EVIDENCE_INVALID';
}

export type ReplayEvidenceResult = ReplayEvidenceSatisfied | ReplayEvidenceQuarantine;

/**
 * Gate context required for execution-boundary and harness-fingerprint checks.
 * Mirrors the parameters accepted by validateHandleIntegrity in VerifierGate.ts.
 */
export interface ReplayGateContext {
  readonly beadId: string;
  readonly stateId: string;
  readonly actionId: string;
  /** When provided, the handle's admittedHarnessFingerprint must match. */
  readonly currentHarnessFingerprint?: string;
  /**
   * When true, the handle's admittedExecutionBoundary is enforced against
   * the (beadId, stateId, actionId) triple. Default: true.
   */
  readonly enforceExecutionBoundary?: boolean;
}

/**
 * Injectable filesystem interface for testing (avoids real-disk coupling in unit tests).
 * Default is node:fs.
 */
export interface ReplayFs {
  statSync(path: string): { size: number };
  readFileSync(path: string): Buffer;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Reconstruct required-tool satisfaction from a tool-result event's canonical
 * ToolEvidenceHandle.
 *
 * Algorithm:
 *   1. Read data.evidenceHandle from the event. If absent → QUARANTINE.
 *   2. Structurally validate the handle (validateToolEvidenceHandle).
 *      If invalid → QUARANTINE with validation errors.
 *   3. Check schemaVersion === TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION.
 *      If mismatch → QUARANTINE.
 *   4. Check admittedExecutionBoundary matches the gate context (when enforced).
 *   5. Check admittedHarnessFingerprint (when currentHarnessFingerprint provided).
 *   6. If semanticArtifactPath is present AND the handle attests to sha256/bytes:
 *      a. File must exist on disk.
 *      b. sha256 must match semanticArtifactSha256 (when declared).
 *      c. byte count must match semanticArtifactBytes (when declared).
 *      Missing/mismatch → QUARANTINE.
 *   7. All checks pass → SATISFIED.
 *
 * Only data.evidenceHandle is authoritative. outputFile, toolResult.outputFile,
 * telemetry fields, and any other path-layout fields are IGNORED.
 *
 * @param event   — the tool-result DomainEvent from the event store.
 * @param tool    — the required tool name (used for error messages).
 * @param ctx     — gate context for boundary + fingerprint checks.
 * @param fs      — injectable filesystem (default: node:fs for real-disk reads).
 */
export function reconstructReplayEvidence(
  event: DomainEvent,
  tool: string,
  ctx: ReplayGateContext,
  fs: ReplayFs = nodeFs,
): ReplayEvidenceResult {
  const data = isRecord(event.data) ? event.data : {};

  // Step 1: evidenceHandle must be present.
  const rawHandle = data['evidenceHandle'];
  if (rawHandle === undefined || rawHandle === null) {
    return quarantine(tool, [
      `[TOOL_EVIDENCE_INVALID] tool "${tool}" event carries no canonical ToolEvidenceHandle ` +
      `(outputFile-only event, command envelope, or child ToolResultBase record). ` +
      `Only events with a validated evidenceHandle field are admissible (zog2.21 replay).`
    ]);
  }

  // Step 2: structural validation (no disk I/O).
  const validationResult = validateToolEvidenceHandle(rawHandle, { expectedToolName: tool });
  if (!validationResult.valid) {
    // Filter out the semanticArtifactPath-required-for-PASSED error (mirrors gate logic).
    const relevantErrors = validationResult.errors.filter(e =>
      !e.startsWith('semanticArtifactPath: required for PASSED runs')
    );
    if (relevantErrors.length > 0) {
      return quarantine(tool, [
        `[TOOL_EVIDENCE_INVALID] tool "${tool}" evidenceHandle failed canonical validation: ` +
        relevantErrors.sort().join('; ')
      ]);
    }
    // The only failure was the semanticArtifactPath-required check — reconstruct handle manually.
    // (mirrors the same pattern in VerifierGate.validateEventHandle)
  }

  // Extract handle (either from successful validation or reconstruct for the
  // semanticArtifactPath-only failure case above).
  let handle: ToolEvidenceHandle;
  if (validationResult.valid) {
    handle = validationResult.handle;
  } else {
    // Only the semanticArtifactPath-required error remained — reconstruct safely.
    const raw = rawHandle as Record<string, unknown>;
    handle = {
      schemaVersion: raw['schemaVersion'] as string,
      toolName: raw['toolName'] as string,
      invocationId: raw['invocationId'] as string,
      runStatus: raw['runStatus'] as ToolEvidenceHandle['runStatus'],
      ...(raw['failureCategory'] !== undefined ? { failureCategory: raw['failureCategory'] as ToolEvidenceHandle['failureCategory'] } : {}),
      toolOutputRoot: raw['toolOutputRoot'] as string,
      summaryMode: raw['summaryMode'] as ToolEvidenceHandle['summaryMode'],
      ...(raw['noSummaryReason'] !== undefined ? { noSummaryReason: raw['noSummaryReason'] as string } : {}),
      admittedHarnessFingerprint: raw['admittedHarnessFingerprint'] as string,
      admittedExecutionBoundary: raw['admittedExecutionBoundary'] as string,
    };
  }

  // Step 3–5: integrity checks via shared helper.
  const integrityErrors = checkHandleIntegrity(handle, tool, ctx);
  if (integrityErrors.length > 0) {
    return quarantine(tool, integrityErrors);
  }

  // Step 6: on-disk artifact integrity (when semanticArtifactPath is present and attested).
  if (handle.semanticArtifactPath) {
    const artifactErrors = checkArtifactIntegrity(handle, tool, fs);
    if (artifactErrors.length > 0) {
      return quarantine(tool, artifactErrors);
    }
  }

  // All checks passed.
  return { kind: 'SATISFIED', tool, handle };
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function quarantine(tool: string, errors: string[]): ReplayEvidenceQuarantine {
  return {
    kind: 'QUARANTINE',
    tool,
    // Sort for determinism — callers comparing results across runs must get the same order.
    errors: [...errors].sort(),
    gateBlockKind: 'TOOL_EVIDENCE_INVALID',
  };
}

/**
 * Check schemaVersion, admittedExecutionBoundary, and admittedHarnessFingerprint.
 * Mirrors VerifierGate.validateHandleIntegrity steps (1)–(3), without the
 * artifact disk-read (step 4+), which is done separately in checkArtifactIntegrity.
 */
function checkHandleIntegrity(
  handle: ToolEvidenceHandle,
  tool: string,
  ctx: ReplayGateContext,
): string[] {
  const errors: string[] = [];

  // (1) Schema version.
  if (handle.schemaVersion !== TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION) {
    errors.push(
      `[TOOL_EVIDENCE_INVALID] tool "${tool}" handle schemaVersion mismatch: ` +
      `expected "${TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION}", got "${handle.schemaVersion}". ` +
      `The handle was produced by an incompatible schema version; reject.`
    );
  }

  // (2) Execution boundary (enforced by default).
  const shouldCheckBoundary = ctx.enforceExecutionBoundary !== false || ctx.currentHarnessFingerprint !== undefined;
  if (shouldCheckBoundary) {
    const expectedBoundary = `bead:${ctx.beadId}/state:${ctx.stateId}/action:${ctx.actionId}`;
    if (handle.admittedExecutionBoundary !== expectedBoundary) {
      errors.push(
        `[TOOL_EVIDENCE_INVALID] tool "${tool}" handle admittedExecutionBoundary mismatch: ` +
        `expected "${expectedBoundary}", got "${handle.admittedExecutionBoundary}". ` +
        `The handle was produced in a different execution context (cross-context reuse); reject.`
      );
    }
  }

  // (3) Harness fingerprint.
  if (ctx.currentHarnessFingerprint !== undefined &&
      handle.admittedHarnessFingerprint !== ctx.currentHarnessFingerprint) {
    errors.push(
      `[TOOL_EVIDENCE_INVALID] tool "${tool}" handle admittedHarnessFingerprint mismatch: ` +
      `handle was produced by fingerprint "${handle.admittedHarnessFingerprint.slice(0, 20)}..." ` +
      `but current harness fingerprint is "${ctx.currentHarnessFingerprint.slice(0, 20)}...". ` +
      `Stale fingerprint — the handle was produced by a different harness version; reject.`
    );
  }

  return errors;
}

/**
 * Check on-disk artifact integrity for handles with integrity attestation.
 * Mirrors VerifierGate.validateHandleIntegrity steps (4)–(7).
 *
 * Only runs when semanticArtifactPath is present.
 * Only checks sha256/bytes when the handle declares them (hasIntegrityAttestation).
 * Raw archive substitution check is also included (step 7).
 */
function checkArtifactIntegrity(
  handle: ToolEvidenceHandle,
  tool: string,
  fs: ReplayFs,
): string[] {
  const errors: string[] = [];
  const artifactPath = handle.semanticArtifactPath!;

  // (7) Raw archive substitution check.
  if (
    handle.rawTransportArchivePaths !== undefined &&
    handle.rawTransportArchivePaths.includes(artifactPath)
  ) {
    errors.push(
      `[TOOL_EVIDENCE_INVALID] tool "${tool}" semanticArtifactPath is a raw transport archive path. ` +
      `rawTransportArchivePaths must not be used as the semantic artifact path (raw archive substitution rejected). ` +
      `The semantic artifact must be a distinct schema-owned output file.`
    );
    return errors;
  }

  // (4)–(6) Only run when the handle attests to sha256 or bytes (mirrors gate logic).
  const hasIntegrityAttestation =
    handle.semanticArtifactSha256 !== undefined || handle.semanticArtifactBytes !== undefined;

  if (hasIntegrityAttestation) {
    // (4) File existence.
    let fileStats: { size: number } | undefined;
    try {
      fileStats = fs.statSync(artifactPath);
    } catch {
      errors.push(
        `[TOOL_EVIDENCE_INVALID] tool "${tool}" semanticArtifactPath does not exist on disk: ` +
        `"${artifactPath}". The artifact was deleted or never written; reject.`
      );
      return errors;
    }

    if (fileStats) {
      // (6) Byte count.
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

      // (5) SHA-256.
      if (handle.semanticArtifactSha256 !== undefined) {
        try {
          const contents = fs.readFileSync(artifactPath);
          const actualSha256 = 'sha256:' + crypto.createHash('sha256').update(contents).digest('hex');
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

  return errors;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
