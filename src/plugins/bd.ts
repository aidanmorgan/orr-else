import { Type } from "@earendil-works/pi-ai";
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Bead, BeadId, BeadsIssueRecord, HarnessBeadMetadata} from '../types/index.js';
import { asBeadId, asWorkerId, asStateId } from '../types/index.js';
import { Logger } from '../core/Logger.js';
import type { EventStore } from '../core/EventStore.js';
import { nodeRuntimeEnvironment, type RuntimeEnvironment } from '../core/RuntimeEnvironment.js';
import { getHarnessHeartbeats, postHarnessSignal } from '../core/HarnessApiClient.js';
import { createTeammateEventIdempotencyKey, type HeartbeatEvent } from '../core/TeammateEvents.js';
import { App, BeadStatus, BeadsCliCommand, BeadsIssueStatus, DomainEventName, MUTATING_BEADS_COMMANDS, PluginToolName, TeammateEventType } from '../constants/domain.js';
import { BeadsDefaults, Component, Defaults, EnvVars, OperationalArtifactPath, StateChartToolDefaults, WorkerDefaults } from '../constants/infra.js';
import type { BeadStateChartProjection } from '../core/EventStore.js';
import type { Observability } from '../core/Observability.js';
import type { RuntimePlugin, RuntimeTool } from '../core/RuntimeServices.js';
import { BeadsClient } from './BeadsClient.js';

function resolveProjectRoot(env: RuntimeEnvironment, injectedRoot: string): string {
  // WI-1 precedence: env PROJECT_ROOT wins, then the injected root.
  return env.env(EnvVars.PROJECT_ROOT) || injectedRoot;
}

function issuesJsonlPath(root: string): string {
  return path.join(root, '.beads', 'issues.jsonl');
}

/**
 * Resolve the output path for a bd_export_jsonl invocation.
 *
 * Priority:
 *  1. Caller-supplied outputPath (explicit override).
 *  2. PI_TOOL_OUTPUT_DIR env var (harness-injected per-invocation dir), read
 *     via the injected RuntimeEnvironment.
 *  3. Project-level .pi/tool-output/ directory (fallback).
 *
 * The filename is always bd-export-<timestamp>.jsonl to avoid collisions.
 */
export async function resolveExportOutputPath(callerOutputPath: string | undefined, root: string, env: RuntimeEnvironment): Promise<string> {
  if (callerOutputPath) return callerOutputPath;
  const baseDir = env.env(EnvVars.TOOL_OUTPUT_DIR)
    ?? path.join(root, OperationalArtifactPath.PI_TOOL_OUTPUT_DIR);
  await mkdir(baseDir, { recursive: true });
  const ts = Date.now();
  return path.join(baseDir, `bd-export-${ts}.jsonl`);
}

/**
 * Count JSONL records in a string (one non-empty line = one record).
 */
function countJsonlRecords(content: string): number {
  return content.split('\n').filter(line => line.trim().length > 0).length;
}

interface HarnessHeartbeatParams {
  workerId: string;
  beadId: string;
  stateId: string;
  pid?: number;
  sessionStateId?: string;
}

async function exportJsonlAfterMutation(client: BeadsClient, eventStore: EventStore, beadId: string | undefined, sourceCommand: string, root: string): Promise<void> {
  const outputPath = issuesJsonlPath(root);
  const args = ['-C', root, 'export', '--output', outputPath];
  const eventArgs = ['export', '--output', outputPath];
  await eventStore.record(DomainEventName.BEADS_COMMAND_STARTED, {
    beadId,
    command: 'export',
    args: eventArgs,
    sourceCommand
  }).catch(() => {});

  try {
    // export writes a file — treated as a mutation so it serializes and invalidates cache.
    const { stdout } = await client.mutate(args, { root });
    await eventStore.record(DomainEventName.BEADS_COMMAND_SUCCEEDED, {
      beadId,
      command: 'export',
      args: eventArgs,
      sourceCommand,
      outputPath,
      outputBytes: stdout.trim().length
    }).catch(() => {});
  } catch (error) {
    Logger.warn(Component.BEADS_CLI, 'Unable to export Beads JSONL after mutation', {
      beadId,
      sourceCommand,
      outputPath,
      error: String(error)
    });
    await eventStore.record(DomainEventName.BEADS_COMMAND_FAILED, {
      beadId,
      command: 'export',
      args: eventArgs,
      sourceCommand,
      outputPath,
      error: String(error)
    }).catch(() => {});
  }
}

async function runBd(client: BeadsClient, eventStore: EventStore, args: string[], options: { json?: boolean; input?: string; logErrors?: boolean; env?: RuntimeEnvironment; root: string }): Promise<unknown> {
  const finalArgs = ['-C', options.root, ...args];
  if (options.json !== false) finalArgs.push('--json');

  Logger.debug(Component.BEADS_CLI, 'Executing bd command', { args: finalArgs });
  const command = args[0];
  const beadId = command === BeadsCliCommand.UPDATE || command === BeadsCliCommand.CLOSE ? args[1] : undefined;
  const isMutation = MUTATING_BEADS_COMMANDS.has(command);
  if (isMutation) {
    await eventStore.record(DomainEventName.BEADS_COMMAND_STARTED, {
      beadId,
      command,
      args
    });
  }

  try {
    // Mutations serialize through the client's queue; reads use the cache.
    const { stdout } = isMutation
      ? await client.mutate(finalArgs, { input: options.input, root: options.root })
      : await client.read(finalArgs, { input: options.input, root: options.root });

    const output = stdout.trim();
    if (isMutation) {
      await eventStore.record(DomainEventName.BEADS_COMMAND_SUCCEEDED, {
        beadId,
        command,
        args,
        outputBytes: output.length
      });
      await exportJsonlAfterMutation(client, eventStore, beadId, command, options.root);
    }
    if (options.json === false) return output;
    if (!output) return null;
    return JSON.parse(output);
  } catch (error) {
    if (isMutation) {
      await eventStore.record(DomainEventName.BEADS_COMMAND_FAILED, {
        beadId,
        command,
        args,
        error: String(error)
      }).catch(() => {});
    }
    if (options.logErrors !== false) {
      Logger.error(Component.BEADS_CLI, 'bd command failed', { args: finalArgs, error: String(error) });
    }
    throw error;
  }
}

