/**
 * pi-experiment-4ub5 — Classified backend readiness: failure-mode / taxonomy / TTL tests.
 *
 * AC coverage:
 *   (a) backend-down → failureMode=CONNECTION_REFUSED, taxonomyRowId='backend_readiness.running.available'
 *       or '.exhausted' (per budget), nextAction is BOUNDED_RETRY / SCHEDULING_PAUSE.
 *   (b) bad-SDK-resolution hint → failureMode=BAD_SDK_RESOLUTION, classified under
 *       BACKEND_READINESS rowId with a clear remediation (not silent retry).
 *   (c) operator-bootstrap-not-run hint → OPERATOR_BOOTSTRAP_NOT_RUN with bootstrap recommendation.
 *   (d) permission-denied, missing-port-file, timeout modes each classified.
 *   (e) TTL cache: two calls within cacheTtlMs invoke the injected probe exactly once;
 *       after TTL expiry it re-probes.
 *
 * Uses a generic in-test fixture only — no cerdiwen names.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  checkBackendReadinessClassified,
  clearClassifiedCache,
  BackendFailureMode,
  type BackendManifest,
  type TcpProbe,
} from '../src/core/BackendReadiness.js';
import { NextAction, RetryBudget, LifecyclePhase } from '../src/core/FailureTaxonomy.js';

// ---------------------------------------------------------------------------
// Generic in-test fixture (no cerdiwen ports or names)
// ---------------------------------------------------------------------------

const genericManifest: BackendManifest = {
  backends: [
    { name: 'svc_a', host: 'localhost', port: 21001, required: true,  remediation: 'run ./bootstrap.sh to start svc_a' },
    { name: 'svc_b', host: 'localhost', port: 21002, required: true,  remediation: 'docker compose up svc_b' },
    { name: 'svc_c', host: 'localhost', port: 21003, required: false, remediation: 'start svc_c (optional)' },
  ]
};

function downProbe(): TcpProbe {
  return async () => ({ ok: false, latencyMs: undefined });
}

function upProbe(): TcpProbe {
  return async () => ({ ok: true, latencyMs: 5 });
}

function mixedProbe(upNames: Set<string>): TcpProbe {
  return async (_host: string, port: number) => {
    const entry = genericManifest.backends.find(b => b.port === port);
    const ok = entry ? upNames.has(entry.name) : false;
    return { ok, latencyMs: ok ? 5 : undefined };
  };
}

// ---------------------------------------------------------------------------
// (a) backend-down → CONNECTION_REFUSED + taxonomy rowId
// ---------------------------------------------------------------------------

describe('backend-down → CONNECTION_REFUSED with taxonomy rowId', () => {
  it('classifies all-down backends as CONNECTION_REFUSED when no hints', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
    });

    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(r.failureMode).toBe(BackendFailureMode.CONNECTION_REFUSED);
    }
  });

  it('assigns rowId backend_readiness.running.available when budget=AVAILABLE', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      retryBudget: RetryBudget.AVAILABLE,
      lifecyclePhase: LifecyclePhase.RUNNING,
    });

    for (const r of results) {
      expect(r.taxonomyRowId).toBe('backend_readiness.running.available');
      expect(r.nextAction).toBe(NextAction.BOUNDED_RETRY);
    }
  });

  it('assigns rowId backend_readiness.running.exhausted when budget=EXHAUSTED', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      retryBudget: RetryBudget.EXHAUSTED,
      lifecyclePhase: LifecyclePhase.RUNNING,
    });

    for (const r of results) {
      expect(r.taxonomyRowId).toBe('backend_readiness.running.exhausted');
      expect(r.nextAction).toBe(NextAction.SCHEDULING_PAUSE);
    }
  });

  it('nextAction is BOUNDED_RETRY (not unbounded) when budget=AVAILABLE', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      retryBudget: RetryBudget.AVAILABLE,
    });

    for (const r of results) {
      expect(r.nextAction).toBe(NextAction.BOUNDED_RETRY);
    }
  });

  it('recommendation mentions restart/bootstrap when CONNECTION_REFUSED', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
    });

    for (const r of results) {
      expect(r.recommendation).toBeTruthy();
      // Recommendation should include the entry's remediation text
      expect(r.recommendation).toContain(r.remediation);
    }
  });

  it('READY backends have empty recommendation', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: upProbe(),
      cacheTtlMs: 0,
    });

    for (const r of results) {
      expect(r.failureMode).toBe(BackendFailureMode.READY);
      expect(r.recommendation).toBe('');
    }
  });
});

// ---------------------------------------------------------------------------
// (b) BAD_SDK_RESOLUTION hint
// ---------------------------------------------------------------------------

describe('BAD_SDK_RESOLUTION hint classification', () => {
  it('classifies failing backend as BAD_SDK_RESOLUTION when hint is set', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      hints: [{ name: 'svc_a', badSdkResolution: true }],
    });

    const svcA = results.find(r => r.name === 'svc_a');
    expect(svcA).toBeDefined();
    expect(svcA!.failureMode).toBe(BackendFailureMode.BAD_SDK_RESOLUTION);
  });

  it('BAD_SDK_RESOLUTION still gets a backend_readiness taxonomy rowId (not locally invented)', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      hints: [{ name: 'svc_a', badSdkResolution: true }],
    });

    const svcA = results.find(r => r.name === 'svc_a')!;
    expect(svcA.taxonomyRowId).toMatch(/^backend_readiness\./);
  });

  it('BAD_SDK_RESOLUTION recommendation mentions reinstall/remediation', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      hints: [{ name: 'svc_a', badSdkResolution: true }],
    });

    const svcA = results.find(r => r.name === 'svc_a')!;
    expect(svcA.recommendation).toBeTruthy();
    expect(svcA.recommendation).toContain(svcA.remediation);
  });

  it('other backends without hints default to CONNECTION_REFUSED', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      hints: [{ name: 'svc_a', badSdkResolution: true }],
    });

    const svcB = results.find(r => r.name === 'svc_b')!;
    expect(svcB.failureMode).toBe(BackendFailureMode.CONNECTION_REFUSED);
  });
});

// ---------------------------------------------------------------------------
// (c) OPERATOR_BOOTSTRAP_NOT_RUN hint
// ---------------------------------------------------------------------------

describe('OPERATOR_BOOTSTRAP_NOT_RUN hint classification', () => {
  it('classifies failing backend as OPERATOR_BOOTSTRAP_NOT_RUN', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      hints: [{ name: 'svc_b', operatorBootstrapNotRun: true }],
    });

    const svcB = results.find(r => r.name === 'svc_b')!;
    expect(svcB.failureMode).toBe(BackendFailureMode.OPERATOR_BOOTSTRAP_NOT_RUN);
  });

  it('OPERATOR_BOOTSTRAP_NOT_RUN recommendation includes bootstrap remediation', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      hints: [{ name: 'svc_b', operatorBootstrapNotRun: true }],
    });

    const svcB = results.find(r => r.name === 'svc_b')!;
    expect(svcB.recommendation).toBeTruthy();
    expect(svcB.recommendation).toContain(svcB.remediation);
  });

  it('nextAction for OPERATOR_BOOTSTRAP_NOT_RUN is NOT unbounded (BOUNDED_RETRY or SCHEDULING_PAUSE)', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      retryBudget: RetryBudget.AVAILABLE,
      hints: [{ name: 'svc_b', operatorBootstrapNotRun: true }],
    });

    const svcB = results.find(r => r.name === 'svc_b')!;
    const validActions = new Set([NextAction.BOUNDED_RETRY, NextAction.SCHEDULING_PAUSE, NextAction.STARTUP_FAIL, NextAction.QUARANTINE, NextAction.STATE_TRANSITION_BLOCK]);
    expect(validActions.has(svcB.nextAction as NextAction)).toBe(true);
    // MOST IMPORTANTLY it must NOT be an unbounded action (i.e. WARNING alone doesn't suffice; must block)
    expect(svcB.nextAction).toBe(NextAction.BOUNDED_RETRY);
  });
});

// ---------------------------------------------------------------------------
// (d) PERMISSION_DENIED, MISSING_PORT_FILE, TIMEOUT modes
// ---------------------------------------------------------------------------

describe('PERMISSION_DENIED hint classification', () => {
  it('classifies as PERMISSION_DENIED when hint is set', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      hints: [{ name: 'svc_a', permissionDenied: true }],
    });

    expect(results.find(r => r.name === 'svc_a')!.failureMode).toBe(BackendFailureMode.PERMISSION_DENIED);
  });
});

describe('MISSING_PORT_FILE hint classification', () => {
  it('classifies as MISSING_PORT_FILE when hint is set', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      hints: [{ name: 'svc_b', missingPortFile: true }],
    });

    expect(results.find(r => r.name === 'svc_b')!.failureMode).toBe(BackendFailureMode.MISSING_PORT_FILE);
  });
});

describe('TIMEOUT hint classification', () => {
  it('classifies as TIMEOUT when hint is set', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
      hints: [{ name: 'svc_c', timeout: true }],
    });

    expect(results.find(r => r.name === 'svc_c')!.failureMode).toBe(BackendFailureMode.TIMEOUT);
  });
});

describe('all failure modes have a backend_readiness taxonomy rowId', () => {
  const modes: Array<{ hintKey: keyof Omit<BackendClassificationHint, 'name'>; expected: BackendFailureMode }> = [
    { hintKey: 'missingPortFile',         expected: BackendFailureMode.MISSING_PORT_FILE },
    { hintKey: 'badSdkResolution',        expected: BackendFailureMode.BAD_SDK_RESOLUTION },
    { hintKey: 'operatorBootstrapNotRun', expected: BackendFailureMode.OPERATOR_BOOTSTRAP_NOT_RUN },
    { hintKey: 'permissionDenied',        expected: BackendFailureMode.PERMISSION_DENIED },
    { hintKey: 'timeout',                 expected: BackendFailureMode.TIMEOUT },
  ];

  for (const { hintKey, expected } of modes) {
    it(`${expected}: taxonomyRowId starts with backend_readiness.`, async () => {
      clearClassifiedCache(genericManifest);
      const results = await checkBackendReadinessClassified(genericManifest, {
        probe: downProbe(),
        cacheTtlMs: 0,
        hints: [{ name: 'svc_a', [hintKey]: true }],
      });

      const svcA = results.find(r => r.name === 'svc_a')!;
      expect(svcA.failureMode).toBe(expected);
      expect(svcA.taxonomyRowId).toMatch(/^backend_readiness\./);
    });
  }
});

// ---------------------------------------------------------------------------
// (e) TTL cache
// ---------------------------------------------------------------------------

describe('TTL cache — two calls within cacheTtlMs invoke probe exactly once', () => {
  it('returns cached results on second call within TTL', async () => {
    clearClassifiedCache(genericManifest);
    let probeCallCount = 0;
    const countingProbe: TcpProbe = async () => {
      probeCallCount++;
      return { ok: false, latencyMs: undefined };
    };

    let fakeNow = 1000;
    const clock = () => fakeNow;

    const opts = {
      probe: countingProbe,
      cacheTtlMs: 10000,
      clock,
    };

    // First call — should probe
    const r1 = await checkBackendReadinessClassified(genericManifest, opts);
    expect(probeCallCount).toBe(3); // one per backend

    const callsAfterFirst = probeCallCount;

    // Second call within TTL — should return cached
    fakeNow = 1000 + 5000; // +5s, still within 10s TTL
    const r2 = await checkBackendReadinessClassified(genericManifest, opts);
    expect(probeCallCount).toBe(callsAfterFirst); // no new probes

    expect(r1).toEqual(r2);
  });

  it('re-probes after TTL expiry', async () => {
    clearClassifiedCache(genericManifest);
    let probeCallCount = 0;
    const countingProbe: TcpProbe = async () => {
      probeCallCount++;
      return { ok: false, latencyMs: undefined };
    };

    let fakeNow = 2000;
    const clock = () => fakeNow;

    const opts = {
      probe: countingProbe,
      cacheTtlMs: 10000,
      clock,
    };

    // First call
    await checkBackendReadinessClassified(genericManifest, opts);
    const callsAfterFirst = probeCallCount;

    // Advance past TTL
    fakeNow = 2000 + 11000; // +11s, past 10s TTL

    // Second call — TTL expired, should re-probe
    await checkBackendReadinessClassified(genericManifest, opts);
    expect(probeCallCount).toBeGreaterThan(callsAfterFirst);
  });

  it('cacheTtlMs=0 disables caching — each call invokes probe', async () => {
    clearClassifiedCache(genericManifest);
    let probeCallCount = 0;
    const countingProbe: TcpProbe = async () => {
      probeCallCount++;
      return { ok: false, latencyMs: undefined };
    };

    await checkBackendReadinessClassified(genericManifest, { probe: countingProbe, cacheTtlMs: 0 });
    const after1 = probeCallCount;
    await checkBackendReadinessClassified(genericManifest, { probe: countingProbe, cacheTtlMs: 0 });
    expect(probeCallCount).toBeGreaterThan(after1);
  });
});

// ---------------------------------------------------------------------------
// ClassifiedBackendProbeResult shape
// ---------------------------------------------------------------------------

describe('ClassifiedBackendProbeResult shape', () => {
  it('includes all required fields on a failing result', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
    });

    for (const r of results) {
      expect(typeof r.name).toBe('string');
      expect(typeof r.required).toBe('boolean');
      expect(typeof r.ok).toBe('boolean');
      expect(typeof r.failureMode).toBe('string');
      expect(typeof r.taxonomyRowId).toBe('string');
      expect(r.taxonomyDescriptor).toBeDefined();
      expect(typeof r.taxonomyDescriptor.cls).toBe('string');
      expect(typeof r.taxonomyDescriptor.rowId).toBe('string');
      expect(typeof r.taxonomyDescriptor.action).toBe('string');
      expect(typeof r.nextAction).toBe('string');
      expect(typeof r.recommendation).toBe('string');
    }
  });

  it('results are sorted by backend name (deterministic)', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: downProbe(),
      cacheTtlMs: 0,
    });

    const names = results.map(r => r.name);
    const sorted = [...names].sort((a, b) => a.localeCompare(b));
    expect(names).toEqual(sorted);
  });

  it('mixed up/down scenario: READY backends have empty recommendation', async () => {
    clearClassifiedCache(genericManifest);
    const results = await checkBackendReadinessClassified(genericManifest, {
      probe: mixedProbe(new Set(['svc_a'])),
      cacheTtlMs: 0,
    });

    const svcA = results.find(r => r.name === 'svc_a')!;
    expect(svcA.failureMode).toBe(BackendFailureMode.READY);
    expect(svcA.recommendation).toBe('');

    const svcB = results.find(r => r.name === 'svc_b')!;
    expect(svcB.failureMode).toBe(BackendFailureMode.CONNECTION_REFUSED);
    expect(svcB.recommendation).toBeTruthy();
  });
});
