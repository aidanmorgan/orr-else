/**
 * pi-experiment-g0bi: Canonical domain-event schema registry.
 * pi-experiment-kutb: Extended with version, replayImpact, and optionalFields metadata.
 * pi-experiment-824i: Removed permissive back-compat shims; all schemas require minimum fields.
 *
 * Defines required-field schemas for every replay-critical and startup-critical
 * domain event. This is the authoritative, code-owned contract for event shapes
 * consumed by:
 *   - BeadStateProjection (restart lifecycle reconstruction)
 *   - Supervisor (signal idempotency, slot-health pruning, startup rebuild)
 *   - VerifierGate (tool invocation correlation)
 *   - RetentionCleanup (replay + compaction)
 *   - Monitoring / observability
 *
 * DESIGN: extends (does not replace) the y2ax PRODUCTION_PAYLOAD_SCHEMAS map.
 * EventStore.validateProductionPayload() continues to work the same way —
 * this module is imported there to replace the inline two-entry constant with
 * a registry covering all replay-critical events.
 *
 * NO BACKWARD COMPATIBILITY (pi-experiment-824i):
 *   Legacy partial-shape writes are REJECTED at record() time. There is no
 *   back-compat shim or grandfathering — older/partial payloads that omit
 *   now-required fields must not enter the event log.
 *
 *   Required-field policy:
 *   - PROJECT_TOOL_FAILED/SUCCEEDED: some test writes omit stateId/actionId
 *     (project_tools.test.ts:975); schema requires only tool.
 *   - STATE_TRANSITION_APPLIED: workerId is optional; schema requires
 *     beadId + fromState + nextState + transitionEvent.
 *   - CONTEXT/HARNESS_RESTART_REQUESTED: restartId and targetState required
 *     (pi-experiment-q8tl); all production writers now populate them. actionId
 *     and previousRunId remain optional (supervisor-triggered restarts omit them).
 *   - SIGNAL_ACKNOWLEDGED/INTENT_RECORDED: some test writes omit idempotencyKey
 *     (project_tools.test.ts:1117);
 *     schema requires only beadId + type.
 *   - TEAMMATE_PROCESS_EXITED: Supervisor can write with only { beadId } when
 *     a pane goes missing without a restart; schema requires only beadId.
 *   - WORKTREE_PROVISIONED: single-field write in Supervisor; requires only beadId.
 *   - TEAMMATE_SPAWNED: requires beadId + stateId + workerId.
 *   - TOOL_INVOCATION_*: beadIdFromToolParams() returns string|undefined (extension.ts:416)
 *     and PiObservers.ts:149 does the same — beadId absent when no bead context;
 *     schema requires only tool.
 *   - CHECKLIST_ITEM_TICKED: requires beadId + text (pi-experiment-824i: no longer
 *     grandfathered with empty required-field list; partial payloads are rejected).
 *   - CHECKLIST_ITEM_ADDED: requires beadId + item (pi-experiment-824i: same).
 *
 * KUTB EXTENSION (pi-experiment-kutb):
 *   DOMAIN_EVENT_SCHEMA_METADATA adds per-event:
 *   - version:       Schema version. Bump when required-field set changes.
 *   - replayImpact:  CRITICAL | INFORMATIONAL | AUDIT — how compaction treats the event.
 *   - optionalFields: Fields that are typed but NOT required (writer may omit them).
 *                    Consumers must tolerate absence. Documented here so replay
 *                    reconstruction logic can warn when expected-but-optional fields
 *                    are absent from historical events.
 *
 *   DOMAIN_EVENT_SCHEMAS (g0bi required-field map) is UNCHANGED except where
 *   pi-experiment-824i tightened previously-empty schemas.
 *   EventStore.validateProductionPayload() is UNCHANGED.
 */

import { DomainEventName } from '../constants/domain.js';

// ---------------------------------------------------------------------------
// pi-experiment-kutb: per-event schema metadata
// ---------------------------------------------------------------------------

/**
 * How the absence of this event type from the event log affects replay
 * correctness.
 *
 * CRITICAL    — loss of this event type means replay cannot reconstruct
 *               authoritative bead/run state. Compaction must NEVER drop
 *               these events. Listed in REPLAY_CRITICAL_EVENT_TYPES.
 *
 * INFORMATIONAL — event feeds monitoring, slot-health, or observability but
 *               its loss does not break state reconstruction. May be compacted
 *               once the observation window passes.
 *
 * AUDIT       — pure telemetry / substrate record. Safe to compact.
 */
export type ReplayImpact = 'CRITICAL' | 'INFORMATIONAL' | 'AUDIT';

/**
 * Per-event richer metadata added by pi-experiment-kutb.
 *
 * - version:        Monotonic integer. Increment when the required-field set
 *                   or optionalFields list changes in a meaningful way.
 * - replayImpact:   Classification for compaction decisions.
 * - optionalFields: Fields that some writers supply and replay readers may
 *                   use if present, but that are NEVER required. Absence must
 *                   not crash projections or reconstruction logic.
 */
export interface DomainEventSchemaMetadata {
  readonly version: number;
  readonly replayImpact: ReplayImpact;
  readonly optionalFields: readonly string[];
}

/**
 * Per-event metadata map (pi-experiment-kutb).
 *
 * Key: DomainEventName (string literal)
 * Value: DomainEventSchemaMetadata
 *
 * Coverage mirrors DOMAIN_EVENT_SCHEMAS (g0bi) — every key present there
 * has a corresponding entry here. The required-field enforcement remains
 * in DOMAIN_EVENT_SCHEMAS; this map adds classification and optional-field
 * documentation only.
 */
