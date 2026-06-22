/**
 * PiToolCallRevalidation — post-mutation input revalidation helper (dsm2.8).
 *
 * PURPOSE
 * -------
 * After FileAccessPolicy.apply() mutates event.input in place (e.g. delete-conversion
 * rewrites command to trash_cli.js and stamps __orrElseDeleteConverted), the
 * post-mutation input is validated against the admitted Pi-tool-call schema BEFORE
 * any event-store write, policy decision, span/telemetry correlation, or pass-through.
 *
 * On failure, fails closed with a structured rejection carrying a mutation record
 * (reason code, pre/post hashes, validation result) — never the raw payload.
 *
 * This mirrors the existing dsm2.2 fail-closed pattern in ProjectToolRegistrar.ts.
 *
 * DESIGN
 * ------
 * - Pure: no side effects, no I/O.
 * - Uses node:crypto sha256 for stable hashes.
 * - schemaRegistry.getValidator() throws on unknown id (fail-closed by design).
 * - A bounded canonical serializer caps the input at MAX_HASH_CHARS to prevent
 *   unbounded allocation on adversarial inputs.
 */

import * as crypto from 'node:crypto';
import { schemaRegistry } from './SchemaRegistry.js';
import type { PiToolCallSchemaId } from './PiToolCallSchemas.js';

// ---------------------------------------------------------------------------
// Observer version (bump when the revalidation logic changes)
// ---------------------------------------------------------------------------

export const OBSERVER_VERSION = 'dsm2.8:1';

// ---------------------------------------------------------------------------
// Bounded canonical serializer
// ---------------------------------------------------------------------------

const MAX_HASH_CHARS = 65_536; // 64 KiB string limit

/**
 * Produce a bounded canonical JSON string for hashing.
 * Keys are sorted for stability; string is capped at MAX_HASH_CHARS.
 */
function canonicalJson(value: unknown): string {
  const full = stableStringify(value);
  return full.length <= MAX_HASH_CHARS ? full : full.slice(0, MAX_HASH_CHARS) + '…';
}

function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object' || Array.isArray(value)) {
    return JSON.stringify(value) ?? 'null';
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  const pairs = sortedKeys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
  return `{${pairs.join(',')}}`;
}

/**
 * Compute a stable sha256 hex hash for an input object.
 */
