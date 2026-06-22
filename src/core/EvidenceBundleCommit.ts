/**
 * pi-experiment-dsm2.7: Evidence-bundle commit protocol.
 *
 * DESIGN
 * ------
 * Progress-visible events (ROUTE_EVENT_EMITTED via applyV2RouteEvent,
 * STATE_TRANSITION_APPLIED) must only become authoritative AFTER their
 * referenced evidence bundle is durably written and cross-checked.
 *
 * This module provides:
 *   - EvidenceBundle: unified type for all cross-check inputs.
 *   - EvidenceBundleQuarantineReason: deterministic failure taxonomy.
 *   - crossCheckEvidenceBundle(): fail-closed bundle validator.
 *   - commitEvidenceBundle(): atomic write-then-cross-check-then-record.
 *   - isEvidenceBundleComplete(): replay-side predicate.
 *
 * CRASH RECOVERY
 * --------------
 * A crash between artifact write and event write recovers into either:
 *   (a) A complete authoritative record (bundle + progress event both durable).
 *   (b) A non-progress orphan diagnostic (EVIDENCE_BUNDLE_QUARANTINED only).
 * Replay/projection ignores events whose referenced bundle is incomplete
 * (hash/byte/schema-mismatched, stale-fingerprint, boundary-mismatched).
 *
 * DETERMINISM
 * -----------
 * No Date.now() or Math.random() in any cross-check or commit path.
 * Fingerprints use existing deterministic helpers (sha256 prefix).
 *
 * LAYERING
 * --------
 * Reuses:
 *   - loadValidatedManifest (ArtifactManifest.ts) — artifact + manifest cross-check.
 *   - validateToolEvidenceHandle (ToolEvidenceHandle.ts) — handle shape + provenance.
 *   - schemaRegistry (SchemaRegistry.ts) — content schema validation.
 *   - DomainEventName.EVIDENCE_BUNDLE_QUARANTINED — diagnostic event type.
 *
 * Does NOT import:
 *   - FlowManager (avoids SchemaRegistry cycle through domain types).
 *   - extension.ts (wired optionally by callers).
 */

import * as fs from 'node:fs';
import { DomainEventName } from '../constants/domain.js';
import {
  loadValidatedManifest,
} from './ArtifactManifest.js';
import {
  validateToolEvidenceHandle,
  type ToolEvidenceHandle,
} from './ToolEvidenceHandle.js';
import { schemaRegistry } from './SchemaRegistry.js';

// ---------------------------------------------------------------------------
// Evidence bundle input
// ---------------------------------------------------------------------------

/**
 * All evidence inputs required for a bundle cross-check.
 *
 * Unifies:
 *   - The canonical ToolEvidenceHandle (path/sha256/byteCount/schemaId/
 *     admittedHarnessFingerprint/admittedExecutionBoundary/verifierVerdict)
 *   - The artifact manifest path and id (for loadValidatedManifest cross-check)
 *   - The content schema id for artifact payload validation (when present)
 */
export interface EvidenceBundle {
  /**
   * Deterministic, stable identifier for this bundle (e.g. a sha256 prefix of
   * the artifact path + invocationId). Used in the EVIDENCE_BUNDLE_QUARANTINED
   * diagnostic event. MUST NOT be a runtime UUID — must be deterministic.
   */
  readonly bundleId: string;

  /**
   * The canonical tool evidence handle for this invocation.
   * Must pass validateToolEvidenceHandle() (structural + provenance checks).
   */
  readonly handle: ToolEvidenceHandle;

  /**
   * Absolute path to the semantic artifact file on disk.
   * Must exist and match the manifest's byteCount + sha256.
   */
  readonly artifactPath: string;

  /**
   * Optional: the content schema id for schema-validation of the artifact payload.
   * When present, the artifact content is parsed as JSON and validated against
   * the registered schema. When absent, no content schema validation is performed.
   */
  readonly contentSchemaId?: string;

  /**
   * Optional: the expected manifest id (manifest.artifactId) for cross-checking.
   * When present, the loaded manifest's artifactId must match this value.
   */
  readonly expectedManifestArtifactId?: string;
}