export const DOMAIN_EVENT_SCHEMA_METADATA: Readonly<Record<string, DomainEventSchemaMetadata>> = {
  // ── Core bead lifecycle ────────────────────────────────────────────────────
  [DomainEventName.BEAD_CLAIMED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    // stateId: present in claim writes; absent when a bead is claimed without
    // an initial state assignment (edge path in tests).
    // owner: carried inside lease object; top-level owner absent.
    optionalFields: ['stateId', 'owner', 'worktreePath']
  },
  [DomainEventName.BEAD_CLOSED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['stateId', 'reason']
  },
  [DomainEventName.BEAD_RELEASED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['reason']
  },
  [DomainEventName.BEAD_STATUS_UPDATED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['reason', 'stateId']
  },
  [DomainEventName.BEAD_TOMBSTONED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['reason', 'stateId']
  },

  // ── State execution ───────────────────────────────────────────────────────
  [DomainEventName.STATE_RUN_INITIALIZED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    // runId: present only when SESSION_STATE_ID env var is set (worker mode).
    // restartId/previousRunId: present only on restart-initiated runs (nyug).
    // actionKey, workflowVersion, worktreePath, promptProvenance: optional metadata.
    optionalFields: ['runId', 'restartId', 'previousRunId', 'actionKey', 'workflowVersion', 'worktreePath', 'promptProvenance']
  },
  [DomainEventName.STATE_TRANSITION_APPLIED]: {
    version: 2,
    replayImpact: 'CRITICAL',
    // workerId: absent in some test writes (project_tools.test.ts:1071).
    // actionId/handover: not always supplied; handover only on restart transitions.
    // v2 additive fields (pi-experiment-6k8e): routeEventId + transitionKey reference
    // the ROUTE_EVENT_EMITTED record that authorized this transition. Absent on v1
    // records (which use model-authored transitionEvent instead). Both are optional so
    // v1 records still validate against this schema — no v1 regression.
    optionalFields: ['workerId', 'actionId', 'handover', 'stateId', 'routeEventId', 'transitionKey']
  },
  [DomainEventName.ACTION_COMPLETED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    // result: the tool/action outcome object; always written by extension.ts
    // but left optional here because test writes sometimes omit it.
    optionalFields: ['result', 'workerId', 'runId']
  },

  // ── Restart lifecycle ─────────────────────────────────────────────────────
  [DomainEventName.CONTEXT_RESTART_REQUESTED]: {
    version: 2,
    replayImpact: 'CRITICAL',
    // restartId: required (pi-experiment-q8tl) — all writers now populate it.
    // targetState: required — all writers now populate it explicitly.
    // previousRunId: optional — only worker-sourced restarts carry the prior
    //   session ID; supervisor-triggered restarts have no prior worker session.
    // actionId: optional — supervisor-triggered restarts have no actionId.
    // narrativeHandover: optional non-authoritative preview (6q0y.36).
    optionalFields: ['previousRunId', 'narrativeHandover', 'actionId']
  },
  [DomainEventName.HARNESS_RESTART_REQUESTED]: {
    version: 3,
    replayImpact: 'CRITICAL',
    // restartId: required (pi-experiment-q8tl) — all writers now populate it.
    // targetState: required — all writers now populate it explicitly.
    // previousRunId: optional — supervisor-triggered restarts have no prior session.
    // actionId: optional — supervisor-triggered restarts have no actionId.
    // narrativeHandover: optional non-authoritative preview (6q0y.36).
    // pi-experiment-dsm2.9: optional artifact reference fields — link to the
    //   durable tmux transcript evidence artifact and the corresponding
    //   TMUX_TRANSCRIPT_EVIDENCE_RECORDED event. Non-authoritative; absent when
    //   no transcript evidence was captured (empty pane, write failure, etc.).
    optionalFields: [
      'previousRunId', 'narrativeHandover', 'actionId',
      'transcriptEvidenceArtifactPath', 'transcriptEvidenceEventId',
      'transcriptEvidenceMissing'
    ]
  },

  // ── Agent turn failure / diagnostic ─────────────────────────────────────────
  // AGENT_TURN_FAILED: emitted by SlotHealthMonitor on inactive-bead recovery.
  // Carries a bounded operator-facing summary. NOT replay-critical (not in
  // REPLAY_CRITICAL_EVENT_TYPES) — progress projection ignores paneSnapshot text.
  // pi-experiment-dsm2.9: raw paneSnapshot field deprecated in favour of the
  //   durable artifact reference (transcriptEvidenceArtifactPath/EventId).
  //   paneSnapshot kept as optional for backward compatibility with older events.
  [DomainEventName.AGENT_TURN_FAILED]: {
    version: 2,
    replayImpact: 'INFORMATIONAL',
    // summary/error/stateId/beadId: written by every SlotHealthMonitor path.
    // paneSnapshot: optional (dsm2.9 — no longer written as authoritative evidence;
    //   kept optional so pre-dsm2.9 events still validate.
    // transcriptEvidenceArtifactPath: optional durable artifact path (dsm2.9).
    // transcriptEvidenceEventId: optional link to TMUX_TRANSCRIPT_EVIDENCE_RECORDED (dsm2.9).
    // transcriptEvidenceMissing: optional reason string when artifact write failed (dsm2.9).
    // taxonomyClass/lifecyclePhase/taxonomyRowId/taxonomyAction/retryBudget: optional
    //   taxonomy fields written by FailureTaxonomy helpers.
    optionalFields: [
      'stateId', 'paneSnapshot',
      'transcriptEvidenceArtifactPath', 'transcriptEvidenceEventId', 'transcriptEvidenceMissing',
      'taxonomyClass', 'lifecyclePhase', 'taxonomyRowId', 'taxonomyAction', 'retryBudget'
    ]
  },

  // ── Teammate / worktree ────────────────────────────────────────────────────
  [DomainEventName.TEAMMATE_SPAWNED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['worktreePath', 'paneId', 'branchName']
  },
  [DomainEventName.WORKTREE_CREATED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['branchName', 'fromBranch', 'worktreePath']
  },
  [DomainEventName.WORKTREE_REUSED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['branchName', 'worktreePath']
  },
  [DomainEventName.WORKTREE_PROVISIONED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    // worktreePath: written by Supervisor but not guaranteed on all paths.
    optionalFields: ['worktreePath', 'branchName']
  },
  [DomainEventName.WORKTREE_REMOVED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['reason', 'branchName']
  },

  // ── Slot-health pruning ───────────────────────────────────────────────────
  [DomainEventName.TEAMMATE_PROCESS_EXITED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    // reason/terminatedPaneIds: absent when Supervisor writes only { beadId }.
    optionalFields: ['reason', 'terminatedPaneIds', 'workerId']
  },

  // ── Signal idempotency & intent reconciliation ─────────────────────────────
  [DomainEventName.TEAMMATE_EVENT]: {
    version: 1,
    replayImpact: 'CRITICAL',
    // idempotencyKey, stateId, workerId, processingReason: present in most writes
    // but not required (some test writes omit them).
    optionalFields: ['idempotencyKey', 'stateId', 'workerId', 'processingReason']
  },
  [DomainEventName.SIGNAL_INTENT_RECORDED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['idempotencyKey', 'stateId', 'workerId', 'targetState']
  },
  [DomainEventName.SIGNAL_ACKNOWLEDGED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['idempotencyKey', 'stateId', 'workerId']
  },
  [DomainEventName.SIGNAL_INTENT_RECONCILED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['type', 'stateId', 'reason']
  },

  // ── Project-tool circuit breaker ───────────────────────────────────────────
  [DomainEventName.PROJECT_TOOL_FAILED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    // beadId/stateId/actionId: optional — beadIdFromArgs() returns undefined
    // when called without bead context; stateId/actionId omitted in some tests.
    // toolInvocationId: always written by extension.ts path; absent in direct writes.
    // outputFile: harness wrapper archive (0yt5.27); absent on short-circuit exits.
    // semanticArtifactPath: canonical child output path (6q0y.11); absent for legacy tools.
    // rawTransportArchivePaths: raw stdout/stderr archive paths (6q0y.11); absent for legacy tools.
    optionalFields: ['beadId', 'stateId', 'actionId', 'toolInvocationId', 'status', 'result',
      'outputFile', 'semanticArtifactPath', 'rawTransportArchivePaths']
  },
  [DomainEventName.PROJECT_TOOL_SUCCEEDED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    // outputFile: harness wrapper archive (0yt5.27).
    // semanticArtifactPath: canonical child output path (6q0y.11); absent for legacy tools.
    // rawTransportArchivePaths: raw stdout/stderr archive paths (6q0y.11); absent for legacy tools.
    optionalFields: ['beadId', 'stateId', 'actionId', 'toolInvocationId', 'status', 'result',
      'outputFile', 'semanticArtifactPath', 'rawTransportArchivePaths']
  },
  [DomainEventName.PROJECT_TOOL_STARTED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    optionalFields: ['beadId', 'stateId', 'actionId', 'toolInvocationId']
  },

  // ── Tool invocation correlation ────────────────────────────────────────────
  [DomainEventName.TOOL_INVOCATION_STARTED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    // beadId: absent when tool runs without bead context.
    // toolInvocationId: always generated by extension.ts (uuidv7); optional
    //   because older or direct writes may not supply it.
    // toolName: explicit identity alias for tool (dsm2.12); absent on legacy events.
    // stateId/actionId: populated by extension.ts (dsm2.12); absent on legacy events.
    optionalFields: ['beadId', 'toolInvocationId', 'params', 'stateId', 'actionId', 'toolName']
  },
  [DomainEventName.TOOL_INVOCATION_SUCCEEDED]: {
    version: 2,
    replayImpact: 'INFORMATIONAL',
    // toolName: explicit identity alias (dsm2.12); absent on legacy events.
    // stateId/actionId: explicit identity (dsm2.12); absent on legacy events
    //   (reader falls back to toolResult.outputFile path parsing for those).
    // toolCallId: Pi-native toolCallId (Pi observer path only); absent for
    //   extension.ts wrapped tools.
    // schemaId/schemaVersion: optional metadata for schema evolution tracking.
    optionalFields: ['beadId', 'toolInvocationId', 'rawFile', 'rawBytes', 'rawChecksum',
      'stateId', 'actionId', 'toolName', 'toolCallId', 'schemaId', 'schemaVersion',
      'cached', 'cacheAgeMs']
  },
  [DomainEventName.TOOL_INVOCATION_FAILED]: {
    version: 2,
    replayImpact: 'INFORMATIONAL',
    // toolName: explicit identity alias (dsm2.12); absent on legacy events.
    // stateId/actionId: explicit identity (dsm2.12); absent on legacy events.
    // toolCallId: Pi-native toolCallId (Pi observer path only).
    // schemaId/schemaVersion: optional metadata for schema evolution tracking.
    optionalFields: ['beadId', 'toolInvocationId', 'error', 'stateId', 'actionId',
      'toolName', 'toolCallId', 'schemaId', 'schemaVersion']
  },

  // ── Checklist / checkpoint (replay-critical) ──────────────────────────────
  [DomainEventName.CHECKLIST_ITEM_TICKED]: {
    version: 2,
    replayImpact: 'CRITICAL',
    // pi-experiment-824i: beadId and text are now required (removed grandfathered empty schema).
    // stateId/evidence/mandatory: present in most writes but not required.
    optionalFields: ['stateId', 'actionId', 'actionKey', 'evidence', 'mandatory']
  },
  [DomainEventName.CHECKLIST_ITEM_ADDED]: {
    version: 2,
    replayImpact: 'CRITICAL',
    // pi-experiment-824i: beadId and item are now required (removed grandfathered empty schema).
    // stateId/source/mandatory/type: present in most writes but not required.
    optionalFields: ['stateId', 'actionId', 'actionKey', 'source', 'mandatory', 'type']
  },
  [DomainEventName.CHECKPOINT_SUBMITTED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['actionId', 'workerId', 'outcome']
  },

  // ── Merge lifecycle (replay-critical) ────────────────────────────────────
  [DomainEventName.MERGE_AND_COMMIT_STARTED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['stateId', 'actionId', 'workerId']
  },
  [DomainEventName.MERGE_AND_COMMIT_SUCCEEDED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['stateId', 'actionId', 'commitSha', 'workerId']
  },
  [DomainEventName.MERGE_AND_COMMIT_FAILED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['stateId', 'actionId', 'reason', 'workerId']
  },

  // ── Context compaction counter ─────────────────────────────────────────────
  //
  // CONTEXT_COMPACTION_RECORDED: pi-experiment-dsm2.10 adds typed non-authoritative
  //   compaction-end context fields as additive optionalFields. These fields carry
  //   Pi CompactionEntry metadata (reason/result/aborted/willRetry/errorMessage) and
  //   are NEVER used for progress projection, gate evaluation, or replay reconstruction.
  //   nonAuthoritative: true is always stamped by buildCompactionEndContext().
  //   replayImpact stays CRITICAL for the compactionCount counter; the new fields are
  //   deliberately ignored by BeadStateProjection's CONTEXT_COMPACTION_RECORDED case.
  [DomainEventName.CONTEXT_COMPACTION_RECORDED]: {
    version: 2,
    replayImpact: 'CRITICAL',
    optionalFields: [
      'stateId', 'actionId', 'count',
      // dsm2.10: typed non-authoritative compaction-end context (additive)
      'reason', 'result', 'aborted', 'willRetry', 'errorMessage', 'nonAuthoritative'
    ]
  },

  // ── Cache-hit observability (pi-experiment-6q0y.9) ────────────────────────
  //
  // PROMPT_CACHE_OBSERVABILITY: emitted alongside MODEL_TURN_USAGE_RECORDED when a
  //   turn reports non-zero cache-read or cache-write token counts. Carries the
  //   stable prompt digest + cache/input token counts. stableBlockDigestId is
  //   optional — absent when no digest has been recorded for the current run.
  //   beadId/stateId/actionId/workerId/model are writer-guaranteed.
  //   NO prompt body, tool body, or raw source content (AC3).
  [DomainEventName.PROMPT_CACHE_OBSERVABILITY]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: ['stableBlockDigestId']
  },

  // ── Token accounting (pi-experiment-6q0y.15) ──────────────────────────────
  //
  // MODEL_TURN_USAGE_RECORDED: carries provider-reported token usage + cost for
  //   one assistant turn. beadId/stateId/actionId/workerId/model are always
  //   populated by PiObservers.ts (env vars with App.* fallbacks).
  //   provider and idempotencyKey are optional — new fields added by 6q0y.15;
  //   legacy events written before this bead lack them.
  [DomainEventName.MODEL_TURN_USAGE_RECORDED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: ['provider', 'idempotencyKey']
  },
  //
  // TOOL_PAYLOAD_ACCOUNTED: carries model-facing byte/token estimate for one
  //   tool invocation. tool is always present (definition.name). beadId/stateId/
  //   actionId/toolInvocationId/idempotencyKey are optional — absent when the tool
  //   runs without a bead context or on the legacy code path.
  [DomainEventName.TOOL_PAYLOAD_ACCOUNTED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: ['beadId', 'stateId', 'actionId', 'toolInvocationId', 'idempotencyKey']
  },

  // ── Startup / substrate events ─────────────────────────────────────────────
  [DomainEventName.BEAD_CREATED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: ['stateId', 'owner', 'description']
  },
  // pi-experiment-1elr.10: added lifecycleState, supervisorHealthStage, runMode
  // as typed optional fields (present in worker-mode HARNESS_STARTED via
  // buildLifecycleEventFields; absent in coordinator-mode /orr-else path).
  // pi-experiment-1elr.6: admittedHarnessFingerprint added as optional field —
  //   present on both coordinator and worker HARNESS_STARTED when admission
  //   fingerprint has been computed.
  [DomainEventName.HARNESS_STARTED]: {
    version: 3,
    replayImpact: 'AUDIT',
    optionalFields: [
      'beadId', 'requestedBeadId', 'mode', 'version',
      // pi-experiment-1elr.10: typed lifecycle/health/runMode fields (AC5).
      // Present in worker-mode SESSION_START HARNESS_STARTED via buildLifecycleEventFields.
      // Values are PiLifecycleState / SupervisorHealthStage / RunMode enum members.
      'lifecycleState', 'supervisorHealthStage', 'runMode',
      // pi-experiment-1elr.6: admission fingerprint carried on HARNESS_STARTED.
      'admittedHarnessFingerprint',
    ]
  },

  // pi-experiment-1elr.1: startup lint ordering events.
  // HARNESS_STARTUP_LINT_SUCCEEDED: emitted once when all startup admission
  //   checks pass. Carries: { reportPath, checkCount }. replayImpact: AUDIT.
  // pi-experiment-1elr.6: admittedHarnessFingerprint added as optional field —
  //   carries the coordinator-computed admission fingerprint for replay verification.
  [DomainEventName.HARNESS_STARTUP_LINT_SUCCEEDED]: {
    version: 2,
    replayImpact: 'AUDIT',
    optionalFields: ['checkCount', 'admittedHarnessFingerprint']
  },
  // HARNESS_STARTUP_LINT_FAILED: emitted (best-effort) when startup lint
  //   aggregation detects one or more blockers. Carries: { reportPath,
  //   firstBlocker, blockerCount }. replayImpact: INFORMATIONAL.
  [DomainEventName.HARNESS_STARTUP_LINT_FAILED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    optionalFields: ['firstBlocker', 'blockerCount']
  },
  // HARNESS_STARTUP_SUBSTRATE_FAILED: emitted (best-effort) when a hard
  //   substrate (SignalingServer API bind, event-store init, plugin/tool
  //   registration, or tmux Agents-window when spawning is enabled) fails
  //   after lint succeeds. Carries: { substrate, diagnostic }.
  //   replayImpact: INFORMATIONAL.
  [DomainEventName.HARNESS_STARTUP_SUBSTRATE_FAILED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    optionalFields: ['diagnostic']
  },
  [DomainEventName.HARNESS_STOPPED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: ['beadId', 'requestedBeadId', 'reason', 'exitCode']
  },

  // ── Readiness probe (pi-experiment-8ieq / pi-experiment-85bl) ───────────────
  // Required: tool, configPath, probeStatus, elapsedMs, gateDec.
  // Optional: bytes, sha256, semanticArtifactPath (absent when probe did not
  //   produce an output artifact — e.g. UNSAFE / TIMEOUT / OVERSIZE probes).
  //   failureTaxonomy (pi-experiment-85bl, AC4) — absent when probeStatus=PASSED.
  [DomainEventName.PROJECT_TOOL_PROBE_COMPLETED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: ['bytes', 'sha256', 'semanticArtifactPath', 'failureTaxonomy']
  },

  // ── Retry pipeline decision (pi-experiment-t6gw) ──────────────────────────
  // All eight fields are required — partial emits are rejected by EventStore.
  // Deterministic: decision is driven only by configured policy + attempt count
  //   + closed failure category + tool side-effect contract (no Date.now()/
  //   Math.random()). Replay yields the same decisions.
  [DomainEventName.TOOL_RETRY_DECISION]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: []
  },

  // ── Prompt-budget admission (pi-experiment-6q0y.17) ───────────────────────
  // Emitted ONLY when a budget policy is configured AND the final prompt exceeds
  // a limit. With no budget configured this event is NEVER emitted (true no-op).
  // Required fields carry the deterministic evidence: hashes, byte counts, token
  // estimates, config path, state/action identity, scope, and route.
  // NO prompt body is ever included (AC5).
  // Optional: beadId (absent when no bead context), actionId (absent when
  //   resolving at state scope), limitBytes/limitTokens (each may be absent when
  //   the policy declares only the other kind of limit).
  [DomainEventName.PROMPT_BUDGET_ADMISSION]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: ['beadId', 'actionId', 'limitBytes', 'limitTokens']
  },

  // ── Tool-payload budget rejection (pi-experiment-6q0y.18) ─────────────────
  // Emitted ONLY when a tool-payload budget is configured AND a result exceeds
  // the limit. With no budget configured this event is NEVER emitted (true no-op).
  // Required fields: tool (name), actualBytes (exact bytes), limitBytes (the
  //   configured limit), decision (always 'REJECTED'), route (outcome route).
  // Optional: beadId/stateId/actionId/toolInvocationId (absent when no bead
  //   context), outputFile (artifact path when available — AC6 semantic ref).
  [DomainEventName.TOOL_PAYLOAD_BUDGET_REJECTED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: ['beadId', 'stateId', 'actionId', 'toolInvocationId', 'outputFile']
  },

  // ── Runtime budget exceeded (pi-experiment-6q0y.48) ───────────────────────
  // Emitted ONLY when a runtime budget is configured AND a hard limit is exceeded.
  // With no runtime budget configured this event is NEVER emitted (true no-op, AC1).
  // Required fields carry structured decision evidence: budgetId, dimension,
  //   currentValue, limit, nextRoute. No prompt body or raw tool output (AC5).
  // Optional: beadId/stateId/actionId (absent when no bead context).
  [DomainEventName.RUNTIME_BUDGET_EXCEEDED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: ['beadId', 'stateId', 'actionId']
  },

  // ── Loop detection (pi-experiment-6q0y.49) ────────────────────────────────
  // Always-on: events fired when the structural loop detector fires.
  // REPLAY-CRITICAL: rebuildFromEvents() uses these to reconstruct counter
  //   state after harness/context restart (AC7).
  // Required: scope, fingerprint (sha256 prefix — no raw bodies), count, max,
  //   routeEvent. Optional: beadId/stateId/actionId (absent when no active run).
  [DomainEventName.LOOP_DETECTED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['beadId', 'stateId', 'actionId']
  },
  [DomainEventName.LOOP_WARNING_DIAGNOSTIC]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['beadId', 'stateId', 'actionId']
  },

  // ── v2 route-event contract (pi-experiment-6k8e) ──────────────────────────
  // ROUTE_EVENT_EMITTED: emitted ONLY by configured deterministic emitters
  //   (tools, verifiers, gates, system preconditions). Model-authored fields,
  //   tool stdout/stderr, and untrusted args MUST NEVER produce this event.
  //
  // Required: schemaId, schemaVersion, configVersion, configFingerprint,
  //   beadId, stateId, actionId, runId, emitterType, emitterId, eventName,
  //   category, evidenceRefs.
  //
  // evidenceRefs: each ref requires semanticPath, byteCount, sha256.
  //   A ref missing byteCount or sha256 is rejected by the SchemaRegistry
  //   JSON Schema validator BEFORE any projection can consume it.
  //
  // REPLAY-CRITICAL: v2 BeadStateProjection reads these to reconstruct
  //   authoritative transition history without relying on model-authored fields.
  [DomainEventName.ROUTE_EVENT_EMITTED]: {
    version: 2,
    replayImpact: 'CRITICAL',
    // All 13 required fields are listed in DOMAIN_EVENT_SCHEMAS below.
    // routeEventId: optional self-referential link generated by applyV2RouteEvent()
    //   and embedded in the payload so the caller can write STATE_TRANSITION_APPLIED
    //   referencing it without a separate uuid. Absent on pre-6k8e events.
    // schemaId/schemaVersion on each evidenceRef are optional (absent when the
    // referenced artifact has no schema registration — e.g. raw text artifacts).
    optionalFields: ['routeEventId']
  },

  // pi-experiment-x0zh: v2 model-supplied route authority rejection diagnostic.
  // DIAGNOSTIC ONLY — no state mutation may result.  replayImpact: INFORMATIONAL
  // because these events are observability-only and not consumed by any projection.
  [DomainEventName.V2_MODEL_ROUTE_REJECTED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    optionalFields: ['actionId', 'rejectedRoute']
  },

  // pi-experiment-e8cm: v2 replay quarantine diagnostic.
  // Produced when replayProjectV2Transitions encounters an invalid/undeclared/
  // stale-config/duplicate-idempotency ROUTE_EVENT_EMITTED record during replay.
  // Projection continues from the last valid state; the quarantined event has
  // NO effect on progress, terminal status, or transition history.
  // DIAGNOSTIC ONLY — no state mutation. replayImpact: INFORMATIONAL.
  [DomainEventName.V2_ROUTE_EVENT_QUARANTINED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    optionalFields: ['eventName', 'beadId', 'schemaVersion']
  },

  // pi-experiment-ek2j: v2 runtime substrate preflight failure.
  // Emitted ONCE at v2 startup when tmux or git-worktree substrate cannot be
  // verified. Startup aborts immediately after this event (fail-closed).
  // DIAGNOSTIC ONLY — no state mutation. replayImpact: INFORMATIONAL.
  [DomainEventName.V2_SUBSTRATE_PREFLIGHT_FAILED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    optionalFields: ['command', 'sanitizedStderr']
  },

  // pi-experiment-dsm2.7: evidence-bundle commit protocol diagnostic.
  // Emitted when commitEvidenceBundle() determines the evidence bundle is
  // incomplete, hash/byte/schema-mismatched, stale-fingerprint, or
  // boundary-mismatched. The progress-visible event is NOT recorded.
  // Carries identity-only payload (no raw bodies, AC1 anti-prose principle).
  // DIAGNOSTIC ONLY — no state mutation. NOT in REPLAY_CRITICAL_EVENT_TYPES.
  // replayImpact: INFORMATIONAL (replay ignores it for projection).
  [DomainEventName.EVIDENCE_BUNDLE_QUARANTINED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    optionalFields: ['artifactPath', 'manifestId', 'schemaId', 'beadId', 'stateId', 'actionId']
  },

  // pi-experiment-6q0y.35: Compaction summary pointer event.
  // REPLAY-CRITICAL: listed in REPLAY_CRITICAL_EVENT_TYPES; the pointer must
  //   survive compaction so history reconstruction can locate the summary artifact.
  // Only emitted when compactionSummary.enabled:true is configured for a state.
  //   When the setting is absent or disabled (AC1/AC2), this event is NEVER emitted.
  // nonAuthoritative is always true — the artifact is a digest only.
  // stateId is optional: may be absent if the run context has no stateId (edge path).
  [DomainEventName.COMPACTION_SUMMARY_RECORDED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['stateId']
  },

  // pi-experiment-6q0y.36: Restart handoff rejection diagnostic.
  // DIAGNOSTIC ONLY — emitted when a CONTEXT_RESTART_REQUESTED or
  // HARNESS_RESTART_REQUESTED signal is rejected by evidence-aware handoff
  // validation (AC1/AC3). No state mutation results from this event.
  // actionId is optional (absent on auto-restart path).
  [DomainEventName.RESTART_HANDOFF_REJECTED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    optionalFields: ['actionId']
  },

  // pi-experiment-6q0y.37: Compaction warning event.
  // DIAGNOSTIC ONLY — emitted when the first warning threshold is reached for a
  // state with compactionFallback.enabled:true. NO restart request is posted at
  // this point (AC2 — warning only). Default DISABLED (AC1/AC6 no-op).
  // Required: beadId, stateId, compactionCount, warnThreshold.
  // replayImpact: INFORMATIONAL — no state mutation.
  [DomainEventName.CONTEXT_COMPACTION_WARNING]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    optionalFields: []
  },

  // pi-experiment-6q0y.19: durable budget ledger rollup.
  // REPLAY-CRITICAL: must survive retention compaction so operators retain durable
  //   accounting totals after verbose MODEL_TURN_USAGE_RECORDED / TOOL_PAYLOAD_ACCOUNTED
  //   events are compacted away. rollupDigest is a deterministic SHA-256 over the
  //   dimension key + numeric totals — enables replay idempotency (same raw events
  //   → same digest). NO prompt body or raw tool output is ever included.
  // Optional fields: model/provider/tool (absent when not applicable to the dimension
  //   slice — e.g. a tool-only rollup has no model, a model-turn-only rollup has no tool),
  //   stableDigest (absent when no prompt digest was recorded for the run).
  [DomainEventName.BUDGET_LEDGER_ROLLUP]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['model', 'provider', 'tool', 'stableDigest']
  },

  // pi-experiment-6q0y.47: Pipeline stage rejection audit event.
  // DIAGNOSTIC ONLY — emitted alongside existing rejection paths for structured
  //   audit and replay without changing control flow (AC3 no-behavior-change).
  //   No state mutation may result from this event.
  //   replayImpact: AUDIT — observability only; not consumed by any projection.
  // Required: stage, policyId, decision, idempotencyKey, evidenceRefs.
  // Optional: beadId/stateId/actionId/runId — absent when no bead context or
  //   when rejection occurs before run identity is established.
  [DomainEventName.PIPELINE_STAGE_REJECTED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: ['beadId', 'stateId', 'actionId', 'runId']
  },

  // pi-experiment-1elr.11: project trust fingerprint recorded at startup.
  [DomainEventName.PROJECT_TRUST_FINGERPRINT_RECORDED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: []
  },

  // pi-experiment-1elr.12: execution boundary admitted at startup.
  [DomainEventName.PI_EXECUTION_BOUNDARY_ADMITTED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: []
  },

  // ── Fan-out executor events (pi-experiment-6q0y.39) ──────────────────────
  //
  // All 8 fan-out events are REPLAY-CRITICAL (listed in REPLAY_CRITICAL_EVENT_TYPES).
  // No model-authored fields — all payloads contain only identity/structural fields.
  [DomainEventName.FANOUT_STARTED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: []
  },
  [DomainEventName.FANOUT_BRANCH_SPAWNED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: []
  },
  [DomainEventName.FANOUT_BRANCH_COMPLETED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: []
  },
  [DomainEventName.FANOUT_BRANCH_FAILED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: []
  },
  [DomainEventName.FANOUT_BRANCH_BLOCKED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: []
  },
  [DomainEventName.FANOUT_BRANCH_CANCELLED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: []
  },
  [DomainEventName.FANOUT_JOIN_EVALUATED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: []
  },
  // FANOUT_ROUTE_EVENT_SELECTED: the gating event for projectFanoutTransition.
  // projectFanoutTransition ONLY admits a join transition when this schema-valid
  // record is present in the event set. Loss = cannot transition.
  [DomainEventName.FANOUT_ROUTE_EVENT_SELECTED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: []
  },

  // ── pi-experiment-dsm2.9: tmux transcript evidence artifact record ─────────
  // TMUX_TRANSCRIPT_EVIDENCE_RECORDED: non-authoritative, non-replay-critical
  //   record that a bounded tmux transcript artifact was persisted alongside a
  //   recovery/blocked/restart decision. NOT in REPLAY_CRITICAL_EVENT_TYPES.
  //   Progress projection ignores this event.
  //
  // Required: artifactPath, sha256, byteCount, paneId, scannerVersion,
  //   redactionStatus, admittedHarnessFingerprint.
  // Optional: beadId, stateId, scanWindowMs, lineCount, categoryCounts,
  //   linkedRecoveryEventType, linkedRecoveryEventId, truncated.
  [DomainEventName.TMUX_TRANSCRIPT_EVIDENCE_RECORDED]: {
    version: 1,
    replayImpact: 'INFORMATIONAL',
    optionalFields: [
      'beadId', 'stateId', 'scanWindowMs', 'lineCount', 'categoryCounts',
      'linkedRecoveryEventType', 'linkedRecoveryEventId', 'truncated'
    ]
  },

  // ── pi-experiment-dsm2.11: child-session boundary admitted at spawn ─────────
  // Emitted once per spawn. All boundary fields are deterministic (harness-set).
  // NO LLM-authored content. replayImpact: AUDIT — observability only.
  // Not consumed by any projection — progress is driven by CONTEXT_INSTANCE_RECORDED
  // and STATE_TRANSITION_APPLIED.
  [DomainEventName.CHILD_SESSION_BOUNDARY_ADMITTED]: {
    version: 1,
    replayImpact: 'AUDIT',
    optionalFields: []
  },

  // ── pi-experiment-dsm2.14: cross-store reconciliation events ─────────────────
  // These three events are REPLAY-CRITICAL (listed in REPLAY_CRITICAL_EVENT_TYPES).
  // The startup sweep reads them via readAll() to enforce idempotency: presence of
  // a *_RECONCILED event for a given beadId suppresses re-reconciliation on
  // subsequent restarts, ensuring repairs are applied exactly once.
  //
  // WORKTREE_ORPHAN_RECONCILED: emitted when an orphaned worktree dir is detected
  //   and reclaimed. Required: beadId (which bead's worktree), worktreePath.
  //   Optional: fromState/toState (last transition context when available).
  [DomainEventName.WORKTREE_ORPHAN_RECONCILED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['fromState', 'toState']
  },

  // BEAD_STATUS_RECONCILED: emitted when event-log→bd status divergence is
  //   detected and bd_update_status is re-driven. Required: beadId + status
  //   (the authoritative projected status). Optional: notes (repair summary).
  [DomainEventName.BEAD_STATUS_RECONCILED]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: ['notes']
  },

  // PROJECT_TOOL_RESERVATION_REBUILT: emitted once per startup when
  //   rebuildBackpressureReservationsFromEvents restores >0 in-flight reservations.
  //   Required: rebuiltCount (number of reservations restored). The event is an
  //   audit trail; it does not drive any projection.
  [DomainEventName.PROJECT_TOOL_RESERVATION_REBUILT]: {
    version: 1,
    replayImpact: 'CRITICAL',
    optionalFields: []
  },
};

