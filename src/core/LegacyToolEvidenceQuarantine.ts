/**
 * LegacyToolEvidenceQuarantine — production quarantine seam for legacy/partial
 * tool-evidence consumer inputs (pi-experiment-zog2.22).
 *
 * SCOPE (surgical — do NOT expand)
 * ---------------------------------
 * This module classifies a tool-result DomainEvent as a legacy/partial shape
 * when it lacks a valid canonical ToolEvidenceHandle, and emits a bounded
 * structured quarantine diagnostic. It is wired into the VerifierGate read seam
 * (runVerifierGate) so a quarantine diagnostic is produced before any record can
 * be consumed as evidence.
 *
 * WHAT THIS MODULE DOES NOT DO
 * ----------------------------
 *   - Does NOT re-implement the verifier gate's fail-closed logic (that lives in
 *     VerifierGate.ts and is already proven by zog2.4/yhec/zog2.8 tests).
 *   - Does NOT delete toolResultBaseToMigrationDebt (that is w8rz's scope).
 *   - Does NOT change EventLogCompactor outputFile protection (zog2.21 scope).
 *   - Does NOT change pre_signal_audit / harness_status (zog2.20 scope).
 *   - Does NOT convert any old shape into a gate PASS.
 *   - Does NOT expose raw output bytes/paths beyond event IDs.
 *
 * LEGACY SHAPE TAXONOMY (enumerated, closed)
 * ------------------------------------------
 *   outputFile-only    — PROJECT_TOOL_* with data.outputFile but no data.evidenceHandle
 *   child-ToolResultBase — TOOL_INVOCATION_* with data.toolResult ToolResultBase shape
 *                          and no data.evidenceHandle
 *   command-artifact   — any tool-result event with data.outputArchive but no data.evidenceHandle
 *   synthetic-marker   — any tool-result event with data.synthetic / data._migrationDebt /
 *                        data.compat fields and no valid canonical evidenceHandle
 *   partial-evidence   — any tool-result event where data.evidenceHandle is present
 *                        but fails validateToolEvidenceHandle
 *
 * ANTI-SHIM GUARD
 * ---------------
 * A synthetic-marker on data (data.synthetic, data._migrationDebt) is treated as
 * a quarantine trigger, NEVER as a satisfaction filter. This is consistent with
 * EventStore.rejectSyntheticReadIfPresent(): both surfaces reject synthetic markers
 * rather than silently drop or pass them.
 *
 * DIAGNOSTIC SHAPE
 * ----------------
 * LegacyEvidenceQuarantineDiagnostic carries:
 *   recordType (event.type + shape label)
 *   missingCanonicalFields[] (from validator errors)
 *   schemaId (when present in data)
 *   sourceEventId (event.id)
 *   remediation (bounded static string per shape)
 *
 * NO raw output bytes, file contents, or artifact paths beyond identifiers.
 */

import { isRecord } from './RecordUtils.js';
import { validateToolEvidenceHandle } from './ToolEvidenceHandle.js';
import type { DomainEvent } from './EventStoreTypes.js';

// ---------------------------------------------------------------------------
// LegacyEvidenceShape — enumerated legacy/partial shape vocabulary
// ---------------------------------------------------------------------------

/**
 * The enumerated legacy/partial shape a quarantined event matches.
 * Closed vocabulary — adding a new shape requires updating classifyLegacyShape().
 */
export type LegacyEvidenceShape =
  | 'outputFile-only'
  | 'child-ToolResultBase'
  | 'command-artifact'
  | 'synthetic-marker'
  | 'partial-evidence';

// ---------------------------------------------------------------------------
// LegacyEvidenceQuarantineDiagnostic — bounded structured diagnostic
// ---------------------------------------------------------------------------

/**
 * Bounded structured quarantine diagnostic for a legacy/partial tool-evidence
 * consumer input. Contains ONLY identifiers — never raw output bytes.
 */
