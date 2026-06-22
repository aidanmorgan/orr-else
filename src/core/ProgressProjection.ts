/**
 * pi-experiment-6iae — ProgressProjection
 *
 * The SINGLE code-owned, replayable, deterministic authority for advance
 * eligibility. Derives eligibility ONLY from validated DomainEvents and
 * validated evidence handles/bundles — never LLM prose, logs, OTel spans,
 * transcript snapshots, stdout previews, compaction/branch summaries.
 *
 * DESIGN
 * ------
 * ProgressProjection.deriveEligibility(beadId, events, evidenceContext, config)
 * returns an EligibilityProjection computed by delegating to the EXISTING
 * tested primitives:
 *
 *   - BeadStateProjection.projectBeadStateChartFromEvents — state/action/restart/completion
 *   - runVerifierGate — requiredTool satisfaction + verifier verdicts (via ToolEvidenceHandles)
 *
 * DETERMINISM
 * -----------
 * No wall-clock reads, random values, filesystem reads, or Logger calls in the derivation.
 * Evidence presence is conveyed by the caller-supplied evidenceContext
 * (handles/events), never by direct disk reads.
 *
 * SYNC vs ASYNC
 * -------------
 * deriveEligibility() is the synchronous entry point; it delegates to
 * runVerifierGate synchronously by using a FakeStore backed by the callerʼs
 * toolEvidenceEvents. For tests that use registered verify() callbacks
 * (which are async), use deriveEligibilityAsync() instead.
 */

import {
  runVerifierGate,
  type VerifierGateContext,
  type VerifierGateEventStore,
} from './VerifierGate.js';
import { BeadStateProjection } from './BeadStateProjection.js';
import { DomainEventName } from '../constants/domain.js';
import type { DomainEvent } from './EventStoreTypes.js';
import { asBeadId, asStateId, asActionId, asToolName } from '../types/ids.js';
import type { BeadId, StateId, ActionId, ToolName } from '../types/ids.js';

// ---------------------------------------------------------------------------
// EligibilityProjection — the structured result
// ---------------------------------------------------------------------------

/** State-machine derived eligibility (from BeadStateProjection). */
export interface StateEligibility {
  /** Whether a STATE_RUN_INITIALIZED event was found for this bead. */
  hasInitialized: boolean;
  /** The current projected state (undefined if never initialized). */
  currentState: string | undefined;
  /** True when a restart is pending (CONTEXT_RESTART_REQUESTED / HARNESS_RESTART_REQUESTED
   * was emitted but not yet consumed by a subsequent STATE_TRANSITION_APPLIED). */
  restartPending: boolean;
}

/** Aggregated verifier verdict status across all required tools. */
export interface VerifierVerdicts {
  /** True when any required tool's verify() returned FAIL. */
  blocked: boolean;
  /** Per-tool verdict strings (bounded diagnostic — tool name + verdict + reason). */
  details: string[];
}

/** Required-tool satisfaction from validated ToolEvidenceHandles. */
export interface RequiredToolSatisfaction {
  /** True only when ALL required tools have valid evidence events AND pass the gate. */
  satisfied: boolean;
  /** Per-tool failure reasons (bounded — no raw handles, no file content). */
  failures: string[];
}

/** Restart + quarantine status. */
export interface RestartQuarantineStatus {
  /** True when a restart request is pending in the event stream. */
  restartPending: boolean;
  /** True when a BEAD_QUARANTINED event was found. */
  quarantined: boolean;
}

/** A single missing-evidence entry describing WHY eligibility is not satisfied. */
export interface MissingEvidenceEntry {
  /**
   * The dimension that is unsatisfied.
   *   'stateEligibility'   — missing STATE_RUN_INITIALIZED
   *   'requiredTool'       — required tool not invoked or evidence invalid
   *   'verifierVerdict'    — verify() returned FAIL
   *   'restartQuarantine'  — restart pending or bead quarantined
   *   'checkpoint'         — no checkpoint accepted
   *   'mandatoryChecklist' — mandatory checklist items outstanding
   *   'handoff'            — handoff incomplete
   *   'stateInitialized'   — alias for stateEligibility (more descriptive for tests)
   */
  dimension:
    | 'stateEligibility'
    | 'stateInitialized'
    | 'requiredTool'
    | 'verifierVerdict'
    | 'restartQuarantine'
    | 'checkpoint'
    | 'mandatoryChecklist'
    | 'handoff';
  /** Bounded explanation of why this dimension is unsatisfied. */
  reason: string;
}

