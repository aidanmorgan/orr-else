/**
 * cerdiwen_budget_profile_fixture.test.ts — pi-experiment-6q0y.20
 *
 * GOAL
 * ----
 * Fixture test suite proving:
 *
 * Group A (default-disabled consumer proof, folds 6q0y.53 AC1/AC2):
 *   - Cerdiwen's REAL harness.yaml loads clean through ConfigLoader with zero
 *     configured budgets at every scope (providerBudget/promptBudget/runtimeBudget/
 *     toolPayloadBudget/toolPayloadBudgetByTool all undefined).
 *   - resolve* helpers return undefined/no-op for every state/action.
 *
 * Group B (enabled profile loads + lints):
 *   - The committed enabled Cerdiwen budget profile YAML loads WITHOUT throwing.
 *   - A clone with an undeclared route / unknown tool / negative maxBytes MUST
 *     cause ConfigLoader.load to throw (load-bearing lint proof, AC7).
 *
 * Group C (deterministic obey + normal-size pass, AC5):
 *   - resolveToolPayloadBudgetPolicy, resolveRuntimeBudgetPolicy,
 *     resolvePromptBudgetPolicy, and resolveCeiling each resolve expected limits.
 *   - evaluateToolPayloadBudget for codemap/reference_docs/run_quality_checks/pytest
 *     with NORMAL-sized results returns exceeded:false.
 *   - Provider budget sizing under the ceiling asserts no violation.
 *
 * Group D (oversized project-tool rejection with semantic artifact path, AC6):
 *   - Drive the real orrElseExtension/wrapPluginTool path with toolPayloadBudget
 *     maxBytes:1 (matching the enabled profile's per-tool enforcement intent) and
 *     assert TOOL_PAYLOAD_BUDGET_REJECTED event with no inlined body.
 *   - Mutation sub-test: normal-size result on same tool is NOT rejected.
 *
 * Group E (disabled profile = no-op, AC2):
 *   - Disabled-profile fixture loads; resolve* helpers return no-op;
 *     providerBudget.enabled is false.
 *
 * Group F (AC8 no self-report):
 *   - Grep-style assertion: neither fixture YAML nor cerdiwen's real harness.yaml
 *     prompt surfaces instruct a worker to self-report/self-enforce/manage budgets.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach } from 'vitest';

import { ConfigLoader } from '../src/core/ConfigLoader.js';
import {
  resolveToolPayloadBudgetPolicy,
  evaluateToolPayloadBudget,
} from '../src/core/ToolPayloadBudget.js';
import {
  resolveRuntimeBudgetPolicy,
} from '../src/core/RuntimeBudgetTracker.js';
import {
  resolvePromptBudgetPolicy,
} from '../src/core/PromptBudgetAdmission.js';
import {
  resolveCeiling,
  computeRequestSizing,
  checkBudgetCeilings,
  type ProviderBudgetPolicy,
} from '../src/core/ProviderBudgetPreflight.js';
import { DomainEventName } from '../src/constants/domain.js';
import { EnvVars, PiEventName, ProcessFlag } from '../src/constants/infra.js';
import orrElseExtension from '../src/extension.js';
import { Logger } from '../src/core/Logger.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WT_ROOT = path.resolve(TESTS_DIR, '..');

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_HARNESS = path.join(CERDIWEN_ROOT, 'harness.yaml');

const FIXTURE_DIR = path.join(TESTS_DIR, 'fixtures', 'cerdiwen-budget');
const ENABLED_FIXTURE = path.join(FIXTURE_DIR, 'cerdiwen-budget-profile.enabled.yaml');
const DISABLED_FIXTURE = path.join(FIXTURE_DIR, 'cerdiwen-budget-profile.disabled.yaml');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function loadCerdiwenConfig(): HarnessConfig {
  if (!fs.existsSync(CERDIWEN_HARNESS)) {
    throw new Error(
      `[cerdiwen_budget_profile_fixture] cerdiwen harness.yaml missing: ${CERDIWEN_HARNESS}. ` +
      `This test is load-bearing — the file MUST exist.`
    );
  }
  const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
  return loader.load(CERDIWEN_HARNESS);
}

function loadFixture(fixturePath: string): HarnessConfig {
  // Use a temp dir as the project root so ConfigLoader finds it,
  // but load the YAML from the committed fixture path.
  const tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'budget-fixture-'))
  );
  fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });
  const loader = new ConfigLoader(undefined, tempRoot);
  try {
    return loader.load(fixturePath);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

// Fake Pi pattern (mirrors tool_payload_budget.test.ts)
function fakePi() {
  const tools: any[] = [];
  const callbacks: Record<string, Function> = {};
  return {
    tools,
    callbacks,
    pi: {
      on: (name: string, callback: Function) => { callbacks[name] = callback; },
      registerTool: (tool: any) => tools.push(tool),
      registerCommand: (_name: string, _opts: any) => {},
      getActiveTools: () => [] as string[],
      setActiveTools: (_names: string[]) => {},
      setThinkingLevel: () => {},
      setModel: async () => true,
      sendUserMessage: () => {}
    } as any
  };
}

interface TestEnv {
  tempRoot: string;
  prevEnv: Record<string, string | undefined>;
  prevCwd: string;
}

function setupWorkerEnv(yaml: string, stateId = 'Alpha', actionId = 'a1'): TestEnv {
  const prevCwd = process.cwd();
  const prevEnv: Record<string, string | undefined> = {
    [EnvVars.PROJECT_ROOT]: process.env[EnvVars.PROJECT_ROOT],
    [EnvVars.WORKTREE_PATH]: process.env[EnvVars.WORKTREE_PATH],
    [EnvVars.WORKER_MODE]: process.env[EnvVars.WORKER_MODE],
    [EnvVars.BEAD_ID]: process.env[EnvVars.BEAD_ID],
    [EnvVars.STATE_ID]: process.env[EnvVars.STATE_ID],
    [EnvVars.ACTION_ID]: process.env[EnvVars.ACTION_ID],
    [EnvVars.SESSION_STATE_ID]: process.env[EnvVars.SESSION_STATE_ID],
    [EnvVars.API_BASE]: process.env[EnvVars.API_BASE],
  };

  const tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'budget-profile-test-'))
  );
  fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), yaml);
  fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });

  process.chdir(tempRoot);
  process.env[EnvVars.PROJECT_ROOT] = tempRoot;
  process.env[EnvVars.WORKTREE_PATH] = tempRoot;
  process.env[EnvVars.WORKER_MODE] = ProcessFlag.TRUE;
  process.env[EnvVars.BEAD_ID] = 'bead-budget-profile-test';
  process.env[EnvVars.STATE_ID] = stateId;
  process.env[EnvVars.ACTION_ID] = actionId;
  process.env[EnvVars.SESSION_STATE_ID] = 'sess-budget-profile-001';
  process.env[EnvVars.API_BASE] = 'http://127.0.0.1:19998';

  return { tempRoot, prevEnv, prevCwd };
}

function teardownWorkerEnv(env: TestEnv): void {
  process.chdir(env.prevCwd);
  for (const [key, value] of Object.entries(env.prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(env.tempRoot, { recursive: true, force: true });
}

function readEventLog(tempRoot: string, eventType: string): any[] {
  const eventDir = path.join(tempRoot, '.pi', 'events');
  if (!fs.existsSync(eventDir)) return [];
  const found: any[] = [];
  for (const file of fs.readdirSync(eventDir).filter(f => f.endsWith('.jsonl'))) {
    const lines = fs.readFileSync(path.join(eventDir, file), 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.type === eventType) found.push(parsed);
      } catch { /* skip */ }
    }
  }
  return found;
}

