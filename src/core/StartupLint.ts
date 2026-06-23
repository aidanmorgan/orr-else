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
import type { HostSdkFingerprint } from './PackageConformance.js';
import type { ExtensionImporter } from './CoordinatorExtensionLoader.js';
import type { SubstrateProbe } from './V2SubstratePreflight.js';
import type { FileSystemPort } from './WorkerResourceResolver.js';
import type { BackendManifest, TcpProbe } from './BackendReadiness.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A single startup lint failure or warning. */
export interface StartupLintBlocker {
  /** Short rule code identifying which check failed. */
  ruleCode: string;
  /** Human-readable subject (tool name, schema id, etc). */
  subject: string;
  /** Deterministic failure message. */
  message: string;
  /** Module / function that raised the failure. */
  source: string;
  /** Absolute path to the harness config file (when available). */
  configPath?: string;
  /** Absolute path to the source file that raised the failure (when available). */
  sourcePath?: string;
  /** Human-readable remediation hint (when available). */
  remediation?: string;
}

/** Result of a runStartupLint invocation. */
export interface StartupLintReport {
  ok: boolean;
  blockers: StartupLintBlocker[];
  /** Non-fatal warnings (optional assets, informational notices). */
  warnings: StartupLintBlocker[];
  /** Absolute path to the harness config file. */
  configPath: string;
  /** Absolute path to the project root. */
  projectRoot: string;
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
  /**
   * zog2.10: verify that every gate-satisfying native extension tool appearing in
   * requiredTools has a resolvable Pi-tool-call schema id (so dsm2.8 mutation
   * revalidation can run at TOOL_CALL time).
   */
  checkGateSatisfyingNativeToolContracts: VoidCheck;
  /**
   * dsm2.5: verify that every active boundary (state, action, handoff, tool,
   * schema) has a conformance inventory entry with full metadata, and that no
   * open schema is open-by-accident.
   */
  checkBoundaryInventoryConforming: VoidCheck;
  /**
   * 1elr.11: verify project trust conformance — settings.json present/parseable,
   * package-lock.json present/parseable, package version drift, host SDK peer drift.
   * Fails closed unless violations are admitted by trust-approval-policy.json.
   */
  checkProjectTrustConforming: VoidCheck;
  /**
   * 1elr.12: verify execution boundary conformance — every Pi execution surface
   * (pi_process, builtin_tool, extension_tool, user_bash, mcp_server,
   * command_project_tool, subagent) declares a non-unsupported boundary, and every
   * risk class maps deterministically to allow/deny/pre_approved.
   * Fails closed when .pi/execution-policy.json is absent or invalid.
   * In non-interactive sessions, pre_approved risk classes without an approval entry
   * are hard blockers.
   */
  checkExecutionBoundaryConforming: VoidCheck;
  /**
   * 1elr.4: verify project asset and runtime readiness — every configured asset
   * (worker extension paths, skill SKILL.md files, v2 promptFile paths, checklist files,
   * tsProjectTool script paths, command cwd templates, settings.roots named roots,
   * artifact base dir, extension tool inventory, MCP config, v2 substrate) is present
   * and importable before any worker spawn or token spend.
   * Optional tools (optional:true) downgrade to warnings; required assets block.
   */
  checkProjectAssetReadiness: () => Promise<void>;
  /**
   * pi-experiment-6q0y.34: probe registered backend manifests at startup admission.
   * Throws listing each down required service (with taxonomy rowId backend_readiness.startup
   * and remediation) when any required backend is unreachable. Optional-down does not throw.
   */
  checkBackendReadinessAdmission: () => Promise<void>;
  /**
   * zog2.14: verify the MCP exposure policy for all type:mcp tools.
   * Fail-closed: every type:mcp tool must declare a known exposureMode; direct_allowlist
   * must declare bounded operations, fingerprint, token budget, and backend readiness ref;
   * proxy must declare explicit result+token limits; raw backend op names must not appear
   * in requiredTools; hidden/denylist tools have empty prompt surface.
   */
  checkMcpExposurePolicy: VoidCheck;
  /**
   * 1elr.3: verify the full required-tool callability + evidence-contract invariants
   * over the fully-registered ToolSurfaceCatalog. Fails closed when any requiredTools
   * name is non-callable, non-admissible, missing a verifier callback, violates the
   * evidence-handle contract, has duplicate/shadow names, or uses unknown condition tokens.
   */
  checkRequiredToolContract: VoidCheck;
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
  /** Host SDK fingerprint for trust conformance check (1elr.11). */
  hostSdkFingerprint?: HostSdkFingerprint | undefined;
  /**
   * Whether this session is running in interactive operator mode (1elr.12).
   * When false (the default), pre_approved risk classes without an exact-key approval
   * are hard blockers in assertExecutionBoundaryConforming.
   */
  interactiveOperatorMode?: boolean;
  /**
   * Override the individual check functions for testing.
   * When omitted, the default implementations are used (real checks).
   */
  checks?: Partial<StartupLintCheckFunctions>;
  /**
   * pi-experiment-1elr.6: admitted harness fingerprint computed before or during lint.
   * When provided, it is included on the HARNESS_STARTUP_LINT_SUCCEEDED event payload
   * so downstream consumers (HARNESS_STARTED, STATE_RUN_INITIALIZED, tool evidence
   * handles) can reference the same single admitted value.
   */
  admittedHarnessFingerprint?: string | undefined;
  /**
   * pi-experiment-1elr.4: the Pi ExtensionAPI (for getAllTools — extension tool
   * inventory validation in the PROJECT_ASSET_READINESS check).
   * When omitted the check skips extension tool inventory validation.
   */
  pi?: unknown;
  /**
   * pi-experiment-1elr.4: the coordinator's own extension path (primary extension).
   * Required for worker extension path resolution in PROJECT_ASSET_READINESS check.
   * When omitted the check skips worker extension validation.
   */
  coordinatorExtensionPath?: string | undefined;
  /**
   * pi-experiment-1elr.4: injectable extension importer for PROJECT_ASSET_READINESS
   * check. When omitted the real dynamic import() is used.
   */
  extensionImporter?: ExtensionImporter | undefined;
  /**
   * pi-experiment-1elr.4: injectable filesystem port for PROJECT_ASSET_READINESS
   * check. When omitted the real fs.existsSync is used.
   */
  fsPort?: FileSystemPort | undefined;
  /**
   * pi-experiment-1elr.4: injectable substrate probes for PROJECT_ASSET_READINESS
   * v2 substrate sub-checks. When omitted real execa calls are used.
   */
  substrateProbes?: { tmux?: SubstrateProbe; git?: SubstrateProbe } | undefined;
  /**
   * pi-experiment-6q0y.34: registered backend manifests to probe at startup admission.
   * Supplied by extension.ts from services.registrySet.conformanceFixtures.backendManifests().
   * Defaults to empty — no admission probing when no manifests are registered.
   */
  backendManifests?: readonly BackendManifest[];
  /**
   * pi-experiment-6q0y.34: injectable TCP probe for BACKEND_READINESS_ADMISSION check.
   * When omitted the real TCP probe is used. Tests inject a fake probe.
   */
  backendAdmissionProbe?: TcpProbe | undefined;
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
// Test seam for backend admission probe
// ---------------------------------------------------------------------------

/** Module-level probe override — set by setBackendAdmissionProbeForTest in hermetic tests. */
let _backendAdmissionProbeForTest: TcpProbe | undefined;

/**
 * Override the TCP probe used by checkBackendReadinessAdmission for hermetic tests.
 * Pass undefined (or call resetBackendAdmissionProbe) to restore the real probe.
 * pi-experiment-6q0y.34
 */
export function setBackendAdmissionProbeForTest(probe: TcpProbe | undefined): void {
  _backendAdmissionProbeForTest = probe;
}

/** Reset the backend admission probe override (call in afterEach). */
export function resetBackendAdmissionProbe(): void {
  _backendAdmissionProbeForTest = undefined;
}

// ---------------------------------------------------------------------------
// Backend readiness admission check
// ---------------------------------------------------------------------------

/**
 * Check all registered backend manifests at startup admission.
 *
 * For each manifest, calls checkBackendReadinessClassified with
 * LifecyclePhase.STARTUP so the taxonomy rowId is 'backend_readiness.startup'.
 * Throws listing each down required service (name, rowId, failureMode, remediation).
 * Optional-down entries are noted in the message body only and do not cause a throw.
 *
 * pi-experiment-6q0y.34
 */
export async function checkBackendReadinessAdmission(
  manifests: readonly BackendManifest[],
  options: { probeTimeoutMs?: number; probe?: TcpProbe } = {}
): Promise<void> {
  if (manifests.length === 0) return;

  const { checkBackendReadinessClassified } = await import('./BackendReadiness.js');
  const { LifecyclePhase, RetryBudget } = await import('./FailureTaxonomy.js');

  const downRequired: string[] = [];
  const downOptional: string[] = [];

  // Resolve the effective probe: explicit arg > test-seam override > real TCP probe (undefined = default).
  const effectiveProbe = options.probe ?? _backendAdmissionProbeForTest;

  for (const manifest of manifests) {
    const results = await checkBackendReadinessClassified(manifest, {
      probeTimeoutMs: options.probeTimeoutMs ?? 5000,
      cacheTtlMs: 0,
      lifecyclePhase: LifecyclePhase.STARTUP,
      retryBudget: RetryBudget.AVAILABLE,
      probe: effectiveProbe,
    });

    for (const r of results) {
      if (r.ok) continue;
      if (r.required) {
        downRequired.push(
          `  - ${r.name}: failureMode=${r.failureMode}, rowId=${r.taxonomyRowId}, remediation: ${r.remediation}`
        );
      } else {
        downOptional.push(`  - ${r.name} (optional): ${r.remediation}`);
      }
    }
  }

  if (downRequired.length === 0) return;

  const lines = [
    `${downRequired.length} required backend(s) are not reachable at startup:`,
    ...downRequired,
  ];
  if (downOptional.length > 0) {
    lines.push(`Optional backends also down (not blocking):`);
    lines.push(...downOptional);
  }
  throw new Error(lines.join('\n'));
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
    hostSdkFingerprint,
    interactiveOperatorMode,
    checks,
    admittedHarnessFingerprint,
    pi,
    coordinatorExtensionPath,
    extensionImporter,
    fsPort,
    substrateProbes,
    backendManifests,
    backendAdmissionProbe,
  } = args;

