/**
 * pi-experiment-6q0y.47: Harness middleware pipeline model.
 *
 * PURPOSE
 * -------
 * Provides a PURE SYNCHRONOUS typed model of the Orr Else harness pipeline —
 * the ordered sequence of admission, accounting, verification, and transition
 * stages that every request passes through.
 *
 * This module is DESCRIPTOR ONLY: it names and orders the stages and the
 * existing policy modules each stage owns, but does NOT re-implement policy
 * logic.  All existing enforcement behaviour lives in the individual policy
 * modules and extension.ts hooks — this model is additive/descriptive.
 *
 * DESIGN PRINCIPLES (mirror PiLifecycleStateMachine.ts)
 * -------------------------------------------------------
 * - All functions are PURE and SYNCHRONOUS (no Date.now/Math.random).
 * - No raw prompt bodies, raw tool output, or process output in any type.
 *   Evidence is represented as refs (semanticPath + byteCount + sha256).
 * - The PIPELINE_STAGE_ORDER array is the SINGLE canonical ordering; all
 *   consumers must derive ordering from it rather than re-declaring position.
 * - STAGE_DESCRIPTORS maps each stage to the policy IDs it owns.
 *
 * AC7 DISABLED-OPTIONAL-POLICIES
 * --------------------------------
 * resolveEnabledStages(config) returns only the descriptors whose optional
 * stages are enabled in the resolved HarnessConfig.  Absent optional policies
 * are omitted from the enabled set so the manifest reflects the real config.
 *
 * NO-BODY INVARIANT (AC5 — mirror PiBasePromptAdmission.ts no-body contract)
 * ---------------------------------------------------------------------------
 * PipelineRejection.evidenceRefs carries ONLY { semanticPath, byteCount,
 * sha256 } references — never raw prompt bodies or raw process output.
 * buildPipelineRejection() enforces this by construction.
 */

import { DomainEventName } from '../constants/domain.js';
import type { HarnessConfig } from './ConfigLoader.js';

// ---------------------------------------------------------------------------
// PipelineStage — the 7 ordered stages (AC1)
// ---------------------------------------------------------------------------

/**
 * The ordered stages of the Orr Else harness middleware pipeline.
 *
 * Each stage groups the policy modules that enforce a coherent concern.
 * PIPELINE_STAGE_ORDER gives the single canonical ordering; consumers that
 * need to verify ordering must use indexOf checks on that array.
 */
export enum PipelineStage {
  /**
   * STARTUP_PREFLIGHT — pre-session substrate and config validation.
   * Policies: V2_SUBSTRATE_PREFLIGHT, STATECHART_LINT, TOOL_SURFACE_CATALOG.
   * Fires once at SESSION_START before any worker is admitted.
   */
  STARTUP_PREFLIGHT = 'STARTUP_PREFLIGHT',

  /**
   * PROMPT_ADMISSION — prompt assembly and budget pre-flight.
   * Policies: PI_BASE_PROMPT_ADMISSION, PROMPT_BUDGET_ADMISSION.
   * Fires at BEFORE_PROVIDER_REQUEST per model call.
   */
  PROMPT_ADMISSION = 'PROMPT_ADMISSION',

  /**
   * PROVIDER_REQUEST_ADMISSION — provider-request cap and budget check.
   * Policies: PROVIDER_REQUEST_CAP, PROVIDER_BUDGET_PREFLIGHT, RUNTIME_BUDGET_PRE_PROVIDER.
   * Fires at BEFORE_PROVIDER_REQUEST per model call.
   */
  PROVIDER_REQUEST_ADMISSION = 'PROVIDER_REQUEST_ADMISSION',

  /**
   * TOOL_CALL_ADMISSION — tool invocation guards.
   * Policies: LOOP_DETECTION, TOOL_PAYLOAD_BUDGET, TERMINAL_FAILURE_LIMIT.
   * Fires at BEFORE_TOOL_CALL / tool hook per invocation.
   */
  TOOL_CALL_ADMISSION = 'TOOL_CALL_ADMISSION',

  /**
   * TOOL_RESULT_REDUCTION — tool result accounting and recording.
   * Policies: TOOL_RESULT_RECORDER, RUNTIME_BUDGET_ACCOUNTING.
   * Fires after tool invocation completes (AFTER_TOOL_CALL hook).
   */
  TOOL_RESULT_REDUCTION = 'TOOL_RESULT_REDUCTION',

