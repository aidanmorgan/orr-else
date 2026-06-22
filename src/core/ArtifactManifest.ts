/**
 * ArtifactManifest — harness-owned, schema-validated semantic-artifact MANIFEST.
 *
 * This module is the TRUST BOUNDARY for semantic artifact consumption. It defines:
 *   1. The ArtifactManifest TypeScript interface.
 *   2. A draft-07 JSON Schema registered under id "harness.artifact.manifest".
 *   3. buildArtifactManifest() — a deterministic sidecar manifest producer.
 *   4. loadValidatedManifest() / validateArtifactManifest() — a fail-closed reader
 *      that rejects missing, mismatched (hash/byte), path-escaping, stale,
 *      truncated, schema-incompatible, and old-shape manifests with diagnostics.
 *
 * DESIGN (dsm2.4)
 * ---------------
 * A manifest sidecar lives next to each semantic artifact as:
 *   <artifactPath>.manifest.json
 *
 * Consumers (verifier gates, query tools, replay, retention) must load and validate
 * the manifest before trusting the artifact. A missing or invalid manifest causes
 * fail-closed rejection with structured diagnostics.
 *
 * Hash computation reuses ArtifactPaths-style sha256: createHash('sha256').digest('hex').slice(0, 16)
 * (first 16 hex chars of SHA-256 — the same convention as ArtifactContentPreview.sha256).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Schema version constant
// ---------------------------------------------------------------------------

/** Bump when the manifest shape changes in a backwards-incompatible way. */
export const ARTIFACT_MANIFEST_SCHEMA_VERSION = '1.0.0';

// ---------------------------------------------------------------------------
// Enum-constrained union types
// ---------------------------------------------------------------------------

/**
 * Retention class for a semantic artifact.
 *   semantic  — harness-owned, schema-validated semantic artifact; manifest required.
 *   transport — intermediate wire artifact; may be compacted after bead closes.
 *   scratch   — ephemeral scratch artifact; may be reclaimed at any time.
 */
export type ArtifactRetentionClass = 'semantic' | 'transport' | 'scratch';

/**
 * How a verifier gate should treat this artifact.
 *   required   — gate FAILS if artifact or manifest is absent/invalid.
 *   advisory   — gate records a warning but does not fail on absent/invalid.
 *   none       — gate does not check this artifact.
 */
export type ArtifactVerifierConsumptionPolicy = 'required' | 'advisory' | 'none';

// ---------------------------------------------------------------------------
// ArtifactManifest interface
// ---------------------------------------------------------------------------

/**
 * Canonical sidecar manifest for a harness semantic artifact.
 *
 * Written by buildArtifactManifest() next to the artifact file as
 * '<artifactPath>.manifest.json'. Read and validated by loadValidatedManifest()
 * at every consumer boundary (gate, query, replay, retention).
 */
export interface ArtifactManifest {
  /** Must equal ARTIFACT_MANIFEST_SCHEMA_VERSION. */
  readonly schemaVersion: string;
  /** Stable id for this artifact within the harness config (artifact template key). */
  readonly artifactId: string;
  /** Tool name that produced this artifact (as registered in harness.yaml). */
  readonly producingTool: string;
  /** Action type or plugin action that wrote this artifact (e.g. 'verify', 'prompt'). */
  readonly producingAction: string;
  /** Optional: harness-assigned per-invocation id for the producing tool call. */
  readonly toolInvocationId?: string;
  /** Bead id scoping this artifact. */
  readonly runId: string;
  /** Bead id (alias for runId for structural clarity at consumer boundaries). */
  readonly beadId: string;
  /** State id within the bead that produced this artifact. */
  readonly stateId: string;
  /** Action id within the state that produced this artifact. */
  readonly actionId: string;
  /**
   * Consumer-declared semantic type string (e.g. 'requirementsAnalysis', 'planContract').
   * Identifies the semantic role of this artifact independent of filename.
   */
  readonly semanticType: string;
  /** Schema id for the artifact content (e.g. 'cerdiwen.artifact.planContract'). */
  readonly contentSchemaId: string;
  /** Version of the content schema (semver). */
  readonly contentSchemaVersion: string;
  /** Absolute path to the artifact file on disk. */
  readonly path: string;
  /** Byte count of the artifact file at the time the manifest was written. */
  readonly byteCount: number;
  /** SHA-256 hex digest of the artifact file (first 16 hex chars). */
  readonly sha256: string;
  /** Retention class for this artifact. */
  readonly retentionClass: ArtifactRetentionClass;
  /** Whether this artifact is replay-critical (must not be reclaimed without a replacement). */
  readonly replayCritical: boolean;
  /** How the verifier gate should treat this artifact. */
  readonly verifierConsumptionPolicy: ArtifactVerifierConsumptionPolicy;
}

