/**
 * AdmittedFingerprint — pi-experiment-1elr.6
 *
 * Deterministic admission-time fingerprint that folds multiple harness input
 * classes into a single string. Computed at coordinator startup (during or
 * immediately after runStartupLint) so the value is available on
 * HARNESS_STARTUP_LINT_SUCCEEDED, HARNESS_STARTED, STATE_RUN_INITIALIZED,
 * tool evidence handles, and terminal STATE_TRANSITION_APPLIED events.
 *
 * DESIGN CONSTRAINTS:
 *   - Pure/deterministic: no Date.now() or Math.random().
 *   - Best-effort: individual input failures yield stable sentinel strings.
 *   - Output format: 'sha256:<DIGEST_ID_LENGTH-char hex>'.
 *   - Folds (in canonical order): BuildProvenance fingerprint, config hash,
 *     statechart graph hash, tool-surface fingerprint, verifier names,
 *     schema-registry version map, and trust+boundary fingerprints when available.
 */

import * as crypto from 'node:crypto';
import type { BuildProvenance } from './BuildProvenance.js';
import { computeHarnessFingerprint } from './BuildProvenance.js';
import { DIGEST_ID_LENGTH } from './BootstrapDigest.js';

// ---------------------------------------------------------------------------
// Supporting fold types
// ---------------------------------------------------------------------------

/**
 * Inputs folded into the admission-time fingerprint.
 * All fields are optional — missing values are replaced with stable sentinels.
 */
export interface AdmittedFingerprintInputs {
  /** BuildProvenance record (distArtifactHash + gitCommit + configHash). */
  buildProvenance?: BuildProvenance | undefined;
  /** Sorted-JSON hash of the statechart states/actions/transitions surface. */
  statechartHash?: string | undefined;
  /** ToolSurfaceCatalog.computeSurfaceFingerprint() value. */
  toolSurfaceFingerprint?: string | undefined;
  /** ToolSurfaceCatalog.computeManifestFingerprint() value. */
  manifestFingerprint?: string | undefined;
  /** Sorted verifier names registered in the verifier registry. */
  verifierNames?: readonly string[] | undefined;
  /** Schema-registry version map: sorted array of 'id@version' strings. */
  schemaVersions?: readonly string[] | undefined;
  /** Trust fingerprint from computeTrustFingerprint(). */
  trustFingerprint?: string | undefined;
  /** Execution boundary fingerprint from computeExecutionBoundaryFingerprint(). */
  boundaryFingerprint?: string | undefined;
}

// ---------------------------------------------------------------------------
// Deterministic sorted-JSON hash helper
// ---------------------------------------------------------------------------

/** Compute SHA-256 of a UTF-8 string, returning hex. */
function sha256hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Compute a deterministic admission-time harness fingerprint by folding all
 * provided input classes in a fixed canonical order.
 *
 * Returns 'sha256:<DIGEST_ID_LENGTH-char hex>'. Stable across calls given the
 * same inputs. Sentinel strings are used for absent or unknown inputs so the
 * result is always non-empty.
 *
 * Order of fold (canonical, never reordered):
 *   1. BuildProvenance fingerprint (sha256:<hex> from computeHarnessFingerprint)
 *   2. Statechart graph hash (sorted JSON of states+transitions surface)
 *   3. Tool-surface fingerprint
 *   4. Manifest fingerprint
 *   5. Sorted verifier names (joined with '|')
 *   6. Sorted schema id@version strings (joined with '|')
 *   7. Trust fingerprint
 *   8. Execution boundary fingerprint
 */
export function computeAdmittedHarnessFingerprint(
  inputs: AdmittedFingerprintInputs
): string {
  const parts: string[] = [];

  // 1. BuildProvenance fingerprint
  if (inputs.buildProvenance) {
    parts.push(computeHarnessFingerprint(inputs.buildProvenance));
  } else {
    parts.push('provenance:unknown');
  }

  // 2. Statechart graph hash
  parts.push(inputs.statechartHash ?? 'statechart:unknown');

  // 3. Tool-surface fingerprint
  parts.push(inputs.toolSurfaceFingerprint ?? 'surface:unknown');

  // 4. Manifest fingerprint
  parts.push(inputs.manifestFingerprint ?? 'manifest:unknown');

  // 5. Sorted verifier names
  const sortedVerifiers = inputs.verifierNames
    ? [...inputs.verifierNames].sort().join('|')
    : 'verifiers:unknown';
  parts.push(`verifiers:${sortedVerifiers}`);

  // 6. Sorted schema id@version strings
  const sortedSchemas = inputs.schemaVersions
    ? [...inputs.schemaVersions].sort().join('|')
    : 'schemas:unknown';
  parts.push(`schemas:${sortedSchemas}`);

  // 7. Trust fingerprint
  parts.push(inputs.trustFingerprint ?? 'trust:unknown');

  // 8. Execution boundary fingerprint
  parts.push(inputs.boundaryFingerprint ?? 'boundary:unknown');

  const raw = parts.join('\n');
  const digest = sha256hex(raw).slice(0, DIGEST_ID_LENGTH);
  return `sha256:${digest}`;
}

/**
 * Compute a statechart surface hash from a harness config's states object.
 * Folds states, their transitions, and action IDs into a deterministic hash.
 * Best-effort: unknown states config yields 'statechart:unknown'.
 */
export function computeStatechartHash(
  states: Record<string, unknown> | undefined
): string {
  if (!states) return 'statechart:unknown';
  try {
    // Build a canonical surface: sort state names, extract transitions+action ids.
    const surface = Object.keys(states)
      .sort()
      .map(stateName => {
        const state = states[stateName] as Record<string, unknown> | undefined;
        if (!state || typeof state !== 'object') return { state: stateName };
        // Extract transitions (sorted key-value pairs)
        const transitions = state['transitions'] && typeof state['transitions'] === 'object'
          ? Object.entries(state['transitions'] as Record<string, unknown>)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, String(v)])
          : [];
        // Extract action ids
        const actions = Array.isArray(state['actions'])
          ? (state['actions'] as Array<{ id?: unknown }>)
              .map(a => (a && typeof a === 'object' && a.id) ? String(a.id) : '?')
              .sort()
          : [];
        return { state: stateName, transitions, actions };
      });
    const json = JSON.stringify(surface);
    return `statechart:${sha256hex(json).slice(0, 16)}`;
  } catch {
    return 'statechart:unknown';
  }
}

/**
 * Build a sorted array of 'id@version' strings from a SchemaRegistry.entries()
 * result, suitable for passing as schemaVersions to computeAdmittedHarnessFingerprint.
 */
export function buildSchemaVersionStrings(
  entries: ReadonlyArray<{ id: string; version: string }>
): string[] {
  return entries
    .map(e => `${e.id}@${e.version}`)
    .sort();
}