function asArray<T>(value: T | T[] | null | undefined): T[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function previewText(value: unknown, limit: number = BeadsDefaults.TEXT_PREVIEW_CHARS): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function compactStateChartText(value: unknown, limit: number = StateChartToolDefaults.TEXT_PREVIEW_CHARS): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function compactChecklistEntries(
  record: Record<string, { checked: boolean; evidence?: unknown }>,
  limit: number
): Record<string, { checked: boolean; evidence?: string }> {
  return Object.fromEntries(
    Object.entries(record)
      .slice(-limit)
      .map(([text, item]) => [
        compactStateChartText(text, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS) || text,
        {
          checked: item.checked,
          evidence: compactStateChartText(item.evidence, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS)
        }
      ])
  );
}

function compactAddedChecklistItem(item: Record<string, unknown>): Record<string, unknown> {
  return {
    text: compactStateChartText(item.text, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS),
    mandatory: item.mandatory,
    type: item.type,
    source: compactStateChartText(item.source, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS),
    stateId: item.stateId,
    actionId: item.actionId,
    timestamp: item.timestamp
  };
}

function compactDynamicChecklists(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(-StateChartToolDefaults.DETAIL_HANDOVERS)
      .map(([runKey, run]) => {
        const runRecord = run && typeof run === 'object' && !Array.isArray(run) ? run as Record<string, unknown> : {};
        const items: unknown[] = Array.isArray(runRecord.items) ? runRecord.items : [];
        const compactItems = items.slice(-StateChartToolDefaults.DETAIL_ADDED_CHECKLIST_ITEMS)
          .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item) && !!(item as Record<string, unknown>).text)
          .map((item) => ({
            text: compactStateChartText(item.text, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS),
            mandatory: item.mandatory,
            type: item.type,
            metadata: item.metadata && typeof item.metadata === 'object' ? { source: (item.metadata as Record<string, unknown>).source } : undefined
          }));
        return [runKey, {
          itemCount: items.length,
          items: compactItems,
          itemsTruncated: compactItems.length < items.length
        }];
      })
  );
}

function compactHandovers(handovers: Record<string, string>, limit: number): Record<string, string> {
  return Object.fromEntries(
    Object.entries(handovers)
      .slice(-limit)
      .map(([stateId, handover]) => [stateId, compactStateChartText(handover, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS) || ''])
  );
}

function safePositiveInteger(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : fallback;
}

function isBeadsIssueStatus(value: unknown): value is BeadsIssueStatus {
  return typeof value === 'string' && Object.values(BeadsIssueStatus).includes(value as BeadsIssueStatus);
}

function stripRelationshipSuffix(title: string): string {
  return title.replace(/\s+\((?:blocked by:|blocks:|depends on:|blocked|blocking)[^)]+\)\s*$/i, '').trim();
}

function parseAssigneeAndTitle(rest: string): { assignee?: string; title: string } {
  const trimmed = rest.trim();
  if (trimmed.startsWith('@')) {
    const separatorIndex = trimmed.indexOf(' - ');
    if (separatorIndex > 0) {
      return {
        assignee: trimmed.slice(1, separatorIndex).trim(),
        title: stripRelationshipSuffix(trimmed.slice(separatorIndex + 3))
      };
    }
  }

  if (trimmed.startsWith('- ')) {
    return { title: stripRelationshipSuffix(trimmed.slice(2)) };
  }

  return { title: stripRelationshipSuffix(trimmed) };
}

function parsePriority(label: string): number | undefined {
  const match = label.match(/\bP([0-4])\b/i);
  return match ? Number(match[1]) : undefined;
}

export function parseReadyPlainOutput(output: string): BeadsIssueRecord[] {
  const issues: BeadsIssueRecord[] = [];
  let current: BeadsIssueRecord | undefined;

  for (const line of output.split('\n')) {
    const issueMatch = line.match(/^\s*\d+\.\s+\[([^\]]+)\]\s+\[([^\]]+)\]\s+([A-Za-z0-9_.-]+):\s+(.+)$/);
    if (issueMatch) {
      current = {
        id: issueMatch[3],
        title: stripRelationshipSuffix(issueMatch[4]),
        issue_type: issueMatch[2],
        priority: parsePriority(issueMatch[1]),
        status: BeadsIssueStatus.OPEN
      };
      issues.push(current);
      continue;
    }

    const assigneeMatch = line.match(/^\s*Assignee:\s+(.+)$/);
    if (assigneeMatch && current) {
      current.assignee = assigneeMatch[1].trim();
    }
  }

  return issues;
}

export function parseFlatListOutput(output: string, status?: string): BeadsIssueRecord[] {
  const issues: BeadsIssueRecord[] = [];
  for (const line of output.split('\n')) {
    const issueMatch = line.match(/^\S+\s+([A-Za-z0-9_.-]+)\s+\[([^\]]+)\]\s+\[([^\]]+)\]\s+(.+)$/);
    if (!issueMatch) continue;
    const parsed = parseAssigneeAndTitle(issueMatch[4]);
    issues.push({
      id: issueMatch[1],
      title: parsed.title,
      issue_type: issueMatch[3],
      priority: parsePriority(issueMatch[2]),
      status: status || BeadsIssueStatus.OPEN,
      assignee: parsed.assignee
    });
  }
  return issues;
}

function statusFor(issue: BeadsIssueRecord, metadata: HarnessBeadMetadata): string {
  switch (issue.status) {
    case BeadsIssueStatus.CLOSED:
    case BeadsIssueStatus.DONE:
      return BeadStatus.COMPLETED;
    case BeadsIssueStatus.BLOCKED:
      return BeadStatus.BLOCKED;
    case BeadsIssueStatus.DEFERRED:
      return BeadStatus.DEFERRED;
    case BeadsIssueStatus.OPEN:
    case BeadsIssueStatus.IN_PROGRESS:
    case undefined:
      // fall through to metadata / default resolution below
      break;
  }
  if (metadata.status) return metadata.status;
  switch (issue.status) {
    case BeadsIssueStatus.IN_PROGRESS:
      return BeadStatus.IN_PROGRESS;
    case BeadsIssueStatus.OPEN:
    case undefined:
    default:
      return BeadStatus.READY;
  }
}

/** Reserved metadata keys that belong to the runtime projection namespace.
 *  Exported so myv3.3/myv3.4 write-guard beads can reuse this set. */