/**
 * Look up per-event schema metadata by event type string.
 *
 * Returns undefined when the event type has no metadata entry (unregistered
 * or dynamically-named events). Callers must tolerate undefined gracefully.
 */
export function getDomainEventMeta(eventType: string): DomainEventSchemaMetadata | undefined {
  return DOMAIN_EVENT_SCHEMA_METADATA[eventType];
}

/**
 * The canonical required-field registry for domain events.
 *
 * Key: DomainEventName (string)
 * Value: tuple of field names that MUST be present (non-undefined) in every
 *        production write of that event (synthetic writes are rejected — 824i).
 *
 * Source of truth for which events are covered:
 *   REPLAY_CRITICAL_EVENT_TYPES (src/constants/domain.ts) — events that must
 *   never be compacted. All of those are covered here, plus startup/substrate
 *   events that feed monitoring (HARNESS_STARTED/STOPPED, BEAD_CREATED, etc.).
 */
export const DOMAIN_EVENT_SCHEMAS: Readonly<Record<string, readonly string[]>> = {
  // ── Core bead lifecycle ────────────────────────────────────────────────────
  // Both projection methods switch on these; BeadStateProjection.projectBead*
  // reads beadId + status from every BEAD_* event.
  [DomainEventName.BEAD_CLAIMED]: ['beadId', 'lease'],
  [DomainEventName.BEAD_CLOSED]: ['beadId'],
  [DomainEventName.BEAD_RELEASED]: ['beadId'],
  [DomainEventName.BEAD_STATUS_UPDATED]: ['beadId', 'status'],
  [DomainEventName.BEAD_TOMBSTONED]: ['beadId'],

  // ── State execution ───────────────────────────────────────────────────────
  // STATE_RUN_INITIALIZED: all three fields set by every writer
  //   (WorkerRunController, tests, Teammate auto-restart).
  [DomainEventName.STATE_RUN_INITIALIZED]: ['beadId', 'stateId', 'actionId'],

  // STATE_TRANSITION_APPLIED: workerId is optional (absent in some test writes
  //   project_tools.test.ts:1071). fromState/nextState/transitionEvent are
  //   always present in production writes.
  [DomainEventName.STATE_TRANSITION_APPLIED]: ['beadId', 'fromState', 'nextState', 'transitionEvent'],

  // ACTION_COMPLETED: written only by extension.ts with all three fields.
  [DomainEventName.ACTION_COMPLETED]: ['beadId', 'stateId', 'actionId'],

  // ── Restart lifecycle ─────────────────────────────────────────────────────
  // pi-experiment-q8tl: restartId and targetState are now required.
  //   All production writers (extension.ts, Supervisor.ts) always populate them.
  //   previousRunId is optional — supervisor-triggered restarts have no prior
  //   worker session ID. actionId is optional — supervisor-triggered restarts
  //   have no actionId.
  [DomainEventName.CONTEXT_RESTART_REQUESTED]: ['beadId', 'stateId', 'transitionEvent', 'restartId', 'targetState'],
  [DomainEventName.HARNESS_RESTART_REQUESTED]: ['beadId', 'stateId', 'transitionEvent', 'restartId', 'targetState'],

  // ── Teammate / worktree ────────────────────────────────────────────────────
  [DomainEventName.TEAMMATE_SPAWNED]: ['beadId', 'stateId', 'workerId'],
  [DomainEventName.WORKTREE_CREATED]: ['beadId', 'path'],
  [DomainEventName.WORKTREE_REUSED]: ['beadId', 'path'],
  // WORKTREE_PROVISIONED: Supervisor writes only { beadId, worktreePath }.
  // Requiring both would fail if worktreePath is absent in edge paths;
  // beadId is the minimal invariant.
  [DomainEventName.WORKTREE_PROVISIONED]: ['beadId'],
  [DomainEventName.WORKTREE_REMOVED]: ['beadId', 'path'],

  // ── Slot-health pruning ───────────────────────────────────────────────────
  // TEAMMATE_PROCESS_EXITED: Supervisor path at Supervisor.ts:1027 writes
  //   only { beadId } (no reason) when a pane goes missing; teammates.ts
  //   writes { beadId, reason, terminatedPaneIds }. Only beadId is invariant.
  [DomainEventName.TEAMMATE_PROCESS_EXITED]: ['beadId'],

  // ── Signal idempotency & intent reconciliation ─────────────────────────────
  // Both SIGNAL_ACKNOWLEDGED and SIGNAL_INTENT_RECORDED: some test writes
  //   (project_tools.test.ts:1117) omit idempotencyKey. type + beadId are
  //   always present.
  [DomainEventName.TEAMMATE_EVENT]: ['beadId', 'type', 'processingDecision'],
  [DomainEventName.SIGNAL_INTENT_RECORDED]: ['beadId', 'type'],
  [DomainEventName.SIGNAL_ACKNOWLEDGED]: ['beadId', 'type'],
  [DomainEventName.SIGNAL_INTENT_RECONCILED]: ['beadId'],

  // ── Project-tool circuit breaker ───────────────────────────────────────────
  // beadId is NOT in the required set for PROJECT_TOOL_* events: beadIdFromArgs()
  //   returns undefined when a tool is invoked without a bead context (e.g. the
  //   test at project_tools.test.ts:2715 calls execute({}, {} as any) with no
  //   args, so beadId is undefined in the payload). tool is always provided by
  //   every writer (definition.name). stateId + actionId are also excluded
  //   (project_tools.test.ts:975 omits them).
  [DomainEventName.PROJECT_TOOL_FAILED]: ['tool'],
  [DomainEventName.PROJECT_TOOL_SUCCEEDED]: ['tool'],
  [DomainEventName.PROJECT_TOOL_STARTED]: ['tool'],

  // ── Tool invocation correlation ────────────────────────────────────────────
  // beadId is NOT in the required set: beadIdFromToolParams() (extension.ts:416)
  //   and PiObservers.ts:149 both return string|undefined — when a tool runs
  //   without a bead context, beadId is undefined in the payload. Requiring it
  //   causes record() to throw and breaks the tool invocation. tool is always
  //   provided (definition.name / event.toolName), so only tool is required.
  [DomainEventName.TOOL_INVOCATION_STARTED]: ['tool'],
  [DomainEventName.TOOL_INVOCATION_SUCCEEDED]: ['tool'],
  [DomainEventName.TOOL_INVOCATION_FAILED]: ['tool'],

  // ── Checklist / checkpoint (replay-critical) ──────────────────────────────
  // CHECKLIST_ITEM_TICKED: pi-experiment-824i: requires beadId + text.
  //   extension.ts always writes both; partial-shape legacy writes (e.g.
  //   { text: 'Done' } without beadId) are rejected at record() time.
  // CHECKLIST_ITEM_ADDED: pi-experiment-824i: requires beadId + item.
  //   extension.ts always writes both.
  [DomainEventName.CHECKLIST_ITEM_TICKED]: ['beadId', 'text'],
  [DomainEventName.CHECKLIST_ITEM_ADDED]: ['beadId', 'item'],
  // CHECKPOINT_SUBMITTED: beadId + stateId always present in all writes.
  [DomainEventName.CHECKPOINT_SUBMITTED]: ['beadId', 'stateId'],

  // ── Merge lifecycle (replay-critical) ────────────────────────────────────
  [DomainEventName.MERGE_AND_COMMIT_STARTED]: ['beadId'],
  [DomainEventName.MERGE_AND_COMMIT_SUCCEEDED]: ['beadId'],
  [DomainEventName.MERGE_AND_COMMIT_FAILED]: ['beadId'],

  // ── Context compaction counter ─────────────────────────────────────────────
  [DomainEventName.CONTEXT_COMPACTION_RECORDED]: ['beadId'],

  // ── Cache-hit observability (pi-experiment-6q0y.9) ────────────────────────
  //
  // PROMPT_CACHE_OBSERVABILITY: writer-guaranteed fields are beadId, stateId,
  //   actionId, workerId, model, inputTokens, cacheReadTokens, cacheWriteTokens.
  //   stableBlockDigestId is optional — absent when no digest has been recorded
  //   for the current run (edge case on very first turn). All numeric counts are
  //   non-negative integers. NO prompt body or raw content ever written.
  [DomainEventName.PROMPT_CACHE_OBSERVABILITY]: [
    'beadId', 'stateId', 'actionId', 'workerId', 'model',
    'inputTokens', 'cacheReadTokens', 'cacheWriteTokens'
  ],

  // ── Token accounting (pi-experiment-6q0y.15) ──────────────────────────────
  //
  // MODEL_TURN_USAGE_RECORDED: writer-guaranteed fields are all of
  //   beadId, stateId, actionId, workerId, model, inputTokens, outputTokens,
  //   cacheReadTokens, cacheWriteTokens, totalTokens, costTotal, durationMs.
  //   PiObservers.ts always provides them (env-var + App.* fallbacks mean they
  //   can never be undefined). provider + idempotencyKey are optional (new in
  //   6q0y.15; absent on legacy events).
  [DomainEventName.MODEL_TURN_USAGE_RECORDED]: [
    'beadId', 'stateId', 'actionId', 'workerId', 'model',
    'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
    'totalTokens', 'costTotal', 'durationMs'
  ],
  //
  // TOOL_PAYLOAD_ACCOUNTED: writer-guaranteed field is only `tool`
  //   (definition.name is always present). modelFacingBytes, estimatedTokens,
  //   and cached are also always written by buildToolTokenAccounting().
  //   beadId/stateId/actionId/toolInvocationId: absent when tool runs without
  //   a bead context; idempotencyKey: new in 6q0y.15, absent on legacy.
  [DomainEventName.TOOL_PAYLOAD_ACCOUNTED]: ['tool', 'modelFacingBytes', 'estimatedTokens', 'cached'],

  // ── Startup / substrate events ─────────────────────────────────────────────
  // These are not in REPLAY_CRITICAL_EVENT_TYPES but feed monitoring, startup
  // audit, and observability — worth a schema to catch field-thin writes.
  // NOTE: HARNESS_STARTED/STOPPED do not guarantee any specific data field
  //   (beadId is optional in worker mode; requestedBeadId may be absent);
  //   they are registered here for documentation completeness but with an
  //   empty required-field list so they do not break any existing write.
  //   BEAD_CREATED always carries beadId from bd.ts:741.
  [DomainEventName.BEAD_CREATED]: ['beadId'],
  [DomainEventName.HARNESS_STARTED]: [],
  [DomainEventName.HARNESS_STOPPED]: [],

  // pi-experiment-1elr.1: startup lint ordering events.
  // HARNESS_STARTUP_LINT_SUCCEEDED: reportPath is the only invariant field.
  [DomainEventName.HARNESS_STARTUP_LINT_SUCCEEDED]: ['reportPath'],
  // HARNESS_STARTUP_LINT_FAILED: reportPath is the only invariant field.
  [DomainEventName.HARNESS_STARTUP_LINT_FAILED]: ['reportPath'],
  // HARNESS_STARTUP_SUBSTRATE_FAILED: substrate name is the invariant field.
  [DomainEventName.HARNESS_STARTUP_SUBSTRATE_FAILED]: ['substrate'],

  // ── Readiness probe (pi-experiment-8ieq) ──────────────────────────────────
  // All five fields are required: tool + configPath identify the probe;
  // probeStatus + elapsedMs + gateDec are the deterministic outcome evidence.
  [DomainEventName.PROJECT_TOOL_PROBE_COMPLETED]: [
    'tool', 'configPath', 'probeStatus', 'elapsedMs', 'gateDec'
  ],

  // ── Retry pipeline decision (pi-experiment-t6gw) ──────────────────────────
  // All eight fields are required: tool + invocationId identify the invocation;
  // attempt + idempotencyClass + failureCategory + configuredLimit encode the
  // decision inputs; decision + nextRoute encode the outcome.
  [DomainEventName.TOOL_RETRY_DECISION]: [
    'tool', 'invocationId', 'attempt', 'idempotencyClass',
    'failureCategory', 'configuredLimit', 'decision', 'nextRoute'
  ],

  // ── Prompt-budget admission (pi-experiment-6q0y.17) ───────────────────────
  // Required: all sizing fields (bytes + tokens + hash for each of the 4 segments),
  // configPath (identifies the policy source), stateId + limitScope + exceeded + route.
  // beadId + actionId are optional (absent when no bead context or state-scope policy).
  [DomainEventName.PROMPT_BUDGET_ADMISSION]: [
    'configPath', 'stateId', 'limitScope', 'exceeded', 'route',
    'stableBlockBytes', 'stableBlockTokens', 'stableBlockHash',
    'piBasePromptBytes', 'piBasePromptTokens', 'piBasePromptHash',
    'volatileSuffixBytes', 'volatileSuffixTokens', 'volatileSuffixHash',
    'finalPromptBytes', 'finalPromptTokens', 'finalPromptHash'
  ],

  // ── Tool-payload budget rejection (pi-experiment-6q0y.18) ────────────────
  // Required: tool (name), actualBytes (exact bytes from serializeToolResultText),
  //   limitBytes (configured limit), decision (always 'REJECTED'), route (outcome).
  // All optional: beadId/stateId/actionId/toolInvocationId (context), outputFile
  //   (semantic artifact path when persisted — AC6 ref without raw body).
  [DomainEventName.TOOL_PAYLOAD_BUDGET_REJECTED]: [
    'tool', 'actualBytes', 'limitBytes', 'decision', 'route'
  ],

  // ── Runtime budget exceeded (pi-experiment-6q0y.48) ──────────────────────
  // Required: budgetId (stable identifier for the policy scope), dimension (which
  //   limit was exceeded), currentValue (accumulated value), limit (configured
  //   limit), nextRoute (the outcome route). All identity fields (beadId,
  //   stateId, actionId) are optional — absent when no bead context.
  // NO prompt body or raw tool output: only structured identity + numeric fields.
  [DomainEventName.RUNTIME_BUDGET_EXCEEDED]: [
    'budgetId', 'dimension', 'currentValue', 'limit', 'nextRoute'
  ],

  // ── Loop detection (pi-experiment-6q0y.49) ────────────────────────────────
  // Required: scope (LoopScope), fingerprint (sha256 prefix — no raw bodies,
  //   AC1), count (current counter), max (configured limit), routeEvent.
  // Optional: beadId / stateId / actionId (context — absent when no active run).
  // Both events are REPLAY-CRITICAL (AC7): LoopDetector.rebuildFromEvents()
  // reads them to reconstruct counter state after harness/context restart.
  [DomainEventName.LOOP_DETECTED]: [
    'scope', 'fingerprint', 'count', 'max', 'routeEvent'
  ],
  [DomainEventName.LOOP_WARNING_DIAGNOSTIC]: [
    'scope', 'fingerprint', 'count', 'max', 'routeEvent'
  ],

  // ── v2 route-event contract (pi-experiment-6k8e) ──────────────────────────
  // All 13 fields are required — partial emits are rejected by EventStore.record().
  // Deterministic: no Date.now() or Math.random() in the event. Replay reaches
  // the same transition decisions without reading model-authored fields.
  //
  // schemaId/schemaVersion: stable identifiers for this event type itself (the
  //   payload schema id + version), enabling replay schema evolution tracking.
  // configVersion/configFingerprint: identifies the exact config that admitted
  //   this transition — critical for replay across config changes.
  // emitterType: 'tool' | 'verifier' | 'gate' | 'systemPrecondition' — the
  //   class of deterministic emitter that produced the route decision.
  // emitterId: stable id of the specific emitter (tool name, verifier name, etc).
  // eventName: canonical UPPER_SNAKE_CASE event name (e.g. 'PLAN_ACCEPTED').
  // category: 'advance' | 'failure' | 'blocked' | 'neutral' — from v2 vocab.
  // evidenceRefs: array of artifact references; each ref is validated by the
  //   SchemaRegistry JSON Schema (byteCount + sha256 required per ref).
  [DomainEventName.ROUTE_EVENT_EMITTED]: [
    'schemaId', 'schemaVersion',
    'configVersion', 'configFingerprint',
    'beadId', 'stateId', 'actionId', 'runId',
    'emitterType', 'emitterId',
    'eventName', 'category',
    'evidenceRefs'
  ],

  // pi-experiment-x0zh: v2 model-supplied route authority rejection diagnostic.
  [DomainEventName.V2_MODEL_ROUTE_REJECTED]: ['beadId', 'stateId', 'surface', 'reason'],

  // pi-experiment-e8cm: v2 replay quarantine diagnostic.
  // Required: routeEventId (event being quarantined), schemaId, configFingerprint,
  //   reason (QuarantineReason string), lastValidState (state before the bad event).
  // Optional: eventName, beadId, schemaVersion.
  [DomainEventName.V2_ROUTE_EVENT_QUARANTINED]: [
    'routeEventId', 'schemaId', 'configFingerprint', 'reason', 'lastValidState'
  ],

  // pi-experiment-ek2j: v2 substrate preflight failure.
  // Required: substrate ('tmux' | 'git-worktree'), projectRoot, diagnostic.
  // Optional: command (failed command string), sanitizedStderr (redacted stderr ≤500 chars).
  [DomainEventName.V2_SUBSTRATE_PREFLIGHT_FAILED]: [
    'substrate', 'projectRoot', 'diagnostic'
  ],

  // ── pi-experiment-dsm2.14: cross-store reconciliation events ─────────────────
  // REPLAY-CRITICAL: listed in REPLAY_CRITICAL_EVENT_TYPES. The startup sweep reads
  // them to enforce idempotency — presence suppresses re-reconciliation on restart.
  //
  // WORKTREE_ORPHAN_RECONCILED: beadId + worktreePath are invariant (both set by
  //   CrossStoreReconciliationService every time it reclaims an orphaned worktree).
  [DomainEventName.WORKTREE_ORPHAN_RECONCILED]: ['beadId', 'worktreePath'],

  // BEAD_STATUS_RECONCILED: beadId + status are invariant (the authoritative projected
  //   status that was re-driven to bd).
  [DomainEventName.BEAD_STATUS_RECONCILED]: ['beadId', 'status'],

  // PROJECT_TOOL_RESERVATION_REBUILT: rebuiltCount is the only invariant field
  //   (the number of reservations restored into projectToolBackpressure).
  [DomainEventName.PROJECT_TOOL_RESERVATION_REBUILT]: ['rebuiltCount'],

  // pi-experiment-dsm2.7: evidence-bundle commit protocol diagnostic.
  // Required: bundleId (deterministic bundle identity), eventType (the progress-visible
  //   event type that was suppressed), reason (EvidenceBundleQuarantineReason),
  //   lastDurableStep (last step that completed before the failure),
  //   executionBoundaryRef (bead/state/action context).
  // Optional: artifactPath, manifestId, schemaId — identity refs (no raw bodies).
  //   beadId, stateId, actionId — context identity when available.
  [DomainEventName.EVIDENCE_BUNDLE_QUARANTINED]: [
    'bundleId', 'eventType', 'reason', 'lastDurableStep', 'executionBoundaryRef'
  ],

  // pi-experiment-6q0y.35: Compaction summary pointer event.
  // REPLAY-CRITICAL: listed in REPLAY_CRITICAL_EVENT_TYPES.
  // Required: beadId (bead identity), artifactPath (where the summary lives),
  //   artifactBytes (file size), artifactSha256 (integrity hash),
  //   sourceEventIds (IDs of schema-valid events the summary was derived from),
  //   nonAuthoritative (always true — the summary NEVER satisfies any gate).
  // stateId: optional — may be absent on edge paths where the run has no stateId.
  // This event is NEVER emitted when compactionSummary is absent or disabled (AC1/AC2 no-op).
  [DomainEventName.COMPACTION_SUMMARY_RECORDED]: [
    'beadId', 'artifactPath', 'artifactBytes', 'artifactSha256',
    'sourceEventIds', 'nonAuthoritative'
  ],

  // pi-experiment-6q0y.36: Restart handoff rejection diagnostic.
  // DIAGNOSTIC ONLY — no state mutation. Emitted when a CONTEXT_RESTART_REQUESTED
  // or HARNESS_RESTART_REQUESTED signal is rejected by the evidence-aware handoff
  // validation gate (AC1/AC3). replayImpact: INFORMATIONAL.
  // Required: beadId, stateId, transitionEvent, idempotencyKey, rejections, diagnostic.
  // Optional: actionId (may be absent on auto-restart path).
  [DomainEventName.RESTART_HANDOFF_REJECTED]: [
    'beadId', 'stateId', 'transitionEvent', 'idempotencyKey', 'rejections', 'diagnostic'
  ],

  // pi-experiment-6q0y.37: Compaction warning event.
  // Required: beadId, stateId, compactionCount, warnThreshold.
  // DIAGNOSTIC ONLY — no state mutation (AC2 — warning only, no restart).
  [DomainEventName.CONTEXT_COMPACTION_WARNING]: [
    'beadId', 'stateId', 'compactionCount', 'warnThreshold'
  ],

  // pi-experiment-6q0y.19: durable budget ledger rollup.
  // REPLAY-CRITICAL. Required: sessionId (coordinator session), beadId, stateId,
  //   actionId, workerId, inputTokens, outputTokens, cacheReadTokens,
  //   cacheWriteTokens, totalTokens, toolPayloadBytes, toolPayloadTokens,
  //   costTotal, rollupDigest (deterministic SHA-256 over dimension key + totals).
  // Optional: model, provider, tool, stableDigest (absent when not applicable to
  //   the dimension slice — tool-only rollups omit model; model-turn-only omit tool).
  [DomainEventName.BUDGET_LEDGER_ROLLUP]: [
    'sessionId', 'beadId', 'stateId', 'actionId', 'workerId',
    'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
    'totalTokens', 'toolPayloadBytes', 'toolPayloadTokens', 'costTotal',
    'rollupDigest'
  ],

  // pi-experiment-6q0y.47: Pipeline stage rejection audit event.
  // Required: stage, policyId, decision, idempotencyKey, evidenceRefs.
  // DIAGNOSTIC ONLY — no state mutation. evidenceRefs: array of artifact refs
  //   (NO raw bodies — only semanticPath + byteCount + sha256 per ref, AC5).
  // Optional: beadId/stateId/actionId/runId (absent when no bead context).
  [DomainEventName.PIPELINE_STAGE_REJECTED]: [
    'stage', 'policyId', 'decision', 'idempotencyKey', 'evidenceRefs'
  ],

  // pi-experiment-1elr.11: project trust fingerprint.
  // Required: trustFingerprint (compact deterministic hash of Pi trust surface).
  [DomainEventName.PROJECT_TRUST_FINGERPRINT_RECORDED]: ['trustFingerprint'],

  // ── Fan-out executor events (pi-experiment-6q0y.39) ──────────────────────
  //
  // These events are emitted by FanoutExecutor to drive deterministic replay
  // of fan-out progression. All are REPLAY-CRITICAL (listed in
  // REPLAY_CRITICAL_EVENT_TYPES). NO model-authored fields — only identity.
  //
  // FANOUT_STARTED: beadId + fanoutId identify the fan-out run; stateId is
  //   the state this fan-out is attached to; branchCount is the branch count.
  [DomainEventName.FANOUT_STARTED]: ['beadId', 'fanoutId', 'stateId', 'branchCount'],

  // FANOUT_BRANCH_SPAWNED: one per branch in sorted branchId order.
  //   beadId + fanoutId + branchId + targetState.
  [DomainEventName.FANOUT_BRANCH_SPAWNED]: ['beadId', 'fanoutId', 'branchId', 'targetState'],

  // FANOUT_BRANCH_COMPLETED/FAILED/BLOCKED/CANCELLED: one per branch, keyed by outcome.
  //   beadId + fanoutId + branchId + stateId.
  [DomainEventName.FANOUT_BRANCH_COMPLETED]: ['beadId', 'fanoutId', 'branchId', 'stateId'],
  [DomainEventName.FANOUT_BRANCH_FAILED]: ['beadId', 'fanoutId', 'branchId', 'stateId'],
  [DomainEventName.FANOUT_BRANCH_BLOCKED]: ['beadId', 'fanoutId', 'branchId', 'stateId'],
  [DomainEventName.FANOUT_BRANCH_CANCELLED]: ['beadId', 'fanoutId', 'branchId', 'stateId'],

  // FANOUT_JOIN_EVALUATED: emitted once after all branches complete.
  //   beadId + fanoutId + succeededCount + failedCount.
  [DomainEventName.FANOUT_JOIN_EVALUATED]: ['beadId', 'fanoutId', 'succeededCount', 'failedCount'],

  // FANOUT_ROUTE_EVENT_SELECTED: the gating event for projectFanoutTransition.
  //   Emitted exactly once; the selected route is the authoritative join outcome.
  //   beadId + fanoutId + selectedRoute + joinTarget.
  //   projectFanoutTransition ONLY admits a join transition when this record exists.
  [DomainEventName.FANOUT_ROUTE_EVENT_SELECTED]: ['beadId', 'fanoutId', 'selectedRoute', 'joinTarget'],

  // ── pi-experiment-dsm2.9: recovery and transcript evidence events ──────────
  //
  // AGENT_TURN_FAILED: emitted by SlotHealthMonitor on inactive-bead recovery.
  //   Required: beadId (bead identity), summary (operator-facing bounded summary).
  //   paneSnapshot/transcriptEvidence* fields are all optional (see metadata above).
  [DomainEventName.AGENT_TURN_FAILED]: ['beadId', 'summary'],

  // TMUX_TRANSCRIPT_EVIDENCE_RECORDED: non-authoritative artifact record.
  //   Required: artifactPath, sha256, byteCount (artifact integrity), paneId
  //   (source pane identity), scannerVersion (integer — PaneTranscriptScanner
  //   version), redactionStatus ('redacted' | 'none'), admittedHarnessFingerprint
  //   (harness fingerprint at capture time).
  //   All optional fields documented in DOMAIN_EVENT_SCHEMA_METADATA above.
  [DomainEventName.TMUX_TRANSCRIPT_EVIDENCE_RECORDED]: [
    'artifactPath', 'sha256', 'byteCount', 'paneId',
    'scannerVersion', 'redactionStatus', 'admittedHarnessFingerprint'
  ],

  // ── pi-experiment-dsm2.11: child-session boundary admitted at spawn ─────────
  //
  // CHILD_SESSION_BOUNDARY_ADMITTED: emitted once per spawn (adjacent to
  //   CONTEXT_INSTANCE_RECORDED). Binds all per-spawn facts: role, allowedTools,
  //   inheritedContextMode, spawnDepth/maxDepth/noRecursion, worktreeScope,
  //   artifactOutputDir, handoffSchemaId, admittedFingerprint,
  //   executionBoundaryRef, lifecycleState, parentStatusEventContract.
  //
  // Required: all 18 boundary fields (see ChildSessionBoundaryRecord).
  // NO LLM-authored fields — all values deterministic harness machinery.
  // AUDIT-ONLY, NON-BLOCKING: validation failure logs a warning but does not
  // abort the spawn — this event is observability only, not projection-consumed.
  // replayImpact: AUDIT — observability only; not consumed by projection.
  [DomainEventName.CHILD_SESSION_BOUNDARY_ADMITTED]: [
    'schemaId', 'runId', 'beadId', 'stateId', 'contextInstanceId',
    'role', 'allowedTools', 'inheritedContextMode',
    'spawnDepth', 'maxDepth', 'noRecursion',
    'worktreeScope', 'artifactOutputDir', 'handoffSchemaId',
    'admittedFingerprint', 'executionBoundaryRef',
    'lifecycleState', 'parentStatusEventContract'
  ],
};