export interface LegacyEvidenceQuarantineDiagnostic {
  /**
   * Compound event type + shape label, e.g.
   * "PROJECT_TOOL_SUCCEEDED [outputFile-only]".
   */
  readonly recordType: string;
  /**
   * Missing or invalid canonical fields as reported by validateToolEvidenceHandle.
   * Empty when the handle is simply absent (no evidenceHandle field at all).
   */
  readonly missingCanonicalFields: string[];
  /**
   * Schema ID from event.data (e.g. data.schemaId) when present; undefined otherwise.
   * Bounded to an identifier string — never a schema payload.
   */
  readonly schemaId: string | undefined;
  /**
   * The source event's stable ID (event.id) for traceability.
   * This is an identifier, NOT a content reference.
   */
  readonly sourceEventId: string;
  /**
   * Bounded static remediation hint (one per shape). Never includes raw output.
   */
  readonly remediation: string;
}

// ---------------------------------------------------------------------------
// LegacyEvidenceQuarantineResult — the classifier output union
// ---------------------------------------------------------------------------

export type LegacyEvidenceQuarantineResult =
  | { quarantined: true; shape: LegacyEvidenceShape; diagnostic: LegacyEvidenceQuarantineDiagnostic }
  | { quarantined: false };

// ---------------------------------------------------------------------------
// Static remediation strings per shape
// ---------------------------------------------------------------------------

const REMEDIATION: Record<LegacyEvidenceShape, string> = {
  'outputFile-only':
    'Migrate the tool to emit a canonical ToolEvidenceHandle in data.evidenceHandle. ' +
    'The outputFile field alone cannot satisfy the verifier gate (pi-experiment-yhec). ' +
    'See src/core/ToolEvidenceHandle.ts for the required shape.',
  'child-ToolResultBase':
    'Migrate the tool to emit a canonical ToolEvidenceHandle in data.evidenceHandle at the ' +
    'top level of the event data (not nested in data.toolResult). ' +
    'The bare ToolResultBase shape cannot satisfy the verifier gate (pi-experiment-yhec).',
  'command-artifact':
    'Migrate the command tool to emit a canonical ToolEvidenceHandle in data.evidenceHandle. ' +
    'The outputArchive envelope alone cannot satisfy the verifier gate. ' +
    'See src/plugins/projectTools/canonicalEvidence.ts for the canonical command-tool path.',
  'synthetic-marker':
    'This record carries a synthetic/migration-debt marker (data.synthetic, data._migrationDebt, ' +
    'or data.compat). Synthetic markers are quarantine triggers, never satisfaction filters. ' +
    'Remove the synthetic marker and emit a proper canonical ToolEvidenceHandle instead.',
  'partial-evidence':
    'The evidenceHandle field is present but fails canonical validation. ' +
    'Fix the listed missingCanonicalFields so the handle satisfies validateToolEvidenceHandle. ' +
    'See src/core/ToolEvidenceHandle.ts for the required schema (pi-experiment-yhec).',
};

// ---------------------------------------------------------------------------
// Shape classifier — pure function, no side effects
// ---------------------------------------------------------------------------

/**
 * Classify the legacy/partial shape of a tool-result event that lacks a valid
 * canonical ToolEvidenceHandle.
 *
 * Called AFTER the caller has already determined that validateEventHandle returned
 * invalid (or that data.evidenceHandle is absent). This classifier narrows the
 * specific legacy shape so the diagnostic carries the right label + remediation.
 *
 * Returns undefined when the event does not match any enumerated legacy shape
 * (i.e. it is just a non-tool event or unclassifiable).
 */
function classifyLegacyShape(
  data: Record<string, unknown>,
  rawHandle: unknown
): { shape: LegacyEvidenceShape; missingCanonicalFields: string[] } | undefined {
  // (d) Synthetic-marker check — highest priority: any record with a synthetic
  //     compatibility marker is quarantined as synthetic, regardless of handle presence.
  //     This is consistent with EventStore.rejectSyntheticReadIfPresent behaviour.
  if (
    data['synthetic'] === true ||
    data['_migrationDebt'] === true ||
    (typeof data['compat'] === 'string' && data['compat'].length > 0) ||
    (typeof data['compat'] === 'object' && data['compat'] !== null)
  ) {
    return { shape: 'synthetic-marker', missingCanonicalFields: [] };
  }

  // (e) Partial-evidence: evidenceHandle present but invalid.
  if (rawHandle !== undefined && rawHandle !== null) {
    const validation = validateToolEvidenceHandle(rawHandle);
    const errors = validation.valid ? [] : validation.errors;
    // Extract field-level error keys from the error strings (e.g. "schemaVersion: ...")
    const missingCanonicalFields = extractMissingFields(errors);
    return { shape: 'partial-evidence', missingCanonicalFields };
  }

  // (c) Command child-artifact: outputArchive present, no evidenceHandle.
  if (data['outputArchive'] !== undefined && data['evidenceHandle'] === undefined) {
    return { shape: 'command-artifact', missingCanonicalFields: [] };
  }

  // (b) Child ToolResultBase: data.toolResult with bare {tool, status, outputFile} shape.
  if (isChildToolResultBase(data)) {
    return { shape: 'child-ToolResultBase', missingCanonicalFields: [] };
  }

  // (a) OutputFile-only: data.outputFile present, no evidenceHandle.
  if (data['outputFile'] !== undefined && data['evidenceHandle'] === undefined) {
    return { shape: 'outputFile-only', missingCanonicalFields: [] };
  }

  // Unclassifiable — not a recognized legacy shape.
  return undefined;
}