export const RESERVED_BEAD_METADATA_KEYS = new Set(['orr_else']);

/** Fail-closed guard: throws if any key in the supplied metadata object is reserved.
 *  Exported so myv3.3/myv3.4 write-guard beads can reuse it.
 *  Call BEFORE issuing any bd mutation to ensure no partial write happens. */
export function assertNoReservedMetadataKeys(meta: Record<string, unknown>): void {
  const reserved = Object.keys(meta).filter(k => RESERVED_BEAD_METADATA_KEYS.has(k));
  if (reserved.length > 0) {
    throw new Error(
      `Writing reserved metadata key(s) is not allowed: ${reserved.join(', ')}. ` +
      `Reserved keys (${[...RESERVED_BEAD_METADATA_KEYS].join(', ')}) are managed by the orr_else runtime-projection namespace.`
    );
  }
}

/** Strip reserved keys from raw bead metadata before surfacing to callers.
 *  Exported for reuse by write-guard beads (myv3.3, myv3.4). */
export function stripReservedMetadataKeys(
  raw: Record<string, unknown>
): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (RESERVED_BEAD_METADATA_KEYS.has(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      result[k] = v;
    }
  }
  return result;
}

function normalizeIssueWithProjection(
  issue: BeadsIssueRecord,
  projectedMetadata: Partial<HarnessBeadMetadata> = {},
  includeDetails = true
): Bead {
  const metadata = projectedMetadata as HarnessBeadMetadata;
  const bead: Bead = {
    id: issue.id as BeadId,
    title: issue.title,
    status: statusFor(issue, metadata),
    priority: issue.priority,
    description: issue.description,
    notes: issue.notes,
    assigned_to: metadata.assigned_to || issue.assignee || issue.owner,
    worktree_path: metadata.worktree_path,
    changed_files: metadata.changed_files || [],
    logs: metadata.logs || [],
    dependencies: (issue.dependencies || []).map(d => d.depends_on_id as BeadId),
    retryCount: metadata.retryCount || 0,
    compactionCount: metadata.compactionCount || 0,
    lastActivity: metadata.lastActivity || issue.updated_at || issue.created_at || new Date().toISOString(),
    subState: metadata.subState,
    totalExecutionTimeMs: metadata.totalExecutionTimeMs || 0,
    handovers: {},
    completedActionIds: [],
    restartRequested: metadata.restartRequested,
    restartKind: metadata.restartKind,
    restartEvent: metadata.restartEvent,
    restartFromState: metadata.restartFromState,
    restartTargetState: metadata.restartTargetState,
    lease: metadata.lease,
    leaseSessionId: metadata.leaseSessionId
  };

  // Surface free-form metadata from the issue record (e.g. phase, pre_review_verdict).
  // Strip reserved keys so the runtime projection namespace never leaks to callers.
  // Event-store projection already won above — this only adds non-reserved free-form keys.
  const rawMeta = issue.metadata && typeof issue.metadata === 'object' && !Array.isArray(issue.metadata)
    ? issue.metadata as Record<string, unknown>
    : null;
  if (rawMeta) {
    const stripped = stripReservedMetadataKeys(rawMeta);
    if (Object.keys(stripped).length > 0) bead.metadata = stripped;
  }

  const acceptanceCriteria = previewText(issue.acceptance_criteria, BeadsDefaults.LONG_TEXT_PREVIEW_CHARS);
  if (acceptanceCriteria) bead.acceptance_criteria = acceptanceCriteria;
  bead.description = previewText(issue.description, BeadsDefaults.LONG_TEXT_PREVIEW_CHARS);
  bead.notes = previewText(issue.notes, BeadsDefaults.LONG_TEXT_PREVIEW_CHARS);

  if (includeDetails) {
    if (metadata.checklists) {
      bead.checklists = compactChecklistEntries(metadata.checklists, StateChartToolDefaults.DETAIL_CHECKED_ITEMS);
      bead.checkedItemsTruncated = Object.keys(bead.checklists).length < Object.keys(metadata.checklists).length;
    }
    bead.dynamicChecklists = compactDynamicChecklists(metadata.dynamicChecklists);
    bead.handovers = compactHandovers(metadata.handovers || {}, StateChartToolDefaults.DETAIL_HANDOVERS);
    bead.handoversTruncated = Object.keys(bead.handovers).length < Object.keys(metadata.handovers || {}).length;
    bead.completedActionIds = (metadata.completedActionIds || []).slice(-StateChartToolDefaults.DETAIL_COMPLETED_ACTIONS);
    bead.completedActionIdsTruncated = bead.completedActionIds.length < (metadata.completedActionIds || []).length;
  }

  return bead;
}

function compactStateChartProjection(projection: BeadStateChartProjection): Record<string, unknown> {
  return {
    beadId: projection.beadId,
    currentState: projection.currentState,
    previousState: projection.previousState,
    beadStatus: projection.beadStatus,
    activeActionId: projection.activeActionId,
    assignedTo: projection.assignedTo,
    lease: projection.lease,
    leaseSessionId: projection.leaseSessionId,
    worktreePath: projection.worktreePath,
    handoverCount: Object.keys(projection.handovers).length,
    recentHandovers: compactHandovers(projection.handovers, StateChartToolDefaults.RECENT_HANDOVERS),
    compactionCount: projection.compactionCount,
    restartRequested: projection.restartRequested,
    restartKind: projection.restartKind,
    restartEvent: projection.restartEvent,
    restartFromState: projection.restartFromState,
    restartTargetState: projection.restartTargetState,
    mergeAndCommit: projection.mergeAndCommit,
    lastEventId: projection.lastEventId,
    lastUpdatedAt: projection.lastUpdatedAt,
    completedActionCount: projection.completedActionIds.length,
    recentCompletedActionIds: projection.completedActionIds.slice(-StateChartToolDefaults.RECENT_COMPLETED_ACTIONS),
    checkedItemCount: Object.keys(projection.checkedItems).length,
    addedChecklistItemCount: projection.addedChecklistItems.length,
    checkpointCount: projection.checkpoints.length,
    recentCheckpoints: projection.checkpoints.slice(-StateChartToolDefaults.RECENT_CHECKPOINTS).map(checkpoint => ({
      actionId: checkpoint.actionId,
      summary: compactStateChartText(checkpoint.summary),
      evidence: compactStateChartText(checkpoint.evidence),
      timestamp: checkpoint.timestamp,
      sessionId: checkpoint.sessionId
    })),
    transitionCount: projection.transitions.length,
    recentTransitions: projection.transitions.slice(-StateChartToolDefaults.RECENT_TRANSITIONS).map(transition => ({
      eventId: transition.eventId,
      sessionId: transition.sessionId,
      timestamp: transition.timestamp,
      fromState: transition.fromState,
      toState: transition.toState,
      transitionEvent: transition.transitionEvent,
      actionId: transition.actionId,
      summary: compactStateChartText(transition.summary),
      evidence: compactStateChartText(transition.evidence)
    }))
  };
}