// ---------------------------------------------------------------------------
// JSON Schema (draft-07)
// ---------------------------------------------------------------------------

export const ARTIFACT_MANIFEST_JSON_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'harness.artifact.manifest',
  title: 'ArtifactManifest',
  description:
    'Harness-owned sidecar manifest for a semantic artifact. '
    + 'Written by buildArtifactManifest(); validated at every consumer boundary. '
    + 'Missing or invalid manifests cause fail-closed rejection.',
  type: 'object',
  required: [
    'schemaVersion', 'artifactId', 'producingTool', 'producingAction',
    'runId', 'beadId', 'stateId', 'actionId',
    'semanticType', 'contentSchemaId', 'contentSchemaVersion',
    'path', 'byteCount', 'sha256',
    'retentionClass', 'replayCritical', 'verifierConsumptionPolicy'
  ],
  additionalProperties: false,
  properties: {
    schemaVersion: {
      type: 'string',
      const: ARTIFACT_MANIFEST_SCHEMA_VERSION,
      description: 'Must equal ARTIFACT_MANIFEST_SCHEMA_VERSION.'
    },
    artifactId: { type: 'string', minLength: 1 },
    producingTool: { type: 'string', minLength: 1 },
    producingAction: { type: 'string', minLength: 1 },
    toolInvocationId: { type: 'string', minLength: 1 },
    runId: { type: 'string', minLength: 1 },
    beadId: { type: 'string', minLength: 1 },
    stateId: { type: 'string', minLength: 1 },
    actionId: { type: 'string', minLength: 1 },
    semanticType: { type: 'string', minLength: 1 },
    contentSchemaId: { type: 'string', minLength: 1 },
    contentSchemaVersion: { type: 'string', minLength: 1 },
    path: { type: 'string', minLength: 1 },
    byteCount: { type: 'integer', minimum: 0 },
    sha256: { type: 'string', minLength: 1 },
    retentionClass: {
      type: 'string',
      enum: ['semantic', 'transport', 'scratch'] satisfies ArtifactRetentionClass[]
    },
    replayCritical: { type: 'boolean' },
    verifierConsumptionPolicy: {
      type: 'string',
      enum: ['required', 'advisory', 'none'] satisfies ArtifactVerifierConsumptionPolicy[]
    }
  }
} as const;

// ---------------------------------------------------------------------------
// Build helper
// ---------------------------------------------------------------------------

/** Input for buildArtifactManifest — the producing context. */
export interface BuildArtifactManifestInput {
  readonly artifactId: string;
  readonly producingTool: string;
  readonly producingAction: string;
  readonly toolInvocationId?: string;
  readonly runId: string;
  readonly beadId: string;
  readonly stateId: string;
  readonly actionId: string;
  readonly semanticType: string;
  readonly contentSchemaId: string;
  readonly contentSchemaVersion: string;
  /** Absolute path to the artifact file. Must exist on disk at call time. */
  readonly artifactPath: string;
  readonly retentionClass: ArtifactRetentionClass;
  readonly replayCritical: boolean;
  readonly verifierConsumptionPolicy: ArtifactVerifierConsumptionPolicy;
}

/**
 * Build a deterministic ArtifactManifest from the producing context and artifact file.
 *
 * Reads the artifact from disk to compute byteCount + sha256 (same convention
 * as ArtifactPaths.readArtifactMetadata — first 16 hex chars of SHA-256).
 *
 * Throws if the artifact path does not exist or cannot be read.
 */
export function buildArtifactManifest(input: BuildArtifactManifestInput): ArtifactManifest {
  const raw = fs.readFileSync(input.artifactPath);
  const byteCount = raw.length;
  const sha256 = createHash('sha256').update(raw).digest('hex').slice(0, 16);

  const manifest: ArtifactManifest = {
    schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
    artifactId: input.artifactId,
    producingTool: input.producingTool,
    producingAction: input.producingAction,
    ...(input.toolInvocationId !== undefined ? { toolInvocationId: input.toolInvocationId } : {}),
    runId: input.runId,
    beadId: input.beadId,
    stateId: input.stateId,
    actionId: input.actionId,
    semanticType: input.semanticType,
    contentSchemaId: input.contentSchemaId,
    contentSchemaVersion: input.contentSchemaVersion,
    path: input.artifactPath,
    byteCount,
    sha256,
    retentionClass: input.retentionClass,
    replayCritical: input.replayCritical,
    verifierConsumptionPolicy: input.verifierConsumptionPolicy,
  };

  return manifest;
}

