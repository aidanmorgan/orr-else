/**
 * admitted_fingerprint.test.ts — pi-experiment-1elr.6
 *
 * Unit tests for computeAdmittedHarnessFingerprint (src/core/AdmittedFingerprint.ts).
 *
 * ACCEPTANCE CRITERIA (AC2):
 *   - Deterministic: same inputs → same fingerprint across multiple calls.
 *   - Sensitive: changing any input class (config/statechart/tool/schema/verifier/
 *     trust/boundary) changes the fingerprint.
 *   - Output format: 'sha256:<16-char hex>'.
 *   - Handles missing/undefined inputs gracefully (sentinel values, never throws).
 */

import { describe, it, expect } from 'vitest';
import {
  computeAdmittedHarnessFingerprint,
  computeStatechartHash,
  buildSchemaVersionStrings,
  type AdmittedFingerprintInputs,
} from '../src/core/AdmittedFingerprint.js';
import type { BuildProvenance } from '../src/core/BuildProvenance.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeProvenance(overrides: Partial<BuildProvenance> = {}): BuildProvenance {
  return {
    packageVersion: '1.0.0',
    gitCommit: 'abc123',
    distArtifactHash: 'sha256:dist1',
    distBuildTimestamp: '2024-01-01T00:00:00.000Z',
    configPath: '/proj/harness.yaml',
    configHash: 'sha256:cfg1',
    distIsStale: false,
    ...overrides,
  };
}

const BASE_INPUTS: AdmittedFingerprintInputs = {
  buildProvenance: makeProvenance(),
  statechartHash: 'statechart:abc123456789abcd',
  toolSurfaceFingerprint: 'surface:xyz',
  manifestFingerprint: 'manifest:xyz',
  verifierNames: ['tool_a', 'tool_b'],
  schemaVersions: ['schema.a@1.0.0', 'schema.b@2.0.0'],
  trustFingerprint: 'trust:aabbccdd11223344',
  boundaryFingerprint: 'boundary:1234',
};

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

describe('computeAdmittedHarnessFingerprint: determinism', () => {
  it('returns the same fingerprint for identical inputs across multiple calls', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp3 = computeAdmittedHarnessFingerprint({ ...BASE_INPUTS });
    expect(fp1).toBe(fp2);
    expect(fp1).toBe(fp3);
  });

  it('output format is sha256:<16-char hex>', () => {
    const fp = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    expect(fp).toMatch(/^sha256:[0-9a-f]{16}$/);
  });

  it('handles all-undefined inputs without throwing', () => {
    const fp = computeAdmittedHarnessFingerprint({});
    expect(fp).toMatch(/^sha256:[0-9a-f]{16}$/);
  });
});

// ---------------------------------------------------------------------------
// Sensitivity: buildProvenance change
// ---------------------------------------------------------------------------

describe('computeAdmittedHarnessFingerprint: sensitive to buildProvenance change', () => {
  it('changes when distArtifactHash changes', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      buildProvenance: makeProvenance({ distArtifactHash: 'sha256:DIFFERENT' }),
    });
    expect(fp1).not.toBe(fp2);
  });

  it('changes when configHash changes', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      buildProvenance: makeProvenance({ configHash: 'sha256:NEW_CONFIG' }),
    });
    expect(fp1).not.toBe(fp2);
  });

  it('changes when gitCommit changes', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      buildProvenance: makeProvenance({ gitCommit: 'deadbeef' }),
    });
    expect(fp1).not.toBe(fp2);
  });
});

// ---------------------------------------------------------------------------
// Sensitivity: statechart change
// ---------------------------------------------------------------------------

describe('computeAdmittedHarnessFingerprint: sensitive to statechart change', () => {
  it('changes when statechartHash changes', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      statechartHash: 'statechart:DIFFERENT_HASH',
    });
    expect(fp1).not.toBe(fp2);
  });

  it('changes when statechart states differ', () => {
    const hash1 = computeStatechartHash({ Alpha: { transitions: { SUCCESS: 'done' } } });
    const hash2 = computeStatechartHash({ Alpha: { transitions: { SUCCESS: 'DIFFERENT' } } });
    expect(hash1).not.toBe(hash2);
  });

  it('is stable for same statechart', () => {
    const h1 = computeStatechartHash({ Alpha: { transitions: { SUCCESS: 'done' } } });
    const h2 = computeStatechartHash({ Alpha: { transitions: { SUCCESS: 'done' } } });
    expect(h1).toBe(h2);
  });

  it('computeStatechartHash format is statechart:<16-char hex>', () => {
    const h = computeStatechartHash({ Alpha: {} });
    expect(h).toMatch(/^statechart:[0-9a-f]{16}$/);
  });
});