function boundedDetailedStateChartProjection(projection: BeadStateChartProjection): Record<string, unknown> {
  const completedActionIdsSource = projection.completedActionIds || [];
  const checkedItemsSource = projection.checkedItems || {};
  const addedChecklistItemsSource = projection.addedChecklistItems || [];
  const handoversSource = projection.handovers || {};
  const checkpointsSource = projection.checkpoints || [];
  const transitionsSource = projection.transitions || [];
  const reviewArtifactsSource = projection.reviewArtifacts || [];
  const completedActionIds = completedActionIdsSource.slice(-StateChartToolDefaults.DETAIL_COMPLETED_ACTIONS);
  const checkedItems = compactChecklistEntries(checkedItemsSource, StateChartToolDefaults.DETAIL_CHECKED_ITEMS);
  const addedChecklistItems = addedChecklistItemsSource
    .slice(-StateChartToolDefaults.DETAIL_ADDED_CHECKLIST_ITEMS)
    .map(item => compactAddedChecklistItem(item));
  const handovers = compactHandovers(handoversSource, StateChartToolDefaults.DETAIL_HANDOVERS);
  const checkpoints = checkpointsSource.slice(-StateChartToolDefaults.DETAIL_CHECKPOINTS).map(checkpoint => ({
    ...checkpoint,
    summary: compactStateChartText(checkpoint.summary, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS),
    evidence: compactStateChartText(checkpoint.evidence, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS)
  }));
  const transitions = transitionsSource.slice(-StateChartToolDefaults.DETAIL_TRANSITIONS).map(transition => ({
    ...transition,
    summary: compactStateChartText(transition.summary, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS),
    evidence: compactStateChartText(transition.evidence, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS)
  }));
  const reviewArtifacts = reviewArtifactsSource
    .slice(-StateChartToolDefaults.DETAIL_REVIEW_ARTIFACTS)
    .map(artifact => ({
      ...artifact,
      summary: compactStateChartText(artifact.summary, StateChartToolDefaults.DETAIL_TEXT_PREVIEW_CHARS)
    }));
  const compact: Record<string, unknown> = compactStateChartProjection(projection);
  delete compact.recentCompletedActionIds;
  delete compact.recentHandovers;
  delete compact.recentCheckpoints;
  delete compact.recentTransitions;

  return {
    ...compact,
    detailIncluded: true,
    completedActionCount: completedActionIdsSource.length,
    completedActionIds,
    completedActionIdsTruncated: completedActionIds.length < completedActionIdsSource.length,
    handoverCount: Object.keys(handoversSource).length,
    handovers,
    handoversTruncated: Object.keys(handovers).length < Object.keys(handoversSource).length,
    checkedItemCount: Object.keys(checkedItemsSource).length,
    checkedItems,
    checkedItemsTruncated: Object.keys(checkedItems).length < Object.keys(checkedItemsSource).length,
    addedChecklistItemCount: addedChecklistItemsSource.length,
    addedChecklistItems,
    addedChecklistItemsTruncated: addedChecklistItems.length < addedChecklistItemsSource.length,
    checkpointCount: checkpointsSource.length,
    checkpoints,
    checkpointsTruncated: checkpoints.length < checkpointsSource.length,
    transitionCount: transitionsSource.length,
    transitions,
    transitionsTruncated: transitions.length < transitionsSource.length,
    reviewArtifactCount: reviewArtifactsSource.length,
    reviewArtifacts,
    reviewArtifactsTruncated: reviewArtifacts.length < reviewArtifactsSource.length
  };
}

async function normalizeIssue(
  eventStore: EventStore,
  issue: BeadsIssueRecord,
  includeDetails = false,
  includeProjection = true
): Promise<Bead> {
  const projectedMetadata = includeProjection ? await eventStore.projectBead(asBeadId(issue.id), { includeDetails }) : {};
  return normalizeIssueWithProjection(issue, projectedMetadata, includeDetails);
}

async function normalizeIssues(
  eventStore: EventStore,
  issues: BeadsIssueRecord[],
  includeDetails = false,
  includeProjection = true
): Promise<Bead[]> {
  if (!includeProjection) return issues.map(issue => normalizeIssueWithProjection(issue, {}, includeDetails));
  const projections = await eventStore.projectBeads(issues.map(issue => asBeadId(issue.id)), { includeDetails });
  return issues.map(issue => normalizeIssueWithProjection(issue, projections.get(asBeadId(issue.id)) || {}, includeDetails));
}

async function getIssue(client: BeadsClient, eventStore: EventStore, id: string, env: RuntimeEnvironment, root: string): Promise<BeadsIssueRecord> {
  const result = await runBd(client, eventStore, ['show', id], { env, root });
  const issue = Array.isArray(result) ? result[0] : result;
  if (!issue || typeof issue !== 'object' || !(issue as Record<string, unknown>).id) throw new Error(`Bead ${id} not found`);
  return issue as BeadsIssueRecord;
}