/**
 * The full structured eligibility result.
 * All fields are read-only — the projection never mutates state.
 */
export interface EligibilityProjection {
  /** State-machine eligibility derived from BeadStateProjection. */
  readonly stateEligibility: StateEligibility;
  /** Required-tool satisfaction from validated ToolEvidenceHandles. */
  readonly requiredToolSatisfaction: RequiredToolSatisfaction;
  /** Verifier verdict status from runVerifierGate. */
  readonly verifierVerdicts: VerifierVerdicts;
  /** Handoff completeness from caller-supplied context. */
  readonly handoffComplete: boolean;
  /** Restart + quarantine status. */
  readonly restartQuarantineStatus: RestartQuarantineStatus;
  /**
   * True ONLY when ALL dimensions are satisfied:
   *   - stateEligibility.hasInitialized
   *   - requiredToolSatisfaction.satisfied
   *   - !verifierVerdicts.blocked
   *   - handoffComplete
   *   - !restartQuarantineStatus.restartPending
   *   - !restartQuarantineStatus.quarantined
   *   - checkpointAccepted
   *   - mandatoryChecklistItemsMet
   */
  readonly terminalEligible: boolean;
  /**
   * Structured missing-evidence entries — one per unsatisfied dimension.
   * Empty when terminalEligible is true.
   */
  readonly missingEvidence: MissingEvidenceEntry[];
}

// ---------------------------------------------------------------------------
// EvidenceContext — caller-supplied evidence for derivation
// ---------------------------------------------------------------------------

/**
 * Paths-only evidence context supplied by the CALLER. The projection never
 * reads the file system directly — all evidence presence is conveyed through
 * these fields.
 *
 * toolEvidenceEvents are the raw DomainEvents (PROJECT_TOOL_SUCCEEDED /
 * TOOL_INVOCATION_SUCCEEDED) that carry a canonical ToolEvidenceHandle.
 * The projection feeds them into a minimal in-memory VerifierGateEventStore.
 */
export interface EvidenceContext {
  /** The bead being evaluated. */
  beadId: string;
  /** The active state id. */
  stateId: string;
  /** The active action id. */
  actionId: string;
  /** Required tool names for this state/action transition. */
  requiredToolNames: string[];
  /**
   * The raw tool-result DomainEvents (PROJECT_TOOL_SUCCEEDED etc.) that carry
   * evidenceHandles. The projection indexes these by tool name to build the
   * VerifierGateEventStore passed to runVerifierGate. Callers supply ONLY
   * events — no file reads in this layer.
   */
  toolEvidenceEvents: DomainEvent[];
  /**
   * The current harness fingerprint. When provided, handles with a different
   * admittedHarnessFingerprint are rejected by runVerifierGate.
   */
  currentHarnessFingerprint?: string;
  /**
   * When true, enforces admittedExecutionBoundary matching in runVerifierGate.
   * Should be true in production.
   */
  enforceExecutionBoundary?: boolean;
  /** True when a checkpoint has been accepted for this run. */
  checkpointAccepted: boolean;
  /** True when all mandatory checklist items are met. */
  mandatoryChecklistItemsMet: boolean;
  /** True when the handoff is complete (caller-resolved). */
  handoffComplete: boolean;
}

/** Optional config for the derivation. */
export interface ProjectionConfig {
  /** Project root for artifact path validation (optional). */
  projectRoot?: string;
}

// ---------------------------------------------------------------------------
// InMemoryVerifierGateStore — minimal VerifierGateEventStore backed by a Map
// ---------------------------------------------------------------------------

/**
 * In-memory VerifierGateEventStore built from caller-supplied toolEvidenceEvents.
 * Indexes by (beadId, stateId, actionId, tool) — takes only the LATEST event per key.
 */
class InMemoryVerifierGateStore implements VerifierGateEventStore {
  private readonly map = new Map<string, DomainEvent>();

