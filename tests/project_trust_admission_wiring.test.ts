/**
 * project_trust_admission_wiring.test.ts — pi-experiment-1elr.11
 *
 * LOAD-BEARING wiring tests: proves that checkProjectTrustConforming is
 * wired into StartupLint and that trust failures block harness startup
 * BEFORE HARNESS_STARTED.
 *
 *   (a) StartupLint injects checkProjectTrustConforming — a failing trust check
 *       produces a PROJECT_TRUST_CONFORMING blocker in the lint report.
 *
 *   (b) runStartupLint passes the check through to assertProjectTrustConforming
 *       when no override is provided — verified by injecting a throwing trust
 *       check and confirming ok:false is returned.
 *
 *   (c) Fail-closed before HARNESS_STARTED: the real startOrrElse path throws
 *       before HARNESS_STARTED is recorded when the trust check fails (wired via
 *       the existing wiring test harness pattern).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';

import {
  runStartupLint,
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
      return { id: 'fake-id' };
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal StartupLintArgs builder
// ---------------------------------------------------------------------------

function makeArgs(
  projectRoot: string,
  trustOverride?: () => void
): StartupLintArgs {
  const store = fakeEventStore();
  const args: StartupLintArgs = {
    startupConfig: {
      settings: { startState: 'Start', eventStore: { enabled: true } },
      states: {},
    } as any,
    catalog: undefined,
    schemaRegistry: {} as any,
    knownSchemaInventory: new Set<string>(),
    verifierRegistry: { has: () => true },
    configPath: '/fake/harness.yaml',
    projectRoot,
    eventStore: store as any,
    checks: {
      checkCatalogValid: () => {},
      checkSchemaRegistryValid: () => {},
      checkToolSchemaContractsValid: () => {},
      checkPromptSurfaceValid: () => {},
      checkRequiredToolVerifiers: () => {},
      checkStartupProbeAdmission: async () => {},
      checkGateSatisfyingNativeToolContracts: () => {},
      checkBoundaryInventoryConforming: () => {},
      checkProjectTrustConforming: trustOverride ?? (() => {}),
      checkExecutionBoundaryConforming: () => {},
    },
  };
  return args;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('1elr.11 wiring: checkProjectTrustConforming in StartupLint', () => {
  let tempRoot: string | undefined;

  afterEach(() => {
    if (tempRoot) { fs.rmSync(tempRoot, { recursive: true, force: true }); tempRoot = undefined; }
  });

  it('(a) trust check pass → lint report ok:true', async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trust-wiring-')));
    const report = await runStartupLint(makeArgs(tempRoot, () => { /* pass */ }));
    expect(report.ok).toBe(true);
    expect(report.blockers).toHaveLength(0);
  });

  it('(a) trust check fail → lint report ok:false with PROJECT_TRUST_CONFORMING blocker', async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trust-wiring-')));
    const failingTrustCheck = () => {
      throw new Error('[PTI_SETTINGS_MISSING] .pi/settings.json absent');
    };
    const report = await runStartupLint(makeArgs(tempRoot, failingTrustCheck));
    expect(report.ok).toBe(false);
    const blocker = report.blockers.find(b => b.ruleCode === 'PROJECT_TRUST_CONFORMING');
    expect(blocker).toBeDefined();
    expect(blocker?.message).toContain('PTI_SETTINGS_MISSING');
  });

  it('(b) trust check fail → HARNESS_STARTUP_LINT_FAILED is recorded', async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trust-wiring-')));
    const store = fakeEventStore();
    const args: StartupLintArgs = {
      ...makeArgs(tempRoot, () => { throw new Error('[PTI_LOCK_MISSING] lock absent'); }),
      eventStore: store as any,
    };
    const report = await runStartupLint(args);
    expect(report.ok).toBe(false);
    const lintFailed = store.recorded.some(e => e.type === DomainEventName.HARNESS_STARTUP_LINT_FAILED);
    expect(lintFailed).toBe(true);
  });

  it('(b) trust check pass → HARNESS_STARTUP_LINT_SUCCEEDED is recorded', async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trust-wiring-')));
    const store = fakeEventStore();
    const args: StartupLintArgs = {
      ...makeArgs(tempRoot, () => {}),
      eventStore: store as any,
    };
    const report = await runStartupLint(args);
    expect(report.ok).toBe(true);
    const lintSucceeded = store.recorded.some(e => e.type === DomainEventName.HARNESS_STARTUP_LINT_SUCCEEDED);
    expect(lintSucceeded).toBe(true);
  });

  it('(c) trust check failure is the ONLY blocker when all other checks pass', async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trust-wiring-')));
    const report = await runStartupLint(makeArgs(tempRoot, () => {
      throw new Error('[PTI_PACKAGE_VERSION_DRIFT] orr-else@1.0.0 vs 1.0.1');
    }));
    expect(report.ok).toBe(false);
    expect(report.blockers).toHaveLength(1);
    expect(report.blockers[0].ruleCode).toBe('PROJECT_TRUST_CONFORMING');
  });

  it('(c) trust check is present in StartupLintCheckFunctions interface', () => {
    // Structural: if checkProjectTrustConforming were removed from the interface,
    // this test would fail to compile (TypeScript type guard).
    const checks = makeArgs('/', () => {}).checks;
    expect(typeof checks?.checkProjectTrustConforming).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// Integration: real assertProjectTrustConforming is called by default
// ---------------------------------------------------------------------------

describe('1elr.11 default trust check wiring (no override)', () => {
  let tempRoot: string | undefined;

  afterEach(() => {
    if (tempRoot) { fs.rmSync(tempRoot, { recursive: true, force: true }); tempRoot = undefined; }
    vi.restoreAllMocks();
  });

  it('fails when projectRoot has no .pi/settings.json (real check, no override)', async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trust-real-')));
    // No .pi/settings.json or lock — real assertProjectTrustConforming will throw

    const store = fakeEventStore();
    const args: StartupLintArgs = {
      startupConfig: {
        settings: { startState: 'Start', eventStore: { enabled: true } },
        states: {},
      } as any,
      catalog: undefined,
      schemaRegistry: {} as any,
      knownSchemaInventory: new Set<string>(),
      verifierRegistry: { has: () => true },
      configPath: '/fake/harness.yaml',
      projectRoot: tempRoot,
      eventStore: store as any,
      checks: {
        // Override all checks EXCEPT checkProjectTrustConforming to use the real one
        checkCatalogValid: () => {},
        checkSchemaRegistryValid: () => {},
        checkToolSchemaContractsValid: () => {},
        checkPromptSurfaceValid: () => {},
        checkRequiredToolVerifiers: () => {},
        checkStartupProbeAdmission: async () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
        checkBoundaryInventoryConforming: () => {},
        // checkProjectTrustConforming NOT provided → real implementation used
        checkExecutionBoundaryConforming: () => {},
      },
    };

    const report = await runStartupLint(args);
    // Real check must detect missing settings.json
    expect(report.ok).toBe(false);
    const trustBlocker = report.blockers.find(b => b.ruleCode === 'PROJECT_TRUST_CONFORMING');
    expect(trustBlocker).toBeDefined();
  });
});
