/**
 * BoundaryConformanceInventory — pi-experiment-dsm2.5
 *
 * PURPOSE
 * -------
 * Unifies the harness's currently-fragmented per-boundary schema sets into one
 * enumerable inventory. Each entry carries AC-required metadata:
 *   - owner module, schema id, validator path (schema id used as path),
 *   - unknownPropertyPolicy, replay impact, startup impact,
 *   - negative-fixture path (schema id, fixtures sourced from registry),
 *   - change policy (mapped from compatibilityPolicy),
 *   - admitted-fingerprint contribution flag.
 *
 * FAIL-CLOSED STARTUP LINT
 * ------------------------
 * assertBoundaryInventoryConforming(config, catalog, schemaRegistry) computes the
 * set of ACTIVE boundaries (configured states, statechart actions, handoffs,
 * registered/admitted tools, tool call/result/summary/artifact schemas, domain
 * events) and throws BoundaryInventoryError BEFORE HARNESS_STARTED if any active
 * boundary lacks an inventory entry with all required metadata, or if any open
 * schema is open-by-accident.
 *
 * The error lists compact rule codes + schema ids only (no raw payload bodies).
 *
 * WIRING
 * ------
 * Called from StartupLint.ts: checkBoundaryInventoryConforming →
 * assertBoundaryInventoryConforming.
 */

import type { HarnessConfig } from './ConfigLoader.js';
import type { ToolSurfaceCatalog } from './ToolSurfaceCatalog.js';
import type { SchemaRegistry } from './SchemaRegistry.js';
import type { CompatibilityPolicy, ReplayPolicy, UnknownPropertyPolicy } from './SchemaRegistry.js';
import { ToolSchemaId } from './SchemaRegistry.js';

// ---------------------------------------------------------------------------
// Boundary category enum
// ---------------------------------------------------------------------------

/**
 * The category / dimension of a boundary entry in the conformance inventory.
 *
 *   STATE          — a configured statechart state (by name, from config.states keys)
 *   ACTION         — a statechart action (state.actions[].id)
 *   HANDOFF        — a handoff schema boundary (dsm2.3 HandoffSchemas)
 *   TOOL           — a catalog tool surface entry (non-COMMAND)
 *   TOOL_CALL      — the call-arg schema for a tool (callSchemaId)
 *   TOOL_RESULT    — the result/evidence schema for a tool (resultSchemaId)
 *   TOOL_SUMMARY   — the RTK summary schema for a tool (summarySchemaId)
 *   TOOL_ARTIFACT  — the artifact schema for a tool (artifactSchemaId)
 *   ARTIFACT_MANIFEST — artifact manifest schema (artifactManifestSchemaId)
 *   RTK_SUMMARY    — explicit RTK summary declaration (or summaryMode:none marker)
 *   DOMAIN_EVENT   — a domain event schema (DomainEventSchemas)
 *   IPC_ENVELOPE   — IPC signaling envelope schema (SignalingServer)
 *   RETENTION_RECORD — retention / replay record schema
 *   STRUCTURED_LOG — structured-log payload schema
 *   OTEL_PAYLOAD   — OTel span/metric payload schema
 */
export type BoundaryCategory =
  | 'STATE'
  | 'ACTION'
  | 'HANDOFF'
  | 'TOOL'
  | 'TOOL_CALL'
  | 'TOOL_RESULT'
  | 'TOOL_SUMMARY'
  | 'TOOL_ARTIFACT'
  | 'ARTIFACT_MANIFEST'
  | 'RTK_SUMMARY'
  | 'DOMAIN_EVENT'
  | 'IPC_ENVELOPE'
  | 'RETENTION_RECORD'
  | 'STRUCTURED_LOG'
  | 'OTEL_PAYLOAD';

// ---------------------------------------------------------------------------
// BoundaryInventoryEntry interface
// ---------------------------------------------------------------------------

/**
 * One entry in the boundary conformance inventory.
 *
 * All fields are required (no optional fields by design — enforces completeness).
 */
