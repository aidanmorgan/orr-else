/**
 * ProjectAssetReadinessInventory — pi-experiment-1elr.4
 *
 * PURPOSE
 * -------
 * Consolidates asset and runtime readiness checks into one bounded, side-effect-free
 * admission pass that runs before any worker spawn or token spend. Every failure
 * that was previously discovered lazily (worker bootstrap, SESSION_START, v2 preflight,
 * project-tool invocation) is instead caught fail-closed at the one admission gate.
 *
 * CHECKS (collect-all — no fail-fast within the pass):
 *   (a) Worker extension paths exist (resolveWorkerExtensionPaths).
 *   (b) Each configured worker extension imports without error (injected importer).
 *   (c) Each state's skill SKILL.md files exist (resolvePiSkillPathsForState).
 *   (d) v2 promptFile paths exist (config.version === 2 LLM actions).
 *   (e) Checklist file paths exist (string checklist references).
 *   (f) tsProjectTool script paths exist (defaultArgs[1] of expanded command tools).
 *   (g) Command tool cwd templates resolve to existing directories.
 *   (h) settings.roots named root directories exist.
 *   (i) Artifact template root directory (settings.artifacts.baseDir) exists when declared.
 *   (j) Extension-type project tools appear in the Pi host getAllTools inventory.
 *   (k) MCP config.json present + parseable when any MCP tool is configured.
 *   (l) v2 substrate checks: tmux usable + git worktree usable (version===2 only).
 *
 * OPTIONAL TOOLS
 * Tools with optional:true downgrade the corresponding failure to a warning (non-blocker).
 *
 * INJECTABLE SEAMS
 * All external interactions (fs.access, importer, substrate probes) are injectable
 * so this module is hermetically testable.
 *
 * WIRING
 * ------
 * Called from StartupLint.ts: checkProjectAssetReadiness → assertProjectAssetReadinessConforming.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import type { HarnessConfig } from './ConfigLoader.js';
import type { ExtensionImporter } from './CoordinatorExtensionLoader.js';
import type { SubstrateProbe } from './V2SubstratePreflight.js';
import { getSubstrateProbes } from './V2SubstratePreflight.js';
import type { FileSystemPort } from './WorkerResourceResolver.js';
import { resolveWorkerExtensionPaths, resolvePiSkillPathsForState } from './WorkerResourceResolver.js';
import { validateNativePiExtensionProjectToolInventory } from './PiHostInventory.js';
import { ProjectToolType } from '../constants/domain.js';
import type { ProjectCommandToolConfig, ProjectMcpToolConfig } from './domain/StateModels.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A single readiness failure or warning. */
export interface ProjectAssetReadinessBlocker {
  /** Short rule code identifying which sub-check failed. */
  ruleCode: string;
  /** Human-readable subject (path, tool name, state id, etc.). */
  subject: string;
  /** Deterministic failure message. */
  message: string;
  /** Whether this is a warning (optional tool) instead of a hard blocker. */
  warning?: boolean;
}