// ---------------------------------------------------------------------------
// Bundle cross-check dependencies (injected for testability)
// ---------------------------------------------------------------------------

/**
 * External dependencies for bundle cross-checking.
 * All are injected so the cross-check function is pure + testable.
 */
export interface EvidenceBundleDeps {
  /**
   * The current harness fingerprint to compare against
   * handle.admittedHarnessFingerprint (stale-fingerprint check).
   * Must be a deterministic, stable string.
   *
   * When absent (undefined), the fingerprint check is skipped. This is correct
   * for coordinator-side callers that do not compute build provenance (the
   * coordinator's admittedHarnessFingerprint is only set in worker mode).
   */
  readonly currentHarnessFingerprint?: string;

  /**
   * The expected execution boundary ref (e.g. 'bead:B1/state:S1/action:A1')
   * to compare against handle.admittedExecutionBoundary (boundary-mismatch check).
   */
  readonly executionBoundaryRef: string;

  /**
   * When true, the verifier verdict MUST be 'PASS' on the handle.
   * When false (default), the verifier verdict check is skipped.
   */
  readonly requireVerifierPass?: boolean;
}

// ---------------------------------------------------------------------------
// Quarantine reason taxonomy
// ---------------------------------------------------------------------------

/**
 * Deterministic reason why a bundle cross-check failed.
 *
 * MISSING_ARTIFACT      — artifact file does not exist on disk.
 * MISSING_MANIFEST      — manifest sidecar does not exist or cannot be read.
 * HASH_MISMATCH         — artifact sha256 does not match manifest record.
 * BYTE_MISMATCH         — artifact byteCount does not match manifest record.
 * SCHEMA_INVALID        — artifact content fails schema validation (contentSchemaId).
 * STALE_FINGERPRINT     — handle.admittedHarnessFingerprint != currentHarnessFingerprint.
 * BOUNDARY_MISMATCH     — handle.admittedExecutionBoundary != executionBoundaryRef.
 * MISSING_VERDICT       — verifierVerdict is absent or not 'PASS' when requireVerifierPass.
 * HANDLE_INVALID        — handle fails validateToolEvidenceHandle() structural check.
 */
export type EvidenceBundleQuarantineReason =
  | 'MISSING_ARTIFACT'
  | 'MISSING_MANIFEST'
  | 'HASH_MISMATCH'
  | 'BYTE_MISMATCH'
  | 'SCHEMA_INVALID'
  | 'STALE_FINGERPRINT'
  | 'BOUNDARY_MISMATCH'
  | 'MISSING_VERDICT'
  | 'HANDLE_INVALID';

// ---------------------------------------------------------------------------
// Quarantine diagnostic payload
// ---------------------------------------------------------------------------

/**
 * Payload for EVIDENCE_BUNDLE_QUARANTINED events.
 * Identity-only (no raw bodies — AC1 anti-prose principle).
 */
export interface EvidenceBundleQuarantinedPayload {
  /** Deterministic bundle identifier. */
  readonly bundleId: string;
  /** The progress-visible event type that was suppressed. */
  readonly eventType: string;
  /** Deterministic reason for quarantine. */
  readonly reason: EvidenceBundleQuarantineReason;
  /** Last durable step that completed before the failure. */
  readonly lastDurableStep: string;
  /** Execution boundary context (bead/state/action). */
  readonly executionBoundaryRef: string;
  /** Optional: artifact path identity ref (no raw body). */
  readonly artifactPath?: string;
  /** Optional: manifest artifact id identity ref. */
  readonly manifestId?: string;
  /** Optional: content schema id being validated. */
  readonly schemaId?: string;
  /** Optional: bead identity. */
  readonly beadId?: string;
  /** Optional: state identity. */
  readonly stateId?: string;
  /** Optional: action identity. */
  readonly actionId?: string;
}

// ---------------------------------------------------------------------------
// Cross-check result
// ---------------------------------------------------------------------------

/** Bundle cross-check passed — all checks succeeded. */
export type BundleCheckComplete = { readonly complete: true };

/** Bundle cross-check failed — includes quarantine reason and diagnostic. */
export type BundleCheckIncomplete = {
  readonly complete: false;
  readonly reason: EvidenceBundleQuarantineReason;
  readonly lastDurableStep: string;
  readonly diagnostic: string;
};