  const reportPath = startupLintReportPath(projectRoot);
  const blockers: StartupLintBlocker[] = [];
  const warnings: StartupLintBlocker[] = [];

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

  const { resolvePiToolCallSchemaId } = await import('./PiToolCallSchemas.js');
  const { assertBoundaryInventoryConforming } = await import('./BoundaryConformanceInventory.js');
  const { assertProjectTrustConforming } = await import('./ProjectTrustInventory.js');
  const { assertExecutionBoundaryConforming } = await import('./PiExecutionBoundaryInventory.js');
  const { assertProjectAssetReadinessConforming } = await import('./ProjectAssetReadinessInventory.js');
  const { assertMcpExposureValid: assertMcpExposureValidFn } = await import('./McpExposurePolicy.js');
  const { validateRequiredToolContract } = await import('./RequiredToolContractLint.js');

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
    checkGateSatisfyingNativeToolContracts: checks?.checkGateSatisfyingNativeToolContracts ?? (() => {
      if (!catalog) return;
      // zog2.10: verify every gate-satisfying native extension tool in requiredTools
      // has a resolvable Pi-tool-call schema id (so dsm2.8 mutation revalidation works).
      const gateSatisfyingNames = catalog.getGateSatisfyingNativeExtensionToolNames();
      if (gateSatisfyingNames.size === 0) return;

      // Collect all required tool names across all states and actions.
      const requiredToolNames = new Set<string>();
      for (const state of Object.values(startupConfig.states ?? {})) {
        for (const rt of (state as import('./domain/StateModels.js').SDLCState).requiredTools ?? []) {
          requiredToolNames.add(typeof rt === 'string' ? rt : rt.name);
        }
        for (const action of (state as import('./domain/StateModels.js').SDLCState).actions ?? []) {
          for (const rt of action.requiredTools ?? []) {
            requiredToolNames.add(typeof rt === 'string' ? rt : rt.name);
          }
        }
      }

      for (const toolName of gateSatisfyingNames) {
        if (!requiredToolNames.has(toolName)) continue;
        // The tool is in requiredTools — verify it has a resolvable schema id.
        // resolvePiToolCallSchemaId always returns a value (falls back to NATIVE),
        // so this check is structural: if the catalog entry is missing it would
        // have failed the catalog check already. Confirm the schema is registered.
        const schemaId = resolvePiToolCallSchemaId(toolName);
        try {
          schemaRegistry.getValidator(schemaId);
        } catch {
          throw new Error(
            `[zog2.10] Gate-satisfying native extension tool "${toolName}" is listed in requiredTools ` +
            `but its Pi-tool-call schema id "${schemaId}" is not registered in the schema registry. ` +
            `dsm2.8 mutation revalidation requires a registered schema for every gate-satisfying native tool. ` +
            `Either register the schema or declare "${toolName}" as observeOnly:true (then remove from requiredTools).`
          );
        }
      }
    }),
    checkBoundaryInventoryConforming: checks?.checkBoundaryInventoryConforming ?? (() => {
      assertBoundaryInventoryConforming(startupConfig, catalog, schemaRegistry);
    }),
    checkProjectTrustConforming: checks?.checkProjectTrustConforming ?? (() => {
      assertProjectTrustConforming(projectRoot, hostSdkFingerprint);
    }),
    checkExecutionBoundaryConforming: checks?.checkExecutionBoundaryConforming ?? (() => {
      assertExecutionBoundaryConforming(projectRoot, {
        interactiveOperatorMode: interactiveOperatorMode ?? false,
      });
    }),
    checkProjectAssetReadiness: checks?.checkProjectAssetReadiness ?? (async () => {
      // Skip the check when coordinatorExtensionPath is absent (e.g. tests
      // that do not inject it). In production extension.ts always provides it.
      if (!coordinatorExtensionPath) return;
      const readinessBlockers = await assertProjectAssetReadinessConforming({
        config: startupConfig,
        projectRoot,
        configPath,
        primaryExtensionPath: coordinatorExtensionPath,
        pi: pi ?? undefined,
        extensionImporter,
        fsPort,
        substrateProbes,
      });
      // Surface warnings (optional assets) into the warnings list.
      for (const b of readinessBlockers.filter(rb => rb.warning)) {
        warnings.push({
          ruleCode: b.ruleCode,
          subject: b.subject,
          message: b.message,
          source: 'assertProjectAssetReadinessConforming',
          configPath,
          // b.subject is the asset path (file/dir) that triggered the warning.
          sourcePath: b.subject,
          remediation: 'Ensure the configured asset path exists before starting the harness',
        });
      }
      // Treat hard blockers (warning===false or absent) as a throw so they flow into the blockers.
      const hardBlockers = readinessBlockers.filter(b => !b.warning);
      if (hardBlockers.length > 0) {
        const details = hardBlockers.map(b => `[${b.ruleCode}] ${b.subject}: ${b.message}`).join('\n');
        throw new Error(
          `Project asset / runtime readiness check failed with ${hardBlockers.length} blocker(s):\n${details}`
        );
      }
    }),
    checkBackendReadinessAdmission: checks?.checkBackendReadinessAdmission ?? (async () => {
      await checkBackendReadinessAdmission(backendManifests ?? [], {
        probe: backendAdmissionProbe,
      });
    }),
    checkMcpExposurePolicy: checks?.checkMcpExposurePolicy ?? (() => {
      if (!catalog) return;
      assertMcpExposureValidFn(catalog, startupConfig, schemaRegistry, {
        backendManifest: backendManifests ?? [],
      });
    }),
    checkRequiredToolContract: checks?.checkRequiredToolContract ?? (() => {
      if (!catalog) return;
      validateRequiredToolContract(startupConfig, catalog, verifierRegistry);
    }),
  };

  // ── Run checks — collect all blockers ──────────────────────────────────────

  const syncChecks: Array<{ ruleCode: string; source: string; fn: VoidCheck }> = [
    { ruleCode: 'CATALOG_VALID', source: 'assertCatalogValid', fn: resolvedChecks.checkCatalogValid },
    { ruleCode: 'SCHEMA_REGISTRY_VALID', source: 'assertSchemaRegistryValid', fn: resolvedChecks.checkSchemaRegistryValid },
    { ruleCode: 'TOOL_SCHEMA_CONTRACTS_VALID', source: 'assertToolSchemaContractsValid', fn: resolvedChecks.checkToolSchemaContractsValid },
    { ruleCode: 'PROMPT_SURFACE_VALID', source: 'assertPromptSurfaceValid', fn: resolvedChecks.checkPromptSurfaceValid },
    { ruleCode: 'REQUIRED_TOOL_VERIFIERS', source: 'validateRequiredToolVerifiers', fn: resolvedChecks.checkRequiredToolVerifiers },
    { ruleCode: 'GATE_SATISFYING_NATIVE_TOOL_CONTRACTS', source: 'checkGateSatisfyingNativeToolContracts', fn: resolvedChecks.checkGateSatisfyingNativeToolContracts },
    { ruleCode: 'BOUNDARY_INVENTORY_CONFORMING', source: 'assertBoundaryInventoryConforming', fn: resolvedChecks.checkBoundaryInventoryConforming },
    { ruleCode: 'PROJECT_TRUST_CONFORMING', source: 'assertProjectTrustConforming', fn: resolvedChecks.checkProjectTrustConforming },
    { ruleCode: 'EXECUTION_BOUNDARY_CONFORMING', source: 'assertExecutionBoundaryConforming', fn: resolvedChecks.checkExecutionBoundaryConforming },
    // zog2.14: MCP exposure policy lint (fail-closed)
    { ruleCode: 'MCP_EXPOSURE_POLICY', source: 'assertMcpExposureValid', fn: resolvedChecks.checkMcpExposurePolicy },
    // 1elr.3: required-tool callability + evidence-contract lint (fail-closed)
    { ruleCode: 'REQUIRED_TOOL_CONTRACT', source: 'validateRequiredToolContract', fn: resolvedChecks.checkRequiredToolContract },
  ];

  for (const { ruleCode, source, fn } of syncChecks) {
    try {
      fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      blockers.push({ ruleCode, subject: ruleCode, message, source, configPath });
    }
  }

  try {
    await resolvedChecks.checkStartupProbeAdmission();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    blockers.push({ ruleCode: 'STARTUP_PROBE_ADMISSION', subject: 'STARTUP_PROBE_ADMISSION', message, source: 'runStartupProbeAdmission', configPath });
  }

  try {
    await resolvedChecks.checkProjectAssetReadiness();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    blockers.push({ ruleCode: 'PROJECT_ASSET_READINESS', subject: 'PROJECT_ASSET_READINESS', message, source: 'assertProjectAssetReadinessConforming', configPath });
  }

  try {
    await resolvedChecks.checkBackendReadinessAdmission();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    blockers.push({ ruleCode: 'BACKEND_READINESS_ADMISSION', subject: 'BACKEND_READINESS_ADMISSION', message, source: 'checkBackendReadinessAdmission', configPath });
  }

  // ── Build and write report ────────────────────────────────────────────────

  const ok = blockers.length === 0;
  const report: StartupLintReport = { ok, blockers, warnings, configPath, projectRoot, reportPath };

  try {
    const dir = path.dirname(reportPath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify({ ok, blockers, warnings, configPath, projectRoot, reportPath }, null, 2), 'utf8');
  } catch {
    // Writing the report is best-effort; never block startup on a write failure.
  }

  // ── Record domain events ─────────────────────────────────────────────────

  if (ok) {
    await eventStore.record(DomainEventName.HARNESS_STARTUP_LINT_SUCCEEDED, {
      reportPath,
      checkCount: syncChecks.length + 3, // +1 for probe admission, +1 for project asset readiness, +1 for backend readiness admission (1elr.3: REQUIRED_TOOL_CONTRACT in syncChecks)
      // pi-experiment-1elr.6: carry the admission fingerprint on the lint-succeeded
      // event so consumers can reference the same value as HARNESS_STARTED and
      // STATE_RUN_INITIALIZED carry.
      ...(admittedHarnessFingerprint !== undefined ? { admittedHarnessFingerprint } : {}),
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
