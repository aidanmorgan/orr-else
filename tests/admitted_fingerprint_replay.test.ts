/**
 * admitted_fingerprint_replay.test.ts — pi-experiment-1elr.6
 *
 * Replay verification: all critical progress events within one run must share
 * the SAME admittedHarnessFingerprint as HARNESS_STARTUP_LINT_SUCCEEDED and
 * HARNESS_STARTED. A divergent fingerprint is a replay violation.
 *
 * ACCEPTANCE CRITERIA (AC5):
 *   - Within one run, all CRITICAL events share one admitted fingerprint.
 *   - A mixed-fingerprint log is detected as a replay violation.
 *   - A consistent-fingerprint log passes replay verification.
 *
 * This test uses the event-projection pattern (reading/validating recorded events)
 * rather than driving the full extension, because the replay verification is
 * about the invariant on the event log, not the extension lifecycle.
 */

import { describe, it, expect } from 'vitest';
import {
  computeAdmittedHarnessFingerprint,
  type AdmittedFingerprintInputs,
} from '../src/core/AdmittedFingerprint.js';
import type { BuildProvenance } from '../src/core/BuildProvenance.js';

// ---------------------------------------------------------------------------
// Helpers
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
  verifierNames: ['tool_a'],
  schemaVersions: ['ToolEvidenceHandle@1.0.0'],
  trustFingerprint: 'trust:aabbccdd11223344',
  boundaryFingerprint: 'boundary:1234',
};

// ---------------------------------------------------------------------------
// Replay event simulation types
// ---------------------------------------------------------------------------

interface SimulatedEvent {
  type: string;
  data: {
    admittedHarnessFingerprint?: string;
    [key: string]: unknown;
  };
}

/**
 * Simulate a run's critical event log.
 * Returns a structured log that a replay verifier would check.
 */
function buildRunEventLog(admittedFp: string, opts: { divergentTool?: boolean } = {}): SimulatedEvent[] {
  const toolFp = opts.divergentTool ? 'sha256:different-stale-fingerprint' : admittedFp;
  return [
    {
      type: 'HARNESS_STARTUP_LINT_SUCCEEDED',
      data: { admittedHarnessFingerprint: admittedFp, reportPath: '/proj/.pi/startup-lint-report.json' },
    },
    {
      type: 'HARNESS_STARTED',
      data: { admittedHarnessFingerprint: admittedFp, beadId: 'bd-test' },
    },
    {
      type: 'STATE_RUN_INITIALIZED',
      data: { admittedHarnessFingerprint: admittedFp, beadId: 'bd-test', stateId: 'Alpha' },
    },
    {
      type: 'PROJECT_TOOL_SUCCEEDED',
      data: {
        evidenceHandle: {
          admittedHarnessFingerprint: toolFp,
          toolName: 'tool_a',
        },
        beadId: 'bd-test',
      },
    },
    {
      type: 'STATE_TRANSITION_APPLIED',
      data: { admittedHarnessFingerprint: admittedFp, beadId: 'bd-test', nextState: 'done' },
    },
  ];
}

/**
 * Replay verifier: checks that all CRITICAL events in the log share the same
 * admittedHarnessFingerprint as the HARNESS_STARTUP_LINT_SUCCEEDED event.
 *
 * Returns { pass: true } if all fingerprints are consistent, or
 * { pass: false, violations: [...] } when divergence is detected.
 */
