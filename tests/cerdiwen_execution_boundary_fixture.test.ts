/**
 * cerdiwen_execution_boundary_fixture.test.ts — pi-experiment-1elr.12
 *
 * GOAL
 * ----
 * Prove that assertExecutionBoundaryConforming ADMITS the real cerdiwen consumer
 * surface (non-interactive, zero approvals) and that the boundary fingerprint
 * is deterministic.
 *
 * GUARDS
 * ------
 * Every .pi file access is guarded with requireExists — if the file is absent
 * the test fails loudly (not silently skipped). This keeps the test honest
 * about the cerdiwen surface.
 *
 * BLOCKS
 * ------
 * Block 1 — Policy file exists:
 *   .pi/execution-policy.json is present at the cerdiwen root.
 *
 * Block 2 — Real surface admission (non-interactive, zero approvals):
 *   assertExecutionBoundaryConforming does NOT throw for cerdiwen's real .pi surface
 *   with interactiveOperatorMode: false (non-interactive cerdiwen run admitted with
 *   zero approvals).
 *
 * Block 3 — Fingerprint is deterministic:
 *   Two calls with the same surface produce identical fingerprints matching
 *   /^execboundary:[0-9a-f]{16}$/.
 *
 * Block 4 — Fingerprint changes on mutation:
 *   Modifying the policy (synthetic copy) changes the fingerprint.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import {
  assertExecutionBoundaryConforming,
  computeExecutionBoundaryFingerprint,
} from '../src/core/PiExecutionBoundaryInventory.js';

// ---------------------------------------------------------------------------
// Cerdiwen real .pi path
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_EXECUTION_POLICY = path.join(CERDIWEN_ROOT, '.pi', 'execution-policy.json');

// ---------------------------------------------------------------------------
// Guard helper
// ---------------------------------------------------------------------------

function requireExists(filePath: string, label: string): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `[cerdiwen_execution_boundary_fixture] Required cerdiwen file is absent: ${filePath} (${label}). ` +
      `This test is load-bearing — the file MUST exist for the cerdiwen boundary gate to work.`
    );
  }
}

// ---------------------------------------------------------------------------
// Block 1 — Policy file exists
// ---------------------------------------------------------------------------

describe('cerdiwen execution-policy.json present (1elr.12 AC6)', () => {
  it('execution-policy.json exists at the cerdiwen root', () => {
    const exists = fs.existsSync(CERDIWEN_EXECUTION_POLICY);
    expect(exists).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Block 2 — Real surface admission (non-interactive, zero approvals)
// ---------------------------------------------------------------------------

describe('cerdiwen real surface admission (1elr.12)', () => {
  it('assertExecutionBoundaryConforming does not throw for the real cerdiwen surface (non-interactive)', () => {
    requireExists(CERDIWEN_EXECUTION_POLICY, '.pi/execution-policy.json');

    // Non-interactive cerdiwen run: interactiveOperatorMode must be false.
    // The policy must have ZERO ask-gated entries (pre_approved with no approval)
    // so this does not throw.
    expect(() =>
      assertExecutionBoundaryConforming(CERDIWEN_ROOT, { interactiveOperatorMode: false })
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Block 3 — Fingerprint is deterministic
// ---------------------------------------------------------------------------

describe('cerdiwen execution boundary fingerprint determinism (1elr.12)', () => {
  it('produces identical fingerprints on repeated calls', () => {
    requireExists(CERDIWEN_EXECUTION_POLICY, '.pi/execution-policy.json');

    const a = computeExecutionBoundaryFingerprint(CERDIWEN_ROOT);
    const b = computeExecutionBoundaryFingerprint(CERDIWEN_ROOT);
    expect(a).toBe(b);
    expect(a).toMatch(/^execboundary:[0-9a-f]{16}$/);
  });
});

// ---------------------------------------------------------------------------
// Block 4 — Fingerprint changes on mutation
// ---------------------------------------------------------------------------

describe('cerdiwen execution boundary fingerprint changes on mutation (1elr.12)', () => {
  it('fingerprint changes when execution-policy.json content changes', () => {
    requireExists(CERDIWEN_EXECUTION_POLICY, '.pi/execution-policy.json');

    // Compute baseline fingerprint using real cerdiwen surface
    const baseline = computeExecutionBoundaryFingerprint(CERDIWEN_ROOT);

    // Create a synthetic project root with a modified policy
    const syntheticRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cerdiwen-eb-mut-'));
    try {
      const piDst = path.join(syntheticRoot, '.pi');
      fs.mkdirSync(piDst, { recursive: true });

      // Write a DIFFERENT policy to the synthetic root
      const realPolicy = JSON.parse(fs.readFileSync(CERDIWEN_EXECUTION_POLICY, 'utf8'));
      const mutatedPolicy = {
        ...realPolicy,
        riskClasses: {
          ...realPolicy.riskClasses,
          network: 'allow', // mutate one risk class
        },
      };
      fs.writeFileSync(
        path.join(piDst, 'execution-policy.json'),
        JSON.stringify(mutatedPolicy, null, 2)
      );

      const mutated = computeExecutionBoundaryFingerprint(syntheticRoot);

      // LOAD-BEARING: if the fingerprint did NOT change, the policy is not being included.
      expect(mutated).not.toBe(baseline);
      expect(mutated).toMatch(/^execboundary:[0-9a-f]{16}$/);
    } finally {
      fs.rmSync(syntheticRoot, { recursive: true, force: true });
    }
  });
});