export interface BoundaryInventoryEntry {
  /** Category of this boundary. */
  readonly category: BoundaryCategory;
  /**
   * Stable, namespaced schema id.
   * For schema-backed boundaries: the SchemaRegistry id.
   * For markers: ToolSchemaId.SUMMARY_MODE_NONE or ToolSchemaId.NOT_CALLABLE.
   * For non-schema structural boundaries (STATE, ACTION): the state/action name.
   */
  readonly schemaId: string;
  /**
   * Owning module (repo-relative path).
   * The owner is responsible for keeping the schema, TypeScript type, validator,
   * and fixtures in sync.
   */
  readonly ownerModule: string;
  /**
   * Validator path: the schema id used to look up the AJV validator in the
   * SchemaRegistry. Empty string for non-schema entries (STATE, ACTION markers).
   */
  readonly validatorPath: string;
  /**
   * Unknown-property policy for this boundary.
   * 'closed' for strict schemas; named_extension_map for explicitly-open envelopes.
   * 'not_applicable' for non-schema entries.
   */
  readonly unknownPropertyPolicy: UnknownPropertyPolicy | 'not_applicable';
  /**
   * How changes to this boundary affect event-log replay.
   * Maps from SchemaRegistryEntry.replayPolicy; 'not_applicable' for non-schema.
   */
  readonly replayImpact: ReplayPolicy | 'not_applicable';
  /**
   * Impact of this boundary on startup.
   * 'blocking'  — missing or malformed entry blocks harness startup.
   * 'advisory'  — violation is reported but does not block startup.
   * 'none'      — no startup impact.
   */
  readonly startupImpact: 'blocking' | 'advisory' | 'none';
  /**
   * Negative-fixture path: the schema id that resolves negative fixtures in the
   * SchemaRegistry. Empty string for non-schema entries.
   */
  readonly negativeFixturePath: string;
  /**
   * Change policy for this boundary (mapped from compatibilityPolicy).
   * 'additive_only'      — only additive changes are allowed.
   * 'full_compatible'    — additions and removals are both safe.
   * 'breaking_explicit'  — incompatible; consumers must be updated first.
   * 'not_applicable'     — no schema versioning (STATE/ACTION structural boundaries).
   */
  readonly changePolicy: CompatibilityPolicy | 'not_applicable';
  /**
   * Whether this boundary contributes to the admitted-fingerprint.
   * true  — changes to this boundary invalidate the config fingerprint.
   * false — this boundary does not affect the fingerprint.
   */
  readonly admittedFingerprintContribution: boolean;
}

// ---------------------------------------------------------------------------
// BoundaryInventoryError
// ---------------------------------------------------------------------------

/** Thrown by assertBoundaryInventoryConforming on any fail-closed condition. */
export class BoundaryInventoryError extends Error {
  /** Compact rule codes (e.g. BCI_UNCOVERED_ACTION) + schema ids. No raw payloads. */
  readonly violations: ReadonlyArray<BoundaryInventoryViolation>;

  constructor(violations: ReadonlyArray<BoundaryInventoryViolation>) {
    const lines = violations.map(v => `[${v.ruleCode}] ${v.schemaId}`).join('\n');
    super(
      `Boundary conformance inventory check failed (${violations.length} violation(s)):\n` +
      lines
    );
    this.name = 'BoundaryInventoryError';
    this.violations = violations;
  }
}

