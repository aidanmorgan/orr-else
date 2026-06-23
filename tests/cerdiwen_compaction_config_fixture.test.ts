/**
 * cerdiwen_compaction_config_fixture.test.ts — pi-experiment-6q0y.38
 *
 * GOAL
 * ----
 * Prove that cerdiwen's harness.yaml compaction declarations are correct via
 * the real ConfigLoader / ConfigValidator startup-lint path.
 *
 * AC1/AC2: The Implementation state opts into deterministic compaction with
 *   compactionSummary.enabled:true + compactionRoute:CONTEXT_RESTART while all
 *   other non-opt-in states retain default Pi.dev autocompaction behaviour.
 * AC6: Negative mutation — a bogus compactionRoute or compactionFallback without
 *   compactionSummary makes ConfigLoader.load() throw, proving the gate is
 *   load-bearing (not vacuous).
 *
 * DESIGN
 * ------
 * - Block 1: harness.yaml guard.
 * - Block 2: real cerdiwen config lints clean as-is (no compaction blockers).
 * - Block 3: Implementation state declares compactionSummary.enabled:true with
 *   compactionRoute CONTEXT_RESTART, and compactionFallback.enabled:true with
 *   correct thresholds.
 * - Block 4: Non-opt-in states have NO compactionSummary / compactionFallback.
 * - Block 5: Negative mutations — prove the gate is load-bearing.
 *
 * ISOLATION
 * ---------
 * Mutation tests write patched YAML to a tmp file and load from there. The real
 * cerdiwen harness.yaml is read-only (never mutated). Every tmp file is cleaned up.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';

// ---------------------------------------------------------------------------
// Cerdiwen paths
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_HARNESS = path.join(CERDIWEN_ROOT, 'harness.yaml');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function loadCerdiwenConfig(): HarnessConfig {
  if (!fs.existsSync(CERDIWEN_HARNESS)) {
    throw new Error(
      `[cerdiwen_compaction_config_fixture] cerdiwen harness.yaml missing at ${CERDIWEN_HARNESS}. ` +
      `This test is load-bearing — the file MUST exist.`
    );
  }
  const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
  return loader.load(CERDIWEN_HARNESS);
}

/**
 * Read, patch, and write a temp harness.yaml in a temp dir, then load it
 * with CERDIWEN_ROOT as the project root so relative paths (checklists, prompts)
 * resolve correctly. Returns the loaded config (or throws if validation fails).
 * Cleans up the tmp file on return.
 */
