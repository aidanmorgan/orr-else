/**
 * startup_lint_command.test.ts — pi-experiment-1elr.5
 *
 * Tests for `orr-else lint` CLI command and the runLint function.
 *
 * Tests:
 *   1. Valid config → exit 0, report has ok:true, blockers:[], warnings:[].
 *   2. Report JSON includes configPath, projectRoot, warnings fields.
 *   3. Determinism — run twice on same config → byte-identical JSON.
 *   4. Config admission failure → exit 1 with diagnostic.
 *   5. No Supervisor import in lint.ts (no-op eventStore, no runtime preflight).
 *   6. Negative golden fixture: blockers produce ok:false and exit 1.
 *   7. Mutation check: a catalog blocker with a synthetic catalog failure produces
 *      a CATALOG_VALID blocker in the report.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLint, registerLintCommand } from '../src/bin/lint.js';
import {
  runStartupLint,
  startupLintReportPath,
  type StartupLintArgs,
} from '../src/core/StartupLint.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// No-op EventStore (same as in lint.ts, for unit tests calling runStartupLint)
// ---------------------------------------------------------------------------

function noopEventStore() {
  return {
    record: async (_type: string, _data: Record<string, unknown>) => { /* no-op */ },
  } as import('../src/core/EventStore.js').EventStore;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function writeMinimalV1Fixture(tmpDir: string): string {
  const harnessPath = path.join(tmpDir, 'harness.yaml');
  fs.writeFileSync(harnessPath, `
settings:
  startState: Start
  eventStore:
    enabled: true
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Start:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "do work"
    actions:
      - id: a1
        type: prompt
    transitions: { SUCCESS: done, FAILURE: Start, BLOCKED: Start }
`);
  return harnessPath;
}