  /**
   * VERIFIER_EXECUTION — verifier and coordinator-gate evaluation.
   * Policies: VERIFIER_GATE, COORDINATOR_VERIFIER_GATE.
   * Fires when a worker posts a terminal/advance route event or checkpoint.
   */
  VERIFIER_EXECUTION = 'VERIFIER_EXECUTION',

  /**
   * TRANSITION_ADMISSION — route event validation and state transition guard.
   * Policies: V2_GATE_AGGREGATOR, TRANSACTIONAL_STATE_GUARD, ROUTE_ADMISSION.
   * Fires when a bead attempts a state transition.
   */
  TRANSITION_ADMISSION = 'TRANSITION_ADMISSION',
}

/**
 * The single canonical ordering of pipeline stages.
 *
 * All consumers that need to reason about ordering MUST derive it from this
 * array via indexOf — they must NOT re-declare or hard-code positions (AC4).
 */
export const PIPELINE_STAGE_ORDER: readonly PipelineStage[] = Object.freeze([
  PipelineStage.STARTUP_PREFLIGHT,
  PipelineStage.PROMPT_ADMISSION,
  PipelineStage.PROVIDER_REQUEST_ADMISSION,
  PipelineStage.TOOL_CALL_ADMISSION,
  PipelineStage.TOOL_RESULT_REDUCTION,
  PipelineStage.VERIFIER_EXECUTION,
  PipelineStage.TRANSITION_ADMISSION,
]);

// ---------------------------------------------------------------------------
// PipelineDecision — deterministic outcome enum (AC2)
// ---------------------------------------------------------------------------

/**
 * The deterministic decision an admission stage produces for a given request.
 *
 * ADMIT   — the request passes this stage; processing continues.
 * REJECT  — the request is rejected at this stage; the configured failure route fires.
 * BLOCK   — the request is blocked (bead remains in current state); no failure route.
 * SKIP    — the stage was not evaluated (policy absent/disabled); no decision made.
 */
export enum PipelineDecision {
  ADMIT = 'ADMIT',
  REJECT = 'REJECT',
  BLOCK = 'BLOCK',
  SKIP = 'SKIP',
}

// ---------------------------------------------------------------------------
// PipelineStageDescriptor — typed registry entry per stage (AC2/AC6)
// ---------------------------------------------------------------------------

/**
 * Descriptor for one pipeline stage.
 *
 * - stage:           the stage identity.
 * - policyIds:       stable IDs of existing policy modules this stage owns.
 * - inputSchemaId:   ID of the schema that describes this stage's input surface.
 * - outputSchemaId:  ID of the schema that describes this stage's output surface.
 * - failureBehavior: what happens when admission fails at this stage.
 *     FAIL_CLOSED     — harness aborts or routes to fail; no partial progress.
 *     WARN_CONTINUE   — harness logs a diagnostic but allows processing to continue.
 *     ROUTE_OUTCOME   — harness emits a deterministic route event (transition driven).
 * - optional:        when true the stage may be absent from the pipeline when
 *                    its policy is not configured (resolveEnabledStages() omits it).
 */
export interface PipelineStageDescriptor {
  readonly stage: PipelineStage;
  readonly policyIds: readonly string[];
  readonly inputSchemaId: string;
  readonly outputSchemaId: string;
  readonly failureBehavior: 'FAIL_CLOSED' | 'WARN_CONTINUE' | 'ROUTE_OUTCOME';
  readonly optional: boolean;
}

// ---------------------------------------------------------------------------
// STAGE_DESCRIPTORS — registry mapping each stage to its policy IDs (AC2/AC6)
// ---------------------------------------------------------------------------

/**
 * The authoritative registry mapping each PipelineStage to the policy IDs
 * of the existing harness modules it owns.
 *
 * DESCRIPTOR ONLY — no policy logic is re-implemented here.  The policy
 * modules listed under policyIds continue to enforce their own rules;
 * this map simply names the ownership relationship.
 *
 * policyIds naming convention: UPPER_SNAKE_CASE stable identifiers matching
 * the module's own declared policy/component name where possible.
 */
