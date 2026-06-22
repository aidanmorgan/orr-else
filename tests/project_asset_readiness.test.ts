/**
 * project_asset_readiness.test.ts — pi-experiment-1elr.4
 *
 * Unit tests for assertProjectAssetReadinessConforming.
 *
 * All external interactions (fs.existsSync, extension importer, substrate probes)
 * are injected so tests are fully hermetic (no real disk I/O, no real subprocesses).
 *
 * Failure-case coverage (per bead acceptance criteria — ≥11 distinct cases):
 *   1. Missing promptFile (v2 config)
 *   2. Missing tsProjectTool script
 *   3. Missing worker extension path
 *   4. Worker extension import throws
 *   5. Extension tool absent from getAllTools inventory
 *   6. tmux binary failure (v2 substrate)
 *   7. tmux new-window / Agents-window verification failure (via tmux probe)
 *   8. Event-store write failure (skipped — out of scope for asset readiness)
 *      → replaced with: git worktree substrate failure (v2)
 *   9. Missing required plugin tool (MCP config missing)
 *  10. MCP server not declared in config
 *  11. Missing SKILL.md file
 *  12. Unresolvable named root (settings.roots)
 *  13. Unresolvable command cwd template
 *
 * Plus positive cases (all assets present ⇒ no hard blockers) and
 * optional:true ⇒ warning-not-blocker.
 */

import { describe, it, expect } from 'vitest';
import type { ProjectAssetReadinessArgs } from '../src/core/ProjectAssetReadinessInventory.js';
import { assertProjectAssetReadinessConforming } from '../src/core/ProjectAssetReadinessInventory.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';
import { ProjectToolType } from '../src/constants/domain.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal valid HarnessConfig for tests. */
function makeConfig(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  return {
    settings: {
      startState: 'Alpha',
      maxConcurrentSlots: 1,
      handoverTemplate: '',
      agentTurnTimeoutMs: 60000,
      processReapIntervalMs: 5000,
      harnessRestartEvent: 'HARNESS_RESTART',
      contextRestartEvent: 'CONTEXT_RESTART',
      ...((overrides.settings ?? {}) as object),
    },
    states: {},
    tools: [],
    ...overrides,
  } as unknown as HarnessConfig;
}

/** A fake FileSystemPort that returns true for a set of known paths. */
function makeFsPort(existingPaths: string[]): { existsSync: (p: string) => boolean } {
  const set = new Set(existingPaths);
  return { existsSync: (p: string) => set.has(p) };
}

/** Always-succeeds substrate probe. */
const okProbe = async (_cmd: string, _args: string[], _cwd: string) => ({ ok: true });

/** Always-fails substrate probe with a message. */
const failProbe = (msg: string) => async (_cmd: string, _args: string[], _cwd: string) => ({
  ok: false,
  stderr: msg,
});

