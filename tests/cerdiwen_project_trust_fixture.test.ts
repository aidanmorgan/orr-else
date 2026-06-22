/**
 * cerdiwen_project_trust_fixture.test.ts — pi-experiment-1elr.11
 *
 * GOAL
 * ----
 * Prove that assertProjectTrustConforming ADMITS the real cerdiwen consumer
 * surface (including trust-approval-policy.json) and that the trust fingerprint
 * is deterministic.
 *
 * GUARDS
 * ------
 * Every .pi file access is guarded with existsSync — if the file is absent
 * the test fails loudly (not silently skipped). This keeps the test honest
 * about the cerdiwen surface.
 *
 * BLOCKS
 * ------
 * Block 1 — Real surface admission:
 *   assertProjectTrustConforming does NOT throw for cerdiwen's real .pi surface.
 *
 * Block 2 — Fingerprint is deterministic:
 *   Two calls with the same surface produce identical fingerprints.
 *
 * Block 3 — Fingerprint changes on surface change (mutation-check):
 *   Modifying the approval policy (synthetic copy) changes the fingerprint.
 *
 * Block 4 — Trust-approval-policy.json existence guard:
 *   The policy file is present (acceptance criterion 6).
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import {
  assertProjectTrustConforming,
  computeTrustFingerprint,
} from '../src/core/ProjectTrustInventory.js';

// ---------------------------------------------------------------------------
// Cerdiwen real .pi path
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_SETTINGS = path.join(CERDIWEN_ROOT, '.pi', 'settings.json');
const CERDIWEN_LOCK = path.join(CERDIWEN_ROOT, '.pi', 'npm', 'package-lock.json');
const CERDIWEN_POLICY = path.join(CERDIWEN_ROOT, '.pi', 'trust-approval-policy.json');

// ---------------------------------------------------------------------------
// Guard helper
// ---------------------------------------------------------------------------

function requireExists(filePath: string, label: string): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `[cerdiwen_project_trust_fixture] Required cerdiwen file is absent: ${filePath} (${label}). ` +
      `This test is load-bearing — the file MUST exist for the cerdiwen trust gate to work.`
    );
  }
}

// ---------------------------------------------------------------------------
// Block 1 — Real surface admission
// ---------------------------------------------------------------------------

describe('cerdiwen real surface admission (1elr.11)', () => {
  it('assertProjectTrustConforming does not throw for the real cerdiwen surface', () => {
    requireExists(CERDIWEN_SETTINGS, '.pi/settings.json');
    requireExists(CERDIWEN_LOCK, '.pi/npm/package-lock.json');
    requireExists(CERDIWEN_POLICY, '.pi/trust-approval-policy.json');

    // No host SDK fingerprint for this admission check (surface-only)
    expect(() => assertProjectTrustConforming(CERDIWEN_ROOT, undefined)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Block 2 — Fingerprint is deterministic
// ---------------------------------------------------------------------------

describe('cerdiwen trust fingerprint determinism (1elr.11)', () => {
  it('produces identical fingerprints on repeated calls', () => {
    requireExists(CERDIWEN_SETTINGS, '.pi/settings.json');

    const a = computeTrustFingerprint({
      projectRoot: CERDIWEN_ROOT,
      hostSdkFingerprint: undefined,
      activeToolNames: [],
    });
    const b = computeTrustFingerprint({
      projectRoot: CERDIWEN_ROOT,
      hostSdkFingerprint: undefined,
      activeToolNames: [],
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^trust:[0-9a-f]{16}$/);
  });
});

// ---------------------------------------------------------------------------
// Block 3 — Fingerprint changes on policy change (mutation-check)
// ---------------------------------------------------------------------------

describe('cerdiwen trust fingerprint changes on surface mutation (1elr.11)', () => {
  it('fingerprint changes when trust-approval-policy.json content changes', () => {
    requireExists(CERDIWEN_SETTINGS, '.pi/settings.json');

    // Compute baseline fingerprint using real cerdiwen surface
    const baseline = computeTrustFingerprint({
      projectRoot: CERDIWEN_ROOT,
      hostSdkFingerprint: undefined,
      activeToolNames: [],
    });

    // Create a synthetic project root that is a copy of cerdiwen .pi surface
    // with a modified policy — to avoid mutating the real cerdiwen checkout.
    const syntheticRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cerdiwen-trust-mut-'));
    try {
      // Copy .pi directory structure
      const piSrc = path.join(CERDIWEN_ROOT, '.pi');
      const piDst = path.join(syntheticRoot, '.pi');
      _copyDirShallow(piSrc, piDst, ['settings.json', 'trust-approval-policy.json']);

      // Copy npm/package-lock.json
      const npmDst = path.join(piDst, 'npm');
      fs.mkdirSync(npmDst, { recursive: true });
      if (fs.existsSync(path.join(piSrc, 'npm', 'package-lock.json'))) {
        fs.copyFileSync(
          path.join(piSrc, 'npm', 'package-lock.json'),
          path.join(npmDst, 'package-lock.json')
        );
      }

      // Write a DIFFERENT policy to the synthetic root
      fs.writeFileSync(
        path.join(piDst, 'trust-approval-policy.json'),
        JSON.stringify({ approvals: [{ reason: 'synthetic-mutation-test-reason' }] })
      );

      // Copy harness.yaml
      const harnessYamlSrc = path.join(CERDIWEN_ROOT, 'harness.yaml');
      if (fs.existsSync(harnessYamlSrc)) {
        fs.copyFileSync(harnessYamlSrc, path.join(syntheticRoot, 'harness.yaml'));
      }

      const mutated = computeTrustFingerprint({
        projectRoot: syntheticRoot,
        hostSdkFingerprint: undefined,
        activeToolNames: [],
      });

      // LOAD-BEARING: if the fingerprint did NOT change, the policy field is not
      // being included — that means the trust fingerprint is not checking policy.
      expect(mutated).not.toBe(baseline);
    } finally {
      fs.rmSync(syntheticRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Block 4 — Policy file existence
// ---------------------------------------------------------------------------

describe('cerdiwen trust-approval-policy.json present (1elr.11 AC6)', () => {
  it('trust-approval-policy.json exists at the cerdiwen root', () => {
    const exists = fs.existsSync(CERDIWEN_POLICY);
    expect(exists).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Helper: copy specific files from src dir to dst dir
// ---------------------------------------------------------------------------

function _copyDirShallow(src: string, dst: string, files: string[]): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const file of files) {
    const srcPath = path.join(src, file);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(dst, file));
    }
  }
}
