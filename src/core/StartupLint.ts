/**
 * StartupLint — pi-experiment-1elr.1
 *
 * Aggregates the already-admitted startup admission checks (catalog/schema-
 * registry/tool-schema/prompt-surface lints, required-tool verifier validation,
 * readiness-probe admission) into one deterministic report with a JSON report
 * path.
 *
 * DESIGN CONSTRAINTS (1elr.1):
 *   - AGGREGATES existing checks, does NOT add new lint rule content.
 *   - DETERMINISTIC: no Date.now() or Math.random() in the runner or report path.
 *   - Injectable check functions are NOT required for this bead but the structure
 *     is kept test-friendly via the CheckFunctions parameter.
 *   - On pass: returns { ok:true, blockers:[], reportPath } and the caller records
 *     HARNESS_STARTUP_LINT_SUCCEEDED before proceeding.
 *   - On fail: returns { ok:false, blockers:[...], reportPath } and the caller
 *     records HARNESS_STARTUP_LINT_FAILED (best-effort) and throws.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HarnessConfig } from './ConfigLoader.js';
import type { ProjectToolConfig } from './domain/StateModels.js';
import type { ToolSurfaceCatalog } from './ToolSurfaceCatalog.js';
import type { SchemaRegistry } from './SchemaRegistry.js';
import type { Registry, VerifyCallback } from '../contract.js';
import type { EventStore } from './EventStore.js';
import { DomainEventName } from '../constants/domain.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A single startup lint failure. */
export interface StartupLintBlocker {
  /** Short rule code identifying which check failed. */
  ruleCode: string;
  /** Human-readable subject (tool name, schema id, etc). */
  subject: string;
  /** Deterministic failure message. */
  message: string;
  /** Module / function that raised the failure. */
  source: string;
}

/** Result of a runStartupLint invocation. */
export interface StartupLintReport {
  ok: boolean;
  blockers: StartupLintBlocker[];
  /** Absolute path to the JSON report written on disk. */
  reportPath: string;
}

// ---------------------------------------------------------------------------
// Injectable check functions (kept as parameters for test-friendliness)
// ---------------------------------------------------------------------------

/** Minimal signature for all void-throwing check functions. */
type VoidCheck = () => void;
/** Minimal signature for an async void-throwing check function. */
type AsyncVoidCheck = () => Promise<void>;