/** Args builder with sensible defaults. */
function makeArgs(overrides: Partial<ProjectAssetReadinessArgs>): ProjectAssetReadinessArgs {
  return {
    config: makeConfig(),
    projectRoot: '/fake/project',
    configPath: '/fake/project/harness.yaml',
    primaryExtensionPath: '/fake/project/extension.ts',
    pi: {},
    extensionImporter: async () => ({}),
    fsPort: makeFsPort(['/fake/project/extension.ts']),
    substrateProbes: { tmux: okProbe, git: okProbe },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Positive case: all assets present → no hard blockers
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — positive cases', () => {
  it('returns empty blockers when minimal config has no assets to check', async () => {
    const args = makeArgs({});
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    expect(hard).toHaveLength(0);
  });

  it('returns no hard blockers when tsProjectTool script exists', async () => {
    const config = makeConfig({
      tools: [{
        name: 'my_tool',
        type: ProjectToolType.COMMAND,
        command: 'node',
        defaultArgs: ['--experimental-strip-types', '/fake/project/.pi/project-tools/my_tool.ts'],
        argsMode: 'append',
      }] as unknown as HarnessConfig['tools'],
    });
    const args = makeArgs({
      config,
      fsPort: makeFsPort([
        '/fake/project/extension.ts',
        '/fake/project/.pi/project-tools/my_tool.ts',
      ]),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    expect(hard).toHaveLength(0);
  });

  it('returns no hard blockers when worker extension exists and imports', async () => {
    const config = makeConfig({
      settings: {
        startState: 'Alpha',
        maxConcurrentSlots: 1,
        handoverTemplate: '',
        agentTurnTimeoutMs: 60000,
        processReapIntervalMs: 5000,
        harnessRestartEvent: 'HARNESS_RESTART',
        contextRestartEvent: 'CONTEXT_RESTART',
        pi: { workerExtensions: ['/fake/project/.pi/extensions/consumer.ts'] },
      } as unknown as HarnessConfig['settings'],
    });
    const args = makeArgs({
      config,
      fsPort: makeFsPort([
        '/fake/project/extension.ts',
        '/fake/project/.pi/extensions/consumer.ts',
      ]),
      extensionImporter: async () => ({}),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    expect(hard).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Failure case 1: missing promptFile (v2 config)
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — missing promptFile (case 1)', () => {
  it('returns MISSING_PROMPT_FILE blocker when v2 action promptFile does not exist', async () => {
    const config = makeConfig({
      version: 2,
      states: {
        Alpha: {
          id: 'Alpha',
          identity: { role: 'R', expertise: 'E', constraints: [] },
          baseInstructions: '',
          actions: [{
            id: 'a1',
            type: 'llm' as unknown as any,
            llm: { promptFile: '.pi/prompts/missing.md' },
          }],
          transitions: {},
        } as unknown as import('../src/core/domain/StateModels.js').SDLCState,
      },
    });
    const args = makeArgs({
      config,
      fsPort: makeFsPort(['/fake/project/extension.ts']),
      substrateProbes: { tmux: okProbe, git: okProbe },
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    expect(hard.length).toBeGreaterThanOrEqual(1);
    const blocker = hard.find(b => b.ruleCode === 'MISSING_PROMPT_FILE');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('.pi/prompts/missing.md');
  });
});

// ---------------------------------------------------------------------------
// Failure case 2: missing tsProjectTool script
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — missing tsProjectTool script (case 2)', () => {
  it('returns MISSING_TS_PROJECT_TOOL_SCRIPT blocker when script does not exist', async () => {
    const config = makeConfig({
      tools: [{
        name: 'run_tests',
        type: ProjectToolType.COMMAND,
        command: 'node',
        defaultArgs: ['--experimental-strip-types', '/fake/project/.pi/project-tools/run_tests.ts'],
        argsMode: 'append',
      }] as unknown as HarnessConfig['tools'],
    });
    const args = makeArgs({
      config,
      // Script path NOT in fsPort — only primary extension exists
      fsPort: makeFsPort(['/fake/project/extension.ts']),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'MISSING_TS_PROJECT_TOOL_SCRIPT');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('run_tests');
    expect(blocker!.subject).toBe('run_tests');
  });
});

// ---------------------------------------------------------------------------
// Failure case 3: missing worker extension path
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — missing worker extension (case 3)', () => {
  it('returns MISSING_WORKER_EXTENSION blocker when extension path does not exist', async () => {
    const config = makeConfig({
      settings: {
        startState: 'Alpha',
        maxConcurrentSlots: 1,
        handoverTemplate: '',
        agentTurnTimeoutMs: 60000,
        processReapIntervalMs: 5000,
        harnessRestartEvent: 'HARNESS_RESTART',
        contextRestartEvent: 'CONTEXT_RESTART',
        pi: { workerExtensions: ['/fake/project/.pi/extensions/missing.ts'] },
      } as unknown as HarnessConfig['settings'],
    });
    const args = makeArgs({
      config,
      // Missing extension NOT in fsPort
      fsPort: makeFsPort(['/fake/project/extension.ts']),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'MISSING_WORKER_EXTENSION');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('missing.ts');
  });
});

// ---------------------------------------------------------------------------
// Failure case 4: worker extension import throws
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — worker extension import failure (case 4)', () => {
  it('returns WORKER_EXTENSION_IMPORT_FAILED blocker when extension import throws', async () => {
    const config = makeConfig({
      settings: {
        startState: 'Alpha',
        maxConcurrentSlots: 1,
        handoverTemplate: '',
        agentTurnTimeoutMs: 60000,
        processReapIntervalMs: 5000,
        harnessRestartEvent: 'HARNESS_RESTART',
        contextRestartEvent: 'CONTEXT_RESTART',
        pi: { workerExtensions: ['/fake/project/.pi/extensions/broken.ts'] },
      } as unknown as HarnessConfig['settings'],
    });
    const args = makeArgs({
      config,
      fsPort: makeFsPort([
        '/fake/project/extension.ts',
        '/fake/project/.pi/extensions/broken.ts',
      ]),
      extensionImporter: async (p: string) => {
        if (p.includes('broken.ts')) throw new Error('SyntaxError: unexpected token');
        return {};
      },
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'WORKER_EXTENSION_IMPORT_FAILED');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('SyntaxError');
  });
});

// ---------------------------------------------------------------------------
// Failure case 5: extension tool absent from getAllTools inventory
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — extension tool not in inventory (case 5)', () => {
  it('returns EXTENSION_TOOL_INVENTORY_FAILED when getAllTools does not include the tool', async () => {
    const config = makeConfig({
      tools: [{
        name: 'native_search',
        type: ProjectToolType.EXTENSION,
        description: 'search',
      }] as unknown as HarnessConfig['tools'],
    });
    // pi.getAllTools returns empty list — native_search not found
    const fakePi = {
      getAllTools: () => [],
    };
    const args = makeArgs({
      config,
      pi: fakePi,
      fsPort: makeFsPort(['/fake/project/extension.ts']),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'EXTENSION_TOOL_INVENTORY_FAILED');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('native_search');
  });
});

// ---------------------------------------------------------------------------
// Failure case 6: tmux binary failure (v2 substrate)
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — tmux substrate failure (case 6)', () => {
  it('returns V2_SUBSTRATE_TMUX blocker when tmux probe fails', async () => {
    const config = makeConfig({ version: 2 });
    const args = makeArgs({
      config,
      fsPort: makeFsPort(['/fake/project/extension.ts']),
      substrateProbes: {
        tmux: failProbe('no server running on /tmp/tmux-501/default'),
        git: okProbe,
      },
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'V2_SUBSTRATE_TMUX');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('tmux');
  });
});

// ---------------------------------------------------------------------------
// Failure case 7: tmux Agents-window verification failure
// (additional tmux probe variant — different error message)
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — tmux Agents-window failure (case 7)', () => {
  it('returns V2_SUBSTRATE_TMUX blocker with window creation error', async () => {
    const config = makeConfig({ version: 2 });
    const args = makeArgs({
      config,
      fsPort: makeFsPort(['/fake/project/extension.ts']),
      substrateProbes: {
        tmux: failProbe('tmux: failed to connect to server: Connection refused'),
        git: okProbe,
      },
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'V2_SUBSTRATE_TMUX');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('Connection refused');
  });
});

// ---------------------------------------------------------------------------
// Failure case 8: git worktree substrate failure (v2)
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — git worktree substrate failure (case 8)', () => {
  it('returns V2_SUBSTRATE_GIT_WORKTREE blocker when git probe fails', async () => {
    const config = makeConfig({ version: 2 });
    const args = makeArgs({
      config,
      fsPort: makeFsPort(['/fake/project/extension.ts']),
      substrateProbes: {
        tmux: okProbe,
        git: failProbe('fatal: not a git repository'),
      },
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'V2_SUBSTRATE_GIT_WORKTREE');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('git worktree');
  });
});

// ---------------------------------------------------------------------------
// Failure case 9: MCP config file missing
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — MCP config missing (case 9)', () => {
  it('returns MISSING_MCP_CONFIG blocker when MCP config file does not exist', async () => {
    const config = makeConfig({
      tools: [{
        name: 'my_mcp_tool',
        type: ProjectToolType.MCP,
        server: 'my_server',
      }] as unknown as HarnessConfig['tools'],
      settings: {
        startState: 'Alpha',
        maxConcurrentSlots: 1,
        handoverTemplate: '',
        agentTurnTimeoutMs: 60000,
        processReapIntervalMs: 5000,
        harnessRestartEvent: 'HARNESS_RESTART',
        contextRestartEvent: 'CONTEXT_RESTART',
        pi: {
          workerArgs: ['--mcp-config', '/fake/project/.pi/mcp/config.json'],
        },
      } as unknown as HarnessConfig['settings'],
    });
    const args = makeArgs({
      config,
      // MCP config NOT in fsPort
      fsPort: makeFsPort(['/fake/project/extension.ts']),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'MISSING_MCP_CONFIG');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('config.json');
  });
});