function loadPatchedConfig(
  patcher: (parsed: Record<string, unknown>) => void
): HarnessConfig {
  const raw = fs.readFileSync(CERDIWEN_HARNESS, 'utf8');
  const parsed = yaml.parse(raw) as Record<string, unknown>;
  patcher(parsed);
  const tmpDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'cerdiwen-compaction-fixture-'))
  );
  const tmpYaml = path.join(tmpDir, 'harness.yaml');
  try {
    fs.writeFileSync(tmpYaml, yaml.stringify(parsed));
    // Use CERDIWEN_ROOT as projectRoot so relative file references (checklists,
    // prompts) still resolve — only the harness.yaml itself comes from tmpDir.
    const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
    return loader.load(tmpYaml);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Block 1 — harness.yaml guard
// ---------------------------------------------------------------------------

describe('cerdiwen compaction config fixture: harness.yaml guard (6q0y.38)', () => {
  it('cerdiwen harness.yaml exists on disk', () => {
    expect(fs.existsSync(CERDIWEN_HARNESS)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Block 2 — real cerdiwen config lints clean as-is
// ---------------------------------------------------------------------------

describe('cerdiwen compaction config fixture: config lints clean (6q0y.38)', () => {
  it('ConfigLoader.load() does not throw for the real cerdiwen harness.yaml', () => {
    expect(() => loadCerdiwenConfig()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Block 3 — Implementation state declares compaction opt-in
// ---------------------------------------------------------------------------

describe('cerdiwen compaction config fixture: Implementation state opt-in (6q0y.38)', () => {
  it('Implementation state has compactionSummary.enabled:true', () => {
    const config = loadCerdiwenConfig();
    const impl = (config.states as Record<string, unknown>)['Implementation'] as Record<string, unknown> | undefined;
    expect(impl, 'Implementation state must exist in config').toBeTruthy();
    const cs = impl!['compactionSummary'] as Record<string, unknown> | undefined;
    expect(cs, 'Implementation.compactionSummary must be declared').toBeTruthy();
    expect(cs!['enabled']).toBe(true);
  });

  it('Implementation state has compactionRoute: CONTEXT_RESTART', () => {
    const config = loadCerdiwenConfig();
    const impl = (config.states as Record<string, unknown>)['Implementation'] as Record<string, unknown>;
    const cs = impl['compactionSummary'] as Record<string, unknown>;
    expect((cs['compactionRoute'] as string).toUpperCase()).toBe('CONTEXT_RESTART');
  });

  it('Implementation state has compactionFallback.enabled:true with correct thresholds', () => {
    const config = loadCerdiwenConfig();
    const impl = (config.states as Record<string, unknown>)['Implementation'] as Record<string, unknown>;
    const cf = impl['compactionFallback'] as Record<string, unknown> | undefined;
    expect(cf, 'Implementation.compactionFallback must be declared').toBeTruthy();
    expect(cf!['enabled']).toBe(true);
    const warnThreshold = cf!['warnThreshold'] as number;
    const autoThreshold = cf!['autoThreshold'] as number;
    expect(typeof warnThreshold).toBe('number');
    expect(warnThreshold).toBeGreaterThanOrEqual(1);
    expect(typeof autoThreshold).toBe('number');
    expect(autoThreshold).toBeGreaterThan(warnThreshold);
  });
});

// ---------------------------------------------------------------------------
// Block 4 — Non-opt-in states have NO compactionSummary / compactionFallback
// ---------------------------------------------------------------------------

describe('cerdiwen compaction config fixture: non-opt-in states (6q0y.38)', () => {
  it('RequirementsAnalysis state has no compactionSummary (default Pi.dev autocompaction)', () => {
    const config = loadCerdiwenConfig();
    const state = (config.states as Record<string, unknown>)['RequirementsAnalysis'] as Record<string, unknown> | undefined;
    expect(state, 'RequirementsAnalysis state must exist').toBeTruthy();
    expect(state!['compactionSummary']).toBeUndefined();
    expect(state!['compactionFallback']).toBeUndefined();
  });

  it('Planning state has no compactionSummary (default Pi.dev autocompaction)', () => {
    const config = loadCerdiwenConfig();
    const state = (config.states as Record<string, unknown>)['Planning'] as Record<string, unknown> | undefined;
    expect(state, 'Planning state must exist').toBeTruthy();
    expect(state!['compactionSummary']).toBeUndefined();
    expect(state!['compactionFallback']).toBeUndefined();
  });

  it('AdversarialPostReview state has no compactionSummary (default Pi.dev autocompaction)', () => {
    const config = loadCerdiwenConfig();
    const state = (config.states as Record<string, unknown>)['AdversarialPostReview'] as Record<string, unknown> | undefined;
    expect(state, 'AdversarialPostReview state must exist').toBeTruthy();
    expect(state!['compactionSummary']).toBeUndefined();
    expect(state!['compactionFallback']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Block 5 — Negative mutations (gate is load-bearing)
// ---------------------------------------------------------------------------

describe('cerdiwen compaction config fixture: negative mutations prove gate is load-bearing (6q0y.38)', () => {
  it('NEGATIVE: bogus compactionRoute not in declared vocabulary throws at load()', () => {
    expect(() =>
      loadPatchedConfig((parsed) => {
        const states = parsed['states'] as Record<string, Record<string, unknown>>;
        states['Implementation']['compactionSummary'] = {
          enabled: true,
          compactionRoute: 'BOGUS_NONEXISTENT_OUTCOME',
        };
      })
    ).toThrow(/compactionRoute.*BOGUS_NONEXISTENT_OUTCOME.*absent/i);
  });

  it('NEGATIVE: compactionFallback.enabled:true without compactionSummary throws at load()', () => {
    expect(() =>
      loadPatchedConfig((parsed) => {
        const states = parsed['states'] as Record<string, Record<string, unknown>>;
        // Remove compactionSummary but keep compactionFallback.enabled:true
        delete states['Implementation']['compactionSummary'];
        states['Implementation']['compactionFallback'] = {
          enabled: true,
          warnThreshold: 2,
          autoThreshold: 4,
        };
      })
    ).toThrow(/compactionFallback\.enabled.*true.*compactionSummary/i);
  });

  it('NEGATIVE: removing the bogus compactionRoute restores load() success (mutation-check confirms gate is the cause)', () => {
    // Removing the bad route (restoring valid CONTEXT_RESTART) should load fine.
    expect(() =>
      loadPatchedConfig((parsed) => {
        const states = parsed['states'] as Record<string, Record<string, unknown>>;
        states['Implementation']['compactionSummary'] = {
          enabled: true,
          compactionRoute: 'CONTEXT_RESTART',
        };
      })
    ).not.toThrow();
  });
});