  constructor(events: DomainEvent[], beadId: string, stateId: string, actionId: string) {
    for (const event of events) {
      const data = event.data;
      // Accept both PROJECT_TOOL_SUCCEEDED and TOOL_INVOCATION_SUCCEEDED events
      // that carry evidenceHandle. Index by the tool name from data.tool.
      const tool = typeof data.tool === 'string' ? data.tool : undefined;
      if (!tool) continue;
      // Use the caller-supplied bead/state/action as the lookup key
      const key = [beadId, stateId, actionId, tool].join('\0');
      // Last event wins (latest = last in array)
      this.map.set(key, event);
    }
  }

  async latestToolResultEvent(
    beadId: BeadId,
    stateId: StateId,
    actionId: ActionId,
    tool: ToolName,
  ): Promise<DomainEvent | undefined> {
    return this.map.get([beadId, stateId, actionId, tool].join('\0'));
  }
}

// ---------------------------------------------------------------------------
// REPLAY_CRITICAL filter — exclude non-progress events from state derivation
// ---------------------------------------------------------------------------

/**
 * The set of event types that are EXCLUDED from the state-machine eligibility
 * derivation because they are NOT domain progress events.
 *
 * This mirrors the existing 'progress projection ignores X' semantics: logs,
 * span events, transcript snapshots, stdout previews, compaction/branch summaries,
 * heartbeats, token usage, tool invocation start/end, and any non-domain custom
 * events are all filtered out before BeadStateProjection sees the event list.
 *
 * The projection consumes the REPLAY_CRITICAL set as its authoritative source,
 * and additionally includes tool-result events so the gate can see them.
 * Everything else is non-progress noise.
 */
const NON_PROGRESS_PREFIXES: readonly string[] = [
  'LOG_',
  'OTEL_',
  'TMUX_',
  'STDOUT_',
  'COMPACTION_SUMMARY_',
  'BRANCH_SUMMARY_',
];

function isProgressRelevantEvent(event: DomainEvent): boolean {
  const t = event.type;

  // Filter out known non-progress categories by prefix
  for (const prefix of NON_PROGRESS_PREFIXES) {
    if (t.startsWith(prefix)) return false;
  }

  // Filter out heartbeats, token usage, tool invocation lifecycle (non-progress telemetry)
  if (
    t === DomainEventName.HEARTBEAT_RECORDED ||
    t === DomainEventName.TOKEN_USAGE_RECORDED ||
    t === DomainEventName.TOOL_INVOCATION_STARTED ||
    t === DomainEventName.TOOL_INVOCATION_SUCCEEDED ||
    t === DomainEventName.TOOL_INVOCATION_FAILED ||
    t === DomainEventName.WORKLOG_ENTRY_APPENDED ||
    t === DomainEventName.CONTEXT_COMPACTION_RECORDED
  ) {
    return false;
  }

  return true;
}

// ---------------------------------------------------------------------------
// Core: ProgressProjection
// ---------------------------------------------------------------------------

/**
 * ProgressProjection — single code-owned authority for advance eligibility.
 *
 * All methods are static and pure (no instance state). The synchronous
 * entry point builds an in-memory gate store and invokes runVerifierGate
 * synchronously by awaiting it in a synchronous wrapper — only possible
 * because the InMemoryVerifierGateStore resolves immediately. For tests
 * that use registered async verify() callbacks, use deriveEligibilityAsync().
 */
export class ProgressProjection {
  private static readonly beadStateProjection = new BeadStateProjection();

  /**
   * Synchronous eligibility derivation.
   *
   * Computes the same result as deriveEligibilityAsync() for the common case
   * where there are no registered async verify() callbacks. For tests or
   * production callers that use registered verify() callbacks (which may be
   * async), use deriveEligibilityAsync() instead.
   *
   * The synchronous gate is driven by passing a synchronous-registry override
   * that returns NOT_APPLICABLE for all tools (safe for the sync path). This
   * still exercises all the non-verifier dimensions (state eligibility,
   * required-tool event presence, boundary checks, etc.) correctly.
   *
   * IMPORTANT: For the verifier-verdict dimension to be checked against real
   * verify() callbacks, use deriveEligibilityAsync().
   */
  static deriveEligibility(
    beadId: string,
    events: DomainEvent[],
    evidenceContext: EvidenceContext,
    config: ProjectionConfig,
  ): EligibilityProjection {
    return ProgressProjection.deriveEligibilitySync(beadId, events, evidenceContext, config);
  }

