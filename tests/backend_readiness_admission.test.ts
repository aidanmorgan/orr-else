/**
 * backend_readiness_admission.test.ts — pi-experiment-6q0y.34
 *
 * Unit tests for checkBackendReadinessAdmission (StartupLint.ts) and
 * the BACKEND_READINESS_ADMISSION blocker path in runStartupLint.
 *
 * AC2: required-down produces a BACKEND_READINESS_ADMISSION blocker containing
 *      service name, backend_readiness.startup rowId, failure mode, and remediation.
 * AC2: optional-down does not produce a blocker.
 * AC5: no raw response bodies in the blocker message.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import {
  checkBackendReadinessAdmission,
  runStartupLint,
  type StartupLintArgs,
} from '../src/core/StartupLint.js';
import type { BackendManifest, TcpProbe } from '../src/core/BackendReadiness.js';
import { DomainEventName } from '../src/constants/domain.js';

// ---------------------------------------------------------------------------
// Generic test fixtures
// ---------------------------------------------------------------------------

const requiredBackend: BackendManifest = {
  backends: [
    { name: 'svc_required', host: 'localhost', port: 31001, required: true,  remediation: 'start the required service: ./start_required.sh' },
    { name: 'svc_optional', host: 'localhost', port: 31002, required: false, remediation: 'start the optional service: ./start_optional.sh' },
  ],
};

function downProbe(downNames: Set<string>): TcpProbe {
  return async (_host: string, port: number) => {
    const entry = requiredBackend.backends.find(b => b.port === port);
    const name = entry?.name ?? `port-${port}`;
    const ok = !downNames.has(name);
    return { ok, latencyMs: ok ? 5 : undefined };
  };
}

const allDownProbe: TcpProbe = async () => ({ ok: false, latencyMs: undefined });
const allUpProbe: TcpProbe   = async () => ({ ok: true,  latencyMs: 5 });

// ---------------------------------------------------------------------------
// checkBackendReadinessAdmission — direct unit tests
// ---------------------------------------------------------------------------

describe('checkBackendReadinessAdmission — required backend down', () => {
  it('throws when a required backend is down', async () => {
    await expect(
      checkBackendReadinessAdmission([requiredBackend], { probe: allDownProbe })
    ).rejects.toThrow();
  });

  it('thrown message contains the service name', async () => {
    await expect(
      checkBackendReadinessAdmission([requiredBackend], { probe: allDownProbe })
    ).rejects.toSatisfy((err: Error) => err.message.includes('svc_required'));
  });

  it('thrown message contains the backend_readiness.startup rowId', async () => {
    await expect(
      checkBackendReadinessAdmission([requiredBackend], { probe: allDownProbe })
    ).rejects.toSatisfy((err: Error) => err.message.includes('backend_readiness.startup'));
  });

  it('thrown message contains the failure mode', async () => {
    await expect(
      checkBackendReadinessAdmission([requiredBackend], { probe: allDownProbe })
    ).rejects.toSatisfy((err: Error) => err.message.includes('failureMode='));
  });

  it('thrown message contains the remediation text', async () => {
    await expect(
      checkBackendReadinessAdmission([requiredBackend], { probe: allDownProbe })
    ).rejects.toSatisfy((err: Error) => err.message.includes('start the required service'));
  });

  it('thrown message does NOT include raw response bodies (no net.Socket output)', async () => {
    let caughtMsg = '';
    try {
      await checkBackendReadinessAdmission([requiredBackend], { probe: allDownProbe });
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }
    // No raw socket data, HTTP headers, or JSON blobs — just structured lines.
    expect(caughtMsg).not.toMatch(/HTTP\//);
    expect(caughtMsg).not.toMatch(/\{.*"ok".*\}/);
  });
});

describe('checkBackendReadinessAdmission — optional backend down only', () => {
  it('does NOT throw when only optional backends are down', async () => {
    const onlyOptionalDown = downProbe(new Set(['svc_optional']));
    await expect(
      checkBackendReadinessAdmission([requiredBackend], { probe: onlyOptionalDown })
    ).resolves.toBeUndefined();
  });
});

describe('checkBackendReadinessAdmission — all up', () => {
  it('does NOT throw when all backends are up', async () => {
    await expect(
      checkBackendReadinessAdmission([requiredBackend], { probe: allUpProbe })
    ).resolves.toBeUndefined();
  });
});

describe('checkBackendReadinessAdmission — empty manifests', () => {
  it('does NOT throw when no manifests are registered', async () => {
    await expect(
      checkBackendReadinessAdmission([], { probe: allDownProbe })
    ).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// runStartupLint — BACKEND_READINESS_ADMISSION blocker path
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

function makeArgs(overrides: Partial<StartupLintArgs> & { projectRoot: string }): StartupLintArgs {
  return {
    startupConfig: { settings: { startState: 'Start', eventStore: { enabled: true } }, states: {} } as any,
    catalog: undefined,
    schemaRegistry: {} as any,
    knownSchemaInventory: new Set<string>(),
    verifierRegistry: { has: () => true },
    configPath: '/fake/harness.yaml',
    projectRoot: overrides.projectRoot,
    eventStore: fakeEventStore() as any,
    ...overrides,
  };
}

describe('runStartupLint — BACKEND_READINESS_ADMISSION blocker', () => {
  let tempRoot: string | undefined;

  afterEach(() => {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  it('required-down yields a BACKEND_READINESS_ADMISSION blocker with service name and rowId', async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bra-test-')));
    const store = fakeEventStore();

    const report = await runStartupLint(makeArgs({
      projectRoot: tempRoot,
      eventStore: store as any,
      backendManifests: [requiredBackend],
      backendAdmissionProbe: allDownProbe,
      checks: {
        checkCatalogValid: () => {},
        checkSchemaRegistryValid: () => {},
        checkToolSchemaContractsValid: () => {},
        checkPromptSurfaceValid: () => {},
        checkRequiredToolVerifiers: () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
        checkBoundaryInventoryConforming: () => {},
        checkProjectTrustConforming: () => {},
        checkExecutionBoundaryConforming: () => {},
        checkStartupProbeAdmission: async () => {},
        checkProjectAssetReadiness: async () => {},
      },
    }));

    expect(report.ok).toBe(false);
    const blocker = report.blockers.find(b => b.ruleCode === 'BACKEND_READINESS_ADMISSION');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toContain('svc_required');
    expect(blocker!.message).toContain('backend_readiness.startup');
    expect(blocker!.message).toContain('start the required service');
  });

  it('optional-down and all-required-up: no BACKEND_READINESS_ADMISSION blocker', async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bra-test-')));
    const store = fakeEventStore();
    const onlyOptionalDown = downProbe(new Set(['svc_optional']));

    const report = await runStartupLint(makeArgs({
      projectRoot: tempRoot,
      eventStore: store as any,
      backendManifests: [requiredBackend],
      backendAdmissionProbe: onlyOptionalDown,
      checks: {
        checkCatalogValid: () => {},
        checkSchemaRegistryValid: () => {},
        checkToolSchemaContractsValid: () => {},
        checkPromptSurfaceValid: () => {},
        checkRequiredToolVerifiers: () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
        checkBoundaryInventoryConforming: () => {},
        checkProjectTrustConforming: () => {},
        checkExecutionBoundaryConforming: () => {},
        checkStartupProbeAdmission: async () => {},
        checkProjectAssetReadiness: async () => {},
      },
    }));

    expect(report.ok).toBe(true);
    const blocker = report.blockers.find(b => b.ruleCode === 'BACKEND_READINESS_ADMISSION');
    expect(blocker).toBeUndefined();
  });

  it('all-up: no BACKEND_READINESS_ADMISSION blocker', async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bra-test-')));
    const store = fakeEventStore();

    const report = await runStartupLint(makeArgs({
      projectRoot: tempRoot,
      eventStore: store as any,
      backendManifests: [requiredBackend],
      backendAdmissionProbe: allUpProbe,
      checks: {
        checkCatalogValid: () => {},
        checkSchemaRegistryValid: () => {},
        checkToolSchemaContractsValid: () => {},
        checkPromptSurfaceValid: () => {},
        checkRequiredToolVerifiers: () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
        checkBoundaryInventoryConforming: () => {},
        checkProjectTrustConforming: () => {},
        checkExecutionBoundaryConforming: () => {},
        checkStartupProbeAdmission: async () => {},
        checkProjectAssetReadiness: async () => {},
      },
    }));

    expect(report.ok).toBe(true);
    const blocker = report.blockers.find(b => b.ruleCode === 'BACKEND_READINESS_ADMISSION');
    expect(blocker).toBeUndefined();
  });

  it('required-down records HARNESS_STARTUP_LINT_FAILED', async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bra-test-')));
    const store = fakeEventStore();

    await runStartupLint(makeArgs({
      projectRoot: tempRoot,
      eventStore: store as any,
      backendManifests: [requiredBackend],
      backendAdmissionProbe: allDownProbe,
      checks: {
        checkCatalogValid: () => {},
        checkSchemaRegistryValid: () => {},
        checkToolSchemaContractsValid: () => {},
        checkPromptSurfaceValid: () => {},
        checkRequiredToolVerifiers: () => {},
        checkGateSatisfyingNativeToolContracts: () => {},
        checkBoundaryInventoryConforming: () => {},
        checkProjectTrustConforming: () => {},
        checkExecutionBoundaryConforming: () => {},
        checkStartupProbeAdmission: async () => {},
        checkProjectAssetReadiness: async () => {},
      },
    }));

    const failedEvents = store.recorded.filter(e => e.type === DomainEventName.HARNESS_STARTUP_LINT_FAILED);
    expect(failedEvents.length).toBeGreaterThanOrEqual(1);
  });
});
