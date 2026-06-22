/**
 * admitted_fingerprint_drift.test.ts — pi-experiment-1elr.6
 *
 * Tests for drift detection: changing any input class between two fingerprint
 * computations produces a different value (admission drift is detectable).
 *
 * ACCEPTANCE CRITERIA (AC5, scenario coverage):
 *   1. Config edit: changing configHash changes the fingerprint.
 *   2. Tool registry drift: adding/removing a tool changes the fingerprint.
 *   3. Schema version change: bumping a schema version changes the fingerprint.
 *   4. Prompt/asset change: changing trust/boundary fingerprint changes the result.
 *   5. Restart-stale scenario: a re-computed fingerprint that differs from the
 *      admitted value is detectable as stale (structured comparison).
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
  statechartHash: computeStatechartHash({
    Alpha: { transitions: { SUCCESS: 'done', FAILURE: 'Alpha' }, actions: [{ id: 'a1' }] },
    done: {},
  }),
  toolSurfaceFingerprint: 'surface:tool_a|tool_b',
  manifestFingerprint: 'manifest:tool_a|tool_b',
  verifierNames: ['tool_a', 'tool_b'],
  schemaVersions: buildSchemaVersionStrings([
    { id: 'ToolEvidenceHandle', version: '1.0.0' },
    { id: 'StateRunInitialized', version: '2.0.0' },
  ]),
  trustFingerprint: 'trust:aabbccdd11223344',
  boundaryFingerprint: 'boundary:execpol001',
};

// ---------------------------------------------------------------------------
// Scenario 1: Config edit
// ---------------------------------------------------------------------------

describe('drift scenario 1: config edit', () => {
  it('fingerprint changes when configHash changes (simulated config edit)', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    // Simulate editing harness.yaml → configHash changes
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      buildProvenance: makeProvenance({ configHash: 'sha256:EDITED_CONFIG' }),
    });
    expect(fp1).not.toBe(fp2);
    // Both are valid format
    expect(fp1).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(fp2).toMatch(/^sha256:[0-9a-f]{16}$/);
  });

  it('fingerprint is stable when config is unchanged', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    expect(fp1).toBe(fp2);
  });
});

// ---------------------------------------------------------------------------
// Scenario 2: Tool registry drift
// ---------------------------------------------------------------------------

describe('drift scenario 2: tool registry drift', () => {
  it('fingerprint changes when a new tool is added to the registry', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    // Simulate adding a third tool
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      toolSurfaceFingerprint: 'surface:tool_a|tool_b|tool_c',
      manifestFingerprint: 'manifest:tool_a|tool_b|tool_c',
      verifierNames: ['tool_a', 'tool_b', 'tool_c'],
    });
    expect(fp1).not.toBe(fp2);
  });

  it('fingerprint changes when a tool is removed from the registry', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    // Simulate removing tool_b
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      toolSurfaceFingerprint: 'surface:tool_a',
      manifestFingerprint: 'manifest:tool_a',
      verifierNames: ['tool_a'],
    });
    expect(fp1).not.toBe(fp2);
  });

  it('fingerprint changes when statechart transitions change (tool renamed)', () => {
    const hashBefore = computeStatechartHash({
      Alpha: { transitions: { SUCCESS: 'done' }, actions: [{ id: 'old_tool' }] },
    });
    const hashAfter = computeStatechartHash({
      Alpha: { transitions: { SUCCESS: 'done' }, actions: [{ id: 'new_tool' }] },
    });
    const fp1 = computeAdmittedHarnessFingerprint({ ...BASE_INPUTS, statechartHash: hashBefore });
    const fp2 = computeAdmittedHarnessFingerprint({ ...BASE_INPUTS, statechartHash: hashAfter });
    expect(fp1).not.toBe(fp2);
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: Schema version change
// ---------------------------------------------------------------------------

describe('drift scenario 3: schema version change', () => {
  it('fingerprint changes when a schema version bumps', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    // Simulate bumping ToolEvidenceHandle from 1.0.0 to 2.0.0
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      schemaVersions: buildSchemaVersionStrings([
        { id: 'ToolEvidenceHandle', version: '2.0.0' }, // bumped
        { id: 'StateRunInitialized', version: '2.0.0' },
      ]),
    });
    expect(fp1).not.toBe(fp2);
  });

  it('fingerprint changes when a new schema is registered', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      schemaVersions: buildSchemaVersionStrings([
        { id: 'ToolEvidenceHandle', version: '1.0.0' },
        { id: 'StateRunInitialized', version: '2.0.0' },
        { id: 'NewSchema', version: '1.0.0' }, // added
      ]),
    });
    expect(fp1).not.toBe(fp2);
  });
});

// ---------------------------------------------------------------------------
// Scenario 4: Prompt/asset change (trust/boundary fingerprint)
// ---------------------------------------------------------------------------

describe('drift scenario 4: prompt/asset change', () => {
  it('fingerprint changes when trust fingerprint changes (prompt/config asset change)', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    // Simulate a trust surface change (e.g., harness.yaml or prompt file changed)
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      trustFingerprint: 'trust:CHANGED_PROMPT_ASSET',
    });
    expect(fp1).not.toBe(fp2);
  });

  it('fingerprint changes when boundary fingerprint changes (execution policy change)', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    // Simulate execution-policy.json change
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      boundaryFingerprint: 'boundary:NEW_EXEC_POLICY',
    });
    expect(fp1).not.toBe(fp2);
  });
});

// ---------------------------------------------------------------------------
// Scenario 5: Restart-stale detection
// ---------------------------------------------------------------------------

describe('drift scenario 5: restart-stale detection', () => {
  it('re-computed fingerprint after config edit differs from admitted value (stale detection)', () => {
    // Simulate: coordinator admitted with configHash=cfg1.
    const admittedFp = computeAdmittedHarnessFingerprint(BASE_INPUTS);

    // Simulate: on restart, config file was edited → configHash=cfg2.
    const recomputedFp = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      buildProvenance: makeProvenance({ configHash: 'sha256:cfg2_after_restart' }),
    });

    // These should differ — the restart is with a stale admitted fingerprint.
    expect(admittedFp).not.toBe(recomputedFp);

    // A drift-detection gate would compare: if (admittedFp !== recomputedFp) → block
    const isStale = admittedFp !== recomputedFp;
    expect(isStale).toBe(true);
  });

  it('re-computed fingerprint on clean restart matches admitted value (no drift)', () => {
    // Simulate: coordinator admitted, then restarts with SAME inputs.
    const admittedFp = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const recomputedFp = computeAdmittedHarnessFingerprint(BASE_INPUTS);

    // Same inputs → no drift.
    expect(admittedFp).toBe(recomputedFp);
    const isStale = admittedFp !== recomputedFp;
    expect(isStale).toBe(false);
  });

  it('stale diagnostic includes expected vs actual values for structured reporting', () => {
    const admittedFp = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const recomputedFp = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      buildProvenance: makeProvenance({ configHash: 'sha256:cfg_changed' }),
    });

    // A structured diagnostic object for stale-admission events.
    const diagnostic = {
      ruleCode: 'STALE_ADMISSION_DETECTED',
      subject: 'admittedHarnessFingerprint',
      expected: admittedFp,
      actual: recomputedFp,
      drifted: admittedFp !== recomputedFp,
    };

    expect(diagnostic.drifted).toBe(true);
    expect(diagnostic.ruleCode).toBe('STALE_ADMISSION_DETECTED');
    expect(diagnostic.expected).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(diagnostic.actual).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(diagnostic.expected).not.toBe(diagnostic.actual);
  });
});