/**
 * Write the manifest sidecar file next to the artifact.
 * Manifest path: `<artifactPath>.manifest.json`
 *
 * Returns the absolute path to the written manifest file.
 */
export function writeArtifactManifest(manifest: ArtifactManifest): string {
  const manifestPath = `${manifest.path}.manifest.json`;
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return manifestPath;
}

// ---------------------------------------------------------------------------
// Validator — fail-closed
// ---------------------------------------------------------------------------

/** Successful validation: a typed, immutable ArtifactManifest. */
export type ValidArtifactManifest = { valid: true; manifest: ArtifactManifest };
/** Failed validation: structured error list. Never empty when valid===false. */
export type InvalidArtifactManifest = { valid: false; errors: string[]; diagnostics: ArtifactManifestDiagnostic[] };

/**
 * Structured diagnostic for a manifest validation failure.
 * Identifies the failure kind for consumer-boundary reporting.
 */
export interface ArtifactManifestDiagnostic {
  readonly kind:
    | 'missing_manifest'
    | 'schema_invalid'
    | 'hash_mismatch'
    | 'byte_mismatch'
    | 'path_mismatch'
    | 'path_escaping'
    | 'stale'
    | 'truncated'
    | 'old_shape'
    | 'read_error';
  readonly message: string;
}

/**
 * Validate an unknown value against the ArtifactManifest contract.
 *
 * Fail-closed: any violation produces valid:false with ≥1 error strings.
 *
 * Checks enforced:
 *   - Root must be a non-null object.
 *   - schemaVersion must equal ARTIFACT_MANIFEST_SCHEMA_VERSION (old shapes rejected).
 *   - All required fields must be present and of the correct type.
 *   - retentionClass must be one of the valid enum values.
 *   - verifierConsumptionPolicy must be one of the valid enum values.
 *   - contentSchemaId must be a non-empty string (old shapes without it are rejected).
 *   - No additional properties (additionalProperties: false).
 */
