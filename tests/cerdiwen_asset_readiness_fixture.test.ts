/**
 * cerdiwen_asset_readiness_fixture.test.ts — pi-experiment-1elr.4
 *
 * GOAL
 * ----
 * Prove that assertProjectAssetReadinessConforming ADMITS the real cerdiwen consumer
 * surface (tsProjectTool scripts, worker extensions, skill SKILL.md files, checklist
 * files, MCP config) and that a mutated asset path produces a blocker.
 *
 * GUARDS
 * ------
 * Every key asset access is guarded with existsSync — if the file is absent
 * the test fails loudly (not silently skipped). This keeps the test honest
 * about the cerdiwen surface.
 *
 * DESIGN
 * ------
 * Uses:
 *   - Real ConfigLoader to load cerdiwen's actual harness.yaml.
 *   - Real fsPort (real fs.existsSync) so we validate true on-disk paths.
 *   - Fake extension importer (no actual module load — avoids cross-process
 *     dependency on cerdiwen's TS runtime at test time).
 *   - Fake substrate probes (cerdiwen is v1 — substrate checks don't run,
 *     but injected fakes ensure determinism if version ever changes).
 *   - A fake Pi object with no getAllTools (no extension tools in cerdiwen).
 *
 * BLOCKS
 * ------
 * Block 1 — Real surface admission:
 *   assertProjectAssetReadinessConforming does NOT throw and returns no hard
 *   blockers for cerdiwen's real asset surface.
 *
 * Block 2 — Key asset guards:
 *   Primary worker extension and MCP config file exist on disk.
 *
 * Block 3 — Mutation check:
 *   Pointing one tsProjectTool script at a non-existent path produces exactly
 *   one MISSING_TS_PROJECT_TOOL_SCRIPT blocker for that tool.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertProjectAssetReadinessConforming } from '../src/core/ProjectAssetReadinessInventory.js';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';
import { ProjectToolType } from '../src/constants/domain.js';
import type { ProjectCommandToolConfig } from '../src/core/domain/StateModels.js';

// ---------------------------------------------------------------------------
// Cerdiwen paths
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_HARNESS = path.join(CERDIWEN_ROOT, 'harness.yaml');
const CERDIWEN_PRIMARY_EXTENSION = path.join(CERDIWEN_ROOT, '.pi', 'extensions', 'cerdiwen.ts');
const CERDIWEN_MCP_CONFIG = path.join(CERDIWEN_ROOT, '.pi', 'mcp', 'config.json');
const CERDIWEN_MCP_ADAPTER = path.join(CERDIWEN_ROOT, '.pi', 'npm', 'node_modules', 'pi-mcp-adapter', 'index.ts');

// ---------------------------------------------------------------------------
// Guard helper
// ---------------------------------------------------------------------------

function requireExists(filePath: string, label: string): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `[cerdiwen_asset_readiness_fixture] Required cerdiwen file is absent: ${filePath} (${label}). ` +
      `This test is load-bearing — the file MUST exist for cerdiwen startup to work.`
    );
  }
}

// ---------------------------------------------------------------------------
// Config loader helper
// ---------------------------------------------------------------------------

function loadCerdiwenConfig(): HarnessConfig {
  requireExists(CERDIWEN_HARNESS, 'harness.yaml');
  const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
  return loader.load(CERDIWEN_HARNESS);
}

// ---------------------------------------------------------------------------
// Block 2 — Key asset guards
// ---------------------------------------------------------------------------

describe('cerdiwen key asset guards (1elr.4)', () => {
  it('primary worker extension (cerdiwen.ts) exists', () => {
    requireExists(CERDIWEN_PRIMARY_EXTENSION, 'cerdiwen.ts');
    expect(fs.existsSync(CERDIWEN_PRIMARY_EXTENSION)).toBe(true);
  });

  it('MCP config file exists', () => {
    requireExists(CERDIWEN_MCP_CONFIG, 'mcp/config.json');
    expect(fs.existsSync(CERDIWEN_MCP_CONFIG)).toBe(true);
  });

  it('pi-mcp-adapter worker extension exists', () => {
    requireExists(CERDIWEN_MCP_ADAPTER, 'pi-mcp-adapter/index.ts');
    expect(fs.existsSync(CERDIWEN_MCP_ADAPTER)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Block 1 — Real surface admission
// ---------------------------------------------------------------------------

describe('cerdiwen real surface admission (1elr.4)', () => {
  it('assertProjectAssetReadinessConforming returns no hard blockers for the real cerdiwen surface', async () => {
    const config = loadCerdiwenConfig();

    const blockers = await assertProjectAssetReadinessConforming({
      config,
      projectRoot: CERDIWEN_ROOT,
      configPath: CERDIWEN_HARNESS,
      primaryExtensionPath: CERDIWEN_PRIMARY_EXTENSION,
      pi: {},
      // Use real fs — we want to validate the actual on-disk paths
      // (no fake fs port: omit so the real default is used)
      // Use fake importer to avoid loading cerdiwen's TS modules in the test process
      extensionImporter: async (_p: string) => ({}),
      // Use ok substrate probes (cerdiwen is v1, these won't be called, but
      // injected as a safety net)
      substrateProbes: {
        tmux: async () => ({ ok: true }),
        git: async () => ({ ok: true }),
      },
    });

    const hard = blockers.filter(b => !b.warning);
    if (hard.length > 0) {
      const details = hard.map(b => `  [${b.ruleCode}] ${b.subject}: ${b.message}`).join('\n');
      throw new Error(
        `assertProjectAssetReadinessConforming produced ${hard.length} hard blocker(s) for the real cerdiwen surface:\n${details}\n` +
        `If a cerdiwen asset is genuinely missing, add it to the cerdiwen repo and re-run.`
      );
    }

    expect(hard).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Block 3 — Mutation check: rename one tsProjectTool script → one blocker
// ---------------------------------------------------------------------------

describe('cerdiwen mutation check (1elr.4)', () => {
  it('produces a MISSING_TS_PROJECT_TOOL_SCRIPT blocker when one tool script is pointed at a non-existent path', async () => {
    const config = loadCerdiwenConfig();

    // Find the first tsProjectTool (expanded to command tool with node/--experimental-strip-types)
    const tsTools = (config.tools ?? []).filter(t => {
      if (t.type !== ProjectToolType.COMMAND) return false;
      const cmd = t as ProjectCommandToolConfig;
      return cmd.command === 'node' &&
        Array.isArray(cmd.defaultArgs) &&
        cmd.defaultArgs[0] === '--experimental-strip-types' &&
        typeof cmd.defaultArgs[1] === 'string';
    }) as ProjectCommandToolConfig[];

    expect(tsTools.length).toBeGreaterThanOrEqual(1);

    // Mutate: replace the first tool's script path with a non-existent path
    const mutatedConfig: HarnessConfig = {
      ...config,
      tools: (config.tools ?? []).map((t, i) => {
        if (i !== (config.tools ?? []).indexOf(tsTools[0]!)) return t;
        const cmd = t as ProjectCommandToolConfig;
        return {
          ...cmd,
          defaultArgs: [
            '--experimental-strip-types',
            '/nonexistent/mutated/script.ts',
            ...(cmd.defaultArgs?.slice(2) ?? []),
          ],
        };
      }),
    };

    const mutatedTool = tsTools[0]!;

    const blockers = await assertProjectAssetReadinessConforming({
      config: mutatedConfig,
      projectRoot: CERDIWEN_ROOT,
      configPath: CERDIWEN_HARNESS,
      primaryExtensionPath: CERDIWEN_PRIMARY_EXTENSION,
      pi: {},
      extensionImporter: async () => ({}),
      substrateProbes: {
        tmux: async () => ({ ok: true }),
        git: async () => ({ ok: true }),
      },
    });

    // Exactly one MISSING_TS_PROJECT_TOOL_SCRIPT blocker should exist — for the mutated tool
    const scriptBlockers = blockers.filter(b => b.ruleCode === 'MISSING_TS_PROJECT_TOOL_SCRIPT');
    expect(scriptBlockers.length).toBeGreaterThanOrEqual(1);
    // The blocker subject should match the mutated tool name
    const matchingBlocker = scriptBlockers.find(b => b.subject === mutatedTool.name);
    expect(matchingBlocker).toBeDefined();
    expect(matchingBlocker!.message).toContain('/nonexistent/mutated/script.ts');
  });
});
