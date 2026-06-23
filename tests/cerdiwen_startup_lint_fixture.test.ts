/**
 * cerdiwen_startup_lint_fixture.test.ts — pi-experiment-1elr.5
 *
 * GOAL
 * ----
 * Prove that runStartupLint with static checks produces a valid report shape
 * against the real cerdiwen consumer config (observed fixture).
 *
 * This is an OBSERVED fixture — cerdiwen is NOT edited. The test exercises the
 * same static admission rules that the lint CLI uses (schema-registry-free checks
 * only), proving the report structure is correct.
 *
 * GUARDS
 * ------
 * 1. harness.yaml exists at the cerdiwen root.
 * 2. Report shape: ok, blockers, warnings, configPath, projectRoot are all present.
 * 3. Negative golden fixture: injecting a catalog failure → ok:false, CATALOG_VALID blocker.
 * 4. Mutation check: the injected catalog failure is the cause (removing it → ok:true).
 *
 * DESIGN
 * ------
 * Uses:
 *   - Real ConfigLoader to load cerdiwen's actual harness.yaml.
 *   - Real buildToolSurfaceCatalog (static — no runtime catalog).
 *   - Injectable checks (all non-static checks skipped, same as lint CLI).
 *   - No cerdiwen edits — cerdiwen is observed only.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { runStartupLint, startupLintReportPath } from '../src/core/StartupLint.js';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { buildToolSurfaceCatalog } from '../src/core/ToolSurfaceCatalog.js';
import { SchemaRegistry } from '../src/core/SchemaRegistry.js';
import type { StartupLintArgs } from '../src/core/StartupLint.js';

// ---------------------------------------------------------------------------
// Cerdiwen paths
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_HARNESS = path.join(CERDIWEN_ROOT, 'harness.yaml');

// ---------------------------------------------------------------------------
// No-op EventStore
// ---------------------------------------------------------------------------

function noopEventStore() {
  return {
    record: async (_type: string, _data: Record<string, unknown>) => { /* no-op */ },
  } as import('../src/core/EventStore.js').EventStore;
}

// ---------------------------------------------------------------------------
// Static-checks-only overrides (same as lint CLI)
// ---------------------------------------------------------------------------

const staticOnlyChecks: StartupLintArgs['checks'] = {
  checkSchemaRegistryValid: () => { /* no schema registry */ },
  checkToolSchemaContractsValid: () => { /* no schema registry */ },
  checkGateSatisfyingNativeToolContracts: () => { /* no schema registry */ },
  checkBoundaryInventoryConforming: () => { /* no schema registry */ },
  checkRequiredToolVerifiers: () => { /* no verifiers */ },
  checkRequiredToolContract: () => { /* no verifiers */ },
  checkStartupProbeAdmission: async () => { /* no probes */ },
  checkProjectAssetReadiness: async () => { /* no extension path */ },
  checkBackendReadinessAdmission: async () => { /* no backends */ },
  checkMcpExposurePolicy: () => { /* no backends */ },
  checkProjectTrustConforming: () => { /* no policy files */ },
  checkExecutionBoundaryConforming: () => { /* no policy files */ },
};

// ---------------------------------------------------------------------------
// Helper to load cerdiwen config
// ---------------------------------------------------------------------------

function loadCerdiwenConfig() {
  if (!fs.existsSync(CERDIWEN_HARNESS)) {
    throw new Error(
      `[cerdiwen_startup_lint_fixture] cerdiwen harness.yaml missing: ${CERDIWEN_HARNESS}. ` +
      `This test is load-bearing — the file MUST exist.`
    );
  }
  const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
  return loader.load(CERDIWEN_HARNESS);
}

// ---------------------------------------------------------------------------
// Block 1 — harness.yaml guard
// ---------------------------------------------------------------------------