export const STAGE_DESCRIPTORS: Readonly<Record<PipelineStage, PipelineStageDescriptor>> = {
  [PipelineStage.STARTUP_PREFLIGHT]: {
    stage: PipelineStage.STARTUP_PREFLIGHT,
    policyIds: [
      'V2_SUBSTRATE_PREFLIGHT',
      'STATECHART_LINT',
      'TOOL_SURFACE_CATALOG',
    ],
    inputSchemaId: 'harness.startup.preflight.input.v1',
    outputSchemaId: 'harness.startup.preflight.output.v1',
    failureBehavior: 'FAIL_CLOSED',
    optional: false,
  },

  [PipelineStage.PROMPT_ADMISSION]: {
    stage: PipelineStage.PROMPT_ADMISSION,
    policyIds: [
      'PI_BASE_PROMPT_ADMISSION',
      'PROMPT_BUDGET_ADMISSION',
    ],
    inputSchemaId: 'harness.prompt.admission.input.v1',
    outputSchemaId: 'harness.prompt.admission.output.v1',
    failureBehavior: 'ROUTE_OUTCOME',
    optional: true,
  },

  [PipelineStage.PROVIDER_REQUEST_ADMISSION]: {
    stage: PipelineStage.PROVIDER_REQUEST_ADMISSION,
    policyIds: [
      'PROVIDER_REQUEST_CAP',
      'PROVIDER_BUDGET_PREFLIGHT',
      'RUNTIME_BUDGET_PRE_PROVIDER',
    ],
    inputSchemaId: 'harness.provider.request.admission.input.v1',
    outputSchemaId: 'harness.provider.request.admission.output.v1',
    failureBehavior: 'ROUTE_OUTCOME',
    optional: true,
  },

  [PipelineStage.TOOL_CALL_ADMISSION]: {
    stage: PipelineStage.TOOL_CALL_ADMISSION,
    policyIds: [
      'LOOP_DETECTION',
      'TOOL_PAYLOAD_BUDGET',
      'TERMINAL_FAILURE_LIMIT',
    ],
    inputSchemaId: 'harness.tool.call.admission.input.v1',
    outputSchemaId: 'harness.tool.call.admission.output.v1',
    failureBehavior: 'ROUTE_OUTCOME',
    optional: false,
  },

  [PipelineStage.TOOL_RESULT_REDUCTION]: {
    stage: PipelineStage.TOOL_RESULT_REDUCTION,
    policyIds: [
      'TOOL_RESULT_RECORDER',
      'RUNTIME_BUDGET_ACCOUNTING',
    ],
    inputSchemaId: 'harness.tool.result.reduction.input.v1',
    outputSchemaId: 'harness.tool.result.reduction.output.v1',
    failureBehavior: 'WARN_CONTINUE',
    optional: false,
  },

  [PipelineStage.VERIFIER_EXECUTION]: {
    stage: PipelineStage.VERIFIER_EXECUTION,
    policyIds: [
      'VERIFIER_GATE',
      'COORDINATOR_VERIFIER_GATE',
    ],
    inputSchemaId: 'harness.verifier.execution.input.v1',
    outputSchemaId: 'harness.verifier.execution.output.v1',
    failureBehavior: 'ROUTE_OUTCOME',
    optional: true,
  },

  [PipelineStage.TRANSITION_ADMISSION]: {
    stage: PipelineStage.TRANSITION_ADMISSION,
    policyIds: [
      'V2_GATE_AGGREGATOR',
      'TRANSACTIONAL_STATE_GUARD',
      'ROUTE_ADMISSION',
    ],
    inputSchemaId: 'harness.transition.admission.input.v1',
    outputSchemaId: 'harness.transition.admission.output.v1',
    failureBehavior: 'ROUTE_OUTCOME',
    optional: false,
  },
};

// ---------------------------------------------------------------------------
// EvidenceRef — a reference to artifact evidence (no raw bodies, AC5)
// ---------------------------------------------------------------------------

/**
 * A reference to an artifact used as evidence in a pipeline rejection.
 *
 * NO raw bodies, no prompt text, no process output — only the semantic
 * path, exact byte count, and SHA-256 digest.  This mirrors the evidenceRefs
 * contract of ROUTE_EVENT_EMITTED.
 */
export interface EvidenceRef {
  readonly semanticPath: string;
  readonly byteCount: number;
  readonly sha256: string;
}

// ---------------------------------------------------------------------------
// PipelineRejection — structured rejection record (AC5 no-body invariant)
// ---------------------------------------------------------------------------

/**
 * Structured record for a pipeline stage rejection.
 *
 * NO-BODY INVARIANT: This type cannot carry raw prompt bodies, tool output,
 * or any other raw content.  Only refs (EvidenceRef) are carried.
 * buildPipelineRejection() enforces this by accepting only typed parameters.
 *
 * idempotencyKey is deterministic for identical inputs (no Math.random/Date.now).
 * Format: `pipeline_rejection:${stage}:${policyId}:${decision}:${runId ?? stateId ?? 'unknown'}`.
 */
export interface PipelineRejection {
  readonly stage: PipelineStage;
  readonly policyId: string;
  readonly decision: PipelineDecision;
  readonly beadId?: string;
  readonly stateId?: string;
  readonly actionId?: string;
  readonly runId?: string;
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly idempotencyKey: string;
}