// ---------------------------------------------------------------------------
// Sensitivity: tool registry (surface/manifest) change
// ---------------------------------------------------------------------------

describe('computeAdmittedHarnessFingerprint: sensitive to tool registry change', () => {
  it('changes when toolSurfaceFingerprint changes', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      toolSurfaceFingerprint: 'surface:CHANGED',
    });
    expect(fp1).not.toBe(fp2);
  });

  it('changes when manifestFingerprint changes', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      manifestFingerprint: 'manifest:CHANGED',
    });
    expect(fp1).not.toBe(fp2);
  });
});

// ---------------------------------------------------------------------------
// Sensitivity: verifier registry change
// ---------------------------------------------------------------------------

describe('computeAdmittedHarnessFingerprint: sensitive to verifier registry change', () => {
  it('changes when verifierNames changes', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      verifierNames: ['tool_a', 'tool_b', 'tool_c_new'],
    });
    expect(fp1).not.toBe(fp2);
  });

  it('stable regardless of verifierNames sort order (sorts internally)', () => {
    const fp1 = computeAdmittedHarnessFingerprint({ ...BASE_INPUTS, verifierNames: ['b', 'a'] });
    const fp2 = computeAdmittedHarnessFingerprint({ ...BASE_INPUTS, verifierNames: ['a', 'b'] });
    expect(fp1).toBe(fp2);
  });
});

// ---------------------------------------------------------------------------
// Sensitivity: schema registry version change
// ---------------------------------------------------------------------------

describe('computeAdmittedHarnessFingerprint: sensitive to schema version change', () => {
  it('changes when a schema version bumps', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      schemaVersions: ['schema.a@1.0.0', 'schema.b@3.0.0'], // b bumped
    });
    expect(fp1).not.toBe(fp2);
  });

  it('changes when a new schema is added', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      schemaVersions: ['schema.a@1.0.0', 'schema.b@2.0.0', 'schema.c@1.0.0'],
    });
    expect(fp1).not.toBe(fp2);
  });

  it('buildSchemaVersionStrings produces sorted id@version strings', () => {
    const entries = [
      { id: 'z.schema', version: '1.0.0' },
      { id: 'a.schema', version: '2.0.0' },
    ];
    const result = buildSchemaVersionStrings(entries);
    expect(result).toEqual(['a.schema@2.0.0', 'z.schema@1.0.0']);
  });
});

// ---------------------------------------------------------------------------
// Sensitivity: trust/boundary fingerprint change
// ---------------------------------------------------------------------------

describe('computeAdmittedHarnessFingerprint: sensitive to trust/boundary change', () => {
  it('changes when trustFingerprint changes', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      trustFingerprint: 'trust:DIFFERENT1234567',
    });
    expect(fp1).not.toBe(fp2);
  });

  it('changes when boundaryFingerprint changes', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      boundaryFingerprint: 'boundary:DIFFERENT',
    });
    expect(fp1).not.toBe(fp2);
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe('computeAdmittedHarnessFingerprint: edge cases', () => {
  it('empty verifierNames differs from single verifier', () => {
    const fp1 = computeAdmittedHarnessFingerprint({ ...BASE_INPUTS, verifierNames: [] });
    const fp2 = computeAdmittedHarnessFingerprint({ ...BASE_INPUTS, verifierNames: ['v1'] });
    expect(fp1).not.toBe(fp2);
  });

  it('undefined buildProvenance uses sentinel (still produces valid fingerprint)', () => {
    const fp = computeAdmittedHarnessFingerprint({ ...BASE_INPUTS, buildProvenance: undefined });
    expect(fp).toMatch(/^sha256:[0-9a-f]{16}$/);
    // Different from when buildProvenance is set.
    const fpWithProv = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    expect(fp).not.toBe(fpWithProv);
  });

  it('computeStatechartHash: undefined states returns sentinel', () => {
    const h = computeStatechartHash(undefined);
    expect(h).toBe('statechart:unknown');
  });
});