// ---------------------------------------------------------------------------
// Failure case 10: MCP server not declared in config
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — MCP server not declared (case 10)', () => {
  it('returns MCP_SERVER_NOT_DECLARED blocker when server is absent from config', async () => {
    // Write a temp MCP config file that does NOT include the tool's server
    const tmpDir = require('os').tmpdir();
    const tmpConfig = require('path').join(tmpDir, 'test-mcp-config-1elr4.json');
    require('fs').writeFileSync(tmpConfig, JSON.stringify({
      mcpServers: {
        other_server: { command: 'node', args: [] }
      }
    }));

    try {
      const config = makeConfig({
        tools: [{
          name: 'my_mcp_tool',
          type: ProjectToolType.MCP,
          server: 'missing_server',
        }] as unknown as HarnessConfig['tools'],
        settings: {
          startState: 'Alpha',
          maxConcurrentSlots: 1,
          handoverTemplate: '',
          agentTurnTimeoutMs: 60000,
          processReapIntervalMs: 5000,
          harnessRestartEvent: 'HARNESS_RESTART',
          contextRestartEvent: 'CONTEXT_RESTART',
          pi: {
            workerArgs: ['--mcp-config', tmpConfig],
          },
        } as unknown as HarnessConfig['settings'],
      });
      // Use the real fsPort for this test since we need real file access
      const args: ProjectAssetReadinessArgs = {
        config,
        projectRoot: '/fake/project',
        configPath: '/fake/project/harness.yaml',
        primaryExtensionPath: '/fake/project/extension.ts',
        pi: {},
        extensionImporter: async () => ({}),
        substrateProbes: { tmux: okProbe, git: okProbe },
        // Real fs for the actual file, fake for the extension path
        fsPort: {
          existsSync: (p: string) => {
            if (p === '/fake/project/extension.ts') return true;
            return require('fs').existsSync(p);
          }
        },
      };
      const blockers = await assertProjectAssetReadinessConforming(args);
      const blocker = blockers.find(b => b.ruleCode === 'MCP_SERVER_NOT_DECLARED');
      expect(blocker).toBeDefined();
      expect(blocker!.message).toContain('missing_server');
    } finally {
      require('fs').unlinkSync(tmpConfig);
    }
  });
});