// Minimal harness YAML for wrapPluginTool integration tests (mirrors tool_payload_budget.test.ts)
function makeMinimalHarnessYaml(settingsExtra = ''): string {
  return `
settings:
  startState: Alpha
  worktreePolicy:
    default: always
${settingsExtra}
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions: [{ id: a1, type: prompt, prompt: "do the thing" }]
    transitions: { SUCCESS: done, FAILURE: Alpha, BLOCKED: Alpha }
`;
}

// ---------------------------------------------------------------------------
// Group A: default-disabled consumer proof (cerdiwen's real harness.yaml)
// ---------------------------------------------------------------------------

describe('Group A: cerdiwen real harness.yaml — zero configured budgets (6q0y.20 AC1/AC2)', () => {
  it('cerdiwen harness.yaml exists on disk', () => {
    expect(fs.existsSync(CERDIWEN_HARNESS)).toBe(true);
  });

  it('ConfigLoader.load() succeeds against cerdiwen harness.yaml (no throw)', () => {
    expect(() => loadCerdiwenConfig()).not.toThrow();
  });

  it('settings.providerBudget is absent (no providerBudget at settings scope)', () => {
    const config = loadCerdiwenConfig();
    const settings = config.settings as Record<string, unknown>;
    expect(
      settings['providerBudget'],
      'cerdiwen must not configure providerBudget (default-disabled)'
    ).toBeUndefined();
  });

  it('settings.promptBudget is absent (no promptBudget at settings scope)', () => {
    const config = loadCerdiwenConfig();
    const settings = config.settings as Record<string, unknown>;
    expect(
      settings['promptBudget'],
      'cerdiwen must not configure promptBudget (default-disabled)'
    ).toBeUndefined();
  });

  it('settings.runtimeBudget is absent (no runtimeBudget at settings scope)', () => {
    const config = loadCerdiwenConfig();
    const settings = config.settings as Record<string, unknown>;
    expect(
      settings['runtimeBudget'],
      'cerdiwen must not configure runtimeBudget (default-disabled)'
    ).toBeUndefined();
  });

  it('settings.toolPayloadBudget is absent (no toolPayloadBudget at settings scope)', () => {
    const config = loadCerdiwenConfig();
    const settings = config.settings as Record<string, unknown>;
    expect(
      settings['toolPayloadBudget'],
      'cerdiwen must not configure toolPayloadBudget (default-disabled)'
    ).toBeUndefined();
  });

  it('settings.toolPayloadBudgetByTool is absent (no per-tool budgets at settings scope)', () => {
    const config = loadCerdiwenConfig();
    const settings = config.settings as Record<string, unknown>;
    expect(
      settings['toolPayloadBudgetByTool'],
      'cerdiwen must not configure toolPayloadBudgetByTool (default-disabled)'
    ).toBeUndefined();
  });

  it('no state declares any budget (no state-scope budgets)', () => {
    const config = loadCerdiwenConfig();
    for (const [stateId, state] of Object.entries(config.states || {})) {
      const s = state as Record<string, unknown>;
      expect(s['promptBudget'], `state "${stateId}" must not have promptBudget`).toBeUndefined();
      expect(s['runtimeBudget'], `state "${stateId}" must not have runtimeBudget`).toBeUndefined();
    }
  });

  it('no action in any state declares any budget (no action-scope budgets)', () => {
    const config = loadCerdiwenConfig();
    for (const [stateId, state] of Object.entries(config.states || {})) {
      const s = state as { actions?: Array<{ id?: string; promptBudget?: unknown; runtimeBudget?: unknown }> };
      for (const action of s.actions ?? []) {
        expect(
          action.promptBudget,
          `state "${stateId}" action "${action.id ?? '?'}" must not have promptBudget`
        ).toBeUndefined();
        expect(
          action.runtimeBudget,
          `state "${stateId}" action "${action.id ?? '?'}" must not have runtimeBudget`
        ).toBeUndefined();
      }
    }
  });

  it('resolveToolPayloadBudgetPolicy returns undefined for all cerdiwen tools', () => {
    const config = loadCerdiwenConfig();
    const HIGH_VOLUME_TOOLS = ['codemap', 'reference_docs', 'run_quality_checks', 'pytest'];
    for (const toolName of HIGH_VOLUME_TOOLS) {
      const policy = resolveToolPayloadBudgetPolicy(config, toolName);
      expect(
        policy,
        `resolveToolPayloadBudgetPolicy must return undefined for "${toolName}" (no budget configured)`
      ).toBeUndefined();
    }
  });

  it('resolveRuntimeBudgetPolicy returns undefined for every cerdiwen state', () => {
    const config = loadCerdiwenConfig();
    for (const stateId of Object.keys(config.states || {})) {
      const result = resolveRuntimeBudgetPolicy(config, stateId, undefined);
      expect(
        result,
        `resolveRuntimeBudgetPolicy must return undefined for state "${stateId}" (no budget configured)`
      ).toBeUndefined();
    }
  });

  it('resolvePromptBudgetPolicy returns undefined for every cerdiwen state', () => {
    const config = loadCerdiwenConfig();
    for (const stateId of Object.keys(config.states || {})) {
      const result = resolvePromptBudgetPolicy(config, stateId, undefined);
      expect(
        result,
        `resolvePromptBudgetPolicy must return undefined for state "${stateId}" (no budget configured)`
      ).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Group B: enabled profile loads + lints (AC3/AC4/AC7)
// ---------------------------------------------------------------------------

describe('Group B: enabled Cerdiwen budget profile loads and lints clean', () => {
  it('enabled fixture YAML exists on disk', () => {
    expect(fs.existsSync(ENABLED_FIXTURE)).toBe(true);
  });

  it('ConfigLoader.load() succeeds for the enabled fixture (no throw — all routes valid, no negatives)', () => {
    expect(() => loadFixture(ENABLED_FIXTURE)).not.toThrow();
  });

  it('enabled fixture has all five budget dimensions configured', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const settings = config.settings as Record<string, unknown>;

    // 1. providerBudget
    expect(settings['providerBudget'], 'providerBudget must be configured').toBeDefined();
    // 2. promptBudget
    expect(settings['promptBudget'], 'promptBudget must be configured').toBeDefined();
    // 3. runtimeBudget
    expect(settings['runtimeBudget'], 'runtimeBudget must be configured').toBeDefined();
    // 4. toolPayloadBudget (default)
    expect(settings['toolPayloadBudget'], 'toolPayloadBudget must be configured').toBeDefined();
    // 5. toolPayloadBudgetByTool (per-tool)
    expect(settings['toolPayloadBudgetByTool'], 'toolPayloadBudgetByTool must be configured').toBeDefined();
  });

  it('enabled fixture providerBudget.enabled is true', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const settings = config.settings as Record<string, unknown>;
    const providerBudget = settings['providerBudget'] as ProviderBudgetPolicy;
    expect(providerBudget.enabled).toBe(true);
  });

  it('enabled fixture has toolPayloadBudgetByTool entries for all four high-volume tools', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const settings = config.settings as Record<string, unknown>;
    const byTool = settings['toolPayloadBudgetByTool'] as Record<string, unknown>;
    expect(byTool).toBeDefined();
    expect(byTool['codemap'], 'codemap entry required').toBeDefined();
    expect(byTool['reference_docs'], 'reference_docs entry required').toBeDefined();
    expect(byTool['run_quality_checks'], 'run_quality_checks entry required').toBeDefined();
    expect(byTool['pytest'], 'pytest entry required').toBeDefined();
  });

  it('negative-lint mutation (AC7): clone with undeclared route MUST throw', () => {
    // Write a temp YAML with an undeclared route in toolPayloadBudget
    const tempRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'budget-lint-test-'))
    );
    fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });
    const badYaml = `
settings:
  startState: Alpha
  worktreePolicy:
    default: always
  toolPayloadBudget:
    maxBytes: 1000
    route: NOT_A_DECLARED_OUTCOME
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions: [{ id: a1, type: prompt, prompt: "do the thing" }]
    transitions: { SUCCESS: done, FAILURE: Alpha, BLOCKED: Alpha }
`;
    const badPath = path.join(tempRoot, 'bad.yaml');
    fs.writeFileSync(badPath, badYaml);
    try {
      const loader = new ConfigLoader(undefined, tempRoot);
      expect(() => loader.load(badPath)).toThrow(/NOT_A_DECLARED_OUTCOME/);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('negative-lint mutation (AC7): clone with unknown tool in toolPayloadBudgetByTool MUST throw', () => {
    const tempRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'budget-lint-test-'))
    );
    fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });
    const badYaml = `
settings:
  startState: Alpha
  worktreePolicy:
    default: always
  toolPayloadBudgetByTool:
    ghost_tool_xyz:
      maxBytes: 1000
      route: FAILURE
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions: [{ id: a1, type: prompt, prompt: "do the thing" }]
    transitions: { SUCCESS: done, FAILURE: Alpha, BLOCKED: Alpha }
`;
    const badPath = path.join(tempRoot, 'bad.yaml');
    fs.writeFileSync(badPath, badYaml);
    try {
      const loader = new ConfigLoader(undefined, tempRoot);
      expect(() => loader.load(badPath)).toThrow(/ghost_tool_xyz/);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('negative-lint mutation (AC7): clone with negative maxBytes MUST throw', () => {
    const tempRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'budget-lint-test-'))
    );
    fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });
    const badYaml = `
settings:
  startState: Alpha
  worktreePolicy:
    default: always
  toolPayloadBudget:
    maxBytes: -100
    route: FAILURE
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions: [{ id: a1, type: prompt, prompt: "do the thing" }]
    transitions: { SUCCESS: done, FAILURE: Alpha, BLOCKED: Alpha }
`;
    const badPath = path.join(tempRoot, 'bad.yaml');
    fs.writeFileSync(badPath, badYaml);
    try {
      const loader = new ConfigLoader(undefined, tempRoot);
      expect(() => loader.load(badPath)).toThrow(/toolPayloadBudget|maxBytes|>= 0/i);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Group C: deterministic obey + normal-size pass (AC5)
// ---------------------------------------------------------------------------

describe('Group C: enabled profile resolves expected limits and passes normal-sized results', () => {
  it('resolveToolPayloadBudgetPolicy returns per-tool overrides for high-volume tools', () => {
    const config = loadFixture(ENABLED_FIXTURE);

    // codemap and reference_docs: 5 MiB per-tool
    const codemapPolicy = resolveToolPayloadBudgetPolicy(config, 'codemap');
    expect(codemapPolicy, 'codemap must have per-tool policy').toBeDefined();
    expect(codemapPolicy!.maxBytes).toBe(5_242_880);
    expect(codemapPolicy!.route).toBe('BLOCKED');

    const refDocsPolicy = resolveToolPayloadBudgetPolicy(config, 'reference_docs');
    expect(refDocsPolicy, 'reference_docs must have per-tool policy').toBeDefined();
    expect(refDocsPolicy!.maxBytes).toBe(5_242_880);

    // run_quality_checks: 10 MiB, route QUALITY_GATE_FAILURE
    const rqcPolicy = resolveToolPayloadBudgetPolicy(config, 'run_quality_checks');
    expect(rqcPolicy, 'run_quality_checks must have per-tool policy').toBeDefined();
    expect(rqcPolicy!.maxBytes).toBe(10_485_760);
    expect(rqcPolicy!.route).toBe('QUALITY_GATE_FAILURE');

    // pytest: 10 MiB, route TEST_FAILURE
    const pytestPolicy = resolveToolPayloadBudgetPolicy(config, 'pytest');
    expect(pytestPolicy, 'pytest must have per-tool policy').toBeDefined();
    expect(pytestPolicy!.maxBytes).toBe(10_485_760);
    expect(pytestPolicy!.route).toBe('TEST_FAILURE');
  });

  it('resolveToolPayloadBudgetPolicy returns global default for unspecified tools', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    // A tool not listed in toolPayloadBudgetByTool falls back to the global default (2 MiB)
    const fallbackPolicy = resolveToolPayloadBudgetPolicy(config, 'coding_standards');
    expect(fallbackPolicy, 'unlisted tool must fall back to global default').toBeDefined();
    expect(fallbackPolicy!.maxBytes).toBe(2_097_152);
    expect(fallbackPolicy!.route).toBe('BLOCKED');
  });

  it('resolveRuntimeBudgetPolicy resolves settings-scope for states with no override', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    // RequirementsAnalysis has no state-scope runtimeBudget — falls back to settings
    const resolved = resolveRuntimeBudgetPolicy(config, 'RequirementsAnalysis', undefined);
    expect(resolved, 'RequirementsAnalysis must resolve settings-scope runtime budget').toBeDefined();
    expect(resolved!.scope).toBe('settings');
    expect(resolved!.policy.maxModelCalls).toBe(50);
    expect(resolved!.policy.route).toBe('BLOCKED');
  });

  it('resolveRuntimeBudgetPolicy resolves state-scope override for Planning', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    // Planning has an explicit state-scope runtimeBudget (maxModelCalls:30)
    const resolved = resolveRuntimeBudgetPolicy(config, 'Planning', undefined);
    expect(resolved, 'Planning must resolve state-scope runtime budget').toBeDefined();
    expect(resolved!.scope).toBe('state');
    expect(resolved!.policy.maxModelCalls).toBe(30);
    expect(resolved!.budgetId).toBe('state:Planning');
  });

  it('resolveRuntimeBudgetPolicy resolves action-scope override for AdversarialPreReview/adversarial-plan-review', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    // AdversarialPreReview/adversarial-plan-review has an action-scope runtimeBudget (maxModelCalls:10)
    const resolved = resolveRuntimeBudgetPolicy(config, 'AdversarialPreReview', 'adversarial-plan-review');
    expect(resolved, 'adversarial-plan-review must resolve action-scope runtime budget').toBeDefined();
    expect(resolved!.scope).toBe('action');
    expect(resolved!.policy.maxModelCalls).toBe(10);
    expect(resolved!.budgetId).toBe('action:AdversarialPreReview/adversarial-plan-review');
  });

  it('resolvePromptBudgetPolicy resolves global settings for RequirementsAnalysis', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const resolved = resolvePromptBudgetPolicy(config, 'RequirementsAnalysis', undefined);
    expect(resolved, 'RequirementsAnalysis must resolve settings-scope prompt budget').toBeDefined();
    expect(resolved!.scope).toBe('settings');
    expect(resolved!.policy.maxBytes).toBe(524_288);
    expect(resolved!.policy.maxTokens).toBe(131_072);
    expect(resolved!.policy.route).toBe('BLOCKED');
  });

  it('resolvePromptBudgetPolicy resolves state override for Implementation', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const resolved = resolvePromptBudgetPolicy(config, 'Implementation', undefined);
    expect(resolved, 'Implementation must resolve state-scope prompt budget override').toBeDefined();
    expect(resolved!.scope).toBe('state');
    expect(resolved!.policy.maxBytes).toBe(1_048_576);
    expect(resolved!.policy.maxTokens).toBe(262_144);
  });

  it('resolveCeiling returns anthropic ceiling for the enabled profile', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const settings = config.settings as Record<string, unknown>;
    const providerBudget = settings['providerBudget'] as ProviderBudgetPolicy;
    expect(providerBudget.enabled).toBe(true);

    const ceiling = resolveCeiling(providerBudget, 'anthropic', 'claude-opus-4-5');
    expect(ceiling, 'anthropic ceiling must resolve').toBeDefined();
    expect(ceiling!.maxRequestBytes).toBe(2_097_152);
    expect(ceiling!.maxEstimatedInputTokens).toBe(524_288);
    expect(ceiling!.maxRequestedOutputTokens).toBe(32_000);
    expect(ceiling!.action).toBe('block');
  });

  it('evaluateToolPayloadBudget: NORMAL-sized codemap result is NOT rejected (AC5)', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    // A small normal result (well under the 5 MiB codemap limit)
    const normalResult = { files: ['a.ts', 'b.ts'], dependencies: ['lodash'] };
    const budget = evaluateToolPayloadBudget('codemap', normalResult, config);
    expect(budget.exceeded).toBe(false);
    expect(budget.actualBytes).toBeGreaterThan(0);
    expect(budget.actualBytes).toBeLessThan(5_242_880);
  });

  it('evaluateToolPayloadBudget: NORMAL-sized reference_docs result is NOT rejected', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const normalResult = 'PL/I variable declaration rules: ...';
    const budget = evaluateToolPayloadBudget('reference_docs', normalResult, config);
    expect(budget.exceeded).toBe(false);
  });

  it('evaluateToolPayloadBudget: NORMAL-sized run_quality_checks result is NOT rejected', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const normalResult = { status: 'PASSED', blocking_count: 0, checks: ['ruff', 'mypy'] };
    const budget = evaluateToolPayloadBudget('run_quality_checks', normalResult, config);
    expect(budget.exceeded).toBe(false);
  });

  it('evaluateToolPayloadBudget: NORMAL-sized pytest result is NOT rejected', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const normalResult = { passed: 42, failed: 0, status: 'PASSED' };
    const budget = evaluateToolPayloadBudget('pytest', normalResult, config);
    expect(budget.exceeded).toBe(false);
  });

  it('provider-budget: normal-sized request under anthropic ceiling is not violated', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const settings = config.settings as Record<string, unknown>;
    const providerBudget = settings['providerBudget'] as ProviderBudgetPolicy;

    // A small Anthropic payload (well under 2 MiB)
    const smallPayload = {
      model: 'claude-opus-4-5',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hello' }],
    };
    const sizing = computeRequestSizing(smallPayload, undefined);
    const ceiling = resolveCeiling(providerBudget, 'anthropic', 'claude-opus-4-5');
    expect(ceiling).toBeDefined();

    const violation = checkBudgetCeilings(sizing, ceiling!);
    expect(violation, 'small request must not violate the anthropic ceiling').toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Group D: oversized project-tool rejection (AC6) — via wrapPluginTool
// ---------------------------------------------------------------------------

describe('Group D: oversized project-tool rejection via wrapPluginTool (AC6)', () => {
  let env: TestEnv | undefined;

  afterEach(async () => {
    if (env) { teardownWorkerEnv(env); env = undefined; }
    Logger.close();
  });

  it('AC6 LOAD-BEARING: oversized result on real wrapPluginTool path → TOOL_PAYLOAD_BUDGET_REJECTED, semantic artifact ref, no inlined body', async () => {
    // Use maxBytes:1 so any real tool result will be over-budget.
    // This drives the real orrElseExtension/wrapPluginTool budget enforcement path.
    const yaml = makeMinimalHarnessYaml('  toolPayloadBudget:\n    maxBytes: 1\n    route: FAILURE\n');
    env = setupWorkerEnv(yaml);

    const harness = fakePi();
    await orrElseExtension(harness.pi);
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    // Use get_outstanding_tasks — a built-in harness tool that returns a structured result
    // (any non-trivial result will exceed 1 byte and trigger budget enforcement).
    const tool = harness.tools.find(t => t.name === 'get_outstanding_tasks');
    expect(tool, 'get_outstanding_tasks tool must be registered').toBeDefined();

    const ctx = { hasUI: false, cwd: env.tempRoot };
    const result = await tool!.execute('tc-budget-profile-group-d', {}, undefined, undefined, ctx);

    // ASSERTION 1 (load-bearing): result must contain the semantic rejection token
    // (TOOL_PAYLOAD_BUDGET_EXCEEDED), NOT the raw oversized payload.
    expect(result).toBeDefined();
    expect(result.content[0]?.text).toContain('TOOL_PAYLOAD_BUDGET_EXCEEDED');
    expect(result.content[0]?.text).toContain('get_outstanding_tasks');

    // Allow event store writes to flush
    await new Promise(r => setTimeout(r, 150));

    // ASSERTION 2 (load-bearing): TOOL_PAYLOAD_BUDGET_REJECTED event with required fields
    const rejectionEvents = readEventLog(env.tempRoot, DomainEventName.TOOL_PAYLOAD_BUDGET_REJECTED);
    expect(rejectionEvents.length, 'TOOL_PAYLOAD_BUDGET_REJECTED event must be emitted').toBeGreaterThan(0);
    const data = rejectionEvents[0].data;

    // Required fields (AC6): tool, actualBytes, limitBytes, decision, route — NO raw body
    expect(data.tool).toBe('get_outstanding_tasks');
    expect(typeof data.actualBytes).toBe('number');
    expect(data.actualBytes).toBeGreaterThan(1);
    expect(data.limitBytes).toBe(1);
    expect(data.decision).toBe('REJECTED');
    expect(data.route).toBe('FAILURE');

    // NO raw tool-output body in the event (AC6 no-inlined-body invariant)
    expect(data).not.toHaveProperty('payload');
    expect(data).not.toHaveProperty('body');
    expect(data).not.toHaveProperty('output');
  });

  it('AC6 mutation sub-test: NORMAL-size result on same tool is NOT rejected (wiring confirmed)', async () => {
    // With no toolPayloadBudget configured — the tool result passes through (true no-op).
    const yaml = makeMinimalHarnessYaml(); // no budget settings
    env = setupWorkerEnv(yaml);

    const harness = fakePi();
    await orrElseExtension(harness.pi);
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    const tool = harness.tools.find(t => t.name === 'get_outstanding_tasks');
    expect(tool, 'get_outstanding_tasks must be registered').toBeDefined();

    const ctx = { hasUI: false, cwd: env.tempRoot };
    const result = await tool!.execute('tc-normal-size-test', {}, undefined, undefined, ctx);

    // Must pass through without budget rejection
    expect(result).toBeDefined();
    expect(result.content[0]?.text).toBeDefined();
    expect(result.content[0]?.text).not.toContain('TOOL_PAYLOAD_BUDGET_EXCEEDED');

    await new Promise(r => setTimeout(r, 100));
    const rejectionEvents = readEventLog(env.tempRoot, DomainEventName.TOOL_PAYLOAD_BUDGET_REJECTED);
    expect(rejectionEvents).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Group E: disabled profile = no-op (AC2)
// ---------------------------------------------------------------------------

describe('Group E: disabled Cerdiwen budget profile is a no-op (AC2)', () => {
  it('disabled fixture YAML exists on disk', () => {
    expect(fs.existsSync(DISABLED_FIXTURE)).toBe(true);
  });

  it('ConfigLoader.load() succeeds for the disabled fixture (no throw)', () => {
    expect(() => loadFixture(DISABLED_FIXTURE)).not.toThrow();
  });

  it('disabled fixture providerBudget.enabled is false', () => {
    const config = loadFixture(DISABLED_FIXTURE);
    const settings = config.settings as Record<string, unknown>;
    const providerBudget = settings['providerBudget'] as ProviderBudgetPolicy | undefined;
    // providerBudget is present but enabled:false
    expect(providerBudget).toBeDefined();
    expect(providerBudget!.enabled).toBe(false);
  });

  it('disabled fixture has NO promptBudget/runtimeBudget/toolPayloadBudget keys', () => {
    const config = loadFixture(DISABLED_FIXTURE);
    const settings = config.settings as Record<string, unknown>;
    expect(settings['promptBudget'], 'disabled profile must have no promptBudget').toBeUndefined();
    expect(settings['runtimeBudget'], 'disabled profile must have no runtimeBudget').toBeUndefined();
    expect(settings['toolPayloadBudget'], 'disabled profile must have no toolPayloadBudget').toBeUndefined();
    expect(settings['toolPayloadBudgetByTool'], 'disabled profile must have no toolPayloadBudgetByTool').toBeUndefined();
  });

  it('resolveToolPayloadBudgetPolicy returns undefined for all tools in disabled profile', () => {
    const config = loadFixture(DISABLED_FIXTURE);
    for (const toolName of ['codemap', 'reference_docs', 'run_quality_checks', 'pytest']) {
      const policy = resolveToolPayloadBudgetPolicy(config, toolName);
      expect(
        policy,
        `resolveToolPayloadBudgetPolicy must return undefined for "${toolName}" in disabled profile`
      ).toBeUndefined();
    }
  });

  it('resolveRuntimeBudgetPolicy returns undefined for all states in disabled profile', () => {
    const config = loadFixture(DISABLED_FIXTURE);
    for (const stateId of Object.keys(config.states || {})) {
      const result = resolveRuntimeBudgetPolicy(config, stateId, undefined);
      expect(
        result,
        `resolveRuntimeBudgetPolicy must return undefined for state "${stateId}" in disabled profile`
      ).toBeUndefined();
    }
  });

  it('resolvePromptBudgetPolicy returns undefined for all states in disabled profile', () => {
    const config = loadFixture(DISABLED_FIXTURE);
    for (const stateId of Object.keys(config.states || {})) {
      const result = resolvePromptBudgetPolicy(config, stateId, undefined);
      expect(
        result,
        `resolvePromptBudgetPolicy must return undefined for state "${stateId}" in disabled profile`
      ).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Group F: no self-report/self-enforce/manage-budget in any prompt surface (AC8)
// ---------------------------------------------------------------------------

describe('Group F: no budget-management instructions in any prompt surface (AC8)', () => {
  const SELF_MANAGEMENT_PATTERNS = [
    /self-report/i,
    /self-enforce/i,
    /manage (?:your )?budget/i,
    /report .*budget compliance/i,
    /budget compliance/i,
  ];

  /** Scan all string values in a plain object tree for forbidden patterns. */
  function findForbiddenPatterns(obj: unknown, currentPath = ''): string[] {
    const violations: string[] = [];
    if (typeof obj === 'string') {
      for (const pat of SELF_MANAGEMENT_PATTERNS) {
        if (pat.test(obj)) {
          violations.push(`${currentPath}: [${pat}] "${obj.slice(0, 100)}"`);
        }
      }
    } else if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        violations.push(...findForbiddenPatterns(obj[i], `${currentPath}[${i}]`));
      }
    } else if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        violations.push(...findForbiddenPatterns(v, currentPath ? `${currentPath}.${k}` : k));
      }
    }
    return violations;
  }

  it('enabled fixture YAML has no self-report/self-enforce/manage-budget text', () => {
    const content = fs.readFileSync(ENABLED_FIXTURE, 'utf8');
    for (const pat of SELF_MANAGEMENT_PATTERNS) {
      expect(
        pat.test(content),
        `enabled fixture must not contain "${pat}"`
      ).toBe(false);
    }
  });

  it('disabled fixture YAML has no self-report/self-enforce/manage-budget text', () => {
    const content = fs.readFileSync(DISABLED_FIXTURE, 'utf8');
    for (const pat of SELF_MANAGEMENT_PATTERNS) {
      expect(
        pat.test(content),
        `disabled fixture must not contain "${pat}"`
      ).toBe(false);
    }
  });

  it('cerdiwen real harness.yaml has no self-report/self-enforce/manage-budget text', () => {
    const content = fs.readFileSync(CERDIWEN_HARNESS, 'utf8');
    for (const pat of SELF_MANAGEMENT_PATTERNS) {
      expect(
        pat.test(content),
        `cerdiwen harness.yaml must not contain "${pat}"`
      ).toBe(false);
    }
  });

  it('enabled fixture config (loaded) has no forbidden patterns in any string field', () => {
    const config = loadFixture(ENABLED_FIXTURE);
    const violations = findForbiddenPatterns(config, 'enabled-fixture');
    expect(
      violations,
      `enabled fixture config must not contain forbidden budget-management patterns:\n${violations.join('\n')}`
    ).toHaveLength(0);
  });

  it('cerdiwen real config (loaded) has no forbidden patterns in any string field', () => {
    const config = loadCerdiwenConfig();
    const violations = findForbiddenPatterns(config, 'cerdiwen');
    expect(
      violations,
      `cerdiwen real config must not contain forbidden budget-management patterns:\n${violations.join('\n')}`
    ).toHaveLength(0);
  });
});