describe('cerdiwen startup lint fixture: harness.yaml guard (1elr.5)', () => {
  it('cerdiwen harness.yaml exists on disk', () => {
    expect(fs.existsSync(CERDIWEN_HARNESS)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Block 2 — Report shape: static checks pass, report has all 1elr.5 fields
// ---------------------------------------------------------------------------

describe('cerdiwen startup lint fixture: report shape (1elr.5)', () => {
  it('runStartupLint with static-only checks produces a valid report shape', async () => {
    const config = loadCerdiwenConfig();
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const schemaRegistry = new SchemaRegistry();
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cerdiwen-lint-fixture-')));

    try {
      const report = await runStartupLint({
        startupConfig: config,
        catalog,
        schemaRegistry,
        knownSchemaInventory: new Set<string>(),
        verifierRegistry: { has: () => false },
        configPath: CERDIWEN_HARNESS,
        projectRoot: tmpDir,
        eventStore: noopEventStore() as any,
        checks: staticOnlyChecks,
      });

      // Report must have all 1elr.5 fields
      expect(typeof report.ok).toBe('boolean');
      expect(Array.isArray(report.blockers)).toBe(true);
      expect(Array.isArray(report.warnings)).toBe(true);
      expect(report.configPath).toBe(CERDIWEN_HARNESS);
      expect(report.projectRoot).toBe(tmpDir);
      expect(typeof report.reportPath).toBe('string');

      // Static checks pass (catalog valid, prompt surface valid)
      if (!report.ok) {
        const blockerDetails = report.blockers.map(b => `  [${b.ruleCode}] ${b.message}`).join('\n');
        throw new Error(
          `runStartupLint produced ${report.blockers.length} unexpected blocker(s) for cerdiwen:\n${blockerDetails}`
        );
      }
      expect(report.ok).toBe(true);
      expect(report.blockers).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('written JSON report includes configPath, projectRoot, warnings', async () => {
    const config = loadCerdiwenConfig();
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const schemaRegistry = new SchemaRegistry();
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cerdiwen-lint-json-')));

    try {
      await runStartupLint({
        startupConfig: config,
        catalog,
        schemaRegistry,
        knownSchemaInventory: new Set<string>(),
        verifierRegistry: { has: () => false },
        configPath: CERDIWEN_HARNESS,
        projectRoot: tmpDir,
        eventStore: noopEventStore() as any,
        checks: staticOnlyChecks,
      });

      const reportPath = startupLintReportPath(tmpDir);
      expect(fs.existsSync(reportPath)).toBe(true);
      const contents = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as Record<string, unknown>;

      expect(contents['configPath']).toBe(CERDIWEN_HARNESS);
      expect(contents['projectRoot']).toBe(tmpDir);
      expect(Array.isArray(contents['warnings'])).toBe(true);
      expect(typeof contents['ok']).toBe('boolean');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Block 3 — Negative golden fixture: injected catalog failure → ok:false
// ---------------------------------------------------------------------------

describe('cerdiwen startup lint fixture: negative golden fixture (1elr.5)', () => {
  it('injecting a CATALOG_VALID failure produces ok:false with CATALOG_VALID blocker', async () => {
    const config = loadCerdiwenConfig();
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const schemaRegistry = new SchemaRegistry();
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cerdiwen-lint-neg-')));

    try {
      const report = await runStartupLint({
        startupConfig: config,
        catalog,
        schemaRegistry,
        knownSchemaInventory: new Set<string>(),
        verifierRegistry: { has: () => false },
        configPath: CERDIWEN_HARNESS,
        projectRoot: tmpDir,
        eventStore: noopEventStore() as any,
        checks: {
          ...staticOnlyChecks,
          // Inject a synthetic catalog failure — the negative golden fixture
          checkCatalogValid: () => { throw new Error('[NEGATIVE_GOLDEN] cerdiwen catalog sentinel failure'); },
        },
      });

      // Negative golden: ok must be false
      expect(report.ok).toBe(false);
      const catalogBlocker = report.blockers.find(b => b.ruleCode === 'CATALOG_VALID');
      expect(catalogBlocker).toBeDefined();
      expect(catalogBlocker!.message).toContain('NEGATIVE_GOLDEN');
      expect(catalogBlocker!.message).toContain('cerdiwen catalog sentinel failure');

      // The written JSON must also reflect ok:false
      const contents = JSON.parse(fs.readFileSync(startupLintReportPath(tmpDir), 'utf8')) as Record<string, unknown>;
      expect(contents['ok']).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Block 4 — Mutation check: removing the injection restores ok:true
// ---------------------------------------------------------------------------

describe('cerdiwen startup lint fixture: mutation check (1elr.5)', () => {
  it('removing the injected failure restores ok:true (confirms injection is the cause)', async () => {
    const config = loadCerdiwenConfig();
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const schemaRegistry = new SchemaRegistry();
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cerdiwen-lint-mut-')));

    try {
      const report = await runStartupLint({
        startupConfig: config,
        catalog,
        schemaRegistry,
        knownSchemaInventory: new Set<string>(),
        verifierRegistry: { has: () => false },
        configPath: CERDIWEN_HARNESS,
        projectRoot: tmpDir,
        eventStore: noopEventStore() as any,
        checks: staticOnlyChecks, // No injected failure — real static checks only
      });

      // Mutation check: without the injection, ok must be true
      expect(report.ok).toBe(true);
      expect(report.blockers).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
