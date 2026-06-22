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
        },
      });
      const report = await runStartupLint(args);
      expect(report.reportPath).toBe(startupLintReportPath(projectRoot));
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