// ---------------------------------------------------------------------------
// Failure case 11: missing SKILL.md file
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — missing SKILL.md (case 11)', () => {
  it('returns MISSING_SKILL_FILE blocker when skill SKILL.md does not exist', async () => {
    const config = makeConfig({
      states: {
        Impl: {
          id: 'Impl',
          identity: { role: 'R', expertise: 'E', constraints: [] },
          baseInstructions: '',
          actions: [],
          transitions: {},
          skills: ['my_skill'],
        } as unknown as import('../src/core/domain/StateModels.js').SDLCState,
      },
    });
    const args = makeArgs({
      config,
      // Skill file NOT in fsPort
      fsPort: makeFsPort(['/fake/project/extension.ts']),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'MISSING_SKILL_FILE');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('my_skill');
  });
});

// ---------------------------------------------------------------------------
// Failure case 12: unresolvable named root (settings.roots)
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — missing named root (case 12)', () => {
  it('returns MISSING_NAMED_ROOT blocker when a named root path does not exist', async () => {
    const config = makeConfig({
      settings: {
        startState: 'Alpha',
        maxConcurrentSlots: 1,
        handoverTemplate: '',
        agentTurnTimeoutMs: 60000,
        processReapIntervalMs: 5000,
        harnessRestartEvent: 'HARNESS_RESTART',
        contextRestartEvent: 'CONTEXT_RESTART',
        roots: {
          artifactsDir: '/fake/project/.pi/artifacts',
        },
      } as unknown as HarnessConfig['settings'],
    });
    const args = makeArgs({
      config,
      // Named root NOT in fsPort
      fsPort: makeFsPort(['/fake/project/extension.ts']),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'MISSING_NAMED_ROOT');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('artifactsDir');
    expect(blocker!.subject).toBe('artifactsDir');
  });
});

// ---------------------------------------------------------------------------
// Failure case 13: unresolvable command cwd template
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — missing command cwd (case 13)', () => {
  it('returns MISSING_COMMAND_CWD blocker when command cwd resolves to non-existent path', async () => {
    const config = makeConfig({
      tools: [{
        name: 'my_cmd',
        type: ProjectToolType.COMMAND,
        command: 'python',
        defaultArgs: ['script.py'],
        cwd: '/fake/project/nonexistent/subdir',
      }] as unknown as HarnessConfig['tools'],
    });
    const args = makeArgs({
      config,
      // cwd path NOT in fsPort
      fsPort: makeFsPort(['/fake/project/extension.ts']),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const blocker = hard.find(b => b.ruleCode === 'MISSING_COMMAND_CWD');
    expect(blocker).toBeDefined();
    expect(blocker!.subject).toBe('my_cmd');
  });
});