export function validateArtifactManifest(
  value: unknown
): ValidArtifactManifest | InvalidArtifactManifest {
  const errors: string[] = [];
  const diagnostics: ArtifactManifestDiagnostic[] = [];

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {
      valid: false,
      errors: ['root: must be a non-null object'],
      diagnostics: [{ kind: 'schema_invalid', message: 'root: must be a non-null object' }]
    };
  }

  const r = value as Record<string, unknown>;

  // ---- schemaVersion — const-check (rejects old shapes missing this or with wrong value) ----
  if (r['schemaVersion'] !== ARTIFACT_MANIFEST_SCHEMA_VERSION) {
    const msg = `schemaVersion: must be "${ARTIFACT_MANIFEST_SCHEMA_VERSION}", got ${JSON.stringify(r['schemaVersion'])}`;
    errors.push(msg);
    diagnostics.push({ kind: 'old_shape', message: msg });
  }

  // ---- Required string fields ----
  const requiredStrings: (keyof ArtifactManifest)[] = [
    'artifactId', 'producingTool', 'producingAction',
    'runId', 'beadId', 'stateId', 'actionId',
    'semanticType', 'contentSchemaId', 'contentSchemaVersion',
    'path', 'sha256'
  ];
  for (const field of requiredStrings) {
    if (typeof r[field] !== 'string' || (r[field] as string).length === 0) {
      const msg = `${field}: must be a non-empty string`;
      errors.push(msg);
      // contentSchemaId missing/empty triggers 'old_shape' diagnostic
      if (field === 'contentSchemaId') {
        diagnostics.push({ kind: 'old_shape', message: msg });
      } else {
        diagnostics.push({ kind: 'schema_invalid', message: msg });
      }
    }
  }

  // ---- byteCount ----
  if (typeof r['byteCount'] !== 'number' || !Number.isInteger(r['byteCount']) || (r['byteCount'] as number) < 0) {
    const msg = 'byteCount: must be a non-negative integer';
    errors.push(msg);
    diagnostics.push({ kind: 'schema_invalid', message: msg });
  }

  // ---- replayCritical ----
  if (typeof r['replayCritical'] !== 'boolean') {
    const msg = 'replayCritical: must be a boolean';
    errors.push(msg);
    diagnostics.push({ kind: 'schema_invalid', message: msg });
  }

  // ---- retentionClass ----
  const validRetentionClasses: ArtifactRetentionClass[] = ['semantic', 'transport', 'scratch'];
  if (!validRetentionClasses.includes(r['retentionClass'] as ArtifactRetentionClass)) {
    const msg = `retentionClass: must be one of ${validRetentionClasses.join('|')}, got ${JSON.stringify(r['retentionClass'])}`;
    errors.push(msg);
    diagnostics.push({ kind: 'schema_invalid', message: msg });
  }

  // ---- verifierConsumptionPolicy ----
  const validPolicies: ArtifactVerifierConsumptionPolicy[] = ['required', 'advisory', 'none'];
  if (!validPolicies.includes(r['verifierConsumptionPolicy'] as ArtifactVerifierConsumptionPolicy)) {
    const msg = `verifierConsumptionPolicy: must be one of ${validPolicies.join('|')}, got ${JSON.stringify(r['verifierConsumptionPolicy'])}`;
    errors.push(msg);
    diagnostics.push({ kind: 'schema_invalid', message: msg });
  }

  // ---- toolInvocationId (optional) ----
  if (r['toolInvocationId'] !== undefined) {
    if (typeof r['toolInvocationId'] !== 'string' || (r['toolInvocationId'] as string).length === 0) {
      const msg = 'toolInvocationId: must be a non-empty string when present';
      errors.push(msg);
      diagnostics.push({ kind: 'schema_invalid', message: msg });
    }
  }

  // ---- No additional properties ----
  const knownFields = new Set<string>([
    'schemaVersion', 'artifactId', 'producingTool', 'producingAction', 'toolInvocationId',
    'runId', 'beadId', 'stateId', 'actionId',
    'semanticType', 'contentSchemaId', 'contentSchemaVersion',
    'path', 'byteCount', 'sha256',
    'retentionClass', 'replayCritical', 'verifierConsumptionPolicy'
  ]);
  for (const key of Object.keys(r)) {
    if (!knownFields.has(key)) {
      const msg = `${key}: unknown property (additionalProperties: false)`;
      errors.push(msg);
      diagnostics.push({ kind: 'schema_invalid', message: msg });
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, diagnostics };
  }

  const manifest: ArtifactManifest = {
    schemaVersion: r['schemaVersion'] as string,
    artifactId: r['artifactId'] as string,
    producingTool: r['producingTool'] as string,
    producingAction: r['producingAction'] as string,
    ...(r['toolInvocationId'] !== undefined ? { toolInvocationId: r['toolInvocationId'] as string } : {}),
    runId: r['runId'] as string,
    beadId: r['beadId'] as string,
    stateId: r['stateId'] as string,
    actionId: r['actionId'] as string,
    semanticType: r['semanticType'] as string,
    contentSchemaId: r['contentSchemaId'] as string,
    contentSchemaVersion: r['contentSchemaVersion'] as string,
    path: r['path'] as string,
    byteCount: r['byteCount'] as number,
    sha256: r['sha256'] as string,
    retentionClass: r['retentionClass'] as ArtifactRetentionClass,
    replayCritical: r['replayCritical'] as boolean,
    verifierConsumptionPolicy: r['verifierConsumptionPolicy'] as ArtifactVerifierConsumptionPolicy,
  };

  return { valid: true, manifest };
}

// ---------------------------------------------------------------------------
// loadValidatedManifest — fail-closed filesystem reader
// ---------------------------------------------------------------------------

/**
 * Load and validate a manifest sidecar from `<artifactPath>.manifest.json`.
 *
 * Fail-closed: any of the following causes valid:false with diagnostics:
 *   - Manifest file does not exist (missing_manifest).
 *   - Manifest file cannot be read (read_error).
 *   - Manifest content is not valid JSON (schema_invalid).
 *   - Manifest fails schema validation (schema_invalid, old_shape, etc.).
 *   - Manifest.path does not equal artifactPath (path_mismatch).
 *   - Manifest.path escapes the allowed root (path_escaping) — when allowedRoot provided.
 *   - Artifact file byteCount or sha256 does not match the on-disk artifact (hash_mismatch, byte_mismatch).
 *   - Artifact file is truncated (byteCount 0 but manifest says non-zero) (truncated).
 *
 * @param artifactPath  Absolute path to the artifact file.
 * @param allowedRoot   Optional allowed root for path-escaping check.
 * @param verifyIntegrity When true (default), re-reads the artifact to verify byteCount + sha256 match.
 */