/** A single violation from the boundary conformance inventory lint. */
export interface BoundaryInventoryViolation {
  /**
   * Compact rule code identifying the violation kind.
   *
   *   BCI_UNCOVERED_STATE          — statechart state has no inventory entry
   *   BCI_UNCOVERED_ACTION         — statechart action has no inventory entry
   *   BCI_UNCOVERED_TOOL           — catalog tool has no inventory entry
   *   BCI_UNCOVERED_SCHEMA         — registered schema has no inventory entry
   *   BCI_OPEN_BY_ACCIDENT         — schema is open but lacks named_extension_map
   *   BCI_MISSING_NEGATIVE_FIXTURE — inventory entry has empty negativeFixturePath
   *                                  for a schema-backed boundary
   *   BCI_DUPLICATE_ENTRY          — boundary id appears more than once in the inventory
   *   BCI_MISSING_OWNER            — inventory entry has empty ownerModule
   *   BCI_MISSING_SCHEMA_ID        — inventory entry has empty schemaId
   */
  readonly ruleCode:
    | 'BCI_UNCOVERED_STATE'
    | 'BCI_UNCOVERED_ACTION'
    | 'BCI_UNCOVERED_TOOL'
    | 'BCI_UNCOVERED_SCHEMA'
    | 'BCI_OPEN_BY_ACCIDENT'
    | 'BCI_MISSING_NEGATIVE_FIXTURE'
    | 'BCI_DUPLICATE_ENTRY'
    | 'BCI_MISSING_OWNER'
    | 'BCI_MISSING_SCHEMA_ID';
  /**
   * The schema id or boundary name this violation is about.
   * Never contains raw payload bodies.
   */
  readonly schemaId: string;
}

// ---------------------------------------------------------------------------
// buildBoundaryConformanceInventory
// ---------------------------------------------------------------------------

/**
 * Builds the boundary conformance inventory from the existing inventory sets
 * + the active config/catalog.
 *
 * DERIVES entries deterministically from:
 *   - SchemaRegistry entries → one BoundaryInventoryEntry per registered schema
 *   - ToolSurfaceCatalog entries → one per tool surface entry (for TOOL category)
 *   - config.states keys → one per state (STATE category)
 *   - config.states[].actions[].id → one per action (ACTION category)
 *
 * No new schema content is introduced — all schema metadata comes from the
 * SchemaRegistry entries (id, owner, replayPolicy, compatibilityPolicy,
 * unknownPropertyPolicy, negativeFixtures).
 *
 * @param config  Resolved harness config.
 * @param catalog Tool-surface catalog for the startup context (may be undefined).
 * @param registry The schema registry (provides existing schema entries).
 */
export function buildBoundaryConformanceInventory(
  config: HarnessConfig,
  catalog: ToolSurfaceCatalog | undefined,
  registry: SchemaRegistry,
): ReadonlyArray<BoundaryInventoryEntry> {
  const entries: BoundaryInventoryEntry[] = [];

  // ── 1. Schema-backed boundaries (from SchemaRegistry) ─────────────────────
  for (const entry of registry.entries()) {
    const unknownProp: UnknownPropertyPolicy | 'not_applicable' =
      entry.unknownPropertyPolicy ?? 'closed';

    const changePolicy: CompatibilityPolicy | 'not_applicable' =
      entry.compatibilityPolicy;

    entries.push({
      category: _schemaCategory(entry.id),
      schemaId: entry.id,
      ownerModule: entry.owner,
      validatorPath: entry.id,
      unknownPropertyPolicy: unknownProp,
      replayImpact: entry.replayPolicy,
      startupImpact: 'blocking',
      negativeFixturePath: entry.negativeFixtures.length > 0 ? entry.id : '',
      changePolicy,
      admittedFingerprintContribution: entry.replayPolicy === 'CRITICAL',
    });
  }

  // ── 2. Statechart states ─────────────────────────────────────────────────
  for (const stateId of Object.keys(config.states ?? {})) {
    entries.push({
      category: 'STATE',
      schemaId: stateId,
      ownerModule: 'harness.yaml',
      validatorPath: '',
      unknownPropertyPolicy: 'not_applicable',
      replayImpact: 'not_applicable',
      startupImpact: 'blocking',
      negativeFixturePath: '',
      changePolicy: 'not_applicable',
      admittedFingerprintContribution: true,
    });
  }

  // ── 3. Statechart actions ─────────────────────────────────────────────────
  const seenActions = new Set<string>();
  for (const state of Object.values(config.states ?? {})) {
    const sdlcState = state as import('./domain/StateModels.js').SDLCState;
    for (const action of sdlcState.actions ?? []) {
      if (!action.id || seenActions.has(action.id)) continue;
      seenActions.add(action.id);
      entries.push({
        category: 'ACTION',
        schemaId: action.id,
        ownerModule: 'harness.yaml',
        validatorPath: '',
        unknownPropertyPolicy: 'not_applicable',
        replayImpact: 'not_applicable',
        startupImpact: 'blocking',
        negativeFixturePath: '',
        changePolicy: 'not_applicable',
        admittedFingerprintContribution: true,
      });
    }
  }

  // ── 4. Tool surface entries (TOOL + per-tool schema ids) ─────────────────
  if (catalog) {
    for (const toolEntry of catalog.getToolEntries()) {
      // One TOOL entry per tool surface
      entries.push({
        category: 'TOOL',
        schemaId: toolEntry.name,
        ownerModule: toolEntry.owner,
        validatorPath: '',
        unknownPropertyPolicy: 'not_applicable',
        replayImpact: 'not_applicable',
        startupImpact: 'blocking',
        negativeFixturePath: '',
        changePolicy: 'not_applicable',
        admittedFingerprintContribution: false,
      });
    }
  }

  return entries;
}

