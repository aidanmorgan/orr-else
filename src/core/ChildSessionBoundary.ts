/**
 * ChildSessionBoundary — pi-experiment-dsm2.11
 *
 * Single schema-validated child-session (subagent) boundary record that the
 * coordinator admits at every teammate spawn. Binds per-spawn facts into a
 * single fingerprinted record and provides:
 *
 *   1. ChildSessionBoundaryRecord — the typed boundary record interface.
 *   2. buildChildSessionBoundary(input) — builder that derives every field from
 *      already-admitted inputs with safe defaults.
 *   3. validateChildSessionBoundary() — wraps validateHandoffPayload against the
 *      'harness.childSession.boundary' schema.
 *   4. classifyChildHandoff(payload, ctx) — authoritative-handoff classifier
 *      returning { authoritative: true } only when the payload is schema-valid,
 *      runId matches, and it is a real handoff artifact/domain event.
 *
 * NO-RECURSION INVARIANT
 * ----------------------
 * Workers cannot spawn workers. Only BeadSpawnCoordinator.spawnTeammateInTmux
 * performs spawns. buildChildSessionBoundary() rejects spawnDepth > maxDepth
 * (default: maxDepth 0 = no recursion, noRecursion: true).
 *
 * SAFE DEFAULTS (cerdiwen-compatible)
 * ------------------------------------
 * Every cerdiwen state (none declare contextPolicy/fanout) defaults to:
 *   inheritedContextMode = freshSubagent
 *   maxDepth = 0 / noRecursion = true
 *   worktreeScope from worktreePolicy
 *   artifactOutputDir from settings.artifacts.baseDir
 * No harness.yaml edits required.
 */

import { schemaRegistry, type SchemaRegistryEntry } from './SchemaRegistry.js';
import { validateHandoffPayload, type HandoffValidationResult } from './HandoffSchemas.js';

// ---------------------------------------------------------------------------
// Schema ID
// ---------------------------------------------------------------------------

/** Stable schema id for the child-session boundary record (dsm2.11). */
export const CHILD_SESSION_BOUNDARY_SCHEMA_ID = 'harness.childSession.boundary';

// ---------------------------------------------------------------------------
// ChildSessionBoundaryRecord — the typed boundary record
// ---------------------------------------------------------------------------

/** Scope describing the worktree or project-root space the child runs in. */
export interface WorktreeScope {
  /** 'worktree' | 'projectRoot' */
  mode: 'worktree' | 'projectRoot';
  /** Absolute path to the worktree (when mode = 'worktree'). */
  worktreePath?: string;
  /** Absolute path to the project root (when mode = 'projectRoot'). */
  projectRoot?: string;
}

/** The parent-visible status-event contract the child must satisfy. */
export interface ParentStatusEventContract {
  /** Schema id the child's terminal handoff must satisfy. */
  schemaId: string;
  /** Status-mutating event names the parent accepts (e.g. STATE_TRANSITIONED, STATE_FAILED). */
  eventNames: string[];
}

/**
 * Child-session boundary record (pi-experiment-dsm2.11).
 *
 * Every field is deterministic — set by harness machinery from already-admitted
 * inputs. No model-authored fields.
 */
export interface ChildSessionBoundaryRecord {
  /** Stable identifier for this record type. */
  schemaId: typeof CHILD_SESSION_BOUNDARY_SCHEMA_ID;
  /** The run identifier binding this record to a coordinator run. */
  runId: string;
  /** The bead being spawned. */
  beadId: string;
  /** The statechart state being executed. */
  stateId: string;
  /** The context-instance id assigned at spawn time. */
  contextInstanceId: string;
  /** Admitted role (from state.identity.role, defaults to 'worker'). */
  role: string;
  /** Resolved active tool names for this spawn (sorted, deduplicated). */
  allowedTools: string[];
  /**
   * Inherited context mode: 'freshSubagent' | 'namedContinuation'.
   * Default: freshSubagent (matches all cerdiwen states).
   */
  inheritedContextMode: 'freshSubagent' | 'namedContinuation';
  /** The configured spawn depth (0 = coordinator, 1 = first-level child, etc.). */
  spawnDepth: number;
  /** Maximum spawn depth allowed (default: 0 = no recursion). */
  maxDepth: number;
  /** When true, this child CANNOT spawn further children. */
  noRecursion: boolean;
  /** Worktree/root scope for the child session. */
  worktreeScope: WorktreeScope;
  /** Resolved base artifact output directory. */
  artifactOutputDir: string;
  /** Schema id the child's terminal handoff artifact must satisfy. */
  handoffSchemaId: string;
  /** Admitted harness fingerprint (digest ref, admission-time). */
  admittedFingerprint: string;
  /** Execution boundary ref (digest/id from PiExecutionBoundaryInventory). */
  executionBoundaryRef: string;
  /** Initial Pi lifecycle state (WORKER_ADMITTED at spawn). */
  lifecycleState: string;
  /** Parent-visible status-event contract. */
  parentStatusEventContract: ParentStatusEventContract;
}

