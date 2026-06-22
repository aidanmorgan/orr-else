/**
 * NativeExtensionHandleAssembler — canonical evidence handle for gate-satisfying
 * native Pi extension tools (zog2.10).
 *
 * SCOPE
 * -----
 * Gate-satisfying native extension tools (semantics='gateSatisfying', i.e.
 * non-observeOnly EXTENSION_TOOL entries) must emit a canonical ToolEvidenceHandle
 * on the TOOL_RESULT path so VerifierGate can admit their evidence.  This module
 * provides:
 *
 *   1. assembleNativeExtensionHandle() — persist the Pi tool result as the
 *      semantic artifact and build a canonical handle for PASSED runs.
 *   2. buildRejectedNativeExtensionHandle() — build a REJECTED handle for
 *      FAILED / short-circuit native runs.
 *
 * DESIGN
 * ------
 * Mirrors src/tools/builtin_handles.ts (assembleAndWriteBuiltInHandle /
 * buildRejectedBuiltInHandle) for the native-observed path.  Reuses
 * resolveBuiltInExecutionIdentity() — the identity resolver is shared because
 * both paths live in the same worker process and read the same env vars.
 *
 * The handle satisfies validateToolEvidenceHandle() (the same contract VerifierGate
 * enforces).  Native tools that cannot produce a valid handle are recorded as
 * REJECTED (status REJECTED) so the verifier gate sees REJECTED, not a raw summary.
 *
 * FORBIDDEN
 * ---------
 *   - Generating RTK summaries (native tools use summaryMode:'none' — no TS summarizer
 *     owns the Pi tool output shape in the harness).
 *   - Hard-coding schema types for specific extension tools.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import {
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
  type ToolEvidenceHandle,
} from '../core/ToolEvidenceHandle.js';
import { resolveBuiltInExecutionIdentity } from '../tools/builtin_handles.js';

// ---------------------------------------------------------------------------
// Artifact filename for native extension tool semantic artifact
// ---------------------------------------------------------------------------

/** Filename written by assembleNativeExtensionHandle(). */
export const NATIVE_EXTENSION_EVIDENCE_FILE_NAME = 'native-extension-evidence.json';

// ---------------------------------------------------------------------------
// Assembler (PASSED path)
// ---------------------------------------------------------------------------

/**
 * Persist a Pi tool result as the semantic artifact for a gate-satisfying native
 * extension tool and build a canonical ToolEvidenceHandle.
 *
 * The artifact is written to `outputDir/native-extension-evidence.json`.
 * The handle's semanticArtifactPath points to the written file.
 *
 * On any write error the handle is returned without semanticArtifactPath/bytes/sha256
 * (storage failure must never block the observer path) — the gate will then treat it
 * as REJECTED (missing artifact = fail closed, consistent with zog2.8).
 */
export function assembleNativeExtensionHandle(params: {
  toolName: string;
  invocationId: string;
  outputDir: string;
  /** Summarized Pi tool result (from summarizeForEvent). */
  resultSummary: unknown;
  /** dsm2.8 mutation record (may be undefined for non-mutating tools). */
  mutationRecord?: unknown;
}): ToolEvidenceHandle {
  const identity = resolveBuiltInExecutionIdentity();
  const handleFilePath = path.join(params.outputDir, NATIVE_EXTENSION_EVIDENCE_FILE_NAME);

  // Build the preliminary handle (no self-referential sha/bytes yet).
  const preliminary: ToolEvidenceHandle = {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: params.toolName,
    invocationId: params.invocationId,
    runStatus: 'PASSED',
    semanticArtifactPath: handleFilePath,
    toolOutputRoot: identity.toolOutputRoot,
    summaryMode: 'none',
    noSummaryReason: 'native-extension-tool: Pi tool output is observation-only; no harness TypeScript RTK summarizer owns this tool',
    admittedHarnessFingerprint: identity.admittedHarnessFingerprint,
    admittedExecutionBoundary: identity.admittedExecutionBoundary,
  };

  // Build the artifact payload (the semantic artifact content — not the handle itself yet).
  const artifactPayload = {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: params.toolName,
    invocationId: params.invocationId,
    resultSummary: params.resultSummary,
    ...(params.mutationRecord !== undefined ? { mutationRecord: params.mutationRecord } : {}),
    admittedHarnessFingerprint: identity.admittedHarnessFingerprint,
    admittedExecutionBoundary: identity.admittedExecutionBoundary,
  };

  try {
    const artifactContent = JSON.stringify(artifactPayload, null, 2);
    const sha256 = createHash('sha256').update(artifactContent).digest('hex');
    const finalHandle: ToolEvidenceHandle = {
      ...preliminary,
      semanticArtifactBytes: Buffer.byteLength(artifactContent, 'utf8'),
      semanticArtifactSha256: sha256,
    };
    fs.mkdirSync(params.outputDir, { recursive: true });
    fs.writeFileSync(handleFilePath, artifactContent, 'utf8');
    return finalHandle;
  } catch {
    // Write failed — return handle without byte/sha256 (file may not exist).
    // VerifierGate will treat missing artifact as fail-closed (zog2.8).
    return preliminary;
  }
}

// ---------------------------------------------------------------------------
// Rejected handle builder (FAILED path)
// ---------------------------------------------------------------------------

/**
 * Build a canonical ToolEvidenceHandle for a REJECTED gate-satisfying native
 * extension tool invocation.
 *
 * Used when: (a) the Pi tool result is an error, (b) the artifact write fails
 * with no recovery path, or (c) the handle cannot be assembled.
 */
export function buildRejectedNativeExtensionHandle(params: {
  toolName: string;
  invocationId: string;
  noSummaryReason: string;
  failureCategory?: 'INPUT' | 'INFRA' | 'TRANSPORT' | 'TIMEOUT';
}): ToolEvidenceHandle {
  const identity = resolveBuiltInExecutionIdentity();
  return {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: params.toolName,
    invocationId: params.invocationId,
    runStatus: 'REJECTED',
    ...(params.failureCategory ? { failureCategory: params.failureCategory } : {}),
    toolOutputRoot: identity.toolOutputRoot,
    summaryMode: 'none',
    noSummaryReason: params.noSummaryReason,
    admittedHarnessFingerprint: identity.admittedHarnessFingerprint,
    admittedExecutionBoundary: identity.admittedExecutionBoundary,
  };
}