function verifyReplayFingerprints(events: SimulatedEvent[]): { pass: boolean; violations: string[] } {
  // Find the anchor fingerprint from HARNESS_STARTUP_LINT_SUCCEEDED or HARNESS_STARTED.
  const anchorEvent = events.find(e =>
    e.type === 'HARNESS_STARTUP_LINT_SUCCEEDED' || e.type === 'HARNESS_STARTED'
  );
  if (!anchorEvent || !anchorEvent.data.admittedHarnessFingerprint) {
    return { pass: false, violations: ['No anchor event with admittedHarnessFingerprint found'] };
  }
  const anchorFp = anchorEvent.data.admittedHarnessFingerprint;
  const violations: string[] = [];

  for (const event of events) {
    // Check top-level admittedHarnessFingerprint
    const fp = event.data.admittedHarnessFingerprint;
    if (fp !== undefined && fp !== anchorFp) {
      violations.push(
        `Event ${event.type} has admittedHarnessFingerprint="${fp}" but anchor is "${anchorFp}"`
      );
    }
    // Check nested evidenceHandle.admittedHarnessFingerprint
    const handle = event.data.evidenceHandle as { admittedHarnessFingerprint?: string } | undefined;
    if (handle?.admittedHarnessFingerprint !== undefined && handle.admittedHarnessFingerprint !== anchorFp) {
      violations.push(
        `Event ${event.type} evidenceHandle has admittedHarnessFingerprint="${handle.admittedHarnessFingerprint}" but anchor is "${anchorFp}"`
      );
    }
  }

  return { pass: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('replay fingerprint verification: consistent log passes', () => {
  it('a log where all events share the same fingerprint passes replay verification', () => {
    const admittedFp = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const log = buildRunEventLog(admittedFp);
    const result = verifyReplayFingerprints(log);
    expect(result.pass).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it('all events in a consistent run log carry a sha256:<hex> formatted fingerprint', () => {
    const admittedFp = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const log = buildRunEventLog(admittedFp);
    for (const event of log) {
      const fp = event.data.admittedHarnessFingerprint;
      if (fp !== undefined) {
        expect(fp).toMatch(/^sha256:[0-9a-f]{16}$/);
      }
    }
  });
});

describe('replay fingerprint verification: divergent fingerprint is a violation', () => {
  it('a log with a divergent tool evidence handle fingerprint fails replay verification', () => {
    const admittedFp = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    // Build a log where the tool handle carries a DIFFERENT (stale) fingerprint.
    const log = buildRunEventLog(admittedFp, { divergentTool: true });
    const result = verifyReplayFingerprints(log);
    expect(result.pass).toBe(false);
    expect(result.violations.length).toBeGreaterThanOrEqual(1);
    expect(result.violations.join(' ')).toMatch(/evidenceHandle|admittedHarnessFingerprint/i);
  });

  it('a log with no anchor event fails replay verification', () => {
    const log: SimulatedEvent[] = [
      { type: 'STATE_RUN_INITIALIZED', data: { beadId: 'bd-test' } },
    ];
    const result = verifyReplayFingerprints(log);
    expect(result.pass).toBe(false);
    expect(result.violations[0]).toMatch(/anchor/i);
  });
});

describe('replay fingerprint: admission fingerprint computed deterministically', () => {
  it('two runs with the same inputs produce the same admitted fingerprint (replay-safe)', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    expect(fp1).toBe(fp2);
  });

  it('the admitted fingerprint is stable across replay projection calls', () => {
    // Simulate replaying the same run N times — fingerprint must be identical.
    const rns: string[] = [];
    for (let i = 0; i < 5; i++) {
      rns.push(computeAdmittedHarnessFingerprint(BASE_INPUTS));
    }
    const allSame = rns.every(fp => fp === rns[0]);
    expect(allSame).toBe(true);
  });
});

describe('replay fingerprint: scenario coverage from AC5', () => {
  it('drift scenario 1 (config edit): produces distinct admitted fingerprints', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      buildProvenance: makeProvenance({ configHash: 'sha256:edited' }),
    });
    expect(fp1).not.toBe(fp2);
    // A run that admitted fp1 then replays events with fp2 would be a violation.
    const log1 = buildRunEventLog(fp1);
    const log2 = buildRunEventLog(fp2);
    // Each log is internally consistent.
    expect(verifyReplayFingerprints(log1).pass).toBe(true);
    expect(verifyReplayFingerprints(log2).pass).toBe(true);
    // But mixing events from both logs is a violation.
    const mixedLog = [log1[0], ...log2.slice(1)]; // anchor from run1, rest from run2
    const mixed = verifyReplayFingerprints(mixedLog);
    expect(mixed.pass).toBe(false);
  });

  it('drift scenario 2 (tool drift): produces distinct admitted fingerprints', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      verifierNames: ['tool_a', 'tool_b_new'],
    });
    expect(fp1).not.toBe(fp2);
  });

  it('drift scenario 3 (schema version): produces distinct admitted fingerprints', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      schemaVersions: ['ToolEvidenceHandle@2.0.0'],
    });
    expect(fp1).not.toBe(fp2);
  });

  it('drift scenario 4 (prompt asset): produces distinct admitted fingerprints', () => {
    const fp1 = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    const fp2 = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      trustFingerprint: 'trust:PROMPT_ASSET_CHANGED',
    });
    expect(fp1).not.toBe(fp2);
  });

  it('drift scenario 5 (restart stale): detects stale admitted state', () => {
    const admittedFp = computeAdmittedHarnessFingerprint(BASE_INPUTS);
    // After restart, config changed.
    const postRestartFp = computeAdmittedHarnessFingerprint({
      ...BASE_INPUTS,
      buildProvenance: makeProvenance({ configHash: 'sha256:changed_after_restart' }),
    });
    expect(admittedFp).not.toBe(postRestartFp);
    // A log anchored on admittedFp but with a STATE_RUN_INITIALIZED from post-restart
    // would carry a different fingerprint → replay violation.
    const staleLog: SimulatedEvent[] = [
      { type: 'HARNESS_STARTUP_LINT_SUCCEEDED', data: { admittedHarnessFingerprint: admittedFp } },
      { type: 'STATE_RUN_INITIALIZED', data: { admittedHarnessFingerprint: postRestartFp } }, // stale
    ];
    const result = verifyReplayFingerprints(staleLog);
    expect(result.pass).toBe(false);
  });
});