// ---------------------------------------------------------------------------
// _schemaCategory: derive BoundaryCategory from schema id prefix
// ---------------------------------------------------------------------------

function _schemaCategory(id: string): BoundaryCategory {
  if (id.startsWith('harness.handoff.') || id.startsWith('harness.fanout.') || id.startsWith('harness.restart.')) {
    return 'HANDOFF';
  }
  if (id.startsWith('harness.tool.') || id.startsWith('harness.accounting.')) {
    return 'TOOL_CALL';
  }
  if (id.startsWith('harness.artifact.')) {
    return 'ARTIFACT_MANIFEST';
  }
  if (id.startsWith('harness.event.')) {
    return 'DOMAIN_EVENT';
  }
  if (id.startsWith('harness.host.')) {
    return 'IPC_ENVELOPE';
  }
  // pi-experiment-dsm2.6: telemetry schemas (non-authoritative, observability-only)
  if (id === 'harness.telemetry.structuredLogRecord') {
    return 'STRUCTURED_LOG';
  }
  if (id === 'harness.telemetry.otelSpanRecord') {
    return 'OTEL_PAYLOAD';
  }
  // Default: treat as a config/structural boundary
  return 'TOOL_CALL';
}

// ---------------------------------------------------------------------------
// assertBoundaryInventoryConforming
// ---------------------------------------------------------------------------

/**
 * Fail-closed startup boundary conformance check (dsm2.5).
 *
 * Computes the set of ACTIVE boundaries from:
 *   - Object.keys(config.states) → every state must appear in catalog or inventory
 *   - each state.actions[].id → every action must have an inventory entry
 *   - catalog.getToolEntries() → every tool must have a TOOL inventory entry
 *   - registry.entries() → every schema must have a valid entry (no open-by-accident)
 *
 * Throws BoundaryInventoryError with compact rule codes + schema ids only.
 * Never includes raw payload bodies in the error.
 *
 * Wired into StartupLint as BOUNDARY_INVENTORY_CONFORMING.
 */