function sha256Hash(value: unknown): string {
  const serialized = canonicalJson(value);
  return crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Bounded safe arg summary
// ---------------------------------------------------------------------------

const MAX_ARG_SUMMARY_CHARS = 512;
const REDACTED = '[REDACTED]';

/**
 * Build a bounded safe arg summary from input — strips any string value longer
 * than MAX_ARG_SUMMARY_CHARS and never emits raw content.
 */
function boundedArgSummary(input: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') {
      summary[key] = value.length <= MAX_ARG_SUMMARY_CHARS
        ? `[string:${value.length}]`
        : `[string:${value.length}:truncated]`;
    } else if (typeof value === 'boolean' || typeof value === 'number') {
      summary[key] = value;
    } else if (value === null || value === undefined) {
      summary[key] = null;
    } else {
      summary[key] = REDACTED;
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PreMutationEvidence {
  readonly toolCallId: string | null;
  readonly toolName: string;
  readonly schemaId: PiToolCallSchemaId;
  readonly preHash: string;
  readonly argSummary: Record<string, unknown>;
  readonly observedAt: number;
  readonly observerVersion: string;
}

export interface MutationRecord {
  readonly reasonCode: string;
  readonly preHash: string;
  readonly postHash: string;
  readonly schemaId: PiToolCallSchemaId;
  readonly admittedVsNormalized: boolean;
  readonly normalizedFields: readonly string[];
  readonly validationResult: 'PASS' | 'FAIL' | 'SCHEMA_ERROR';
  readonly validationErrors?: readonly unknown[];
}

export interface RevalidationSuccess {
  readonly valid: true;
  readonly preMutationEvidence: PreMutationEvidence;
  readonly mutationRecord: MutationRecord;
}

export interface RevalidationFailure {
  readonly valid: false;
  /** Structured rejection — reason code + ajv error summary. NO raw payload. */
  readonly rejection: {
    readonly reasonCode: string;
    readonly schemaId: string;
    readonly errorSummary: string;
  };
  readonly preMutationEvidence: PreMutationEvidence;
  readonly mutationRecord: MutationRecord;
}

export type RevalidationResult = RevalidationSuccess | RevalidationFailure;

export interface RevalidatePiToolCallMutationParams {
  readonly toolName: string;
  readonly toolCallId: string | null | undefined;
  readonly preMutationInput: Record<string, unknown>;
  readonly postMutationInput: Record<string, unknown>;
  readonly schemaId: PiToolCallSchemaId;
  readonly observerVersion: string;
  readonly observedAt: number;
}

// ---------------------------------------------------------------------------
// Core revalidation function
// ---------------------------------------------------------------------------

/**
 * Revalidate the post-mutation Pi tool call input against the admitted schema.
 *
 * FAIL CLOSED:
 * - Unknown schema id → throws SchemaRegistryError (caught by caller)
 * - Missing/non-string toolCallId → structured rejection (MALFORMED_TOOL_CALL_ID)
 * - Post-mutation input fails validation → structured rejection (MUTATION_SCHEMA_VIOLATION)
 * - Post-mutation input passes → success with mutation record
 *
 * Never emits raw input in rejections — only hashes, reason codes, and ajv error summaries.
 */
export function revalidatePiToolCallMutation(
  params: RevalidatePiToolCallMutationParams
): RevalidationResult {
  const { toolName, toolCallId, preMutationInput, postMutationInput, schemaId, observerVersion, observedAt } = params;

  // Capture pre/post hashes (stable, bounded)
  const preHash = sha256Hash(preMutationInput);
  const postHash = sha256Hash(postMutationInput);
  const argSummary = boundedArgSummary(preMutationInput);

  // Detect which fields were normalized (present in post but not pre, or changed)
  const normalizedFields = detectNormalizedFields(preMutationInput, postMutationInput);
  const admittedVsNormalized = normalizedFields.length > 0;

  // Build immutable pre-mutation evidence
  const preMutationEvidence: PreMutationEvidence = {
    toolCallId: typeof toolCallId === 'string' ? toolCallId : null,
    toolName,
    schemaId,
    preHash,
    argSummary,
    observedAt,
    observerVersion,
  };

  // Validate toolCallId — fail-closed on missing/non-string
  if (toolCallId === null || toolCallId === undefined || typeof toolCallId !== 'string' || !toolCallId.trim()) {
    const mutationRecord: MutationRecord = {
      reasonCode: 'MALFORMED_TOOL_CALL_ID',
      preHash,
      postHash,
      schemaId,
      admittedVsNormalized,
      normalizedFields,
      validationResult: 'FAIL',
    };
    return {
      valid: false,
      rejection: {
        reasonCode: 'MALFORMED_TOOL_CALL_ID',
        schemaId,
        errorSummary: `toolCallId is missing or non-string (type: ${typeof toolCallId})`,
      },
      preMutationEvidence,
      mutationRecord,
    };
  }

  // Look up the admitted schema validator — throws SchemaRegistryError on unknown id
  // (fail-closed by schemaRegistry.getValidator semantics)
  const validate = schemaRegistry.getValidator(schemaId);

  // Validate post-mutation input
  const isValid = validate(postMutationInput);
  const ajvErrors = validate.errors ? [...validate.errors] : [];

  const mutationRecord: MutationRecord = {
    reasonCode: isValid ? 'OK' : 'MUTATION_SCHEMA_VIOLATION',
    preHash,
    postHash,
    schemaId,
    admittedVsNormalized,
    normalizedFields,
    validationResult: isValid ? 'PASS' : 'FAIL',
    ...(ajvErrors.length > 0 ? { validationErrors: ajvErrors.map(sanitizeAjvError) } : {}),
  };

  if (!isValid) {
    const errorSummary = buildErrorSummary(ajvErrors);
    return {
      valid: false,
      rejection: {
        reasonCode: 'MUTATION_SCHEMA_VIOLATION',
        schemaId,
        errorSummary,
      },
      preMutationEvidence,
      mutationRecord,
    };
  }

  return {
    valid: true,
    preMutationEvidence,
    mutationRecord,
  };
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function detectNormalizedFields(
  pre: Record<string, unknown>,
  post: Record<string, unknown>
): readonly string[] {
  const fields: string[] = [];
  for (const key of Object.keys(post)) {
    if (!(key in pre) || pre[key] !== post[key]) {
      fields.push(key);
    }
  }
  return fields;
}

/**
 * Sanitize an AJV error object — omit the `data` field which may contain raw input.
 */
function sanitizeAjvError(err: unknown): unknown {
  if (!err || typeof err !== 'object') return String(err);
  const e = err as Record<string, unknown>;
  const { data: _data, ...safe } = e;
  return safe;
}

/**
 * Build a bounded human-readable error summary from AJV errors.
 * Never includes `data` values (raw input).
 */
function buildErrorSummary(errors: unknown[]): string {
  if (errors.length === 0) return 'validation failed (no ajv errors)';
  const messages = errors
    .slice(0, 5) // cap at 5 errors
    .map(e => {
      if (!e || typeof e !== 'object') return String(e);
      const err = e as Record<string, unknown>;
      const path = typeof err.instancePath === 'string' ? err.instancePath : '';
      const msg = typeof err.message === 'string' ? err.message : 'unknown error';
      return path ? `${path}: ${msg}` : msg;
    });
  const suffix = errors.length > 5 ? ` (+${errors.length - 5} more)` : '';
  return messages.join('; ') + suffix;
}