export type BundleCheckResult = BundleCheckComplete | BundleCheckIncomplete;

// ---------------------------------------------------------------------------
// Minimal event store interface for commitEvidenceBundle
// ---------------------------------------------------------------------------

/**
 * Minimal event store interface required by commitEvidenceBundle.
 * Uses only record() — no read-side access needed.
 */
export interface EvidenceBundleStore {
  record(event: string, data: unknown): Promise<void>;
}

// ---------------------------------------------------------------------------
// Core: crossCheckEvidenceBundle
// ---------------------------------------------------------------------------

/**
 * Cross-check an evidence bundle against its dependencies.
 *
 * Fail-closed: returns complete:false with the first failure reason.
 * Does NOT throw on expected failure scenarios (missing files, mismatches).
 *
 * Check order (load-bearing — alters quarantine reason emitted):
 *   1. Handle structural + provenance validity (HANDLE_INVALID).
 *   2. Artifact file existence (MISSING_ARTIFACT).
 *   3. Manifest load + artifact integrity (MISSING_MANIFEST, HASH_MISMATCH, BYTE_MISMATCH).
 *   4. Content schema validation when contentSchemaId present (SCHEMA_INVALID).
 *   5. Harness fingerprint match (STALE_FINGERPRINT).
 *   6. Execution boundary match (BOUNDARY_MISMATCH).
 *   7. Verifier verdict when requireVerifierPass (MISSING_VERDICT).
 *
 * DETERMINISTIC: no Date.now() or Math.random(). Pure function of inputs.
 *
 * @param bundle  The evidence bundle to check.
 * @param deps    Current harness fingerprint + execution boundary + verifier flag.
 */