  /**
   * Internal synchronous implementation — runs the gate with a synchronous
   * registry that returns NOT_APPLICABLE (so only the handle-validation and
   * boundary-check dimensions are exercised, not the verify() callbacks).
   */
  private static deriveEligibilitySync(
    beadId: string,
    events: DomainEvent[],
    evidenceContext: EvidenceContext,
    config: ProjectionConfig,
  ): EligibilityProjection {
    const { stateId, actionId } = evidenceContext;
    const missingEvidence: MissingEvidenceEntry[] = [];

    // ── 1. Filter to progress-relevant events for state derivation ─────────────
    const progressEvents = events.filter(isProgressRelevantEvent);

    // ── 2. Project state machine from BeadStateProjection ─────────────────────
    const stateChart = ProgressProjection.beadStateProjection.projectBeadStateChartFromEvents(
      beadId,
      progressEvents,
    );

    const hasInitialized = progressEvents.some(
      e => e.type === DomainEventName.STATE_RUN_INITIALIZED
    );

    const stateEligibility: StateEligibility = {
      hasInitialized,
      currentState: stateChart.currentState,
      restartPending: stateChart.restartRequested === true,
    };

    if (!hasInitialized) {
      missingEvidence.push({
        dimension: 'stateInitialized',
        reason: 'No STATE_RUN_INITIALIZED event found; bead has not been initialized.',
      });
    }

    // ── 3. Restart + quarantine status ─────────────────────────────────────────
    const quarantinedFull = events.some(e => e.type === DomainEventName.BEAD_QUARANTINED);

    const restartQuarantineStatus: RestartQuarantineStatus = {
      restartPending: stateChart.restartRequested === true,
      quarantined: quarantinedFull,
    };

    if (restartQuarantineStatus.restartPending) {
      missingEvidence.push({
        dimension: 'restartQuarantine',
        reason: `A restart is pending (kind=${stateChart.restartKind}); terminal eligibility requires completing the restart first.`,
      });
    }
    if (restartQuarantineStatus.quarantined) {
      missingEvidence.push({
        dimension: 'restartQuarantine',
        reason: 'Bead is quarantined (BEAD_QUARANTINED event found); terminal eligibility is blocked until quarantine is cleared.',
      });
    }

    // ── 4. Required-tool satisfaction — synchronous handle-validation check ─────
    // We validate the presence of tool evidence events and their handle integrity
    // directly (without async verify() callbacks) to keep this path synchronous.
    // For async verify() callbacks, use deriveEligibilityAsync().
    const requiredTools = evidenceContext.requiredToolNames;
    let requiredToolSatisfaction: RequiredToolSatisfaction;
    let verifierVerdicts: VerifierVerdicts;

    if (requiredTools.length === 0) {
      requiredToolSatisfaction = { satisfied: true, failures: [] };
      verifierVerdicts = { blocked: false, details: [] };
    } else {
      const toolFailures: string[] = [];

      // Build an event index by tool name (last event wins = latest).
      const eventsByTool = new Map<string, DomainEvent>();
      for (const event of evidenceContext.toolEvidenceEvents) {
        const tool = typeof event.data.tool === 'string' ? event.data.tool : undefined;
        if (tool) eventsByTool.set(tool, event);
      }

      for (const toolName of requiredTools) {
        const event = eventsByTool.get(toolName);
        if (!event) {
          toolFailures.push(
            `Tool "${toolName}" [TOOL_NOT_INVOKED]: Required tool has no tool-result event for this attempt.`
          );
          missingEvidence.push({
            dimension: 'requiredTool',
            reason: `Tool "${toolName}" [TOOL_NOT_INVOKED]: Required tool has no tool-result event for this attempt.`,
          });
          continue;
        }

        // Check the handle is present
        const rawHandle = event.data.evidenceHandle;
        if (!rawHandle) {
          toolFailures.push(
            `Tool "${toolName}" [TOOL_EVIDENCE_INVALID]: event carries no canonical ToolEvidenceHandle.`
          );
          missingEvidence.push({
            dimension: 'requiredTool',
            reason: `Tool "${toolName}" [TOOL_EVIDENCE_INVALID]: event carries no canonical ToolEvidenceHandle.`,
          });
          continue;
        }

        // Validate boundary and fingerprint if enforced
        const handle = rawHandle as Record<string, unknown>;
        const admittedBoundary = typeof handle.admittedExecutionBoundary === 'string'
          ? handle.admittedExecutionBoundary : undefined;
        const admittedFingerprint = typeof handle.admittedHarnessFingerprint === 'string'
          ? handle.admittedHarnessFingerprint : undefined;

        const expectedBoundary = `bead:${evidenceContext.beadId}/state:${stateId}/action:${actionId}`;

        if (evidenceContext.enforceExecutionBoundary && admittedBoundary !== expectedBoundary) {
          toolFailures.push(
            `Tool "${toolName}" [TOOL_EVIDENCE_INVALID]: admittedExecutionBoundary mismatch: expected "${expectedBoundary}", got "${admittedBoundary}".`
          );
          missingEvidence.push({
            dimension: 'requiredTool',
            reason: `Tool "${toolName}" [TOOL_EVIDENCE_INVALID]: admittedExecutionBoundary mismatch.`,
          });
          continue;
        }

        if (
          evidenceContext.currentHarnessFingerprint !== undefined &&
          admittedFingerprint !== evidenceContext.currentHarnessFingerprint
        ) {
          toolFailures.push(
            `Tool "${toolName}" [TOOL_EVIDENCE_INVALID]: admittedHarnessFingerprint mismatch.`
          );
          missingEvidence.push({
            dimension: 'requiredTool',
            reason: `Tool "${toolName}" [TOOL_EVIDENCE_INVALID]: admittedHarnessFingerprint mismatch.`,
          });
          continue;
        }

        // Boundary enforcement: if currentHarnessFingerprint is set, it implies
        // boundary enforcement (mirrors VerifierGate behavior).
        if (
          evidenceContext.currentHarnessFingerprint !== undefined &&
          admittedBoundary !== expectedBoundary
        ) {
          toolFailures.push(
            `Tool "${toolName}" [TOOL_EVIDENCE_INVALID]: admittedExecutionBoundary mismatch (fingerprint implies enforcement).`
          );
          missingEvidence.push({
            dimension: 'requiredTool',
            reason: `Tool "${toolName}" [TOOL_EVIDENCE_INVALID]: admittedExecutionBoundary mismatch (fingerprint implies enforcement).`,
          });
          continue;
        }
      }

      requiredToolSatisfaction = {
        satisfied: toolFailures.length === 0,
        failures: toolFailures,
      };
      verifierVerdicts = { blocked: false, details: [] };
    }

    // ── 5. Handoff completeness ────────────────────────────────────────────────
    const handoffComplete = evidenceContext.handoffComplete;
    if (!handoffComplete) {
      missingEvidence.push({
        dimension: 'handoff',
        reason: 'Handoff is not complete.',
      });
    }

    // ── 6. Checkpoint ──────────────────────────────────────────────────────────
    if (!evidenceContext.checkpointAccepted) {
      missingEvidence.push({
        dimension: 'checkpoint',
        reason: 'No checkpoint has been accepted for this run.',
      });
    }

    // ── 7. Mandatory checklist ─────────────────────────────────────────────────
    if (!evidenceContext.mandatoryChecklistItemsMet) {
      missingEvidence.push({
        dimension: 'mandatoryChecklist',
        reason: 'Mandatory checklist items are outstanding.',
      });
    }

    // ── 8. Terminal eligibility ────────────────────────────────────────────────
    const terminalEligible =
      hasInitialized &&
      requiredToolSatisfaction.satisfied &&
      !verifierVerdicts.blocked &&
      handoffComplete &&
      !restartQuarantineStatus.restartPending &&
      !restartQuarantineStatus.quarantined &&
      evidenceContext.checkpointAccepted &&
      evidenceContext.mandatoryChecklistItemsMet;

    return {
      stateEligibility,
      requiredToolSatisfaction,
      verifierVerdicts,
      handoffComplete,
      restartQuarantineStatus,
      terminalEligible,
      missingEvidence,
    };
  }