// ---------------------------------------------------------------------------
// Builder input type
// ---------------------------------------------------------------------------

/**
 * Inputs to buildChildSessionBoundary(). Derives all boundary fields from
 * already-admitted harness inputs.
 */
export interface ChildSessionBoundaryInput {
  runId: string;
  beadId: string;
  stateId: string;
  contextInstanceId: string;
  /** Admitted role string (defaults to 'worker' when absent). */
  role?: string;
  /** Resolved active tool names (sorted). */
  allowedTools: string[];
  /** Resolved context policy mode (string — accepts StateContextPolicy enum values or string literals). */
  inheritedContextMode: string;
  /** Current spawn depth (0 = coordinator spawning directly). */
  spawnDepth?: number;
  /** Maximum spawn depth allowed (default: 0 = no recursion). */
  maxDepth?: number;
  /** Worktree scope (worktree path or project root). */
  worktreeScope: WorktreeScope;
  /** Resolved artifact output base dir. */
  artifactOutputDir: string;
  /** Schema id the child's terminal handoff must satisfy. */
  handoffSchemaId: string;
  /** Admitted harness fingerprint string. */
  admittedFingerprint: string;
  /** Execution boundary reference string. */
  executionBoundaryRef: string;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * Build a ChildSessionBoundaryRecord from already-admitted inputs.
 *
 * Throws when:
 *   - spawnDepth > maxDepth (no-recursion invariant violation)
 *
 * Safe defaults (cerdiwen-compatible):
 *   - role = 'worker'
 *   - spawnDepth = 0
 *   - maxDepth = 0 (noRecursion = true)
 *   - inheritedContextMode = freshSubagent
 *   - lifecycleState = 'WORKER_ADMITTED'
 */
export function buildChildSessionBoundary(
  input: ChildSessionBoundaryInput
): ChildSessionBoundaryRecord {
  const spawnDepth = input.spawnDepth ?? 0;
  const maxDepth = input.maxDepth ?? 0;

  // No-recursion invariant: reject spawnDepth > maxDepth.
  if (spawnDepth > maxDepth) {
    throw new ChildSessionBoundaryError(
      `NO_RECURSION_VIOLATED: spawnDepth ${spawnDepth} exceeds maxDepth ${maxDepth} ` +
      `for bead "${input.beadId}" state "${input.stateId}". ` +
      `Workers cannot spawn workers (only the coordinator may call spawnTeammateInTmux).`
    );
  }

  const noRecursion = maxDepth === 0;

  // Normalize context mode to the boundary union type.
  const inheritedContextMode: 'freshSubagent' | 'namedContinuation' =
    input.inheritedContextMode === 'namedContinuation'
      ? 'namedContinuation'
      : 'freshSubagent';

  return {
    schemaId: CHILD_SESSION_BOUNDARY_SCHEMA_ID,
    runId: input.runId,
    beadId: input.beadId,
    stateId: input.stateId,
    contextInstanceId: input.contextInstanceId,
    role: input.role ?? 'worker',
    allowedTools: [...input.allowedTools].sort(),
    inheritedContextMode,
    spawnDepth,
    maxDepth,
    noRecursion,
    worktreeScope: input.worktreeScope,
    artifactOutputDir: input.artifactOutputDir,
    handoffSchemaId: input.handoffSchemaId,
    admittedFingerprint: input.admittedFingerprint,
    executionBoundaryRef: input.executionBoundaryRef,
    lifecycleState: 'WORKER_ADMITTED',
    parentStatusEventContract: {
      schemaId: 'harness.handoff.statusMutatingEvent',
      eventNames: [
        'STATE_TRANSITIONED',
        'STATE_FAILED',
        'STATE_BLOCKED',
        'CONTEXT_RESTART_REQUESTED',
        'HARNESS_RESTART_REQUESTED'
      ]
    }
  };
}

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

/**
 * Validate a ChildSessionBoundaryRecord against 'harness.childSession.boundary'.
 * Wraps validateHandoffPayload (fail-closed).
 */
export function validateChildSessionBoundary(
  record: unknown,
  context?: { beadId?: string; stateId?: string; runId?: string }
): HandoffValidationResult {
  return validateHandoffPayload(CHILD_SESSION_BOUNDARY_SCHEMA_ID, record, context);
}

// ---------------------------------------------------------------------------
// Authoritative-handoff classifier
// ---------------------------------------------------------------------------

/**
 * Non-authoritative classification reasons (closed vocabulary).
 *
 * RAW_PROSE                — no schema-valid handoff; child emitted plain text.
 * HIDDEN_MESSAGE_SUCCESS_CLAIM — hidden message or non-protocol success claim.
 * MALFORMED_HANDOFF        — payload fails handoff schema validation.
 * MISSING_ARTIFACT         — expected artifact absent from filesystem.
 * STALE_FROM_ANOTHER_RUN   — payload.runId does not match ctx.runId.
 * CHILD_TIMEOUT            — child session timed out (no handoff produced).
 */
export type NonAuthoritativeReason =
  | 'RAW_PROSE'
  | 'HIDDEN_MESSAGE_SUCCESS_CLAIM'
  | 'MALFORMED_HANDOFF'
  | 'MISSING_ARTIFACT'
  | 'STALE_FROM_ANOTHER_RUN'
  | 'CHILD_TIMEOUT';

/** Classification context passed to classifyChildHandoff. */
export interface HandoffClassifierContext {
  /** The boundary record for the child session. */
  boundary: ChildSessionBoundaryRecord;
  /** The coordinator's current run id. */
  runId: string;
}

/** Result of classifyChildHandoff. */
export type HandoffClassificationResult =
  | { authoritative: true }
  | { authoritative: false; reason: NonAuthoritativeReason; detail?: string };

/**
 * Classify a child handoff payload as authoritative or non-authoritative.
 *
 * Returns { authoritative: true } ONLY when ALL of:
 *   1. The payload is a non-null object (not raw prose).
 *   2. The payload is not a hidden-message success claim.
 *   3. The payload validates against boundary.handoffSchemaId.
 *   4. payload.runId matches ctx.runId.
 *   5. The declared artifact is present (bytes > 0 from artifactRefs if present).
 *
 * Otherwise returns { authoritative: false, reason } with a reason from the
 * closed NonAuthoritativeReason vocabulary.
 */
export function classifyChildHandoff(
  payload: unknown,
  ctx: HandoffClassifierContext
): HandoffClassificationResult {
  // 1. Raw prose guard (no schema-valid handoff at all).
  if (typeof payload === 'string' || payload === null || payload === undefined) {
    return { authoritative: false, reason: 'RAW_PROSE', detail: 'Payload is not an object' };
  }

  const obj = payload as Record<string, unknown>;

  // 2. Hidden-message success claim guard.
  // Detect patterns like { type: 'success', message: '...' } with no schema fields.
  if (isHiddenMessageSuccessClaim(obj)) {
    return {
      authoritative: false,
      reason: 'HIDDEN_MESSAGE_SUCCESS_CLAIM',
      detail: 'Payload appears to be a hidden-message success claim (no schema-valid handoff structure)'
    };
  }

  // 3. Schema validation against the boundary's declared handoffSchemaId.
  const validationResult = validateHandoffPayload(ctx.boundary.handoffSchemaId, payload, {
    beadId: ctx.boundary.beadId,
    stateId: ctx.boundary.stateId,
    runId: ctx.runId
  });

  if (!validationResult.valid) {
    return {
      authoritative: false,
      reason: 'MALFORMED_HANDOFF',
      detail: `Schema validation failed against "${ctx.boundary.handoffSchemaId}": ` +
        validationResult.diagnostic.failurePath.join('; ')
    };
  }

  // 4. Run id match guard (stale artifact from another run).
  const payloadRunId = obj['runId'];
  if (payloadRunId !== undefined && payloadRunId !== ctx.runId) {
    return {
      authoritative: false,
      reason: 'STALE_FROM_ANOTHER_RUN',
      detail: `payload.runId "${String(payloadRunId)}" does not match coordinator runId "${ctx.runId}"`
    };
  }

  // 5. Artifact presence check (when artifactRefs is declared).
  const artifactRefs = obj['artifactRefs'];
  if (Array.isArray(artifactRefs)) {
    for (const ref of artifactRefs as Array<Record<string, unknown>>) {
      if (typeof ref === 'object' && ref !== null) {
        const bytes = ref['bytes'];
        if (typeof bytes === 'number' && bytes === 0) {
          return {
            authoritative: false,
            reason: 'MISSING_ARTIFACT',
            detail: `Artifact ref declares 0 bytes (absent): "${String(ref['semanticPath'] ?? ref['artifactPath'] ?? 'unknown')}"`
          };
        }
      }
    }
  }

  return { authoritative: true };
}

/**
 * Classify a child timeout as non-authoritative (CHILD_TIMEOUT).
 * Convenience helper for timeout handling paths.
 */
export function classifyChildTimeout(): HandoffClassificationResult {
  return { authoritative: false, reason: 'CHILD_TIMEOUT', detail: 'Child session timed out; no handoff produced' };
}

// ---------------------------------------------------------------------------
// Hidden-message success claim detector
// ---------------------------------------------------------------------------

/**
 * Detect hidden-message success claims: payloads that look like success signals
 * but do not carry a valid handoff schema structure.
 *
 * Heuristics (any of):
 *   - Has a 'type' field containing 'success' (case-insensitive) but lacks required handoff fields.
 *   - Has a 'status' field equal to 'success'/'done'/'complete' but lacks required handoff fields.
 *   - Has an 'outcome' field equal to 'SUCCESS' but lacks required handoff fields (beadId/stateId).
 */
function isHiddenMessageSuccessClaim(obj: Record<string, unknown>): boolean {
  const hasRequiredHandoffFields = (
    typeof obj['beadId'] === 'string' &&
    typeof obj['stateId'] === 'string'
  );
  if (hasRequiredHandoffFields) return false; // Could be a real handoff — let schema validate.

  const type = typeof obj['type'] === 'string' ? obj['type'].toLowerCase() : '';
  if (type === 'success' || type === 'done' || type === 'complete') return true;

  const status = typeof obj['status'] === 'string' ? obj['status'].toLowerCase() : '';
  if (status === 'success' || status === 'done' || status === 'complete') return true;

  const outcome = typeof obj['outcome'] === 'string' ? obj['outcome'].toUpperCase() : '';
  if (outcome === 'SUCCESS' && !hasRequiredHandoffFields) return true;

  return false;
}

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

/** Thrown when buildChildSessionBoundary() rejects inputs (no-recursion violation, etc.). */
export class ChildSessionBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChildSessionBoundaryError';
  }
}