export function loadValidatedManifest(
  artifactPath: string,
  allowedRoot?: string,
  verifyIntegrity = true
): ValidArtifactManifest | InvalidArtifactManifest {
  const manifestPath = `${artifactPath}.manifest.json`;

  // ---- Existence check ----
  if (!fs.existsSync(manifestPath)) {
    return {
      valid: false,
      errors: [`manifest not found: ${manifestPath}`],
      diagnostics: [{ kind: 'missing_manifest', message: `manifest sidecar does not exist: ${manifestPath}` }]
    };
  }

  // ---- Read ----
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    return {
      valid: false,
      errors: [`manifest read error: ${String(err)}`],
      diagnostics: [{ kind: 'read_error', message: `failed to read manifest at ${manifestPath}: ${String(err)}` }]
    };
  }

  // ---- Parse ----
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      valid: false,
      errors: [`manifest JSON parse error: ${String(err)}`],
      diagnostics: [{ kind: 'schema_invalid', message: `manifest at ${manifestPath} is not valid JSON: ${String(err)}` }]
    };
  }

  // ---- Schema validation ----
  const schemaResult = validateArtifactManifest(parsed);
  if (!schemaResult.valid) {
    return schemaResult;
  }

  const manifest = schemaResult.manifest;

  // ---- Path identity check ----
  const resolvedArtifact = path.resolve(artifactPath);
  const resolvedManifestPath = path.resolve(manifest.path);
  if (resolvedManifestPath !== resolvedArtifact) {
    const msg = `manifest.path "${manifest.path}" does not match artifact path "${artifactPath}"`;
    return {
      valid: false,
      errors: [msg],
      diagnostics: [{ kind: 'path_mismatch', message: msg }]
    };
  }

  // ---- Path escaping check ----
  if (allowedRoot !== undefined) {
    const resolvedRoot = path.resolve(allowedRoot);
    if (!resolvedManifestPath.startsWith(resolvedRoot + path.sep) && resolvedManifestPath !== resolvedRoot) {
      const msg = `manifest.path "${manifest.path}" escapes allowed root "${allowedRoot}"`;
      return {
        valid: false,
        errors: [msg],
        diagnostics: [{ kind: 'path_escaping', message: msg }]
      };
    }
  }

  // ---- Integrity check (hash + byteCount) ----
  if (verifyIntegrity) {
    if (!fs.existsSync(resolvedArtifact)) {
      const msg = `artifact file does not exist: ${resolvedArtifact}`;
      return {
        valid: false,
        errors: [msg],
        diagnostics: [{ kind: 'stale', message: msg }]
      };
    }

    let artifactRaw: Buffer;
    try {
      artifactRaw = fs.readFileSync(resolvedArtifact);
    } catch (err) {
      return {
        valid: false,
        errors: [`artifact read error: ${String(err)}`],
        diagnostics: [{ kind: 'read_error', message: `failed to read artifact at ${resolvedArtifact}: ${String(err)}` }]
      };
    }

    const actualBytes = artifactRaw.length;
    const actualSha256 = createHash('sha256').update(artifactRaw).digest('hex').slice(0, 16);

    // Truncation check: manifest says non-zero bytes but artifact is empty.
    if (manifest.byteCount > 0 && actualBytes === 0) {
      const msg = `artifact is truncated (manifest.byteCount=${manifest.byteCount}, actual=0)`;
      return {
        valid: false,
        errors: [msg],
        diagnostics: [{ kind: 'truncated', message: msg }]
      };
    }

    if (actualBytes !== manifest.byteCount) {
      const msg = `byteCount mismatch: manifest=${manifest.byteCount}, actual=${actualBytes}`;
      return {
        valid: false,
        errors: [msg],
        diagnostics: [{ kind: 'byte_mismatch', message: msg }]
      };
    }

    if (actualSha256 !== manifest.sha256) {
      const msg = `sha256 mismatch: manifest=${manifest.sha256}, actual=${actualSha256}`;
      return {
        valid: false,
        errors: [msg],
        diagnostics: [{ kind: 'hash_mismatch', message: msg }]
      };
    }
  }

  return { valid: true, manifest };
}

// ---------------------------------------------------------------------------
// Schema id constant (registration lives in SchemaRegistry.ts to avoid
// circular imports — SchemaRegistry.ts imports ARTIFACT_MANIFEST_JSON_SCHEMA
// from this module and registers the entry inline alongside other seed schemas).
// ---------------------------------------------------------------------------

/** Stable schema id for the ArtifactManifest boundary contract. */
export const ARTIFACT_MANIFEST_SCHEMA_ID = 'harness.artifact.manifest';