async function updateIssueStatus(client: BeadsClient, eventStore: EventStore, id: string, status: BeadStatus | undefined, notes: string | undefined, env: RuntimeEnvironment | undefined, root: string, setMetadata?: Record<string, string>, unsetMetadata?: string[]): Promise<Bead | null> {
  Logger.info(Component.BEADS_CLI, 'Updating issue status', { id, status, notes });

  // Fail-closed guard: reject reserved keys before any bd call.
  if (setMetadata) assertNoReservedMetadataKeys(setMetadata);
  if (unsetMetadata) assertNoReservedMetadataKeys(Object.fromEntries(unsetMetadata.map(k => [k, true])));

  // Build the metadata flags once; reused on both paths.
  const metadataFlags: string[] = [];
  if (setMetadata) {
    for (const [k, v] of Object.entries(setMetadata)) {
      metadataFlags.push('--set-metadata', `${k}=${v}`);
    }
  }
  if (unsetMetadata) {
    for (const k of unsetMetadata) {
      metadataFlags.push('--unset-metadata', k);
    }
  }

  if (status === BeadStatus.COMPLETED) {
    const args = ['close', id];
    if (notes) args.push('--reason', notes);
    await runBd(client, eventStore, args, { env, root });
    await eventStore.record(DomainEventName.BEAD_CLOSED, { beadId: id, status, notes });
    // bd close does not support metadata flags; apply them via a follow-up bd update.
    if (metadataFlags.length > 0) {
      await runBd(client, eventStore, ['update', id, ...metadataFlags], { env, root });
    }
    return normalizeIssue(eventStore, await getIssue(client, eventStore, id, env ?? nodeRuntimeEnvironment, root));
  }

  const args = ['update', id];
  if (status === BeadStatus.BLOCKED || status === BeadStatus.DEFERRED) {
    args.push('--status', status);
  } else {
    args.push('--status', BeadsIssueStatus.OPEN);
  }
  if (notes) args.push('--append-notes', notes);
  args.push(...metadataFlags);
  await runBd(client, eventStore, args, { env, root });
  await eventStore.record(DomainEventName.BEAD_STATUS_UPDATED, { beadId: id, status, notes });
  return normalizeIssue(eventStore, await getIssue(client, eventStore, id, env ?? nodeRuntimeEnvironment, root));
}

