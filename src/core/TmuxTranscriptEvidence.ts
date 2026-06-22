/**
 * pi-experiment-dsm2.9: TmuxTranscriptEvidence — persist a bounded, non-authoritative
 * tmux transcript evidence artifact alongside recovery/blocked/restart decisions.
 *
 * DESIGN
 * ------
 * When a tmux transcript scan drives a recovery/blocked/restart decision in
 * SlotHealthMonitor, the raw pane text must NOT be embedded verbatim in the
 * deterministic recovery event (AGENT_TURN_FAILED / HARNESS_RESTART_REQUESTED).
 * Instead this module:
 *   1. Caps the text (byte and line limits from PaneTranscriptDefaults).
 *   2. Writes the capped text to a deterministic path under
 *      .pi/logs/tmux/evidence/<beadId>/<scanWindowStart>.log.
 *   3. Computes sha256 + byteCount.
 *   4. Writes the ArtifactManifest sidecar (replayCritical:false,
 *      verifierConsumptionPolicy:'none', retentionClass:'scratch').
 *   5. Returns a structured result: the caller records
 *      TMUX_TRANSCRIPT_EVIDENCE_RECORDED (non-authoritative) and links the
 *      deterministic recovery event to the artifact handle.
 *
 * BEST-EFFORT
 * -----------
 * All filesystem operations are try/catch. A write failure returns a structured
 * missing-write result (never throws) so the caller can still record the
 * recovery event, just without an artifact reference.
 *
 * ANTI-PROGRESS PRINCIPLE
 * -----------------------
 * The artifact is marked replayCritical:false, verifierConsumptionPolicy:'none'.
 * The TMUX_TRANSCRIPT_EVIDENCE_RECORDED event is NOT in REPLAY_CRITICAL_EVENT_TYPES.
 * Progress projection must not advance from this event.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { PaneTranscriptDefaults, OperationalArtifactPath, sanitizePaneId } from '../constants/infra.js';
import { redactPaneText } from './PaneTextRedactor.js';
import { scanPaneTranscript, PANE_TRANSCRIPT_SCANNER_VERSION, type PaneTranscriptScanResult } from './PaneTranscriptScanner.js';
import { buildArtifactManifest, writeArtifactManifest } from './ArtifactManifest.js';

// ---------------------------------------------------------------------------
// Input / output types
// ---------------------------------------------------------------------------

export interface PersistTmuxTranscriptEvidenceInput {
  /** Raw (ANSI-bearing) pane text to cap, redact, and persist. */
  readonly rawPaneText: string;
  /** Bead id this evidence is associated with. */
  readonly beadId: string;
  /** Tmux pane id (e.g. "%42") — embedded in path and event. */
  readonly paneId: string;
  /** Coordinator-computed admission fingerprint (from HARNESS_STARTED). */
  readonly admittedHarnessFingerprint: string;
  /** Absolute project root — evidence written under <projectRoot>/.pi/logs/tmux/evidence. */
  readonly projectRoot: string;
  /** Millisecond timestamp identifying the start of the scan window (used in filename). */
  readonly scanWindowStartMs: number;
}

/** Successful evidence persistence. */
export interface TmuxTranscriptEvidenceOk {
  readonly ok: true;
  readonly artifactPath: string;
  readonly sha256: string;
  readonly byteCount: number;
  readonly lineCount: number;
  readonly truncated: boolean;
  readonly categoryCounts: Record<string, number>;
  readonly redactionStatus: 'redacted';
  readonly scannerVersion: number;
}

/** Failed persistence — caller still records recovery event but without artifact reference. */
export interface TmuxTranscriptEvidenceMissing {
  readonly ok: false;
  readonly reason: string;
}

export type PersistTmuxTranscriptEvidenceResult =
  | TmuxTranscriptEvidenceOk
  | TmuxTranscriptEvidenceMissing;

// ---------------------------------------------------------------------------
// Path helper — deterministic, path-traversal-safe
// ---------------------------------------------------------------------------

/**
 * Compute the deterministic artifact path for a tmux transcript evidence file.
 * Path: <projectRoot>/.pi/logs/tmux/evidence/<safeBeadId>/<scanWindowStartMs>.log
 * Both beadId and paneId components are sanitized to prevent path traversal.
 * Uses sanitizePaneId + path.basename to ensure no directory traversal (e.g. `..`).
 */