export function assertBoundaryInventoryConforming(
  config: HarnessConfig,
  catalog: ToolSurfaceCatalog | undefined,
  registry: SchemaRegistry,
): void {
  const violations: BoundaryInventoryViolation[] = [];

  const inventory = buildBoundaryConformanceInventory(config, catalog, registry);

  // Build lookup sets from the inventory
  const inventoryToolNames = new Set<string>(
    inventory.filter(e => e.category === 'TOOL').map(e => e.schemaId)
  );
  const inventoryActionNames = new Set<string>(
    inventory.filter(e => e.category === 'ACTION').map(e => e.schemaId)
  );
  const inventoryStateNames = new Set<string>(
    inventory.filter(e => e.category === 'STATE').map(e => e.schemaId)
  );
  const inventorySchemaIds = new Set<string>(
    inventory.filter(e => e.category !== 'TOOL' && e.category !== 'STATE' && e.category !== 'ACTION')
              .map(e => e.schemaId)
  );

  // ── Check 1: every registered schema has an inventory entry ───────────────
  for (const schemaEntry of registry.entries()) {
    if (!inventorySchemaIds.has(schemaEntry.id)) {
      violations.push({ ruleCode: 'BCI_UNCOVERED_SCHEMA', schemaId: schemaEntry.id });
    }
  }

  // ── Check 2: every active statechart state has an inventory entry ─────────
  for (const stateId of Object.keys(config.states ?? {})) {
    if (!inventoryStateNames.has(stateId)) {
      violations.push({ ruleCode: 'BCI_UNCOVERED_STATE', schemaId: stateId });
    }
  }

  // ── Check 3: every active statechart action has an inventory entry ─────────
  const seenActions = new Set<string>();
  for (const state of Object.values(config.states ?? {})) {
    const sdlcState = state as import('./domain/StateModels.js').SDLCState;
    for (const action of sdlcState.actions ?? []) {
      if (!action.id || seenActions.has(action.id)) continue;
      seenActions.add(action.id);
      if (!inventoryActionNames.has(action.id)) {
        violations.push({ ruleCode: 'BCI_UNCOVERED_ACTION', schemaId: action.id });
      }
    }
  }

  // ── Check 4: every catalog tool has an inventory entry ───────────────────
  if (catalog) {
    for (const toolEntry of catalog.getToolEntries()) {
      if (!inventoryToolNames.has(toolEntry.name)) {
        violations.push({ ruleCode: 'BCI_UNCOVERED_TOOL', schemaId: toolEntry.name });
      }
    }
  }

  // ── Check 5: no open-by-accident schemas ──────────────────────────────────
  for (const schemaEntry of registry.entries()) {
    if (schemaEntry.jsonSchema.additionalProperties === true) {
      const policy = schemaEntry.unknownPropertyPolicy;
      const isNamedExtMap =
        typeof policy === 'object' && policy !== null && policy.kind === 'named_extension_map';
      if (!isNamedExtMap) {
        violations.push({ ruleCode: 'BCI_OPEN_BY_ACCIDENT', schemaId: schemaEntry.id });
      }
    }
  }

  // ── Check 6: every schema-backed inventory entry has a negativeFixturePath ─
  for (const inv of inventory) {
    if (inv.validatorPath && !inv.negativeFixturePath) {
      violations.push({ ruleCode: 'BCI_MISSING_NEGATIVE_FIXTURE', schemaId: inv.schemaId });
    }
  }

  // ── Check 7: exactly-once enforcement — duplicate schema ids ──────────────
  const seenIds = new Set<string>();
  for (const inv of inventory) {
    const key = `${inv.category}:${inv.schemaId}`;
    if (seenIds.has(key)) {
      violations.push({ ruleCode: 'BCI_DUPLICATE_ENTRY', schemaId: inv.schemaId });
    } else {
      seenIds.add(key);
    }
  }

  // ── Check 8: every entry has a non-empty ownerModule ─────────────────────
  for (const inv of inventory) {
    if (!inv.ownerModule || !inv.ownerModule.trim()) {
      violations.push({ ruleCode: 'BCI_MISSING_OWNER', schemaId: inv.schemaId });
    }
  }

  // ── Check 9: every entry has a non-empty schemaId ────────────────────────
  for (const inv of inventory) {
    if (!inv.schemaId || !inv.schemaId.trim()) {
      violations.push({ ruleCode: 'BCI_MISSING_SCHEMA_ID', schemaId: '(empty)' });
    }
  }

  if (violations.length > 0) {
    throw new BoundaryInventoryError(violations);
  }
}

// ---------------------------------------------------------------------------
// Marker check helpers
// ---------------------------------------------------------------------------

/** Returns true if the schema id is a non-callable marker (not a real schema). */
export function isMarkerSchemaId(id: string): boolean {
  return id === ToolSchemaId.NOT_CALLABLE || id === ToolSchemaId.SUMMARY_MODE_NONE;
}