/** Overrideable check function bundle (injectable in tests via args). */
export interface StartupLintCheckFunctions {
  checkCatalogValid: VoidCheck;
  checkSchemaRegistryValid: VoidCheck;
  checkToolSchemaContractsValid: VoidCheck;
  checkPromptSurfaceValid: VoidCheck;
  checkRequiredToolVerifiers: VoidCheck;
  checkStartupProbeAdmission: AsyncVoidCheck;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export interface StartupLintArgs {
  /** Resolved harness config. */
  startupConfig: HarnessConfig;
  /** Built tool-surface catalog for the startup context. */
  catalog: ToolSurfaceCatalog | undefined;
  /** The schema registry. */
  schemaRegistry: SchemaRegistry;
  /** Known-schema ID inventory (required + tool + handoff + host boundary IDs). */
  knownSchemaInventory: Set<string>;
  /** Verifier registry for required-tool verifier validation. */
  verifierRegistry: Pick<Registry<VerifyCallback>, 'has'>;
  /** Absolute path to the harness config file. */
  configPath: string;
  /** Project root (for report path placement). */
  projectRoot: string;
  /** EventStore for recording HARNESS_STARTUP_LINT_SUCCEEDED/FAILED. */
  eventStore: EventStore;
  /**
   * Override the individual check functions for testing.
   * When omitted, the default implementations are used (real checks).
   */
  checks?: Partial<StartupLintCheckFunctions>;
}

// ---------------------------------------------------------------------------
// Report path
// ---------------------------------------------------------------------------

/**
 * Deterministic report path under <projectRoot>/.pi/startup-lint-report.json.
 * No Date.now() or random suffix — one canonical location per project root.
 */
export function startupLintReportPath(projectRoot: string): string {
  return path.join(projectRoot, '.pi', 'startup-lint-report.json');
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/**
 * Run the aggregated startup admission checks and build a deterministic report.
 *
 * On all checks passing (ok:true):
 *   - Writes the JSON report to reportPath.
 *   - Records HARNESS_STARTUP_LINT_SUCCEEDED (best-effort).
 *   - Returns { ok:true, blockers:[], reportPath }.
 *
 * On any check failing (ok:false):
 *   - Collects all blocker entries (try/catch per check — collect-all, not fail-fast).
 *   - Writes the JSON report to reportPath.
 *   - Records HARNESS_STARTUP_LINT_FAILED (best-effort).
 *   - Returns { ok:false, blockers:[...], reportPath }.
 *
 * The caller is responsible for throwing when ok===false and for deciding
 * whether to record HARNESS_STARTUP_LINT_FAILED before throwing.
 */
export async function runStartupLint(args: StartupLintArgs): Promise<StartupLintReport> {
  const {
    startupConfig,
    catalog,
    schemaRegistry,
    knownSchemaInventory,
    verifierRegistry,
    configPath,
    projectRoot,
    eventStore,
    checks,
  } = args;

  const reportPath = startupLintReportPath(projectRoot);
  const blockers: StartupLintBlocker[] = [];

  // ── Resolve check functions ────────────────────────────────────────────────
  // Use provided overrides for each check, or fall back to the real imports.
  // We import lazily here so tests that provide their own checks don't need
  // the real module side effects.

  const {
    assertCatalogValid,
    assertToolSchemaContractsValid,
    assertPromptSurfaceValid,
  } = await import('./ToolSurfaceCatalog.js');
  const { assertSchemaRegistryValid } = await import('./SchemaRegistry.js');
  const { validateRequiredToolVerifiers } = await import('./CoordinatorVerifierGate.js');
  const { runStartupProbeAdmission } = await import('../plugins/projectTools/readinessProbe.js');

  const resolvedChecks: StartupLintCheckFunctions = {
    checkCatalogValid: checks?.checkCatalogValid ?? (() => {
      if (catalog) assertCatalogValid(catalog);
    }),
    checkSchemaRegistryValid: checks?.checkSchemaRegistryValid ?? (() => {
      assertSchemaRegistryValid(schemaRegistry, knownSchemaInventory);
    }),
    checkToolSchemaContractsValid: checks?.checkToolSchemaContractsValid ?? (() => {
      if (catalog) assertToolSchemaContractsValid(catalog, schemaRegistry);
    }),
    checkPromptSurfaceValid: checks?.checkPromptSurfaceValid ?? (() => {
      if (catalog) assertPromptSurfaceValid(catalog);
    }),
    checkRequiredToolVerifiers: checks?.checkRequiredToolVerifiers ?? (() => {
      validateRequiredToolVerifiers(startupConfig, verifierRegistry, catalog);
    }),
    checkStartupProbeAdmission: checks?.checkStartupProbeAdmission ?? (async () => {
      await runStartupProbeAdmission(
        (startupConfig.tools ?? []) as ProjectToolConfig[],
        configPath,
        eventStore
      );
    }),
  };

  // ── Run checks — collect all blockers ──────────────────────────────────────

  const syncChecks: Array<{ ruleCode: string; source: string; fn: VoidCheck }> = [
    { ruleCode: 'CATALOG_VALID', source: 'assertCatalogValid', fn: resolvedChecks.checkCatalogValid },
    { ruleCode: 'SCHEMA_REGISTRY_VALID', source: 'assertSchemaRegistryValid', fn: resolvedChecks.checkSchemaRegistryValid },
    { ruleCode: 'TOOL_SCHEMA_CONTRACTS_VALID', source: 'assertToolSchemaContractsValid', fn: resolvedChecks.checkToolSchemaContractsValid },
    { ruleCode: 'PROMPT_SURFACE_VALID', source: 'assertPromptSurfaceValid', fn: resolvedChecks.checkPromptSurfaceValid },
    { ruleCode: 'REQUIRED_TOOL_VERIFIERS', source: 'validateRequiredToolVerifiers', fn: resolvedChecks.checkRequiredToolVerifiers },
  ];

  for (const { ruleCode, source, fn } of syncChecks) {
    try {
      fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      blockers.push({ ruleCode, subject: ruleCode, message, source });
    }
  }

  try {
    await resolvedChecks.checkStartupProbeAdmission();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    blockers.push({ ruleCode: 'STARTUP_PROBE_ADMISSION', subject: 'STARTUP_PROBE_ADMISSION', message, source: 'runStartupProbeAdmission' });
  }

  // ── Build and write report ────────────────────────────────────────────────

  const ok = blockers.length === 0;
  const report: StartupLintReport = { ok, blockers, reportPath };

  try {
    const dir = path.dirname(reportPath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify({ ok, blockers, reportPath }, null, 2), 'utf8');
  } catch {
    // Writing the report is best-effort; never block startup on a write failure.
  }

  // ── Record domain events ─────────────────────────────────────────────────

  if (ok) {
    await eventStore.record(DomainEventName.HARNESS_STARTUP_LINT_SUCCEEDED, {
      reportPath,
      checkCount: syncChecks.length + 1, // +1 for probe admission
    }).catch(() => {});
  } else {
    await eventStore.record(DomainEventName.HARNESS_STARTUP_LINT_FAILED, {
      reportPath,
      firstBlocker: blockers[0]?.message,
      blockerCount: blockers.length,
    }).catch(() => {});
  }

  return report;
}