export function crossCheckEvidenceBundle(
  bundle: EvidenceBundle,
  deps: EvidenceBundleDeps
): BundleCheckResult {
  // STEP 1: Handle structural + provenance validity.
  const handleResult = validateToolEvidenceHandle(bundle.handle);
  if (!handleResult.valid) {
    return {
      complete: false,
      reason: 'HANDLE_INVALID',
      lastDurableStep: 'none',
      diagnostic: `handle validation failed: ${handleResult.errors.join('; ')}`
    };
  }

  // STEP 2: Artifact file existence check.
  if (!fs.existsSync(bundle.artifactPath)) {
    return {
      complete: false,
      reason: 'MISSING_ARTIFACT',
      lastDurableStep: 'none',
      diagnostic: `artifact does not exist: ${bundle.artifactPath}`
    };
  }

  // STEP 3: Manifest load + artifact integrity (hash + byte cross-check).
  const manifestResult = loadValidatedManifest(bundle.artifactPath, undefined, true);
  if (!manifestResult.valid) {
    // Distinguish between missing manifest and hash/byte mismatch.
    const firstDiag = manifestResult.diagnostics[0];
    let reason: EvidenceBundleQuarantineReason = 'MISSING_MANIFEST';
    if (firstDiag) {
      if (firstDiag.kind === 'hash_mismatch') {
        reason = 'HASH_MISMATCH';
      } else if (firstDiag.kind === 'byte_mismatch' || firstDiag.kind === 'truncated') {
        reason = 'BYTE_MISMATCH';
      } else if (firstDiag.kind !== 'missing_manifest') {
        reason = 'MISSING_MANIFEST';
      }
    }
    return {
      complete: false,
      reason,
      lastDurableStep: reason === 'MISSING_MANIFEST' ? 'artifact_written' : 'manifest_written',
      diagnostic: manifestResult.errors.join('; ')
    };
  }

  const manifest = manifestResult.manifest;

  // Manifest id cross-check (when expectedManifestArtifactId provided).
  if (
    bundle.expectedManifestArtifactId !== undefined &&
    manifest.artifactId !== bundle.expectedManifestArtifactId
  ) {
    return {
      complete: false,
      reason: 'MISSING_MANIFEST',
      lastDurableStep: 'manifest_written',
      diagnostic: `manifest.artifactId "${manifest.artifactId}" does not match expected "${bundle.expectedManifestArtifactId}"`
    };
  }

  // STEP 4: Content schema validation (only when bundle.contentSchemaId is explicitly provided).
  // We do NOT fall back to manifest.contentSchemaId here — the manifest's schema id
  // describes what the artifact IS, not a cross-check gate. Explicit bundle.contentSchemaId
  // means the caller is asserting "this artifact must be valid against this schema right now".
  const schemaId = bundle.contentSchemaId;
  if (schemaId && schemaId.length > 0) {
    // Try to get the validator from the schema registry.
    // If the schema is not registered we fail closed (SCHEMA_INVALID).
    let validateFn: ((data: unknown) => boolean) | undefined;
    try {
      validateFn = schemaRegistry.getValidator(schemaId);
    } catch {
      return {
        complete: false,
        reason: 'SCHEMA_INVALID',
        lastDurableStep: 'manifest_written',
        diagnostic: `content schema "${schemaId}" is not registered in SchemaRegistry`
      };
    }

    // Parse artifact content as JSON.
    let artifactContent: unknown;
    try {
      const raw = fs.readFileSync(bundle.artifactPath, 'utf8');
      artifactContent = JSON.parse(raw);
    } catch (err) {
      return {
        complete: false,
        reason: 'SCHEMA_INVALID',
        lastDurableStep: 'manifest_written',
        diagnostic: `failed to parse artifact as JSON for schema validation: ${String(err)}`
      };
    }

    // Validate content against the schema.
    const valid = validateFn(artifactContent);
    if (!valid) {
      return {
        complete: false,
        reason: 'SCHEMA_INVALID',
        lastDurableStep: 'manifest_written',
        diagnostic: `artifact content failed schema validation against "${schemaId}"`
      };
    }
  }

  // STEP 5: Harness fingerprint match. Skipped when currentHarnessFingerprint is absent
  // (coordinator-mode callers that do not compute build provenance).
  if (deps.currentHarnessFingerprint !== undefined &&
      bundle.handle.admittedHarnessFingerprint !== deps.currentHarnessFingerprint) {
    return {
      complete: false,
      reason: 'STALE_FINGERPRINT',
      lastDurableStep: 'cross_check',
      diagnostic: `admittedHarnessFingerprint "${bundle.handle.admittedHarnessFingerprint}" does not match current "${deps.currentHarnessFingerprint}"`
    };
  }

  // STEP 6: Execution boundary match.
  if (bundle.handle.admittedExecutionBoundary !== deps.executionBoundaryRef) {
    return {
      complete: false,
      reason: 'BOUNDARY_MISMATCH',
      lastDurableStep: 'cross_check',
      diagnostic: `admittedExecutionBoundary "${bundle.handle.admittedExecutionBoundary}" does not match expected "${deps.executionBoundaryRef}"`
    };
  }

  // STEP 7: Verifier verdict check (when requireVerifierPass).
  if (deps.requireVerifierPass) {
    if (bundle.handle.verifierVerdict !== 'PASS') {
      return {
        complete: false,
        reason: 'MISSING_VERDICT',
        lastDurableStep: 'cross_check',
        diagnostic: `verifierVerdict is "${bundle.handle.verifierVerdict ?? 'absent'}" but PASS is required`
      };
    }
  }

  return { complete: true };
}

// ---------------------------------------------------------------------------
// Core: commitEvidenceBundle
// ---------------------------------------------------------------------------

/**
 * Result of commitEvidenceBundle.
 */
export interface CommitEvidenceBundleResult {
  /**
   * true — the bundle cross-check passed and the progress-visible event was recorded.
   * false — the bundle cross-check failed; EVIDENCE_BUNDLE_QUARANTINED was recorded instead.
   */
  readonly committed: boolean;
  /** Defined when committed === false. */
  readonly reason?: EvidenceBundleQuarantineReason;
}