export function createBdPlugin(eventStore: EventStore, env: RuntimeEnvironment = nodeRuntimeEnvironment, injectedProjectRoot: string = process.cwd(), observability?: Observability) {
  // Resolve root once at factory time. WI-1 precedence: env PROJECT_ROOT wins,
  // then the injected root resolved from the composition boundary.
  const root = resolveProjectRoot(env, injectedProjectRoot);
  // One BeadsClient per coordinator process — owns the bd subprocess, read cache,
  // mutation serializer, and lock-wait telemetry for this plugin instance.
  // observability is threaded in so the lock-wait span actually fires in production.
  const client = new BeadsClient(observability);
  const plugin: RuntimePlugin = {
  name: 'beads-orchestration',
  tools: [
    {
      name: PluginToolName.BD_READY,
      description: 'Read unblocked work from Beads via `bd ready --json`.',
      parameters: Type.Object({
        limit: Type.Optional(Type.Number({ description: `Maximum ready Beads to inspect. Defaults to ${BeadsDefaults.READY_DEFAULT_LIMIT}.` }))
      }),
      execute: async (params: unknown, ctx?: unknown) => {
        const { limit } = (params && typeof params === 'object' ? params : {}) as { limit?: number };
        if (ctx && typeof ctx === 'object' && (ctx as Record<string, unknown>).hasUI) (ctx as { ui: { setWorkingMessage(m: string | undefined): void } }).ui.setWorkingMessage('Fetching ready Beads...');
        const safeLimit = safePositiveInteger(limit, BeadsDefaults.READY_DEFAULT_LIMIT);
        const readyOutput = String(await runBd(client, eventStore, ['ready', '--limit', String(safeLimit), '--plain'], { json: false, env, root }) ?? '');
        const readyLookups = parseReadyPlainOutput(readyOutput);
        const beads = await normalizeIssues(eventStore, readyLookups, false);
        if (ctx && typeof ctx === 'object' && (ctx as Record<string, unknown>).hasUI) (ctx as { ui: { setWorkingMessage(m: string | undefined): void } }).ui.setWorkingMessage(undefined);
        return beads;
      }
    },
    {
      name: PluginToolName.BD_LIST,
      description: 'List Beads via `bd list`. Returns compact records by default; use status for native Beads statuses and stateId for Orr Else statechart states.',
      parameters: Type.Object({
        status: Type.Optional(Type.String({ description: 'Optional native Beads status filter: open, in_progress, blocked, deferred, closed, or done. Statechart states are treated as stateId for compatibility.' })),
        stateId: Type.Optional(Type.String({ description: 'Optional Orr Else statechart state filter. Accepts any state name declared in harness.yaml (e.g. RequirementsAnalysis — illustrative only; actual names come from your config).' })),
        limit: Type.Optional(Type.Number({ description: `Maximum compact records to return. Defaults to ${BeadsDefaults.LIST_DEFAULT_LIMIT}.` })),
        includeProjection: Type.Optional(Type.Boolean({ description: 'Include Orr Else event-store projection metadata in native status records.' })),
        includeNotesPreview: Type.Optional(Type.Boolean({ description: 'Include a short notes preview. Full notes require bd_get_bead.' }))
      }),
      execute: async (params: unknown) => {
        const { status, stateId, limit, includeProjection, includeNotesPreview } = (params && typeof params === 'object' ? params : {}) as { status?: string; stateId?: string; limit?: number; includeProjection?: boolean; includeNotesPreview?: boolean };
        const safeLimit = safePositiveInteger(limit, BeadsDefaults.LIST_DEFAULT_LIMIT);
        const beadsStatus = isBeadsIssueStatus(status) ? status : undefined;
        const stateFilter = stateId || (status && !beadsStatus ? status : undefined);
        const cliLimit = stateFilter ? safeLimit * BeadsDefaults.READY_SCAN_MULTIPLIER : safeLimit;
        const args = ['list', '--limit', String(cliLimit), '--flat', '--no-pager'];
        if (beadsStatus) args.push('--status', beadsStatus);
        const issues = parseFlatListOutput(String(await runBd(client, eventStore, args, { json: false, env, root }) ?? ''), beadsStatus);
        const needsProjection = includeProjection === true || Boolean(stateFilter);
        const beads = await normalizeIssues(eventStore, issues, false, needsProjection);
        const filtered = stateFilter ? beads.filter(bead => bead.status === stateFilter) : beads;
        return {
          total: filtered.length,
          returned: Math.min(filtered.length, safeLimit),
          truncated: issues.length >= cliLimit || filtered.length > safeLimit,
          filters: {
            status: beadsStatus,
            stateId: stateFilter
          },
          items: filtered.slice(0, safeLimit).map(bead => ({
            id: bead.id,
            title: bead.title,
            status: bead.status,
            priority: bead.priority,
            assigned_to: bead.assigned_to,
            dependencies: bead.dependencies,
            lastActivity: bead.lastActivity,
            retryCount: bead.retryCount,
            compactionCount: bead.compactionCount,
            totalExecutionTimeMs: bead.totalExecutionTimeMs,
            restartRequested: bead.restartRequested,
            restartKind: bead.restartKind,
            restartEvent: bead.restartEvent,
            restartFromState: bead.restartFromState,
            restartTargetState: bead.restartTargetState,
            lease: bead.lease,
            leaseSessionId: bead.leaseSessionId,
            notesPreview: includeNotesPreview ? previewText(bead.notes) : undefined
          }))
        };
      }
    },
    {
      name: PluginToolName.BD_EXPORT_JSONL,
      description: 'Export Beads records using `bd export` JSONL format.',
      parameters: Type.Object({
        outputPath: Type.Optional(Type.String({ description: 'Optional file path to write JSONL to. If omitted, JSONL is returned as text.' })),
        all: Type.Optional(Type.Boolean({ description: 'Include all records, including infrastructure/templates/gates/memories.' })),
        includeInfra: Type.Optional(Type.Boolean({ description: 'Include infrastructure records.' })),
        includeMemories: Type.Optional(Type.Boolean({ description: 'Include persistent memories.' })),
        scrub: Type.Optional(Type.Boolean({ description: 'Exclude test/pollution records.' }))
      }),
      execute: async (params: unknown) => {
        const { outputPath, all, includeInfra, includeMemories, scrub } = (params && typeof params === 'object' ? params : {}) as { outputPath?: string; all?: boolean; includeInfra?: boolean; includeMemories?: boolean; scrub?: boolean };

        // Resolve the output file path — always write to a file; never return
        // inline JSONL content (per raw-output-contract.md, no byte-cap inline).
        const resolvedOutputPath = await resolveExportOutputPath(outputPath, root, env);

        const args = ['export', '--output', resolvedOutputPath];
        if (all) args.push('--all');
        if (includeInfra) args.push('--include-infra');
        if (includeMemories) args.push('--include-memories');
        if (scrub) args.push('--scrub');

        // FIX-2: bd export writes a file and must ALWAYS run — route through
        // client.mutate() so it is never served from the read cache and so it
        // serializes with other mutations.
        const finalArgs = ['-C', root, ...args];
        await client.mutate(finalArgs, { root });

        // Read the written file to compute count and checksum.
        let recordCount = 0;
        let sha256 = '';
        try {
          const content = await readFile(resolvedOutputPath, 'utf8');
          recordCount = countJsonlRecords(content);
          sha256 = createHash('sha256').update(content).digest('hex');
        } catch {
          // File may not exist if bd export produced no output.
        }

        return { outputPath: resolvedOutputPath, recordCount, sha256 };
      }
    },
    {
      name: PluginToolName.BD_IMPORT_JSONL,
      description: 'Import Beads records using `bd import` JSONL upsert semantics.',
      parameters: Type.Object({
        inputPath: Type.Optional(Type.String({ description: 'Optional JSONL file path. Use jsonl for stdin import instead.' })),
        jsonl: Type.Optional(Type.String({ description: 'Optional newline-delimited JSON content to import via stdin.' })),
        dryRun: Type.Optional(Type.Boolean({ description: 'Show what would be imported without writing.' })),
        dedup: Type.Optional(Type.Boolean({ description: 'Skip lines whose title matches an existing open issue.' }))
      }),
      execute: async (params: unknown) => {
        const { inputPath, jsonl, dryRun, dedup } = (params && typeof params === 'object' ? params : {}) as { inputPath?: string; jsonl?: string; dryRun?: boolean; dedup?: boolean };
        if (inputPath && jsonl) {
          throw new Error('Provide either inputPath or jsonl, not both.');
        }

        const args = ['import'];
        if (inputPath) args.push(inputPath);
        if (jsonl) args.push('-');
        if (dryRun) args.push('--dry-run');
        if (dedup) args.push('--dedup');

        const raw = await runBd(client, eventStore, args, { input: jsonl, env, root });
        // Return structured import counts (minimal schema).
        // bd import returns JSON with created/updated/skipped counts.
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const { created, updated, skipped } = raw as Record<string, unknown>;
          return {
            created: typeof created === 'number' ? created : 0,
            updated: typeof updated === 'number' ? updated : 0,
            ...(typeof skipped === 'number' ? { skipped } : {})
          };
        }
        return raw;
      }
    },
    {
      name: PluginToolName.BD_CREATE,
      description: 'Create a Bead via `bd create`.',
      parameters: Type.Object({
        title: Type.String({ description: 'Title for the Bead' }),
        description: Type.Optional(Type.String({ description: 'Description' })),
        notes: Type.Optional(Type.String({ description: 'Notes' })),
        id: Type.Optional(Type.String({ description: 'Explicit Bead ID' })),
        type: Type.Optional(Type.String({ description: 'Issue type' })),
        priority: Type.Optional(Type.String({ description: 'Priority 0-4 or P0-P4' })),
        metadata: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]), {
          description: 'Initial metadata to attach via --metadata JSON. bd preserves JSON value types exactly (no string inference on the create path). Values must be string, number, or boolean. The orr_else key is reserved and will be rejected fail-closed.'
        }))
      }),
      execute: async (params: unknown) => {
        const { id, title, description, notes, type, priority, metadata } = (params && typeof params === 'object' ? params : {}) as { id?: string; title: string; description?: string; notes?: string; type?: string; priority?: string; metadata?: Record<string, string | number | boolean> };
        if (metadata) assertNoReservedMetadataKeys(metadata);
        const args = ['create', title];
        if (id) args.push('--id', id);
        if (description) args.push('--description', description);
        if (notes) args.push('--notes', notes);
        if (type) args.push('--type', type);
        if (priority) args.push('--priority', priority);
        if (metadata) args.push('--metadata', JSON.stringify(metadata));
        const bead = await normalizeIssue(eventStore, await runBd(client, eventStore, args, { env, root }) as BeadsIssueRecord);
        await eventStore.record(DomainEventName.BEAD_CREATED, {
          beadId: bead.id,
          title,
          type,
          priority
        });
        return bead;
      }
    },
    {
      name: PluginToolName.BD_GET_BEAD,
      description: 'Retrieve the task-facing Bead record by ID via `bd show --json`. Uses a fast native Beads view by default; pass includeDetails=true or use bd_get_state_chart for event-store checklist, handover, action, and transition details. NOTE: Bead.status reflects the event-store projection (runtime statechart state), NOT Beads-native metadata — the event store is the single source of truth for runtime state.',
      parameters: Type.Object({
        id: Type.String({ description: 'The ID of the Bead' }),
        includeDetails: Type.Optional(Type.Boolean({ description: 'Include derived event-store details. Default false; prefer bd_get_state_chart for targeted statechart details.' }))
      }),
      execute: async (params: unknown) => {
        const { id, includeDetails } = (params && typeof params === 'object' ? params : {}) as { id: string; includeDetails?: boolean };
        return normalizeIssue(eventStore, await getIssue(client, eventStore, id, env, root), includeDetails === true, includeDetails === true);
      }
    },
    {
      name: PluginToolName.BD_GET_STATE_CHART,
      description: 'Replay the event store and return the current statechart projection for a Bead. Compact output is returned by default; includeDetails returns bounded recent details with counts and truncation flags.',
      parameters: Type.Object({
        id: Type.String({ description: 'The ID of the Bead' }),
        includeDetails: Type.Optional(Type.Boolean({ description: 'Return bounded checklist, checkpoint, action, and transition details. Default false to protect context budget.' }))
      }),
      execute: async (params: unknown) => {
        const { id, includeDetails } = (params && typeof params === 'object' ? params : {}) as { id: string; includeDetails?: boolean };
        const projection = await eventStore.projectBeadStateChart(asBeadId(id));
        return includeDetails ? boundedDetailedStateChartProjection(projection) : compactStateChartProjection(projection);
      }
    },
    {
      name: PluginToolName.BD_CLAIM,
      description: 'Atomically claim a Bead via `bd update --claim`.',
      parameters: Type.Object({
        id: Type.String({ description: 'The ID of the Bead' }),
        owner: Type.Optional(Type.String({ description: 'Claiming actor' })),
        stateId: Type.Optional(Type.String({ description: 'Statechart state selected by the orchestrator' })),
        leaseTtlMs: Type.Optional(Type.Number({ description: 'Lease TTL in milliseconds' }))
      }),
      execute: async (params: unknown, ctx?: unknown) => {
        const { id, owner, stateId, leaseTtlMs } = (params && typeof params === 'object' ? params : {}) as { id: string; owner?: string; stateId?: string; leaseTtlMs?: number };
        const ui = ctx && typeof ctx === 'object' ? ctx as { hasUI?: boolean; ui?: { setWorkingMessage(m: string | undefined): void; notify(m: string, t: string): void } } : undefined;
        if (ui?.hasUI) ui.ui?.setWorkingMessage(`Claiming Bead ${id}...`);
        let bead: Bead;
        let restartRequested = false;
        try {
          const claimed = await runBd(client, eventStore, ['update', id, '--claim'], { logErrors: false, env, root });
          bead = await normalizeIssue(eventStore, (Array.isArray(claimed) ? claimed[0] : claimed) as BeadsIssueRecord);
          restartRequested = bead.restartRequested || false;
        } catch (error) {
          let issue: BeadsIssueRecord;
          try {
            issue = await getIssue(client, eventStore, id, env, root);
          } catch {
            if (ui?.hasUI) ui.ui?.setWorkingMessage(undefined);
            throw error;
          }
          if (issue.status !== BeadsIssueStatus.IN_PROGRESS) {
            if (ui?.hasUI) ui.ui?.setWorkingMessage(undefined);
            throw error;
          }
          bead = await normalizeIssue(eventStore, issue);
          // Lease-ownership check: an in-progress bead is only a successful
          // self-claim when its existing lease belongs to THIS claimant. A bead
          // leased by a different owner/session must be rejected — otherwise a
          // failed `--claim` against another worker's lease would be reported as
          // a spurious self-claim.
          const claimant = owner || bead.assigned_to;
          const currentOwner = bead.lease?.owner || bead.assigned_to;
          const ownedByClaimant =
            claimant !== undefined &&
            currentOwner !== undefined &&
            currentOwner === claimant;
          if (!ownedByClaimant) {
            if (ui?.hasUI) ui.ui?.setWorkingMessage(undefined);
            throw new Error(
              `Cannot claim Bead ${id}: already in progress and leased by ` +
              `${currentOwner ?? 'an unknown owner'} (claimant: ${claimant ?? 'unknown'}).`
            );
          }
          restartRequested = bead.restartRequested || false;
        }

        const selectedStateId = stateId || bead.status;
        const lease = {
          owner: owner || bead.assigned_to || App.DISPLAY_NAME,
          expiresAt: new Date(Date.now() + (leaseTtlMs || Defaults.LEASE_TTL_MS)).toISOString()
        };

        await eventStore.record(DomainEventName.BEAD_CLAIMED, {
          beadId: id,
          owner: owner || bead.assigned_to,
          stateId: selectedStateId,
          lease,
          restartRequested,
          restartKind: restartRequested ? bead.restartKind : undefined,
          restartEvent: restartRequested ? bead.restartEvent : undefined,
          restartFromState: restartRequested ? bead.restartFromState : undefined,
          restartTargetState: restartRequested ? bead.restartTargetState : undefined
        });

        if (ui?.hasUI) {
          ui.ui?.notify(`Claimed Bead ${id}`, 'info');
          ui.ui?.setWorkingMessage(undefined);
        }
        // Minimal ack — full record available via bd_get_bead / bd_get_state_chart.
        return {
          id,
          status: bead.status,
          lease,
          ...(restartRequested ? {
            restartRequested,
            restartKind: bead.restartKind,
            restartEvent: bead.restartEvent,
            restartFromState: bead.restartFromState,
            restartTargetState: bead.restartTargetState
          } : {})
        };
      }
    },
    {
      name: PluginToolName.BD_RELEASE,
      description: 'Release harness lease metadata and reopen an in-progress Bead if needed.',
      parameters: Type.Object({
        id: Type.String({ description: 'The ID of the Bead' })
      }),
      execute: async (params: unknown) => {
        const { id } = (params && typeof params === 'object' ? params : {}) as { id: string };
        let issue: BeadsIssueRecord | undefined;
        try {
          issue = await getIssue(client, eventStore, id, env, root);
        } catch {
          // Bead no longer exists in the task store (deleted/purged). Record a
          // tombstone so slot-health pruning can clean up the tracked entry and
          // future projections exclude this ID from live/ready accounting.
          Logger.info(Component.BEADS_CLI, 'Bead not found during release; recording tombstone and releasing slot', { beadId: id });
          await eventStore.record(DomainEventName.BEAD_RELEASED, { beadId: id, tombstoned: true });
          await eventStore.record(DomainEventName.BEAD_TOMBSTONED, { beadId: id });
          return { id, tombstoned: true };
        }
        if (issue.status === BeadsIssueStatus.IN_PROGRESS) {
          await runBd(client, eventStore, ['update', id, '--status', BeadsIssueStatus.OPEN], { env, root });
        }
        await eventStore.record(DomainEventName.BEAD_RELEASED, { beadId: id });
        // Minimal ack — full record available via bd_get_bead / bd_get_state_chart.
        return { id, status: BeadStatus.READY };
      }
    },
    {
      name: PluginToolName.BD_UPDATE_STATUS,
      // BEAD D boundary: Beads holds task text + dependencies + COARSE issue status only.
      // Runtime statechart state lives ONLY in the event store — never in Beads metadata.
      // Accepted inputs: BeadStatus values (ready/in_progress/completed/blocked/deferred/failed).
      // Coarse Beads mapping: COMPLETED→bd close; BLOCKED/DEFERRED→bd update --status <value>;
      // all others (READY/IN_PROGRESS/FAILED)→bd update --status open.
      // Free-form statechart state names (e.g. "Planning", "Implementation") are REJECTED.
      description: 'Transition a Bead to a coarse lifecycle status. Accepted values: ready, in_progress, completed, blocked, deferred, failed. BOUNDARY: only coarse BeadStatus values are accepted — never statechart state names (e.g. "Planning"). Runtime statechart state lives exclusively in the event store. Optional setMetadata/unsetMetadata pass opaque key=value flags to bd (bd performs its own bool/int inference). Writing reserved key "orr_else" via setMetadata or unsetMetadata throws fail-closed.',
      parameters: Type.Object({
        id: Type.String({ description: 'The ID of the Bead' }),
        status: Type.String({ description: 'Coarse BeadStatus: ready, in_progress, completed, blocked, deferred, or failed. Statechart state names are rejected.' }),
        notes: Type.Optional(Type.String({ description: 'Transition notes' })),
        setMetadata: Type.Optional(Type.Record(Type.String(), Type.String(), { description: 'Key-value pairs to set as Bead metadata via --set-metadata k=v. Reserved key "orr_else" is rejected fail-closed. bd performs its own bool/int inference on values.' })),
        unsetMetadata: Type.Optional(Type.Array(Type.String(), { description: 'Metadata keys to remove via --unset-metadata k. Reserved key "orr_else" is rejected fail-closed.' }))
      }),
      execute: async (params: unknown) => {
        const { id, status, notes, setMetadata, unsetMetadata } = (params && typeof params === 'object' ? params : {}) as { id: string; status: string; notes?: string; setMetadata?: Record<string, string>; unsetMetadata?: string[] };
        // BEAD D guard: reject free-form statechart state names at the tool boundary.
        // Only coarse BeadStatus values are forwarded to bd to preserve the invariant
        // that Beads never holds runtime statechart state.
        const knownBeadStatuses = new Set<string>(Object.values(BeadStatus));
        if (!knownBeadStatuses.has(status)) {
          throw new Error(
            `BD_UPDATE_STATUS boundary violation: "${status}" is not a valid coarse BeadStatus. ` +
            `Accepted values: ${[...knownBeadStatuses].join(', ')}. ` +
            `Runtime statechart state (e.g. "Planning") must NOT be written to Beads — it lives only in the event store.`
          );
        }
        const bead = await updateIssueStatus(client, eventStore, id, status as BeadStatus, notes, env, root, setMetadata, unsetMetadata);
        // Minimal ack — full record available via bd_get_bead / bd_get_state_chart.
        return { id, status: bead?.status ?? status };
      }
    },
    {
      name: PluginToolName.BD_HEARTBEAT,
      description: 'Post a process heartbeat to the harness signaling API.',
      parameters: Type.Object({
        workerId: Type.String({ description: 'The worker identifier' }),
        beadId: Type.String({ description: 'The assigned Bead ID' }),
        stateId: Type.String({ description: 'The current state ID' }),
        pid: Type.Optional(Type.Number({ description: 'The worker process ID' })),
        sessionStateId: Type.Optional(Type.String({ description: 'The current session state ID' }))
      }),
      execute: async (rawParams: unknown) => {
        const params = (rawParams && typeof rawParams === 'object' ? rawParams : {}) as HarnessHeartbeatParams;
        const event = {
          type: TeammateEventType.HEARTBEAT,
          timestamp: Date.now(),
          workerId: asWorkerId(params.workerId),
          beadId: params.beadId as BeadId,
          stateId: asStateId(params.stateId),
          ...(params.pid !== undefined ? { pid: params.pid } : {}),
          ...(params.sessionStateId ? { sessionStateId: params.sessionStateId } : {})
        } satisfies Omit<HeartbeatEvent, 'idempotencyKey'>;
        const signal: HeartbeatEvent = {
          ...event,
          idempotencyKey: createTeammateEventIdempotencyKey(event)
        };
        await postHarnessSignal(signal);
        // Minimal ack.
        return { workerId: params.workerId, beadId: params.beadId, accepted: true };
      }
    },
    {
      name: PluginToolName.BD_GET_HEARTBEATS,
      description: 'Get all active process heartbeats from the harness signaling API.',
      parameters: Type.Object({}),
      execute: async () => await getHarnessHeartbeats()
    }
  ] satisfies RuntimeTool[]
};
  return {
    ...plugin,
    /**
     * Expose the BeadsClient's invalidate() so the composition layer can thread
     * it into the BeadsPortAdapter without a core → plugin import.
     * Called by BeadsPortAdapter.invalidateCache(), which the Supervisor invokes
     * at the start of every tick to restore per-tick freshness (FIX-1).
     */
    invalidateCache: () => client.invalidate()
  };
}