/**
 * Extract field-level keys from validateToolEvidenceHandle error strings.
 * Errors are formatted as "<fieldName>: <reason>" — we pull the field name prefix.
 * Returns deduplicated list of field names.
 */
function extractMissingFields(errors: string[]): string[] {
  const fields = new Set<string>();
  for (const err of errors) {
    const colonIdx = err.indexOf(':');
    if (colonIdx > 0) {
      const fieldCandidate = err.slice(0, colonIdx).trim();
      // Only include simple field names (no spaces, starts with a letter or underscore)
      if (/^[A-Za-z_][A-Za-z0-9_.[\]]*$/.test(fieldCandidate)) {
        fields.add(fieldCandidate);
      }
    }
  }
  return [...fields];
}

/**
 * Return true when data.toolResult looks like a bare ToolResultBase shape:
 * { tool: string, status: string, outputFile?: string }.
 * The presence of data.toolResult without data.evidenceHandle is the child shape.
 */
function isChildToolResultBase(data: Record<string, unknown>): boolean {
  if (data['evidenceHandle'] !== undefined) return false;
  const toolResult = data['toolResult'];
  if (!isRecord(toolResult)) return false;
  return typeof toolResult['tool'] === 'string' && typeof toolResult['status'] === 'string';
}

// ---------------------------------------------------------------------------
// Public classifier entry point
// ---------------------------------------------------------------------------

/**
 * Classify a tool-result DomainEvent as a legacy/partial shape when it lacks a
 * valid canonical ToolEvidenceHandle.
 *
 * Returns { quarantined: true, shape, diagnostic } when the event matches an
 * enumerated legacy/partial shape (outputFile-only, child-ToolResultBase,
 * command-artifact, synthetic-marker, partial-evidence).
 *
 * Returns { quarantined: false } when:
 *   - The event data is not a record (non-tool event; nothing to classify).
 *   - The event does not match any enumerated legacy shape.
 *   - The evidenceHandle is present AND valid (canonical handle; not quarantined).
 *
 * NOTE: This classifier does NOT call runVerifierGate. It is a pure read-seam
 * diagnostic tool. The gate's fail-closed logic in VerifierGate.ts is unchanged.
 */
export function classifyLegacyToolEvidence(event: DomainEvent): LegacyEvidenceQuarantineResult {
  const data = isRecord(event.data) ? event.data : undefined;
  if (!data) return { quarantined: false };

  const rawHandle = data['evidenceHandle'];

  // If evidenceHandle is present and VALID, this is a canonical handle — not quarantined.
  if (rawHandle !== undefined && rawHandle !== null) {
    const validation = validateToolEvidenceHandle(rawHandle);
    if (validation.valid) {
      return { quarantined: false };
    }
    // Handle present but invalid → falls through to classifyLegacyShape below
    // (which will classify it as partial-evidence after synthetic check).
  }

  const classification = classifyLegacyShape(data, rawHandle);
  if (!classification) {
    return { quarantined: false };
  }

  const { shape, missingCanonicalFields } = classification;

  // Extract schemaId identifier from event data when present.
  const schemaId: string | undefined =
    typeof data['schemaId'] === 'string' ? data['schemaId'] : undefined;

  const diagnostic: LegacyEvidenceQuarantineDiagnostic = {
    recordType: `${event.type} [${shape}]`,
    missingCanonicalFields,
    schemaId,
    sourceEventId: event.id,
    remediation: REMEDIATION[shape],
  };

  return { quarantined: true, shape, diagnostic };
}