/**
 * Atomic evidence-bundle commit protocol.
 *
 * Steps:
 *   1. Run crossCheckEvidenceBundle().
 *   2. If complete: record the progress-visible event in the store. Return committed:true.
 *   3. If incomplete: record EVIDENCE_BUNDLE_QUARANTINED (non-progress). Return committed:false.
 *
 * The progress-visible event is ONLY recorded after a successful cross-check.
 * A crash between artifact write and event write recovers via this function:
 *   - If the bundle is complete, the progress event is written and committed.
 *   - If the bundle is incomplete, only the INFORMATIONAL diagnostic is written.
 *
 * DETERMINISTIC: no Date.now() or Math.random().
 *
 * @param bundle       The evidence bundle to cross-check.
 * @param progressEventType  The DomainEventName of the progress-visible event to record.
 * @param progressPayload    The payload for the progress-visible event.
 * @param store        The event store to record into.
 * @param deps         Cross-check dependencies (fingerprint, boundary, verifier flag).
 */
export async function commitEvidenceBundle(
  bundle: EvidenceBundle,
  progressEventType: string,
  progressPayload: unknown,
  store: EvidenceBundleStore,
  deps: EvidenceBundleDeps
): Promise<CommitEvidenceBundleResult> {
  const checkResult = crossCheckEvidenceBundle(bundle, deps);

  if (checkResult.complete) {
    // Bundle is fully durable and cross-checked — record the progress event.
    await store.record(progressEventType, progressPayload);
    return { committed: true };
  }

  // Bundle is incomplete — record the INFORMATIONAL diagnostic instead.
  const handle = bundle.handle;
  const diagnosticPayload: EvidenceBundleQuarantinedPayload = {
    bundleId: bundle.bundleId,
    eventType: progressEventType,
    reason: checkResult.reason,
    lastDurableStep: checkResult.lastDurableStep,
    executionBoundaryRef: deps.executionBoundaryRef,
    artifactPath: bundle.artifactPath,
    ...(bundle.expectedManifestArtifactId !== undefined
      ? { manifestId: bundle.expectedManifestArtifactId }
      : {}),
    ...(bundle.contentSchemaId !== undefined ? { schemaId: bundle.contentSchemaId } : {}),
    ...(typeof handle.toolName === 'string' ? {} : {}),
    // Extract bead/state/action from admittedExecutionBoundary for context.
    ...extractBoundaryContext(handle.admittedExecutionBoundary),
  };

  await store.record(DomainEventName.EVIDENCE_BUNDLE_QUARANTINED, diagnosticPayload);

  return { committed: false, reason: checkResult.reason };
}

// ---------------------------------------------------------------------------
// Replay predicate: isEvidenceBundleComplete
// ---------------------------------------------------------------------------

/**
 * Replay-side predicate: is the evidence bundle referenced by a progress event complete?
 *
 * Re-runs crossCheckEvidenceBundle() against the current harness fingerprint and
 * execution boundary. Returns true only when all cross-checks pass.
 *
 * Used by replay/projection to decide whether a progress-visible event's
 * referenced bundle is complete enough to count as authoritative. Events whose
 * bundle fails this check are treated as non-progress orphan diagnostics.
 *
 * DETERMINISTIC: pure function of on-disk state + deps. No Date.now()/Math.random().
 *
 * @param bundle  The evidence bundle to re-check.
 * @param deps    Current harness fingerprint + execution boundary + verifier flag.
 */
export function isEvidenceBundleComplete(
  bundle: EvidenceBundle,
  deps: EvidenceBundleDeps
): boolean {
  const result = crossCheckEvidenceBundle(bundle, deps);
  return result.complete;
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

/**
 * Extract bead/state/action identity from an admittedExecutionBoundary string.
 * Format: 'bead:<id>/state:<id>/action:<id>'
 * Returns partial record with only the fields present.
 */
function extractBoundaryContext(
  boundary: string
): { beadId?: string; stateId?: string; actionId?: string } {
  const result: { beadId?: string; stateId?: string; actionId?: string } = {};
  const beadMatch = /bead:([^/]+)/.exec(boundary);
  const stateMatch = /state:([^/]+)/.exec(boundary);
  const actionMatch = /action:([^/]+)/.exec(boundary);
  if (beadMatch?.[1]) result.beadId = beadMatch[1];
  if (stateMatch?.[1]) result.stateId = stateMatch[1];
  if (actionMatch?.[1]) result.actionId = actionMatch[1];
  return result;
}
