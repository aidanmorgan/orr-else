/**
 * cerdiwen_runtime_budget_default.test.ts — pi-experiment-6q0y.48
 *
 * GOAL
 * ----
 * Prove that the default-disabled runtime-budget contract holds for the real
 * cerdiwen consumer: cerdiwen's harness.yaml configures ZERO runtimeBudget keys
 * at settings/state/action scope, loads+validates cleanly through the
 * runtime-budget-aware ConfigLoader, and resolveRuntimeBudgetPolicy returns
 * undefined for every declared state/action (true no-op, AC1).
 *
 * This folds in 6q0y.53 AC1/AC2 per the no-follow-through-gate directive:
 * the default-disabled consumer proof now lives in 6q0y.48 itself.
 *
 * DESIGN
 * ------
 *   - cerdiwen is OBSERVED, not edited. No changes to the cerdiwen repo.
 *   - Uses the real ConfigLoader (runtime-budget-aware).
 *   - Uses the exported resolveRuntimeBudgetPolicy function.
 *   - No sub-process invocation — pure JS.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { resolveRuntimeBudgetPolicy } from '../src/core/RuntimeBudgetTracker.js';

// ---------------------------------------------------------------------------
// Cerdiwen paths
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_HARNESS = path.join(CERDIWEN_ROOT, 'harness.yaml');

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

function loadCerdiwenConfig() {
  if (!fs.existsSync(CERDIWEN_HARNESS)) {
    throw new Error(
      `[cerdiwen_runtime_budget_default] cerdiwen harness.yaml missing: ${CERDIWEN_HARNESS}. ` +
      `This test is load-bearing — the file MUST exist.`
    );
  }
  const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
  return loader.load(CERDIWEN_HARNESS);
}

// ---------------------------------------------------------------------------
// (a) Zero runtimeBudget keys at settings/state/action scope
// ---------------------------------------------------------------------------

describe('cerdiwen runtime budget default: zero configured budgets (6q0y.48 AC1)', () => {
  it('cerdiwen harness.yaml exists on disk', () => {
    expect(fs.existsSync(CERDIWEN_HARNESS)).toBe(true);
  });

  it('settings.runtimeBudget is absent (no settings-scope budget)', () => {
    const config = loadCerdiwenConfig();
    const settings = config.settings as Record<string, unknown>;
    expect(
      settings['runtimeBudget'],
      'cerdiwen must not configure a settings-scope runtimeBudget (default-disabled)'
    ).toBeUndefined();
  });

  it('no state declares a runtimeBudget (no state-scope budgets)', () => {
    const config = loadCerdiwenConfig();
    for (const [stateId, state] of Object.entries(config.states || {})) {
      const s = state as Record<string, unknown>;
      expect(
        s['runtimeBudget'],
        `cerdiwen state "${stateId}" must not configure a runtimeBudget (default-disabled)`
      ).toBeUndefined();
    }
  });

  it('no action in any state declares a runtimeBudget (no action-scope budgets)', () => {
    const config = loadCerdiwenConfig();
    for (const [stateId, state] of Object.entries(config.states || {})) {
      const s = state as { actions?: Array<{ id?: string; runtimeBudget?: unknown }> };
      for (const action of s.actions ?? []) {
        expect(
          action.runtimeBudget,
          `cerdiwen state "${stateId}" action "${action.id ?? '?'}" must not configure a runtimeBudget (default-disabled)`
        ).toBeUndefined();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// (b) ConfigLoader loads+validates clean (no schema/validator error)
// ---------------------------------------------------------------------------

describe('cerdiwen runtime budget default: config loads clean (6q0y.48 AC2)', () => {
  it('ConfigLoader.load() succeeds against the runtime-budget-aware schema', () => {
    // If ConfigLoader throws (schema validation or ConfigValidator error), the test fails.
    expect(() => loadCerdiwenConfig()).not.toThrow();
  });

  it('loaded config has states (cerdiwen harness.yaml is non-trivial)', () => {
    const config = loadCerdiwenConfig();
    const stateCount = Object.keys(config.states || {}).length;
    expect(stateCount, 'cerdiwen must declare at least one state').toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// (c) resolveRuntimeBudgetPolicy returns undefined for all states/actions (true no-op)
// ---------------------------------------------------------------------------

describe('cerdiwen runtime budget default: resolveRuntimeBudgetPolicy is always undefined (6q0y.48 AC3)', () => {
  it('resolveRuntimeBudgetPolicy returns undefined for every declared state', () => {
    const config = loadCerdiwenConfig();
    for (const stateId of Object.keys(config.states || {})) {
      const result = resolveRuntimeBudgetPolicy(config, stateId, undefined);
      expect(
        result,
        `resolveRuntimeBudgetPolicy must be undefined for state "${stateId}" (no budget at any scope)`
      ).toBeUndefined();
    }
  });

  it('resolveRuntimeBudgetPolicy returns undefined for every declared state+action pair', () => {
    const config = loadCerdiwenConfig();
    for (const [stateId, state] of Object.entries(config.states || {})) {
      const s = state as { actions?: Array<{ id?: string }> };
      for (const action of s.actions ?? []) {
        const actionId = action.id ?? '';
        const result = resolveRuntimeBudgetPolicy(config, stateId, actionId);
        expect(
          result,
          `resolveRuntimeBudgetPolicy must be undefined for state "${stateId}" action "${actionId}" (no budget at any scope)`
        ).toBeUndefined();
      }
    }
  });

  it('resolveRuntimeBudgetPolicy returns undefined when called with a synthetic unknown state', () => {
    const config = loadCerdiwenConfig();
    const result = resolveRuntimeBudgetPolicy(config, '__nonexistent_state__', '__nonexistent_action__');
    expect(result, 'resolveRuntimeBudgetPolicy must return undefined for unknown state/action').toBeUndefined();
  });
});