/** Arguments for assertProjectAssetReadinessConforming. */
export interface ProjectAssetReadinessArgs {
  /** Resolved harness config. */
  config: HarnessConfig;
  /** Absolute project root. */
  projectRoot: string;
  /** Absolute path to the harness config file. */
  configPath: string;
  /** Path to the coordinator's own extension (primary extension). */
  primaryExtensionPath: string;
  /** The Pi ExtensionAPI (for getAllTools — extension tool validation). */
  pi: unknown;
  /** Injectable dynamic importer for worker extensions (default: real import()). */
  extensionImporter?: ExtensionImporter;
  /** Injectable filesystem port (default: real fs.existsSync). */
  fsPort?: FileSystemPort;
  /** Injectable substrate probes for v2 preflight (default: real execa). */
  substrateProbes?: {
    tmux?: SubstrateProbe;
    git?: SubstrateProbe;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DEFAULT_FS_PORT: FileSystemPort = {
  existsSync: (p: string) => fs.existsSync(p)
};

function resolveProjectPath(projectRoot: string, configuredPath: string): string {
  return path.isAbsolute(configuredPath)
    ? configuredPath
    : path.resolve(projectRoot, configuredPath);
}

/** Run a substrate probe (real or injected).
 *
 * Resolution order for the probe function:
 *   1. Explicitly-injected probe (from assertProjectAssetReadinessConforming args).
 *   2. Module-level probe set via setSubstrateProbesForTest in V2SubstratePreflight
 *      (so test overrides applied there propagate here automatically).
 *   3. Real execa invocation.
 */
async function runProbe(
  command: string,
  args: string[],
  cwd: string,
  probe?: SubstrateProbe,
  kind?: 'tmux' | 'git'
): Promise<{ ok: boolean; stderr?: string }> {
  const effective = probe ?? (kind ? getSubstrateProbes()[kind] : undefined);
  if (effective) {
    return effective(command, args, cwd);
  }
  // Real probe using execa
  const { execa } = await import('execa');
  try {
    const result = await execa(command, args, {
      cwd,
      reject: false,
      encoding: 'utf8',
      timeout: 10_000
    });
    if (result.exitCode !== 0) {
      return { ok: false, stderr: (result.stderr ?? '').toString() };
    }
    return { ok: true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, stderr: msg };
  }
}

// ---------------------------------------------------------------------------
// Main admission function
// ---------------------------------------------------------------------------

/**
 * Run the bounded asset and runtime readiness pass. Collects ALL blockers
 * (does not fail-fast on the first failure). Returns the blocker/warning list.
 *
 * Callers should treat any entry with warning===false (or absent) as a startup-fatal
 * blocker, and entries with warning===true as informational warnings.
 */
export async function assertProjectAssetReadinessConforming(
  args: ProjectAssetReadinessArgs
): Promise<ProjectAssetReadinessBlocker[]> {
  const {
    config,
    projectRoot,
    primaryExtensionPath,
    pi,
    fsPort = DEFAULT_FS_PORT,
    substrateProbes = {},
  } = args;

  // Resolve optional injected importer (lazy to avoid pulling in real import() at
  // module load time in tests that do not need it).
  const importer: ExtensionImporter = args.extensionImporter ?? ((p: string) => import(p));

  const blockers: ProjectAssetReadinessBlocker[] = [];

  function addBlocker(ruleCode: string, subject: string, message: string, warning = false): void {
    blockers.push({ ruleCode, subject, message, warning });
  }

  // ── (a) Worker extension paths ─────────────────────────────────────────────

  let resolvedExtensionPaths: string[] = [];
  try {
    resolvedExtensionPaths = resolveWorkerExtensionPaths(config, projectRoot, primaryExtensionPath, fsPort);
  } catch (error) {
    addBlocker(
      'MISSING_WORKER_EXTENSION',
      primaryExtensionPath,
      `Worker extension path missing: ${error instanceof Error ? error.message : String(error)}`
    );
    // Still attempt to continue with just the primary path so other checks can run.
    resolvedExtensionPaths = [primaryExtensionPath];
  }

  // ── (b) Worker extension imports ──────────────────────────────────────────
  // Skip the primary (coordinator's own extension — already loaded in this process).

  if (resolvedExtensionPaths.length > 1) {
    for (const extPath of resolvedExtensionPaths.slice(1)) {
      try {
        await importer(extPath);
      } catch (importError) {
        const message = importError instanceof Error ? importError.message : String(importError);
        addBlocker(
          'WORKER_EXTENSION_IMPORT_FAILED',
          extPath,
          `Worker extension "${extPath}" failed to import: ${message}`
        );
      }
    }
  }

  // ── (c) State skill SKILL.md paths ────────────────────────────────────────

  for (const [stateId] of Object.entries(config.states ?? {})) {
    try {
      resolvePiSkillPathsForState(config, projectRoot, stateId, fsPort);
    } catch (error) {
      addBlocker(
        'MISSING_SKILL_FILE',
        stateId,
        `Skill file missing for state "${stateId}": ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  // ── (d) v2 promptFile paths ────────────────────────────────────────────────

  if (config.version === 2) {
    for (const [stateId, state] of Object.entries(config.states ?? {})) {
      for (const action of state.actions ?? []) {
        const actionRecord = action as unknown as Record<string, unknown>;
        const llmRaw = actionRecord['llm'];
        if (!llmRaw || typeof llmRaw !== 'object') continue;
        const llm = llmRaw as Record<string, unknown>;
        const promptFile = llm['promptFile'];
        if (typeof promptFile !== 'string' || !promptFile.trim()) continue;

        const resolved = resolveProjectPath(projectRoot, promptFile);
        if (!fsPort.existsSync(resolved)) {
          addBlocker(
            'MISSING_PROMPT_FILE',
            `${stateId}/${action.id}`,
            `v2 LLM action "${action.id}" in state "${stateId}" references promptFile "${promptFile}" which does not exist at: ${resolved}`
          );
        }
      }
    }
  }

  // ── (e) Checklist file paths ───────────────────────────────────────────────
  // At this point, config.states[*].checklist may be a string (file path) OR an
  // already-resolved array. We only check string references.

  // Check validation gates
  for (const gate of config.validationGates ?? []) {
    const checklist = gate.checklist;
    if (typeof checklist === 'string' && checklist.trim()) {
      const resolved = resolveProjectPath(projectRoot, checklist);
      if (!fsPort.existsSync(resolved)) {
        addBlocker(
          'MISSING_CHECKLIST_FILE',
          `gate:${gate.id ?? '(unknown)'}`,
          `Validation gate "${gate.id ?? '(unknown)'}" references checklist "${checklist}" which does not exist at: ${resolved}`
        );
      }
    }
  }

  // Check state-level and action-level checklists
  for (const [stateId, state] of Object.entries(config.states ?? {})) {
    const stateChecklist = state.checklist;
    if (typeof stateChecklist === 'string' && stateChecklist.trim()) {
      const resolved = resolveProjectPath(projectRoot, stateChecklist);
      if (!fsPort.existsSync(resolved)) {
        addBlocker(
          'MISSING_CHECKLIST_FILE',
          stateId,
          `State "${stateId}" references checklist "${stateChecklist}" which does not exist at: ${resolved}`
        );
      }
    }

    for (const action of state.actions ?? []) {
      const actionChecklist = action.checklist;
      if (typeof actionChecklist === 'string' && actionChecklist.trim()) {
        const resolved = resolveProjectPath(projectRoot, actionChecklist);
        if (!fsPort.existsSync(resolved)) {
          addBlocker(
            'MISSING_CHECKLIST_FILE',
            `${stateId}/${action.id}`,
            `Action "${action.id}" in state "${stateId}" references checklist "${actionChecklist}" which does not exist at: ${resolved}`
          );
        }
      }
    }
  }

  // ── (f) tsProjectTool script paths ────────────────────────────────────────
  // After ConfigParser.expandTsProjectToolsInRaw, tsProjectTool entries become
  // command tools with command:'node' and defaultArgs:['--experimental-strip-types', <scriptPath>].
  // We detect this pattern and verify the script path.

  for (const tool of config.tools ?? []) {
    if (tool.type !== ProjectToolType.COMMAND) continue;
    const cmdTool = tool as ProjectCommandToolConfig;
    if (cmdTool.command !== 'node') continue;
    const defaultArgs = cmdTool.defaultArgs ?? [];
    if (defaultArgs[0] !== '--experimental-strip-types') continue;
    const scriptPath = defaultArgs[1];
    if (typeof scriptPath !== 'string' || !scriptPath.trim()) continue;

    // scriptPath is absolute after ConfigParser.expandTsProjectToolsInRaw
    if (!fsPort.existsSync(scriptPath)) {
      const isOptional = Boolean((tool as BaseProjectToolConfig).optional);
      addBlocker(
        'MISSING_TS_PROJECT_TOOL_SCRIPT',
        tool.name,
        `tsProjectTool "${tool.name}" script does not exist: ${scriptPath}`,
        isOptional
      );
    }
  }

  // ── (g) Command tool cwd template resolution ──────────────────────────────
  // Resolve cwd templates against projectRoot only — worktreePath is not yet known
  // at startup. Skip:
  //   - CwdMode enum values ('project', 'worktree') — these are semantic modes,
  //     not filesystem paths; they are resolved at runtime.
  //   - Templates containing {{worktreePath}}, {{beadId}}, etc. — runtime-only.
  // Only flag cwds that are static paths and resolve to non-existent directories.

  const CWD_MODES = new Set(['project', 'worktree']);

  for (const tool of config.tools ?? []) {
    if (tool.type !== ProjectToolType.COMMAND) continue;
    const cmdTool = tool as ProjectCommandToolConfig;
    const cwd = cmdTool.cwd;
    if (typeof cwd !== 'string' || !cwd.trim()) continue;

    // Skip CwdMode enum values — these are semantic, not paths
    if (CWD_MODES.has(cwd)) continue;

    // Substitute only the tokens we can resolve at startup
    const resolved = cwd
      .replace(/\{\{projectRoot\}\}/g, projectRoot)
      .replace(/\{\{configPath\}\}/g, args.configPath ?? '');

    // If unresolved tokens remain (e.g. {{worktreePath}}, {{beadId}}), skip —
    // those are runtime-resolved and cannot be validated at startup.
    if (resolved.includes('{{')) continue;

    const resolvedAbs = path.isAbsolute(resolved) ? resolved : path.resolve(projectRoot, resolved);
    if (!fsPort.existsSync(resolvedAbs)) {
      const isOptional = Boolean((tool as BaseProjectToolConfig).optional);
      addBlocker(
        'MISSING_COMMAND_CWD',
        tool.name,
        `Command tool "${tool.name}" declares cwd "${cwd}" which resolves to a non-existent path: ${resolvedAbs}`,
        isOptional
      );
    }
  }

  // ── (h) settings.roots named root directories ─────────────────────────────

  const namedRoots = config.settings?.roots ?? {};
  for (const [rootName, rootPath] of Object.entries(namedRoots)) {
    if (typeof rootPath !== 'string') continue;
    const resolved = resolveProjectPath(projectRoot, rootPath);
    if (!fsPort.existsSync(resolved)) {
      addBlocker(
        'MISSING_NAMED_ROOT',
        rootName,
        `settings.roots["${rootName}"] = "${rootPath}" resolves to a non-existent path: ${resolved}`
      );
    }
  }

  // ── (i) Artifact template root directory ──────────────────────────────────

  const artifactBaseDir = config.settings?.artifacts?.baseDir;
  if (typeof artifactBaseDir === 'string' && artifactBaseDir.trim()) {
    const resolved = resolveProjectPath(projectRoot, artifactBaseDir);
    if (!fsPort.existsSync(resolved)) {
      // Artifact dir is often created at runtime; treat as a warning so projects
      // that lazily create it don't block startup.
      addBlocker(
        'MISSING_ARTIFACT_BASE_DIR',
        artifactBaseDir,
        `settings.artifacts.baseDir "${artifactBaseDir}" does not exist at: ${resolved}`,
        true // warning-only — dirs created at runtime
      );
    }
  }

  // ── (j) Extension-type project tool inventory ─────────────────────────────

  try {
    validateNativePiExtensionProjectToolInventory(pi, config);
  } catch (error) {
    addBlocker(
      'EXTENSION_TOOL_INVENTORY_FAILED',
      'extension_tools',
      `Pi host getAllTools inventory check failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  // ── (k) MCP config.json readiness ─────────────────────────────────────────

  const mcpTools = (config.tools ?? []).filter(t => t.type === ProjectToolType.MCP) as ProjectMcpToolConfig[];
  if (mcpTools.length > 0) {
    // Check MCP config.json from workerArgs: --mcp-config <path>
    const workerArgs = config.settings?.pi?.workerArgs ?? [];
    let mcpConfigPath: string | undefined;
    for (let i = 0; i < workerArgs.length - 1; i++) {
      if (workerArgs[i] === '--mcp-config') {
        mcpConfigPath = workerArgs[i + 1];
        break;
      }
    }

    if (mcpConfigPath) {
      // Resolve {{projectRoot}} template
      const resolvedConfigPath = mcpConfigPath.replace(/\{\{projectRoot\}\}/g, projectRoot);
      const absConfigPath = path.isAbsolute(resolvedConfigPath)
        ? resolvedConfigPath
        : path.resolve(projectRoot, resolvedConfigPath);

      if (!fsPort.existsSync(absConfigPath)) {
        addBlocker(
          'MISSING_MCP_CONFIG',
          absConfigPath,
          `MCP config file referenced in workerArgs "--mcp-config" does not exist: ${absConfigPath}. ` +
          `MCP-backed project tools require a reachable MCP config JSON at startup.`
        );
      } else {
        // Check it's parseable JSON
        try {
          const raw = fs.readFileSync(absConfigPath, 'utf8');
          const parsed = JSON.parse(raw) as unknown;

          // Verify each MCP tool's server is declared in the config
          const mcpConfig = parsed as Record<string, unknown>;
          const servers = (mcpConfig['mcpServers'] ?? mcpConfig['servers'] ?? {}) as Record<string, unknown>;

          for (const mcpTool of mcpTools) {
            const serverName = mcpTool.server;
            if (serverName && typeof serverName === 'string' && !servers[serverName]) {
              const isOptional = Boolean(mcpTool.optional);
              addBlocker(
                'MCP_SERVER_NOT_DECLARED',
                mcpTool.name,
                `MCP tool "${mcpTool.name}" references server "${serverName}" which is not declared in MCP config: ${absConfigPath}`,
                isOptional
              );
            }
          }
        } catch (parseError) {
          addBlocker(
            'MCP_CONFIG_UNPARSEABLE',
            absConfigPath,
            `MCP config file is not valid JSON: ${absConfigPath}. ` +
            `Error: ${parseError instanceof Error ? parseError.message : String(parseError)}`
          );
        }
      }
    }
  }

  // ── (l) v2 substrate checks: tmux + git worktree ──────────────────────────
  // Only runs for version===2 configs. v1 configs and cerdiwen are unaffected.

  if (config.version === 2) {
    // tmux check
    const tmuxResult = await runProbe('tmux', ['list-sessions'], projectRoot, substrateProbes.tmux, 'tmux');
    if (!tmuxResult.ok) {
      addBlocker(
        'V2_SUBSTRATE_TMUX',
        'tmux',
        `v2 harness startup blocked: tmux substrate check failed. ` +
        `Command "tmux list-sessions" did not succeed. ` +
        `Install tmux and ensure the tmux socket is accessible before starting v2 harness.` +
        (tmuxResult.stderr ? ` Reason: ${tmuxResult.stderr.slice(0, 200)}` : '')
      );
    }

    // git worktree check
    const gitResult = await runProbe('git', ['worktree', 'list'], projectRoot, substrateProbes.git, 'git');
    if (!gitResult.ok) {
      addBlocker(
        'V2_SUBSTRATE_GIT_WORKTREE',
        'git-worktree',
        `v2 harness startup blocked: git worktree substrate check failed at "${projectRoot}". ` +
        `Command "git worktree list" did not succeed. ` +
        `Ensure "${projectRoot}" is inside a git repository before starting v2 harness.` +
        (gitResult.stderr ? ` Reason: ${gitResult.stderr.slice(0, 200)}` : '')
      );
    }
  }

  return blockers;
}

// ---------------------------------------------------------------------------
// Type alias used internally (avoids importing BaseProjectToolConfig)
// ---------------------------------------------------------------------------

interface BaseProjectToolConfig {
  optional?: boolean;
}