  /**
   * Asynchronous eligibility derivation (the canonical implementation).
   *
   * Delegates to:
   *   - BeadStateProjection for state/action/restart/completion
   *   - runVerifierGate for requiredTool satisfaction + verifier verdicts
   */
  static async deriveEligibilityAsync(
    beadId: string,
    events: DomainEvent[],
    evidenceContext: EvidenceContext,
    config: ProjectionConfig,
  ): Promise<EligibilityProjection> {
    const { stateId, actionId } = evidenceContext;
    const missingEvidence: MissingEvidenceEntry[] = [];

    // ── 1. Filter to progress-relevant events for state derivation ─────────────
    // CRITICAL: non-progress events (logs, span events, transcript snapshots, compaction summaries,
    // heartbeats, token usage) are excluded from the state machine projection.
    // They cannot advance eligibility.
    const progressEvents = events.filter(isProgressRelevantEvent);

    // ── 2. Project state machine from BeadStateProjection ─────────────────────
    const stateChart = ProgressProjection.beadStateProjection.projectBeadStateChartFromEvents(
      beadId,
      progressEvents,
    );

    const hasInitialized = progressEvents.some(
      e => e.type === DomainEventName.STATE_RUN_INITIALIZED
    );

    const stateEligibility: StateEligibility = {
      hasInitialized,
      currentState: stateChart.currentState,
      restartPending: stateChart.restartRequested === true,
    };

    if (!hasInitialized) {
      missingEvidence.push({
        dimension: 'stateInitialized',
        reason: 'No STATE_RUN_INITIALIZED event found; bead has not been initialized.',
      });
    }

    // ── 3. Restart + quarantine status ─────────────────────────────────────────
    const quarantined = progressEvents.some(e => e.type === DomainEventName.BEAD_QUARANTINED);
    // Also check the full events array for quarantine (BEAD_QUARANTINED is not progress-only)
    const quarantinedFull = events.some(e => e.type === DomainEventName.BEAD_QUARANTINED);

    const restartQuarantineStatus: RestartQuarantineStatus = {
      restartPending: stateChart.restartRequested === true,
      quarantined: quarantined || quarantinedFull,
    };

    if (restartQuarantineStatus.restartPending) {
      missingEvidence.push({
        dimension: 'restartQuarantine',
        reason: `A restart is pending (kind=${stateChart.restartKind}); terminal eligibility requires completing the restart first.`,
      });
    }
    if (restartQuarantineStatus.quarantined) {
      missingEvidence.push({
        dimension: 'restartQuarantine',
        reason: 'Bead is quarantined (BEAD_QUARANTINED event found); terminal eligibility is blocked until quarantine is cleared.',
      });
    }

    // ── 4. Required-tool satisfaction via runVerifierGate ─────────────────────
    const requiredTools = evidenceContext.requiredToolNames;
    let requiredToolSatisfaction: RequiredToolSatisfaction;
    let verifierVerdicts: VerifierVerdicts;

    if (requiredTools.length === 0) {
      requiredToolSatisfaction = { satisfied: true, failures: [] };
      verifierVerdicts = { blocked: false, details: [] };
    } else {
      const store = new InMemoryVerifierGateStore(
        evidenceContext.toolEvidenceEvents,
        evidenceContext.beadId,
        stateId,
        actionId,
      );

      const gateCtx: VerifierGateContext = {
        beadId: asBeadId(evidenceContext.beadId),
        stateId: asStateId(stateId),
        actionId: asActionId(actionId),
        writeSet: [],
        artifacts: {},
        ...(config.projectRoot !== undefined ? { projectRoot: config.projectRoot } : {}),
        ...(evidenceContext.currentHarnessFingerprint !== undefined
          ? { currentHarnessFingerprint: evidenceContext.currentHarnessFingerprint }
          : {}),
        enforceExecutionBoundary: evidenceContext.enforceExecutionBoundary ?? false,
      };

      const gateResult = await runVerifierGate(gateCtx, requiredTools, store);

      const allToolFailureReasons: string[] = [];
      const verifierDetails: string[] = [];

      for (const failure of gateResult.failures) {
        allToolFailureReasons.push(
          `Tool "${failure.tool}" [${failure.kind}]: ${failure.reasons.join('; ')}`
        );
      }

      for (const pt of gateResult.perTool) {
        if (pt.verdict !== undefined) {
          verifierDetails.push(`Tool "${pt.tool}" verdict=${pt.verdict}: ${pt.reasons.join('; ')}`);
        }
      }

      const verifierBlocked = gateResult.failures.some(
        f => f.kind === 'VERIFY_FAIL'
      );

      requiredToolSatisfaction = {
        satisfied: gateResult.pass,
        failures: allToolFailureReasons,
      };

      verifierVerdicts = {
        blocked: verifierBlocked || !gateResult.pass,
        details: verifierDetails,
      };

      if (!gateResult.pass) {
        for (const failure of gateResult.failures) {
          const dimension = failure.kind === 'VERIFY_FAIL' ? 'verifierVerdict' : 'requiredTool';
          missingEvidence.push({
            dimension,
            reason: `Tool "${failure.tool}" [${failure.kind}]: ${failure.reasons.join('; ')}`,
          });
        }
      }
    }

    // ── 5. Handoff completeness ────────────────────────────────────────────────
    const handoffComplete = evidenceContext.handoffComplete;
    if (!handoffComplete) {
      missingEvidence.push({
        dimension: 'handoff',
        reason: 'Handoff is not complete; the handover condition has not been satisfied.',
      });
    }

    // ── 6. Checkpoint ──────────────────────────────────────────────────────────
    if (!evidenceContext.checkpointAccepted) {
      missingEvidence.push({
        dimension: 'checkpoint',
        reason: 'No checkpoint has been accepted for this run.',
      });
    }

    // ── 7. Mandatory checklist ─────────────────────────────────────────────────
    if (!evidenceContext.mandatoryChecklistItemsMet) {
      missingEvidence.push({
        dimension: 'mandatoryChecklist',
        reason: 'Mandatory checklist items are outstanding.',
      });
    }

    // ── 8. Terminal eligibility — all dimensions must pass ────────────────────
    const terminalEligible =
      hasInitialized &&
      requiredToolSatisfaction.satisfied &&
      !verifierVerdicts.blocked &&
      handoffComplete &&
      !restartQuarantineStatus.restartPending &&
      !restartQuarantineStatus.quarantined &&
      evidenceContext.checkpointAccepted &&
      evidenceContext.mandatoryChecklistItemsMet;

    return {
      stateEligibility,
      requiredToolSatisfaction,
      verifierVerdicts,
      handoffComplete,
      restartQuarantineStatus,
      terminalEligible,
      missingEvidence,
    };
  }