/**
 * Build a PipelineRejection record.
 *
 * PURE and SYNCHRONOUS.  No Date.now() or Math.random() — idempotencyKey is
 * computed deterministically from (stage, policyId, decision, identity).
 *
 * The 'evidenceRefs' parameter accepts ONLY EvidenceRef values (semanticPath +
 * byteCount + sha256) — never raw bodies.  TypeScript enforces this.
 */
export function buildPipelineRejection(params: {
  stage: PipelineStage;
  policyId: string;
  decision: PipelineDecision;
  beadId?: string;
  stateId?: string;
  actionId?: string;
  runId?: string;
  evidenceRefs?: readonly EvidenceRef[];
}): PipelineRejection {
  const { stage, policyId, decision, beadId, stateId, actionId, runId } = params;
  const evidenceRefs = params.evidenceRefs ?? [];
  const identitySegment = runId ?? stateId ?? 'unknown';
  const idempotencyKey = `pipeline_rejection:${stage}:${policyId}:${decision}:${identitySegment}`;

  return {
    stage,
    policyId,
    decision,
    beadId,
    stateId,
    actionId,
    runId,
    evidenceRefs,
    idempotencyKey,
  };
}

// ---------------------------------------------------------------------------
// resolveEnabledStages — config-aware stage filtering (AC7)
// ---------------------------------------------------------------------------

/**
 * Determine which pipeline stages are enabled for the given resolved config.
 *
 * Required (optional:false) stages are always included.
 * Optional (optional:true) stages are included only when at least one of
 * their policy-owning features is configured in the harness config.
 *
 * Returns the PipelineStageDescriptors in PIPELINE_STAGE_ORDER order.
 */
export function resolveEnabledStages(config: HarnessConfig): readonly PipelineStageDescriptor[] {
  return PIPELINE_STAGE_ORDER
    .map(stage => STAGE_DESCRIPTORS[stage])
    .filter(descriptor => {
      if (!descriptor.optional) return true;
      return isStageEnabled(descriptor, config);
    });
}

/**
 * Check whether an optional pipeline stage is enabled by the resolved config.
 *
 * PURE and SYNCHRONOUS.  Presence of policy-specific config fields is used as
 * the proxy for "policy enabled" — mirrors how extension.ts guards optional
 * policies (e.g. promptBudget, runtimeBudget, verifiers check config presence).
 */
function isStageEnabled(descriptor: PipelineStageDescriptor, config: HarnessConfig): boolean {
  const policies = new Set(descriptor.policyIds);

  switch (descriptor.stage) {
    case PipelineStage.PROMPT_ADMISSION:
      // Enabled when PI_BASE_PROMPT_ADMISSION (always present) is a policy,
      // OR when PROMPT_BUDGET_ADMISSION policy is present and promptBudget configured.
      if (policies.has('PI_BASE_PROMPT_ADMISSION')) return true;
      if (policies.has('PROMPT_BUDGET_ADMISSION') && hasPromptBudget(config)) return true;
      return false;

    case PipelineStage.PROVIDER_REQUEST_ADMISSION:
      // Enabled when any provider-cap or budget policy is present.
      if (policies.has('PROVIDER_REQUEST_CAP')) return true;
      if (policies.has('PROVIDER_BUDGET_PREFLIGHT') && hasProviderBudget(config)) return true;
      if (policies.has('RUNTIME_BUDGET_PRE_PROVIDER') && hasRuntimeBudget(config)) return true;
      return false;

    case PipelineStage.VERIFIER_EXECUTION:
      // Enabled when verifiers are configured in any state.
      if (policies.has('VERIFIER_GATE') && hasVerifiers(config)) return true;
      if (policies.has('COORDINATOR_VERIFIER_GATE') && hasVerifiers(config)) return true;
      return false;

    case PipelineStage.STARTUP_PREFLIGHT:
    case PipelineStage.TOOL_CALL_ADMISSION:
    case PipelineStage.TOOL_RESULT_REDUCTION:
    case PipelineStage.TRANSITION_ADMISSION:
      // Non-optional stages always pass through; they are not guarded by config checks.
      return false;
  }
}

/** True when any state or action has a promptBudget configured. */
function hasPromptBudget(config: HarnessConfig): boolean {
  if ((config as any).settings?.promptBudget) return true;
  const states = (config as any).states ?? {};
  for (const state of Object.values(states) as any[]) {
    if (state?.promptBudget) return true;
    for (const action of (state?.actions ?? []) as any[]) {
      if (action?.promptBudget) return true;
    }
  }
  return false;
}