function evidenceArtifactPath(projectRoot: string, beadId: string, scanWindowStartMs: number): string {
  // Double-sanitize: sanitizePaneId replaces non-alphanumeric chars, then
  // path.basename strips any remaining directory separators / traversal sequences.
  const safeBeadId = path.basename(sanitizePaneId(beadId));
  const dir = path.join(
    projectRoot,
    OperationalArtifactPath.PI_TMUX_TRANSCRIPTS_DIR,
    'evidence',
    safeBeadId
  );
  return path.join(dir, `${scanWindowStartMs}.log`);
}

// ---------------------------------------------------------------------------
// Cap helper
// ---------------------------------------------------------------------------

/**
 * Cap a text string to at most maxBytes bytes and maxLines lines.
 * Returns { capped, truncated }.
 */
function capText(text: string, maxBytes: number, maxLines: number): { capped: string; truncated: boolean } {
  const lines = text.split('\n');
  const selectedLines = lines.slice(0, maxLines);
  const joined = selectedLines.join('\n');
  const truncatedByLine = selectedLines.length < lines.length;

  const encoder = new TextEncoder();
  const encoded = encoder.encode(joined);
  if (encoded.length <= maxBytes) {
    return { capped: joined, truncated: truncatedByLine };
  }

  // Byte-cap: truncate to maxBytes
  const sliced = encoded.slice(0, maxBytes);
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(sliced);
  return { capped: decoded, truncated: true };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Cap, redact, persist a tmux transcript evidence artifact, write its sidecar
 * manifest, and return structured integrity fields.
 *
 * Best-effort: any failure returns { ok: false, reason } without throwing.
 */
export function persistTmuxTranscriptEvidence(
  input: PersistTmuxTranscriptEvidenceInput
): PersistTmuxTranscriptEvidenceResult {
  try {
    const { rawPaneText, beadId, paneId, admittedHarnessFingerprint, projectRoot, scanWindowStartMs } = input;

    // 1. Redact (strips ANSI + reasoning blocks)
    const redacted = redactPaneText(rawPaneText);

    // 2. Cap by lines then bytes
    const { capped, truncated } = capText(
      redacted,
      PaneTranscriptDefaults.EVIDENCE_MAX_BYTES,
      PaneTranscriptDefaults.EVIDENCE_MAX_LINES
    );

    // 3. Scan for category counts (on capped text)
    const scanResult: PaneTranscriptScanResult = scanPaneTranscript(capped);
    const categoryCounts: Record<string, number> = {};
    for (const [cat, res] of Object.entries(scanResult)) {
      categoryCounts[cat] = res.count;
    }

    const lineCount = capped.split('\n').filter(l => l.trim().length > 0).length;

    // 4. Write artifact
    const artifactPath = evidenceArtifactPath(projectRoot, beadId, scanWindowStartMs);
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(artifactPath, capped, 'utf8');

    // 5. Compute integrity fields
    const rawBytes = fs.readFileSync(artifactPath);
    const byteCount = rawBytes.length;
    const sha256 = createHash('sha256').update(rawBytes).digest('hex').slice(0, 16);

    // 6. Write sidecar manifest
    const manifest = buildArtifactManifest({
      artifactId: `tmux-transcript-evidence-${beadId}-${scanWindowStartMs}`,
      producingTool: 'SlotHealthMonitor',
      producingAction: 'recoverInactiveBeads',
      runId: beadId,
      beadId,
      // stateId/actionId are not meaningful for supervisor-internal evidence artifacts;
      // use a sentinel value to satisfy the ArtifactManifest schema (minLength: 1).
      stateId: 'supervisor-recovery',
      actionId: 'recoverInactiveBeads',
      semanticType: 'tmux-transcript-evidence',
      contentSchemaId: 'harness.tmux-transcript-evidence',
      contentSchemaVersion: '1.0.0',
      artifactPath,
      retentionClass: 'scratch',
      replayCritical: false,
      verifierConsumptionPolicy: 'none',
    });
    writeArtifactManifest(manifest);

    return {
      ok: true,
      artifactPath,
      sha256,
      byteCount,
      lineCount,
      truncated,
      categoryCounts,
      redactionStatus: 'redacted',
      scannerVersion: PANE_TRANSCRIPT_SCANNER_VERSION,
    };
  } catch (err) {
    return {
      ok: false,
      reason: String(err),
    };
  }
}