function makeArgs(overrides: Partial<StartupLintArgs> & { projectRoot: string }): StartupLintArgs {
  return {
    startupConfig: { settings: { startState: 'Start', eventStore: { enabled: true } }, states: {} } as any,
    catalog: undefined,
    schemaRegistry: {} as any,
    knownSchemaInventory: new Set<string>(),
    verifierRegistry: { has: () => false },
    configPath: '/fake/harness.yaml',
    projectRoot: overrides.projectRoot,
    eventStore: noopEventStore() as any,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Valid config → exit 0, ok:true
// ---------------------------------------------------------------------------

describe('orr-else lint: valid config passes', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '1elr5-lint-valid-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runLint returns ok:true for a valid minimal config (unit)', async () => {
    const harnessPath = writeMinimalV1Fixture(tmpDir);
    // Capture the process exit to avoid test termination
    let exitCode: number | undefined;
    const origExit = process.exit;
    process.exit = ((code?: number) => { exitCode = code; }) as typeof process.exit;
    try {
      await runLint({ json: false, configPath: harnessPath, projectRoot: tmpDir });
    } finally {
      process.exit = origExit;
    }
    // A passing lint should not call process.exit(1) — exitCode stays undefined
    expect(exitCode).toBeUndefined();
  });

  it('report written to .pi/startup-lint-report.json with ok:true', async () => {
    const harnessPath = writeMinimalV1Fixture(tmpDir);
    const origExit = process.exit;
    process.exit = (() => {}) as typeof process.exit;
    try {
      await runLint({ json: false, configPath: harnessPath, projectRoot: tmpDir });
    } finally {
      process.exit = origExit;
    }
    const reportPath = startupLintReportPath(tmpDir);
    expect(fs.existsSync(reportPath)).toBe(true);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
    expect(report['ok']).toBe(true);
    expect(Array.isArray(report['blockers'])).toBe(true);
    expect((report['blockers'] as unknown[]).length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Report includes configPath, projectRoot, warnings fields
// ---------------------------------------------------------------------------

describe('orr-else lint: report shape (1elr.5 additions)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '1elr5-lint-shape-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('StartupLintReport includes configPath, projectRoot, warnings fields', async () => {
    const projectRoot = tmpDir;
    const report = await runStartupLint(makeArgs({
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
        checkProjectAssetReadiness: async () => {},
        checkBackendReadinessAdmission: async () => {},
        checkMcpExposurePolicy: () => {},
        checkRequiredToolContract: () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
      },
    }));

    expect(report.configPath).toBe('/fake/harness.yaml');
    expect(report.projectRoot).toBe(projectRoot);
    expect(Array.isArray(report.warnings)).toBe(true);
  });

  it('written JSON report file includes configPath, projectRoot, warnings', async () => {
    const projectRoot = tmpDir;
    await runStartupLint(makeArgs({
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
        checkProjectAssetReadiness: async () => {},
        checkBackendReadinessAdmission: async () => {},
        checkMcpExposurePolicy: () => {},
        checkRequiredToolContract: () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
      },
    }));

    const reportPath = startupLintReportPath(projectRoot);
    const contents = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
    expect(typeof contents['configPath']).toBe('string');
    expect(typeof contents['projectRoot']).toBe('string');
    expect(Array.isArray(contents['warnings'])).toBe(true);
  });

  it('blockers include configPath field when a check throws', async () => {
    const projectRoot = tmpDir;
    const report = await runStartupLint(makeArgs({
      projectRoot,
      configPath: '/test/harness.yaml',
      checks: {
        checkCatalogValid: () => { throw new Error('catalog broke'); },
        checkSchemaRegistryValid: () => {},
        checkToolSchemaContractsValid: () => {},
        checkPromptSurfaceValid: () => {},
        checkRequiredToolVerifiers: () => {},
        checkStartupProbeAdmission: async () => {},
        checkBoundaryInventoryConforming: () => {},
        checkProjectTrustConforming: () => {},
        checkExecutionBoundaryConforming: () => {},
        checkProjectAssetReadiness: async () => {},
        checkBackendReadinessAdmission: async () => {},
        checkMcpExposurePolicy: () => {},
        checkRequiredToolContract: () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
      },
    }));

    expect(report.ok).toBe(false);
    expect(report.blockers.length).toBeGreaterThanOrEqual(1);
    const catalogBlocker = report.blockers.find(b => b.ruleCode === 'CATALOG_VALID');
    expect(catalogBlocker).toBeDefined();
    expect(catalogBlocker!.configPath).toBe('/test/harness.yaml');
  });
});

// ---------------------------------------------------------------------------
// 3. Determinism
// ---------------------------------------------------------------------------

describe('orr-else lint: determinism', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '1elr5-lint-det-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('two runLint calls on the same config produce the same report JSON', async () => {
    const harnessPath = writeMinimalV1Fixture(tmpDir);
    const origExit = process.exit;
    process.exit = (() => {}) as typeof process.exit;
    try {
      await runLint({ json: true, configPath: harnessPath, projectRoot: tmpDir });
      const first = fs.readFileSync(startupLintReportPath(tmpDir), 'utf8');
      await runLint({ json: true, configPath: harnessPath, projectRoot: tmpDir });
      const second = fs.readFileSync(startupLintReportPath(tmpDir), 'utf8');
      expect(first).toBe(second);
    } finally {
      process.exit = origExit;
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Config admission failure
// ---------------------------------------------------------------------------

describe('orr-else lint: config admission failure', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '1elr5-lint-bad-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runLint calls process.exit(1) for invalid YAML', async () => {
    const badPath = path.join(tmpDir, 'bad.yaml');
    fs.writeFileSync(badPath, 'not: valid: yaml: !!!');
    let exitCode: number | undefined;
    const origExit = process.exit;
    process.exit = ((code?: number) => { exitCode = code; }) as typeof process.exit;
    try {
      await runLint({ json: false, configPath: badPath, projectRoot: tmpDir });
    } catch {
      // may throw after exit mock
    } finally {
      process.exit = origExit;
    }
    expect(exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 5. No Supervisor import in lint.ts
// ---------------------------------------------------------------------------

describe('orr-else lint: no Supervisor import (1elr.5 design constraint)', () => {
  it('lint.ts does not import Supervisor or V2SubstratePreflight', () => {
    const lintSrc = path.join(PROJECT_ROOT, 'src', 'bin', 'lint.ts');
    expect(fs.existsSync(lintSrc)).toBe(true);
    const source = fs.readFileSync(lintSrc, 'utf8');
    expect(source).not.toMatch(/from.*Supervisor/);
    expect(source).not.toMatch(/from.*V2SubstratePreflight/);
    expect(source).not.toMatch(/Supervisor\s*\.\s*start/);
  });
});

// ---------------------------------------------------------------------------
// 5b. Commander registration — registerLintCommand wires the lint subcommand
// ---------------------------------------------------------------------------

describe('orr-else lint: commander registration (registerLintCommand)', () => {
  it('registerLintCommand registers a "lint" subcommand on the given program', async () => {
    const { Command } = await import('commander');
    const program = new Command();
    program.exitOverride(); // prevent process.exit in tests
    registerLintCommand(program);
    const lintCmd = program.commands.find(c => c.name() === 'lint');
    expect(lintCmd).toBeDefined();
    expect(lintCmd!.description()).toMatch(/lint/i);
  });

  it('registerLintCommand "lint" subcommand has --json and --config options', async () => {
    const { Command } = await import('commander');
    const program = new Command();
    program.exitOverride();
    registerLintCommand(program);
    const lintCmd = program.commands.find(c => c.name() === 'lint');
    expect(lintCmd).toBeDefined();
    const optionNames = lintCmd!.options.map(o => o.long);
    expect(optionNames).toContain('--json');
    expect(optionNames).toContain('--config');
  });
});

// ---------------------------------------------------------------------------
// 6. Negative golden fixture: blockers → ok:false, exit 1
// ---------------------------------------------------------------------------

describe('orr-else lint: negative golden fixture (blockers → ok:false)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '1elr5-lint-neg-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('report has ok:false when a check throws (negative golden fixture)', async () => {
    const projectRoot = tmpDir;
    const report = await runStartupLint(makeArgs({
      projectRoot,
      checks: {
        checkCatalogValid: () => { throw new Error('[NEGATIVE_GOLDEN] catalog failure sentinel'); },
        checkSchemaRegistryValid: () => {},
        checkToolSchemaContractsValid: () => {},
        checkPromptSurfaceValid: () => {},
        checkRequiredToolVerifiers: () => {},
        checkStartupProbeAdmission: async () => {},
        checkBoundaryInventoryConforming: () => {},
        checkProjectTrustConforming: () => {},
        checkExecutionBoundaryConforming: () => {},
        checkProjectAssetReadiness: async () => {},
        checkBackendReadinessAdmission: async () => {},
        checkMcpExposurePolicy: () => {},
        checkRequiredToolContract: () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
      },
    }));

    // Negative golden fixture: ok must be false
    expect(report.ok).toBe(false);
    expect(report.blockers.length).toBeGreaterThanOrEqual(1);
    // The written report file must also reflect ok:false
    const reportPath = startupLintReportPath(projectRoot);
    const contents = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
    expect(contents['ok']).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 7. Mutation check: synthetic catalog failure → CATALOG_VALID blocker
// ---------------------------------------------------------------------------

describe('orr-else lint: mutation check (CATALOG_VALID blocker)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '1elr5-lint-mut-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('injecting a catalog failure produces exactly a CATALOG_VALID blocker', async () => {
    const projectRoot = tmpDir;
    const report = await runStartupLint(makeArgs({
      projectRoot,
      checks: {
        checkCatalogValid: () => { throw new Error('duplicate tool: my_tool'); },
        checkSchemaRegistryValid: () => {},
        checkToolSchemaContractsValid: () => {},
        checkPromptSurfaceValid: () => {},
        checkRequiredToolVerifiers: () => {},
        checkStartupProbeAdmission: async () => {},
        checkBoundaryInventoryConforming: () => {},
        checkProjectTrustConforming: () => {},
        checkExecutionBoundaryConforming: () => {},
        checkProjectAssetReadiness: async () => {},
        checkBackendReadinessAdmission: async () => {},
        checkMcpExposurePolicy: () => {},
        checkRequiredToolContract: () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
      },
    }));

    expect(report.ok).toBe(false);
    const catalogBlocker = report.blockers.find(b => b.ruleCode === 'CATALOG_VALID');
    expect(catalogBlocker).toBeDefined();
    expect(catalogBlocker!.message).toContain('duplicate tool: my_tool');
    // Mutation guard: removing the injection must produce ok:true
    // (proven by success-path tests above — this test confirms the injection is load-bearing)
  });

  it('all-pass checks produce ok:true (confirms mutation injection is the cause of failure)', async () => {
    const projectRoot = tmpDir;
    const report = await runStartupLint(makeArgs({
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
        checkProjectAssetReadiness: async () => {},
        checkBackendReadinessAdmission: async () => {},
        checkMcpExposurePolicy: () => {},
        checkRequiredToolContract: () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
      },
    }));

    expect(report.ok).toBe(true);
    expect(report.blockers).toHaveLength(0);
  });
});
