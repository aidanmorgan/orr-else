/**
 * startup_lint.test.ts — pi-experiment-1elr.1
 *
 * Unit tests for StartupLint: report shape, blockers populated on a failing
 * check, reportPath written, success path returns ok:true and records
 * HARNESS_STARTUP_LINT_SUCCEEDED, failure path records HARNESS_STARTUP_LINT_FAILED.
 *
 * All check functions are injectable via the checks parameter, so no real
 * catalog/schema/tool/probe side effects occur in these tests.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import {
  runStartupLint,
  startupLintReportPath,
  type StartupLintArgs,
} from '../src/core/StartupLint.js';
import { DomainEventName } from '../src/constants/domain.js';
import { buildToolSurfaceCatalog } from '../src/core/ToolSurfaceCatalog.js';
import { ProjectToolType } from '../src/constants/domain.js';

// ---------------------------------------------------------------------------
// Fake EventStore
// ---------------------------------------------------------------------------

function fakeEventStore() {
  const recorded: Array<{ type: string; data: Record<string, unknown> }> = [];
  return {
    recorded,
    record: async (type: string, data: Record<string, unknown>) => {
      recorded.push({ type, data });
    }
  };
}

// ---------------------------------------------------------------------------
// Fake verifier registry (always has any tool)
// ---------------------------------------------------------------------------

const alwaysHasVerifier = { has: (_name: string) => true };
const neverHasVerifier = { has: (_name: string) => false };

// ---------------------------------------------------------------------------
// Minimal args builder
// ---------------------------------------------------------------------------

function makeArgs(overrides: Partial<StartupLintArgs> & { projectRoot: string }): StartupLintArgs {
  return {
    startupConfig: { settings: { startState: 'Start', eventStore: { enabled: true } }, states: {} } as any,
    catalog: undefined,
    schemaRegistry: {} as any,
    knownSchemaInventory: new Set<string>(),
    verifierRegistry: alwaysHasVerifier,
    configPath: '/fake/harness.yaml',
    projectRoot: overrides.projectRoot,
    eventStore: fakeEventStore() as any,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('startupLintReportPath', () => {
  it('returns <projectRoot>/.pi/startup-lint-report.json', () => {
    const p = startupLintReportPath('/my/project');
    expect(p).toBe('/my/project/.pi/startup-lint-report.json');
  });
});

describe('runStartupLint — success path', () => {
  it('returns ok:true and empty blockers when all checks pass', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const store = fakeEventStore();
      const args = makeArgs({
        projectRoot,
        eventStore: store as any,
        checks: {
          checkCatalogValid: () => { /* pass */ },
          checkSchemaRegistryValid: () => { /* pass */ },
          checkToolSchemaContractsValid: () => { /* pass */ },
          checkPromptSurfaceValid: () => { /* pass */ },
          checkRequiredToolVerifiers: () => { /* pass */ },
          checkStartupProbeAdmission: async () => { /* pass */ },
          checkBoundaryInventoryConforming: () => { /* pass */ },
          checkProjectTrustConforming: () => { /* pass */ },
          checkExecutionBoundaryConforming: () => { /* pass */ },
        },
      });
      const report = await runStartupLint(args);
      expect(report.ok).toBe(true);
      expect(report.blockers).toHaveLength(0);
      expect(report.reportPath).toBe(startupLintReportPath(projectRoot));
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('records HARNESS_STARTUP_LINT_SUCCEEDED on success', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const store = fakeEventStore();
      const args = makeArgs({
        projectRoot,
        eventStore: store as any,
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
          checkExecutionBoundaryConforming: () => {},
        },
      });
      await runStartupLint(args);
      const ev = store.recorded.find(e => e.type === DomainEventName.HARNESS_STARTUP_LINT_SUCCEEDED);
      expect(ev).toBeDefined();
      expect(ev!.data.reportPath).toBe(startupLintReportPath(projectRoot));
      expect(typeof ev!.data.checkCount).toBe('number');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('writes a JSON report file on success', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const args = makeArgs({
        projectRoot,
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
          checkExecutionBoundaryConforming: () => {},
        },
      });
      await runStartupLint(args);
      const reportPath = startupLintReportPath(projectRoot);
      expect(fs.existsSync(reportPath)).toBe(true);
      const contents = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      expect(contents.ok).toBe(true);
      expect(Array.isArray(contents.blockers)).toBe(true);
      expect(contents.blockers).toHaveLength(0);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('runStartupLint — failure path', () => {
  it('returns ok:false and populates blockers when a check throws', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const args = makeArgs({
        projectRoot,
        checks: {
          checkCatalogValid: () => { throw new Error('duplicate tool: foo'); },
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
        },
      });
      const report = await runStartupLint(args);
      expect(report.ok).toBe(false);
      expect(report.blockers.length).toBeGreaterThanOrEqual(1);
      expect(report.blockers[0].ruleCode).toBe('CATALOG_VALID');
      expect(report.blockers[0].message).toContain('duplicate tool: foo');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('collects all blockers (does not short-circuit on first failure)', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const args = makeArgs({
        projectRoot,
        checks: {
          checkCatalogValid: () => { throw new Error('catalog error'); },
          checkSchemaRegistryValid: () => { throw new Error('schema error'); },
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
        },
      });
      const report = await runStartupLint(args);
      expect(report.ok).toBe(false);
      expect(report.blockers.length).toBeGreaterThanOrEqual(2);
      const codes = report.blockers.map(b => b.ruleCode);
      expect(codes).toContain('CATALOG_VALID');
      expect(codes).toContain('SCHEMA_REGISTRY_VALID');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('records HARNESS_STARTUP_LINT_FAILED on failure', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const store = fakeEventStore();
      const args = makeArgs({
        projectRoot,
        eventStore: store as any,
        checks: {
          checkCatalogValid: () => { throw new Error('catalog broken'); },
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
        },
      });
      await runStartupLint(args);
      const ev = store.recorded.find(e => e.type === DomainEventName.HARNESS_STARTUP_LINT_FAILED);
      expect(ev).toBeDefined();
      expect(ev!.data.reportPath).toBe(startupLintReportPath(projectRoot));
      expect(typeof ev!.data.blockerCount).toBe('number');
      expect((ev!.data.blockerCount as number)).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('writes a JSON report file with blockers on failure', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const args = makeArgs({
        projectRoot,
        checks: {
          checkCatalogValid: () => { throw new Error('catalog borked'); },
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
        },
      });
      await runStartupLint(args);
      const reportPath = startupLintReportPath(projectRoot);
      expect(fs.existsSync(reportPath)).toBe(true);
      const contents = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      expect(contents.ok).toBe(false);
      expect(Array.isArray(contents.blockers)).toBe(true);
      expect(contents.blockers.length).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('collects async probe admission failure as a blocker', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const args = makeArgs({
        projectRoot,
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => { throw new Error('probe denied: my_tool'); },
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
        },
      });
      const report = await runStartupLint(args);
      expect(report.ok).toBe(false);
      const probeBlocker = report.blockers.find(b => b.ruleCode === 'STARTUP_PROBE_ADMISSION');
      expect(probeBlocker).toBeDefined();
      expect(probeBlocker!.message).toContain('probe denied');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('runStartupLint — reportPath invariant', () => {
  it('reportPath in return value matches startupLintReportPath(projectRoot)', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const args = makeArgs({
        projectRoot,
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
        },
      });
      const report = await runStartupLint(args);
      expect(report.reportPath).toBe(startupLintReportPath(projectRoot));
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// dsm2.5: BOUNDARY_INVENTORY_CONFORMING blocker tests
// ---------------------------------------------------------------------------

describe('runStartupLint — BOUNDARY_INVENTORY_CONFORMING (dsm2.5)', () => {
  it('produces a BOUNDARY_INVENTORY_CONFORMING blocker when checkBoundaryInventoryConforming throws', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const args = makeArgs({
        projectRoot,
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {
            throw new Error('[BCI_UNCOVERED_ACTION] action-missing-entry');
          },
          checkProjectTrustConforming: () => {},
        },
      });
      const report = await runStartupLint(args);
      expect(report.ok).toBe(false);
      const bciBlocker = report.blockers.find(b => b.ruleCode === 'BOUNDARY_INVENTORY_CONFORMING');
      expect(bciBlocker).toBeDefined();
      expect(bciBlocker!.source).toBe('assertBoundaryInventoryConforming');
      expect(bciBlocker!.message).toContain('BCI_UNCOVERED_ACTION');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('BOUNDARY_INVENTORY_CONFORMING blocker produces ok:false path with HARNESS_STARTUP_LINT_FAILED', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const store = fakeEventStore();
      const args = makeArgs({
        projectRoot,
        eventStore: store as any,
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {
            throw new Error('[BCI_OPEN_BY_ACCIDENT] test.open.byaccident');
          },
          checkProjectTrustConforming: () => {},
        },
      });
      const report = await runStartupLint(args);
      expect(report.ok).toBe(false);
      // HARNESS_STARTUP_LINT_FAILED must be recorded; HARNESS_STARTUP_LINT_SUCCEEDED must NOT be
      const failed = store.recorded.find(e => e.type === DomainEventName.HARNESS_STARTUP_LINT_FAILED);
      const succeeded = store.recorded.find(e => e.type === DomainEventName.HARNESS_STARTUP_LINT_SUCCEEDED);
      expect(failed).toBeDefined();
      expect(succeeded).toBeUndefined();
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('blocker message contains compact rule code and schema id (no raw payload)', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')));
    try {
      const args = makeArgs({
        projectRoot,
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {
            throw new Error('[BCI_UNCOVERED_TOOL] my_tool_name\n[BCI_UNCOVERED_ACTION] my_action_id');
          },
          checkProjectTrustConforming: () => {},
        },
      });
      const report = await runStartupLint(args);
      expect(report.ok).toBe(false);
      const bciBlocker = report.blockers.find(b => b.ruleCode === 'BOUNDARY_INVENTORY_CONFORMING');
      expect(bciBlocker).toBeDefined();
      // message contains compact codes
      expect(bciBlocker!.message).toContain('BCI_UNCOVERED_TOOL');
      expect(bciBlocker!.message).toContain('BCI_UNCOVERED_ACTION');
      // subject is the rule code itself (not a raw payload body)
      expect(bciBlocker!.subject).toBe('BOUNDARY_INVENTORY_CONFORMING');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// zog2.14: MCP_EXPOSURE_POLICY wiring tests (orphaned-enforcement guard)
// ---------------------------------------------------------------------------

describe('runStartupLint — zog2.14 MCP_EXPOSURE_POLICY wiring', () => {
  it('MCP_EXPOSURE_POLICY appears in the report rule list on success', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-mcp-')));
    try {
      const store = fakeEventStore();
      const args = makeArgs({
        projectRoot,
        eventStore: store as any,
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
          checkExecutionBoundaryConforming: () => {},
          checkMcpExposurePolicy: () => {}, // pass
        },
      });
      const report = await runStartupLint(args);
      expect(report.ok).toBe(true);
      // The check fires successfully (no blockers for the policy rule)
      expect(report.blockers.filter(b => b.ruleCode === 'MCP_EXPOSURE_POLICY')).toHaveLength(0);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('MCP_EXPOSURE_POLICY produces a blocker when an MCP tool omits exposureMode (orphaned-enforcement guard)', async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-mcp-')));
    try {
      const store = fakeEventStore();
      const args = makeArgs({
        projectRoot,
        eventStore: store as any,
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
          checkExecutionBoundaryConforming: () => {},
          // Simulate an MCP tool that omits exposureMode — the real check would throw
          checkMcpExposurePolicy: () => {
            throw new Error('[MISSING_EXPOSURE_MODE] my_mcp_tool: MCP tool missing exposureMode');
          },
        },
      });
      const report = await runStartupLint(args);
      expect(report.ok).toBe(false);
      const mcpBlocker = report.blockers.find(b => b.ruleCode === 'MCP_EXPOSURE_POLICY');
      expect(mcpBlocker).toBeDefined();
      expect(mcpBlocker!.source).toBe('assertMcpExposureValid');
      expect(mcpBlocker!.message).toContain('MISSING_EXPOSURE_MODE');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('MCP_EXPOSURE_POLICY wiring: real assertMcpExposureValid blocks when type:mcp tool omits exposureMode (no injected mock)', async () => {
    // This test exercises the REAL assertMcpExposureValid (no checkMcpExposurePolicy override).
    // It builds a real catalog with a type:mcp tool that omits exposureMode, injects it via
    // startupConfig + catalog, and lets the default check path run.
    // If the real check is unwired or broken this test will go red.
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-mcp-real-')));
    try {
      const store = fakeEventStore();

      // Build a config with a type:mcp tool that has NO exposureMode
      const startupConfig = {
        settings: { startState: 'Start', eventStore: { enabled: true } },
        states: {},
        tools: [
          { name: 'bad_mcp_tool', type: ProjectToolType.MCP, server: 'test-server' },
        ],
      } as any;
      const catalog = buildToolSurfaceCatalog(startupConfig, [], []);

      const args = makeArgs({
        projectRoot,
        eventStore: store as any,
        startupConfig,
        catalog,
        // Inject all other checks as pass-through except checkMcpExposurePolicy
        // (not overridden — the real default implementation runs)
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
          checkExecutionBoundaryConforming: () => {},
          checkGateSatisfyingNativeToolContracts: () => {},
          // checkMcpExposurePolicy is NOT overridden — the real check runs
        },
      });
      const report = await runStartupLint(args);
      // The real assertMcpExposureValid must have fired and produced a blocker
      expect(report.ok).toBe(false);
      const mcpBlocker = report.blockers.find(b => b.ruleCode === 'MCP_EXPOSURE_POLICY');
      expect(mcpBlocker).toBeDefined();
      // The blocker message must mention MISSING_EXPOSURE_MODE from the real check
      expect(mcpBlocker!.message).toContain('MISSING_EXPOSURE_MODE');
      expect(mcpBlocker!.message).toContain('bad_mcp_tool');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 1elr.5: warnings-surfacing loop is load-bearing
// ---------------------------------------------------------------------------

describe('runStartupLint — warnings-surfacing loop (1elr.5)', () => {
  it('optional asset warning flows into report.warnings with ruleCode, message, sourcePath, remediation', async () => {
    // Drive an optional/warning-level asset-readiness result through the default
    // checkProjectAssetReadiness path (NOT injected) by configuring a harness with
    // settings.artifacts.baseDir pointing to a non-existent path and injecting a
    // fsPort that makes the coordinator extension exist but the artifact dir not.
    // The MISSING_ARTIFACT_BASE_DIR warning must appear in report.warnings.
    // This test is load-bearing: removing the warnings loop in StartupLint.ts
    // would cause it to fail.
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-warnings-')));
    const fakeCoordPath = '/fake/extension.js';
    const fakeArtifactDir = '/fake/artifact/base';

    const startupConfig = {
      settings: {
        startState: 'Start',
        eventStore: { enabled: true },
        artifacts: { baseDir: fakeArtifactDir },
      },
      states: {},
    } as any;

    // fsPort: coordinator extension exists; artifact dir does not.
    const fsPort = {
      existsSync: (p: string) => p === fakeCoordPath,
    };

    try {
      const store = fakeEventStore();
      const args = makeArgs({
        projectRoot,
        startupConfig,
        eventStore: store as any,
        coordinatorExtensionPath: fakeCoordPath,
        fsPort,
        // All checks injected as pass-through EXCEPT checkProjectAssetReadiness,
        // which runs the real default implementation (not overridden here).
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
          checkGateSatisfyingNativeToolContracts: () => {},
          checkBoundaryInventoryConforming: () => {},
          checkProjectTrustConforming: () => {},
          checkExecutionBoundaryConforming: () => {},
          checkBackendReadinessAdmission: async () => {},
          checkMcpExposurePolicy: () => {},
          checkRequiredToolContract: () => {},
          // checkProjectAssetReadiness NOT injected — the default implementation runs
        },
      });

      const report = await runStartupLint(args);

      // The artifact dir warning is non-fatal; ok must still be true.
      expect(report.ok).toBe(true);
      expect(report.blockers).toHaveLength(0);

      // The warnings-surfacing loop must have placed the MISSING_ARTIFACT_BASE_DIR entry.
      const artifactWarn = report.warnings.find(w => w.ruleCode === 'MISSING_ARTIFACT_BASE_DIR');
      expect(artifactWarn).toBeDefined();
      expect(artifactWarn!.message).toContain(fakeArtifactDir);
      // sourcePath and remediation must be populated (1elr.5 finding 1: not type-only).
      expect(artifactWarn!.sourcePath).toBe(fakeArtifactDir);
      expect(typeof artifactWarn!.remediation).toBe('string');
      expect(artifactWarn!.remediation!.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