// ---------------------------------------------------------------------------
// JSON Schema registration
// ---------------------------------------------------------------------------

interface AnnotatedSchemaEntry extends SchemaRegistryEntry {
  readonly llmAuthoredFields?: readonly string[];
  readonly deterministicEvidenceFields?: readonly string[];
}

const childSessionBoundaryEntry: AnnotatedSchemaEntry = {
  id: CHILD_SESSION_BOUNDARY_SCHEMA_ID,
  version: '1.0.0',
  owner: 'src/core/ChildSessionBoundary.ts',
  replayPolicy: 'CRITICAL',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  unknownPropertyPolicy: {
    kind: 'named_extension_map',
    valueSchemaId: CHILD_SESSION_BOUNDARY_SCHEMA_ID,
    replayImpact: 'CRITICAL',
  },
  // All fields are deterministic — no LLM-authored content in boundary records.
  llmAuthoredFields: [],
  deterministicEvidenceFields: [
    'schemaId', 'runId', 'beadId', 'stateId', 'contextInstanceId',
    'role', 'allowedTools', 'inheritedContextMode',
    'spawnDepth', 'maxDepth', 'noRecursion',
    'worktreeScope', 'artifactOutputDir', 'handoffSchemaId',
    'admittedFingerprint', 'executionBoundaryRef',
    'lifecycleState', 'parentStatusEventContract'
  ],
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: [
      'schemaId', 'runId', 'beadId', 'stateId', 'contextInstanceId',
      'role', 'allowedTools', 'inheritedContextMode',
      'spawnDepth', 'maxDepth', 'noRecursion',
      'worktreeScope', 'artifactOutputDir', 'handoffSchemaId',
      'admittedFingerprint', 'executionBoundaryRef',
      'lifecycleState', 'parentStatusEventContract'
    ],
    additionalProperties: true,
    properties: {
      schemaId:            { type: 'string', const: CHILD_SESSION_BOUNDARY_SCHEMA_ID },
      runId:               { type: 'string', minLength: 1 },
      beadId:              { type: 'string', minLength: 1 },
      stateId:             { type: 'string', minLength: 1 },
      contextInstanceId:   { type: 'string', minLength: 1 },
      role:                { type: 'string', minLength: 1 },
      allowedTools:        { type: 'array', items: { type: 'string' } },
      inheritedContextMode: {
        type: 'string',
        enum: ['freshSubagent', 'namedContinuation']
      },
      spawnDepth:  { type: 'integer', minimum: 0 },
      maxDepth:    { type: 'integer', minimum: 0 },
      noRecursion: { type: 'boolean' },
      worktreeScope: {
        type: 'object',
        required: ['mode'],
        additionalProperties: true,
        properties: {
          mode:         { type: 'string', enum: ['worktree', 'projectRoot'] },
          worktreePath: { type: 'string' },
          projectRoot:  { type: 'string' }
        }
      },
      artifactOutputDir: { type: 'string', minLength: 1 },
      handoffSchemaId:   { type: 'string', minLength: 1 },
      admittedFingerprint:    { type: 'string', minLength: 1 },
      executionBoundaryRef:   { type: 'string', minLength: 1 },
      lifecycleState:         { type: 'string', minLength: 1 },
      parentStatusEventContract: {
        type: 'object',
        required: ['schemaId', 'eventNames'],
        additionalProperties: false,
        properties: {
          schemaId:   { type: 'string', minLength: 1 },
          eventNames: { type: 'array', items: { type: 'string', minLength: 1 } }
        }
      }
    }
  },
  positiveFixtures: [
    {
      label: 'fresh subagent boundary (default cerdiwen-compatible)',
      value: {
        schemaId: CHILD_SESSION_BOUNDARY_SCHEMA_ID,
        runId: 'run-abc-123',
        beadId: 'pi-experiment-dsm2.11',
        stateId: 'RequirementsAnalysis',
        contextInstanceId: 'ctx-pi-experiment-dsm2.11-RequirementsAnalysis-1000',
        role: 'worker',
        allowedTools: ['submit_checkpoint', 'signal_completion'],
        inheritedContextMode: 'freshSubagent',
        spawnDepth: 0,
        maxDepth: 0,
        noRecursion: true,
        worktreeScope: {
          mode: 'worktree',
          worktreePath: '/tmp/worktrees/pi-experiment-dsm2.11'
        },
        artifactOutputDir: '.pi/artifacts',
        handoffSchemaId: 'harness.handoff.statusMutatingEvent',
        admittedFingerprint: 'sha256:abc123def456abc1',
        executionBoundaryRef: 'execboundary:abc123def456abc1',
        lifecycleState: 'WORKER_ADMITTED',
        parentStatusEventContract: {
          schemaId: 'harness.handoff.statusMutatingEvent',
          eventNames: [
            'STATE_TRANSITIONED',
            'STATE_FAILED',
            'STATE_BLOCKED',
            'CONTEXT_RESTART_REQUESTED',
            'HARNESS_RESTART_REQUESTED'
          ]
        }
      }
    },
    {
      label: 'named continuation boundary',
      value: {
        schemaId: CHILD_SESSION_BOUNDARY_SCHEMA_ID,
        runId: 'run-def-456',
        beadId: 'pi-experiment-dsm2.11',
        stateId: 'Implementation',
        contextInstanceId: 'ctx-pi-experiment-dsm2.11-Implementation-2000',
        role: 'worker',
        allowedTools: ['submit_checkpoint', 'signal_completion', 'query_artifact'],
        inheritedContextMode: 'namedContinuation',
        spawnDepth: 0,
        maxDepth: 0,
        noRecursion: true,
        worktreeScope: {
          mode: 'worktree',
          worktreePath: '/tmp/worktrees/pi-experiment-dsm2.11-impl'
        },
        artifactOutputDir: '.pi/artifacts',
        handoffSchemaId: 'harness.handoff.statusMutatingEvent',
        admittedFingerprint: 'sha256:def456abc123def4',
        executionBoundaryRef: 'execboundary:def456abc123def4',
        lifecycleState: 'WORKER_ADMITTED',
        parentStatusEventContract: {
          schemaId: 'harness.handoff.statusMutatingEvent',
          eventNames: [
            'STATE_TRANSITIONED',
            'STATE_FAILED',
            'STATE_BLOCKED',
            'CONTEXT_RESTART_REQUESTED',
            'HARNESS_RESTART_REQUESTED'
          ]
        }
      }
    }
  ],
  negativeFixtures: [
    {
      label: 'missing required beadId',
      value: {
        schemaId: CHILD_SESSION_BOUNDARY_SCHEMA_ID,
        runId: 'run-abc-123',
        stateId: 'RequirementsAnalysis',
        contextInstanceId: 'ctx-1',
        role: 'worker',
        allowedTools: [],
        inheritedContextMode: 'freshSubagent',
        spawnDepth: 0,
        maxDepth: 0,
        noRecursion: true,
        worktreeScope: { mode: 'worktree' },
        artifactOutputDir: '.pi/artifacts',
        handoffSchemaId: 'harness.handoff.statusMutatingEvent',
        admittedFingerprint: 'sha256:abc',
        executionBoundaryRef: 'execboundary:abc',
        lifecycleState: 'WORKER_ADMITTED',
        parentStatusEventContract: { schemaId: 'harness.handoff.statusMutatingEvent', eventNames: [] }
      }
    },
    {
      label: 'inheritedContextMode outside enum (invalid value)',
      value: {
        schemaId: CHILD_SESSION_BOUNDARY_SCHEMA_ID,
        runId: 'run-abc-123',
        beadId: 'pi-experiment-test',
        stateId: 'Planning',
        contextInstanceId: 'ctx-1',
        role: 'worker',
        allowedTools: [],
        inheritedContextMode: 'sameSession',
        spawnDepth: 0,
        maxDepth: 0,
        noRecursion: true,
        worktreeScope: { mode: 'worktree' },
        artifactOutputDir: '.pi/artifacts',
        handoffSchemaId: 'harness.handoff.statusMutatingEvent',
        admittedFingerprint: 'sha256:abc',
        executionBoundaryRef: 'execboundary:abc',
        lifecycleState: 'WORKER_ADMITTED',
        parentStatusEventContract: { schemaId: 'harness.handoff.statusMutatingEvent', eventNames: [] }
      }
    },
    {
      label: 'spawnDepth is negative (invalid)',
      value: {
        schemaId: CHILD_SESSION_BOUNDARY_SCHEMA_ID,
        runId: 'run-abc-123',
        beadId: 'pi-experiment-test',
        stateId: 'Planning',
        contextInstanceId: 'ctx-1',
        role: 'worker',
        allowedTools: [],
        inheritedContextMode: 'freshSubagent',
        spawnDepth: -1,
        maxDepth: 0,
        noRecursion: true,
        worktreeScope: { mode: 'worktree' },
        artifactOutputDir: '.pi/artifacts',
        handoffSchemaId: 'harness.handoff.statusMutatingEvent',
        admittedFingerprint: 'sha256:abc',
        executionBoundaryRef: 'execboundary:abc',
        lifecycleState: 'WORKER_ADMITTED',
        parentStatusEventContract: { schemaId: 'harness.handoff.statusMutatingEvent', eventNames: [] }
      }
    },
    {
      label: 'missing admittedFingerprint',
      value: {
        schemaId: CHILD_SESSION_BOUNDARY_SCHEMA_ID,
        runId: 'run-abc-123',
        beadId: 'pi-experiment-test',
        stateId: 'Planning',
        contextInstanceId: 'ctx-1',
        role: 'worker',
        allowedTools: [],
        inheritedContextMode: 'freshSubagent',
        spawnDepth: 0,
        maxDepth: 0,
        noRecursion: true,
        worktreeScope: { mode: 'worktree' },
        artifactOutputDir: '.pi/artifacts',
        handoffSchemaId: 'harness.handoff.statusMutatingEvent',
        executionBoundaryRef: 'execboundary:abc',
        lifecycleState: 'WORKER_ADMITTED',
        parentStatusEventContract: { schemaId: 'harness.handoff.statusMutatingEvent', eventNames: [] }
      }
    }
  ]
};

schemaRegistry.register(childSessionBoundaryEntry);