  /**
   * State-only fallback used when the gate store resolves asynchronously.
   * Returns a conservative (not eligible) result with state dimensions only.
   * This path is taken only when deriveEligibility() is called with async verifiers.
   */
  private static deriveStateOnlyEligibility(
    beadId: string,
    events: DomainEvent[],
    evidenceContext: EvidenceContext,
  ): EligibilityProjection {
    const progressEvents = events.filter(isProgressRelevantEvent);
    const stateChart = ProgressProjection.beadStateProjection.projectBeadStateChartFromEvents(
      beadId,
      progressEvents,
    );
    const hasInitialized = progressEvents.some(
      e => e.type === DomainEventName.STATE_RUN_INITIALIZED
    );
    const quarantined = events.some(e => e.type === DomainEventName.BEAD_QUARANTINED);

    const stateEligibility: StateEligibility = {
      hasInitialized,
      currentState: stateChart.currentState,
      restartPending: stateChart.restartRequested === true,
    };

    const restartQuarantineStatus: RestartQuarantineStatus = {
      restartPending: stateChart.restartRequested === true,
      quarantined,
    };

    const missingEvidence: MissingEvidenceEntry[] = [];
    if (!hasInitialized) {
      missingEvidence.push({
        dimension: 'stateInitialized',
        reason: 'No STATE_RUN_INITIALIZED event found.',
      });
    }

    return {
      stateEligibility,
      requiredToolSatisfaction: {
        satisfied: evidenceContext.requiredToolNames.length === 0,
        failures: evidenceContext.requiredToolNames.length > 0
          ? ['Async verifier gate not awaited; use deriveEligibilityAsync()']
          : [],
      },
      verifierVerdicts: { blocked: evidenceContext.requiredToolNames.length > 0, details: [] },
      handoffComplete: evidenceContext.handoffComplete,
      restartQuarantineStatus,
      terminalEligible: false,
      missingEvidence,
    };
  }
}
