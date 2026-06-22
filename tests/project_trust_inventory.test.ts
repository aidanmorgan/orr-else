/**
 * project_trust_inventory.test.ts — pi-experiment-1elr.11
 *
 * Tests for ProjectTrustInventory:
 *
 *   (a) computeTrustFingerprint is deterministic and changes on trust/package/
 *       tool/policy changes.
 *   (b) loadTrustApprovalPolicy: absent file → empty policy, present valid file →
 *       parsed policy, invalid JSON → error, invalid schema → error.
 *   (c) assertProjectTrustConforming: passes when settings + lock present and consistent,
 *       fails when settings missing, lock missing, settings parse error, lock parse error,
 *       package version drift (unless approved), SDK peer drift (unless approved).
 *   (d) Approval policy admits specific violations.
 *   (e) Fingerprint changes on every trust surface change.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  computeTrustFingerprint,
  loadTrustApprovalPolicy,
  assertProjectTrustConforming,
  ProjectTrustError,
  TRUST_BOUNDARY_IDS,
  TRUST_APPROVAL_POLICY_SCHEMA_ID,
} from '../src/core/ProjectTrustInventory.js';
import type { HostSdkFingerprint } from '../src/core/PackageConformance.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeProjectRoot(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pti-test-')));
}

function writeSettings(projectRoot: string, obj: unknown): void {
  const dir = path.join(projectRoot, '.pi');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(obj));
}

function writeLock(projectRoot: string, obj: unknown): void {
  const dir = path.join(projectRoot, '.pi', 'npm');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(obj));
}

function writePolicy(projectRoot: string, obj: unknown): void {
  const dir = path.join(projectRoot, '.pi');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'trust-approval-policy.json'), JSON.stringify(obj));
}

function minimalSettings(packages: string[] = []): unknown {
  return { packages };
}

function minimalLock(packages: Record<string, { version: string }> = {}): unknown {
  return { lockfileVersion: 3, packages };
}

function fakeHostSdk(version: string = '1.0.0'): HostSdkFingerprint {
  return { version, fingerprint: version.slice(0, 16).padEnd(16, '0') };
}

// ---------------------------------------------------------------------------
// TRUST_BOUNDARY_IDS
// ---------------------------------------------------------------------------

describe('TRUST_BOUNDARY_IDS', () => {
  it('contains TRUST_APPROVAL_POLICY_SCHEMA_ID', () => {
    expect(TRUST_BOUNDARY_IDS.has(TRUST_APPROVAL_POLICY_SCHEMA_ID)).toBe(true);
  });

  it('exports a non-empty set', () => {
    expect(TRUST_BOUNDARY_IDS.size).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// loadTrustApprovalPolicy
// ---------------------------------------------------------------------------

describe('loadTrustApprovalPolicy', () => {
  let projectRoot: string;

  beforeEach(() => { projectRoot = makeProjectRoot(); });
  afterEach(() => { fs.rmSync(projectRoot, { recursive: true, force: true }); });

  it('returns empty policy when .pi/trust-approval-policy.json is absent', () => {
    const { policy, error } = loadTrustApprovalPolicy(projectRoot);
    expect(error).toBeUndefined();
    expect(policy).toEqual({ approvals: [] });
  });

  it('parses a valid policy file', () => {
    writePolicy(projectRoot, { approvals: [{ reason: 'test-reason' }] });
    const { policy, error } = loadTrustApprovalPolicy(projectRoot);
    expect(error).toBeUndefined();
    expect(policy?.approvals).toHaveLength(1);
    expect(policy?.approvals[0].reason).toBe('test-reason');
  });

  it('returns PTI_POLICY_PARSE_ERROR on invalid JSON', () => {
    const dir = path.join(projectRoot, '.pi');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'trust-approval-policy.json'), 'NOT_JSON{{{');
    const { policy, error } = loadTrustApprovalPolicy(projectRoot);
    expect(policy).toBeUndefined();
    expect(error?.ruleCode).toBe('PTI_POLICY_PARSE_ERROR');
  });

  it('returns PTI_POLICY_SCHEMA_INVALID when schema fails', () => {
    // Missing required 'approvals' field
    writePolicy(projectRoot, { wrongField: true });
    const { policy, error } = loadTrustApprovalPolicy(projectRoot);
    expect(policy).toBeUndefined();
    expect(error?.ruleCode).toBe('PTI_POLICY_SCHEMA_INVALID');
  });

  it('returns PTI_POLICY_SCHEMA_INVALID when approval entry missing reason', () => {
    writePolicy(projectRoot, { approvals: [{ notReason: 'x' }] });
    const { policy, error } = loadTrustApprovalPolicy(projectRoot);
    expect(policy).toBeUndefined();
    expect(error?.ruleCode).toBe('PTI_POLICY_SCHEMA_INVALID');
  });
});

// ---------------------------------------------------------------------------
// computeTrustFingerprint — determinism + changes on drift
// ---------------------------------------------------------------------------

describe('computeTrustFingerprint', () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = makeProjectRoot();
    // Set up a base surface
    writeSettings(projectRoot, minimalSettings(['npm:orr-else@1.0.0']));
    writeLock(projectRoot, minimalLock({ 'node_modules/orr-else': { version: '1.0.0' } }));
    // Create .pi dir structure
    fs.mkdirSync(path.join(projectRoot, '.pi', 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, '.pi', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, '.pi', 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'harness.yaml'), 'settings:\n  startState: Alpha\n');
  });
  afterEach(() => { fs.rmSync(projectRoot, { recursive: true, force: true }); });

  it('returns a string starting with "trust:"', () => {
    const fp = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    expect(fp).toMatch(/^trust:[0-9a-f]{16}$/);
  });

  it('is deterministic — same surface produces same fingerprint', () => {
    const a = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    const b = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    expect(a).toBe(b);
  });

  it('changes when settings.json changes', () => {
    const before = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    writeSettings(projectRoot, minimalSettings(['npm:orr-else@2.0.0']));
    const after = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    expect(before).not.toBe(after);
  });

  it('changes when package-lock.json changes', () => {
    const before = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    writeLock(projectRoot, minimalLock({ 'node_modules/orr-else': { version: '1.0.1' } }));
    const after = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    expect(before).not.toBe(after);
  });

  it('changes when an extension is added', () => {
    const before = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    fs.writeFileSync(path.join(projectRoot, '.pi', 'extensions', 'new-ext.ts'), '// ext');
    const after = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    expect(before).not.toBe(after);
  });

  it('changes when active tools change', () => {
    const before = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: ['toolA'] });
    const after = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: ['toolA', 'toolB'] });
    expect(before).not.toBe(after);
  });

  it('changes when host SDK fingerprint changes', () => {
    const before = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: fakeHostSdk('1.0.0'), activeToolNames: [] });
    const after = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: fakeHostSdk('1.1.0'), activeToolNames: [] });
    expect(before).not.toBe(after);
  });

  it('changes when trust-approval-policy.json is added', () => {
    const before = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    writePolicy(projectRoot, { approvals: [] });
    const after = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    expect(before).not.toBe(after);
  });

  it('changes when harness.yaml changes', () => {
    const before = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    fs.writeFileSync(path.join(projectRoot, 'harness.yaml'), 'settings:\n  startState: Beta\n');
    const after = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: [] });
    expect(before).not.toBe(after);
  });

  it('active tool order is normalized — [A,B] same as [B,A]', () => {
    const ab = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: ['toolA', 'toolB'] });
    const ba = computeTrustFingerprint({ projectRoot, hostSdkFingerprint: undefined, activeToolNames: ['toolB', 'toolA'] });
    expect(ab).toBe(ba);
  });
});

// ---------------------------------------------------------------------------
// assertProjectTrustConforming
// ---------------------------------------------------------------------------

describe('assertProjectTrustConforming', () => {
  let projectRoot: string;

  beforeEach(() => { projectRoot = makeProjectRoot(); });
  afterEach(() => { fs.rmSync(projectRoot, { recursive: true, force: true }); });

  it('passes when settings and lock are present and consistent', () => {
    writeSettings(projectRoot, minimalSettings(['npm:orr-else@1.0.0']));
    writeLock(projectRoot, minimalLock({ 'node_modules/orr-else': { version: '1.0.0' } }));
    expect(() => assertProjectTrustConforming(projectRoot, undefined)).not.toThrow();
  });

  it('passes with empty packages list', () => {
    writeSettings(projectRoot, minimalSettings([]));
    writeLock(projectRoot, minimalLock({}));
    expect(() => assertProjectTrustConforming(projectRoot, undefined)).not.toThrow();
  });

  it('throws PTI_SETTINGS_MISSING when .pi/settings.json absent', () => {
    writeLock(projectRoot, minimalLock({}));
    expect(() => assertProjectTrustConforming(projectRoot, undefined))
      .toThrow(ProjectTrustError);
    try {
      assertProjectTrustConforming(projectRoot, undefined);
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectTrustError);
      const codes = (e as ProjectTrustError).violations.map(v => v.ruleCode);
      expect(codes).toContain('PTI_SETTINGS_MISSING');
    }
  });

  it('throws PTI_LOCK_MISSING when .pi/npm/package-lock.json absent', () => {
    writeSettings(projectRoot, minimalSettings([]));
    try {
      assertProjectTrustConforming(projectRoot, undefined);
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectTrustError);
      const codes = (e as ProjectTrustError).violations.map(v => v.ruleCode);
      expect(codes).toContain('PTI_LOCK_MISSING');
    }
  });

  it('throws PTI_SETTINGS_PARSE_ERROR when settings.json is not valid JSON', () => {
    const dir = path.join(projectRoot, '.pi');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), 'NOT_JSON{{{');
    writeLock(projectRoot, minimalLock({}));
    try {
      assertProjectTrustConforming(projectRoot, undefined);
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectTrustError);
      const codes = (e as ProjectTrustError).violations.map(v => v.ruleCode);
      expect(codes).toContain('PTI_SETTINGS_PARSE_ERROR');
    }
  });

  it('throws PTI_LOCK_PARSE_ERROR when package-lock.json is not valid JSON', () => {
    writeSettings(projectRoot, minimalSettings([]));
    const dir = path.join(projectRoot, '.pi', 'npm');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package-lock.json'), 'BAD{{{');
    try {
      assertProjectTrustConforming(projectRoot, undefined);
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectTrustError);
      const codes = (e as ProjectTrustError).violations.map(v => v.ruleCode);
      expect(codes).toContain('PTI_LOCK_PARSE_ERROR');
    }
  });

  it('throws PTI_PACKAGE_VERSION_DRIFT when pinned != resolved', () => {
    writeSettings(projectRoot, minimalSettings(['npm:orr-else@1.0.0']));
    writeLock(projectRoot, minimalLock({ 'node_modules/orr-else': { version: '1.0.1' } }));
    try {
      assertProjectTrustConforming(projectRoot, undefined);
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectTrustError);
      const codes = (e as ProjectTrustError).violations.map(v => v.ruleCode);
      expect(codes).toContain('PTI_PACKAGE_VERSION_DRIFT');
    }
  });

  it('passes when version drift is admitted by approval policy (package-version-drift reason)', () => {
    writeSettings(projectRoot, minimalSettings(['npm:orr-else@1.0.0']));
    writeLock(projectRoot, minimalLock({ 'node_modules/orr-else': { version: '1.0.1' } }));
    writePolicy(projectRoot, {
      approvals: [{ reason: 'package-version-drift: orr-else@1.0.0 vs resolved 1.0.1' }]
    });
    expect(() => assertProjectTrustConforming(projectRoot, undefined)).not.toThrow();
  });

  it('passes when version drift is admitted by approval policy (orr-else name match)', () => {
    writeSettings(projectRoot, minimalSettings(['npm:orr-else@1.0.0']));
    writeLock(projectRoot, minimalLock({ 'node_modules/orr-else': { version: '1.0.1' } }));
    writePolicy(projectRoot, {
      approvals: [{ reason: 'admitted: orr-else version drift for local testing' }]
    });
    expect(() => assertProjectTrustConforming(projectRoot, undefined)).not.toThrow();
  });

  it('throws PTI_SDK_PEER_DRIFT when host SDK differs from lock', () => {
    writeSettings(projectRoot, minimalSettings([]));
    writeLock(projectRoot, minimalLock({
      'node_modules/@earendil-works/pi-ai': { version: '2.0.0' }
    }));
    const hostSdk = fakeHostSdk('1.9.0');
    try {
      assertProjectTrustConforming(projectRoot, hostSdk);
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectTrustError);
      const codes = (e as ProjectTrustError).violations.map(v => v.ruleCode);
      expect(codes).toContain('PTI_SDK_PEER_DRIFT');
    }
  });

  it('passes SDK peer drift when admitted by approval policy', () => {
    writeSettings(projectRoot, minimalSettings([]));
    writeLock(projectRoot, minimalLock({
      'node_modules/@earendil-works/pi-ai': { version: '2.0.0' }
    }));
    const hostSdk = fakeHostSdk('1.9.0');
    writePolicy(projectRoot, {
      approvals: [{ reason: 'sdk-peer-drift: @earendil-works/pi-ai@1.9.0 vs resolved 2.0.0' }]
    });
    expect(() => assertProjectTrustConforming(projectRoot, hostSdk)).not.toThrow();
  });

  it('throws PTI_POLICY_PARSE_ERROR when policy file is invalid JSON', () => {
    writeSettings(projectRoot, minimalSettings([]));
    writeLock(projectRoot, minimalLock({}));
    const dir = path.join(projectRoot, '.pi');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'trust-approval-policy.json'), 'NOT_JSON');
    try {
      assertProjectTrustConforming(projectRoot, undefined);
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectTrustError);
      const codes = (e as ProjectTrustError).violations.map(v => v.ruleCode);
      expect(codes).toContain('PTI_POLICY_PARSE_ERROR');
    }
  });

  it('collects multiple violations (settings + lock both missing)', () => {
    // Neither settings nor lock present
    try {
      assertProjectTrustConforming(projectRoot, undefined);
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectTrustError);
      const codes = (e as ProjectTrustError).violations.map(v => v.ruleCode);
      expect(codes).toContain('PTI_SETTINGS_MISSING');
      expect(codes).toContain('PTI_LOCK_MISSING');
    }
  });

  it('error message contains rule code and subject, not raw payload bodies', () => {
    writeSettings(projectRoot, minimalSettings(['npm:orr-else@1.0.0']));
    writeLock(projectRoot, minimalLock({ 'node_modules/orr-else': { version: '1.0.1' } }));
    try {
      assertProjectTrustConforming(projectRoot, undefined);
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectTrustError);
      const msg = (e as Error).message;
      expect(msg).toContain('PTI_PACKAGE_VERSION_DRIFT');
      // No raw JSON bodies in message
      expect(msg).not.toContain('"lockfileVersion"');
    }
  });
});