/** True when any state or action has a budget policy configured. */
function hasProviderBudget(config: HarnessConfig): boolean {
  const states = (config as any).states ?? {};
  for (const state of Object.values(states) as any[]) {
    if (state?.budget) return true;
  }
  if ((config as any).settings?.budget) return true;
  return false;
}

/** True when any runtime budget is configured (settings or state level). */
function hasRuntimeBudget(config: HarnessConfig): boolean {
  const settings = (config as any).settings ?? {};
  if (settings?.runtimeBudget) return true;
  const states = (config as any).states ?? {};
  for (const state of Object.values(states) as any[]) {
    if ((state as any)?.runtimeBudget) return true;
  }
  return false;
}

/**
 * True when any state declares verifiers.
 *
 * Two cerdiwen-compatible forms are recognized:
 *   1. state.verifiers[]          — explicit verifier array (generic form).
 *   2. state.requiredTools[{expectsVerify:true}] — cerdiwen-style verifier
 *      declaration via the coordinator-gate expectsVerify flag.
 * Either form means the VERIFIER_EXECUTION stage must be enabled.
 */
function hasVerifiers(config: HarnessConfig): boolean {
  const states = (config as any).states ?? {};
  for (const state of Object.values(states) as any[]) {
    if (Array.isArray((state as any)?.verifiers) && (state as any).verifiers.length > 0) return true;
    if (Array.isArray((state as any)?.requiredTools)) {
      for (const entry of (state as any).requiredTools as any[]) {
        if (typeof entry === 'object' && entry !== null && entry.expectsVerify === true) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// PipelineManifest — compact deterministic descriptor of enabled stages (AC6)
// ---------------------------------------------------------------------------

/**
 * Compact descriptor of the pipeline stages enabled for a resolved harness config.
 *
 * DETERMINISTIC: no Date.now() or Math.random(). Two calls with the same config
 * produce byte-equal output (stages sorted by PIPELINE_STAGE_ORDER position).
 */
export interface PipelineManifest {
  readonly stages: readonly {
    readonly stage: PipelineStage;
    readonly enabled: boolean;
    readonly policyIds: readonly string[];
  }[];
}

/**
 * Build a compact, deterministic pipeline manifest for the given config.
 *
 * Lists ALL stages in canonical PIPELINE_STAGE_ORDER order, each with:
 *   - stage: the stage name
 *   - enabled: whether the stage is active for this config
 *   - policyIds: the policy IDs owned by this stage
 *
 * DETERMINISTIC: sorted by PIPELINE_STAGE_ORDER; no Date.now/Math.random (AC6).
 */
export function buildPipelineManifest(config: HarnessConfig): PipelineManifest {
  const enabledStages = new Set(resolveEnabledStages(config).map(d => d.stage));

  const stages = PIPELINE_STAGE_ORDER.map(stage => {
    const descriptor = STAGE_DESCRIPTORS[stage];
    return {
      stage,
      enabled: enabledStages.has(stage),
      policyIds: descriptor.policyIds,
    };
  });

  return { stages };
}

// ---------------------------------------------------------------------------
// recordPipelineRejection — structured domain event helper (AC5)
// ---------------------------------------------------------------------------

/**
 * Record a PIPELINE_STAGE_REJECTED domain event for the given rejection.
 *
 * The event carries stage name, policy ID, decision, identity (beadId/stateId/
 * actionId/runId), idempotencyKey, and evidenceRefs (refs only — no bodies).
 *
 * Fire-and-forget: callers should not await unless they need to confirm write.
 * This is additive alongside existing rejection paths (AC3 no-behavior-change).
 */
export function recordPipelineRejection(
  eventStore: {
    record(eventType: string, data: Record<string, unknown>): Promise<void>;
  },
  rejection: PipelineRejection
): Promise<void> {
  return eventStore.record(DomainEventName.PIPELINE_STAGE_REJECTED, {
    stage: rejection.stage,
    policyId: rejection.policyId,
    decision: rejection.decision,
    idempotencyKey: rejection.idempotencyKey,
    evidenceRefs: rejection.evidenceRefs,
    ...(rejection.beadId !== undefined ? { beadId: rejection.beadId } : {}),
    ...(rejection.stateId !== undefined ? { stateId: rejection.stateId } : {}),
    ...(rejection.actionId !== undefined ? { actionId: rejection.actionId } : {}),
    ...(rejection.runId !== undefined ? { runId: rejection.runId } : {}),
  });
}
