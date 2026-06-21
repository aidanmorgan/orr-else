/**
 * WorkerPromptIdentityBuilder — single source of truth for worker identity inputs.
 *
 * pi-experiment-amq0.10
 *
 * PURPOSE
 * -------
 * Worker identity / digest computation was split across three sites:
 *   1. Teammate spawn (teammates.ts) — used workerExtension paths as toolNames (wrong).
 *   2. Prompt assembly (WorkerContextResolver.ts) — used catalog Pi tool names (correct).
 *   3. RESOURCES_DISCOVER (extension.ts) — used global-only skill paths (missed state skills).
 *
 * This module collapses all three into ONE builder so every consumer — spawn
 * bootstrap digest, STATE_PROMPT_ASSEMBLED, admittedHarnessFingerprint contribution,
 * and replay checks — derives its StableBootstrapInputs from the same code path.
 *
 * SKILL DELIVERY POLICY
 * ---------------------
 * One admitted path: resolvePiSkillPathsForState (state-scoped only).
 * The legacy global-only resolvePiSkillPaths and global-append fallback are removed
 * (pi-experiment-l3sw). Worker prompt identity is exclusively state/action-scoped.
 */
import { getConfiguredPiToolNames, resolvePiSkillPathsForState, type ResolvedSkill, type FileSystemPort, nodeFileSystemPort } from './WorkerResourceResolver.js';
import type { HarnessConfig } from './ConfigLoader.js';
import type { ToolSurfaceCatalog } from './ToolSurfaceCatalog.js';
import type { StableBootstrapInputs } from './BootstrapDigest.js';

// ---------------------------------------------------------------------------
// Builder inputs
// ---------------------------------------------------------------------------

/**
 * Inputs required to build the canonical WorkerPromptIdentity.
 *
 * At spawn time (coordinator process) the toolSurfaceCatalog is not yet built
 * for the worker, so Pi tool names are read directly from config.  At prompt-
 * assembly time (worker BEFORE_AGENT_START) the catalog is available and its
 * getConfiguredPiToolNames() result is identical to the config-derived list.
 * Passing the catalog here is preferred (single source of truth); when omitted
 * the builder falls back to reading config.settings.pi.tools directly.
 */
export interface WorkerIdentityInputs {
  /** Absolute project root path. */
  projectRoot: string;
  /** Absolute path to the harness config file (used as configIdentity). */
  configPath: string;
  /** State ID for which the identity is being computed. */
  stateId: string;
  /** Loaded harness config. */
  config: HarnessConfig;
  /**
   * Optional tool surface catalog.  When present, Pi tool names are read from
   * catalog.getConfiguredPiToolNames() — the single source of truth.  When
   * absent the builder reads config.settings.pi.tools directly, which produces
   * an identical list (same function, called in buildToolSurfaceCatalog).
   */
  toolSurfaceCatalog?: ToolSurfaceCatalog;
  /**
   * Optional protocol label for the identity.  Callers (in the plugins/composition
   * layers) resolve the label from resolveToolPromptProfileId and pass it here.
   * When omitted the builder uses the default 'ORR_ELSE_PROTOCOL_v1'.
   *
   * NOTE: at spawn time the action is unknown so only the state+settings levels
   * are resolved; at prompt-assembly time the action-level profile may refine it.
   * Both callers pass the label they have computed — the builder does not perform
   * profile resolution itself (which would require importing src/plugins/).
   */
  protocolLabel?: string;
  /**
   * Optional filesystem port for testing.  Defaults to the real fs module.
   */
  fsPort?: FileSystemPort;
}

// ---------------------------------------------------------------------------
// Builder result
// ---------------------------------------------------------------------------

/**
 * Result of WorkerPromptIdentityBuilder.build().
 */
export interface WorkerIdentityResult {
  /** The canonical stable identity inputs — pass to digestIdentity() or digestStableBlock(). */
  identity: StableBootstrapInputs;
  /**
   * Resolved skills for this state (state-scoped only, de-duplicated by name).
   * Exposed so callers can extract skillPaths for CLI --skill flags without re-resolving.
   */
  resolvedSkills: ResolvedSkill[];
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * WorkerPromptIdentityBuilder — computes the canonical StableBootstrapInputs
 * for a worker spawn or prompt assembly.
 *
 * USAGE
 * -----
 * One static method `build()` — no instance state, pure function.
 *
 * All consumers (spawn bootstrap digest, STATE_PROMPT_ASSEMBLED, replay checks)
 * call this method and pass the result to digestIdentity() or digestStableBlock().
 * Removing or bypassing this builder in any consumer makes the "all consumers
 * move together" mutation test fail.
 */
export class WorkerPromptIdentityBuilder {
  /**
   * Build the canonical worker identity inputs.
   *
   * Algorithm
   * ---------
   * 1. Resolve Pi tool names: from catalog if available, else from config directly.
   *    Both paths produce an identical list (catalog stores exactly config.settings.pi.tools).
   * 2. Resolve skills: resolvePiSkillPathsForState(config, projectRoot, stateId) —
   *    state-scoped only (no global fallback or global-append).
   * 3. Compute protocolLabel: resolveToolPromptProfileId at state+action level.
   * 4. Assemble StableBootstrapInputs.
   *
   * @throws Error when skill resolution fails (e.g. a referenced state skill file is
   *   missing).  A missing referenced skill is a CONFIG ERROR — the caller (spawn or
   *   prompt-assembly) must treat the thrown error as a hard failure and abort.
   *   Do NOT catch this error silently; fail-closed is required.
   */
  static build(inputs: WorkerIdentityInputs): WorkerIdentityResult {
    const { projectRoot, configPath, stateId, config, toolSurfaceCatalog, fsPort } = inputs;

    // Step 1: resolve Pi tool names from catalog (preferred) or config (fallback).
    // Both produce the same list — catalog is just a pre-built view of config.
    const piToolNames: string[] = toolSurfaceCatalog
      ? Array.from(toolSurfaceCatalog.getConfiguredPiToolNames())
      : getConfiguredPiToolNames(config);

    // Step 2: resolve skills — state-scoped only.
    // FAIL-CLOSED: a missing referenced state skill is a config error; let the
    // error propagate so the caller (spawn or prompt-assembly) aborts hard.
    const resolvedSkills = resolvePiSkillPathsForState(config, projectRoot, stateId, fsPort ?? nodeFileSystemPort());
    const skillNames = resolvedSkills.map(s => s.name);

    // Step 3: use the caller-supplied protocol label, or the default.
    // Protocol label resolution (resolveToolPromptProfileId) is done by the caller
    // in the plugins/composition layer, not here, to keep core free of plugin imports.
    const protocolLabel = inputs.protocolLabel ?? 'ORR_ELSE_PROTOCOL_v1';

    // Step 4: assemble the canonical identity.
    const identity: StableBootstrapInputs = {
      projectRoot,
      configIdentity: configPath,
      stateId,
      toolNames: piToolNames,
      skillNames,
      ruleCategories: [],
      protocolLabel
    };

    return { identity, resolvedSkills };
  }
}