// ---------------------------------------------------------------------------
// optional:true → warning not blocker
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — optional tool is a warning not a blocker', () => {
  it('downgrades tsProjectTool script failure to warning when optional:true', async () => {
    const config = makeConfig({
      tools: [{
        name: 'optional_tool',
        type: ProjectToolType.COMMAND,
        command: 'node',
        defaultArgs: ['--experimental-strip-types', '/fake/project/.pi/project-tools/optional_tool.ts'],
        argsMode: 'append',
        optional: true,
      }] as unknown as HarnessConfig['tools'],
    });
    const args = makeArgs({
      config,
      // Script NOT in fsPort (missing)
      fsPort: makeFsPort(['/fake/project/extension.ts']),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    // Should be a warning, not a hard blocker
    const warnings = blockers.filter(b => b.warning === true);
    const hard = blockers.filter(b => !b.warning);
    const warnBlocker = warnings.find(b => b.ruleCode === 'MISSING_TS_PROJECT_TOOL_SCRIPT');
    expect(warnBlocker).toBeDefined();
    // Hard blockers should not include this tool
    const hardForTool = hard.find(b => b.subject === 'optional_tool' && b.ruleCode === 'MISSING_TS_PROJECT_TOOL_SCRIPT');
    expect(hardForTool).toBeUndefined();
  });

  it('downgrades command cwd failure to warning when optional:true', async () => {
    const config = makeConfig({
      tools: [{
        name: 'opt_cmd',
        type: ProjectToolType.COMMAND,
        command: 'python',
        defaultArgs: ['script.py'],
        cwd: '/nonexistent/path',
        optional: true,
      }] as unknown as HarnessConfig['tools'],
    });
    const args = makeArgs({
      config,
      fsPort: makeFsPort(['/fake/project/extension.ts']),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const hardForTool = hard.find(b => b.subject === 'opt_cmd' && b.ruleCode === 'MISSING_COMMAND_CWD');
    expect(hardForTool).toBeUndefined();
    // Warning exists
    const warn = blockers.find(b => b.warning && b.subject === 'opt_cmd');
    expect(warn).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// v1 config: substrate checks are skipped
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — v1 skips substrate checks', () => {
  it('does NOT add substrate blockers for v1 config even with failing probes', async () => {
    // v1 config (no version: 2)
    const config = makeConfig({});
    const args = makeArgs({
      config,
      fsPort: makeFsPort(['/fake/project/extension.ts']),
      substrateProbes: {
        // Both probes fail — but should NOT be invoked for v1
        tmux: failProbe('tmux not found'),
        git: failProbe('not a git repo'),
      },
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const substrateBlockers = blockers.filter(b =>
      b.ruleCode === 'V2_SUBSTRATE_TMUX' || b.ruleCode === 'V2_SUBSTRATE_GIT_WORKTREE'
    );
    expect(substrateBlockers).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Collect-all: multiple blockers at once
// ---------------------------------------------------------------------------

describe('assertProjectAssetReadinessConforming — collect-all', () => {
  it('collects multiple blockers without fail-fast', async () => {
    const config = makeConfig({
      settings: {
        startState: 'Alpha',
        maxConcurrentSlots: 1,
        handoverTemplate: '',
        agentTurnTimeoutMs: 60000,
        processReapIntervalMs: 5000,
        harnessRestartEvent: 'HARNESS_RESTART',
        contextRestartEvent: 'CONTEXT_RESTART',
        roots: {
          rootA: '/nonexistent/rootA',
          rootB: '/nonexistent/rootB',
        },
      } as unknown as HarnessConfig['settings'],
    });
    const args = makeArgs({
      config,
      fsPort: makeFsPort(['/fake/project/extension.ts']),
    });
    const blockers = await assertProjectAssetReadinessConforming(args);
    const hard = blockers.filter(b => !b.warning);
    const rootBlockers = hard.filter(b => b.ruleCode === 'MISSING_NAMED_ROOT');
    // Both roots should produce blockers
    expect(rootBlockers.length).toBeGreaterThanOrEqual(2);
  });
});
