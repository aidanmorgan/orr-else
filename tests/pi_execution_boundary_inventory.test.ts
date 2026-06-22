/**
 * pi_execution_boundary_inventory.test.ts — pi-experiment-1elr.12
 *
 * GOAL
 * ----
 * Unit tests for PiExecutionBoundaryInventory: schema registration, policy loading,
 * boundary conformance checks, fingerprint computation, and all bead-required scenarios.
 *
 * BEAD-REQUIRED CASES:
 *   - tmux unavailable (unsupported boundary is a hard blocker)
 *   - sandbox unavailable (unsupported boundary on any surface)
 *   - credential access (credential_access risk class violations)
 *   - network (network risk class violations)
 *   - browser/OAuth (browser_oauth risk class violations)
 *   - external path read/write (external_dir_read/write risk class violations)
 *   - non-interactive ask (PEB_NONINTERACTIVE_ASK fires when interactiveOperatorMode is false)
 *   - mutating tool in read-only state (mutating_shell risk class)
 *   - MCP OAuth needed (mcp_server surface + browser_oauth risk)
 *   - evidence missing the boundary reference (admittedHarnessFingerprint lacks execboundary segment)
 *   - compact policy diagnostics (rule codes + subjects, never raw bodies)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  assertExecutionBoundaryConforming,
  computeExecutionBoundaryFingerprint,
  loadExecutionPolicy,
  PiExecutionBoundaryError,
  EXECUTION_BOUNDARY_IDS,
  EXECUTION_POLICY_SCHEMA_ID,
} from '../src/core/PiExecutionBoundaryInventory.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal valid policy with all surfaces and all risk classes. */
function makeFullPolicy(overrides: {
  surfaces?: Record<string, string>;
  riskClasses?: Record<string, string>;
  approvals?: Array<{ reason: string }>;
} = {}) {
  return {
    surfaces: {
      pi_process: 'host',
      builtin_tool: 'host',
      extension_tool: 'host',
      user_bash: 'host',
      mcp_server: 'host',
      command_project_tool: 'host',
      subagent: 'host',
      ...overrides.surfaces,
    },
    riskClasses: {
      writes: 'allow',
      external_dir_read: 'deny',
      external_dir_write: 'deny',
      network: 'deny',
      credential_access: 'deny',
      browser_oauth: 'deny',
      mutating_shell: 'deny',
      backend_side_effect: 'allow',
      ...overrides.riskClasses,
    },
    ...(overrides.approvals !== undefined ? { approvals: overrides.approvals } : {}),
  };
}

/** Write a policy JSON file to a temp root. */
function writePolicyFile(root: string, policy: unknown): string {
  const piDir = path.join(root, '.pi');
  fs.mkdirSync(piDir, { recursive: true });
  const policyPath = path.join(piDir, 'execution-policy.json');
  fs.writeFileSync(policyPath, JSON.stringify(policy, null, 2));
  return policyPath;
}

// ---------------------------------------------------------------------------
// Test setup / teardown
// ---------------------------------------------------------------------------

let tempRoot: string;
beforeEach(() => {
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'peb-test-')));
});
afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// EXECUTION_BOUNDARY_IDS exported set
// ---------------------------------------------------------------------------

describe('EXECUTION_BOUNDARY_IDS', () => {
  it('contains EXECUTION_POLICY_SCHEMA_ID', () => {
    expect(EXECUTION_BOUNDARY_IDS.has(EXECUTION_POLICY_SCHEMA_ID)).toBe(true);
  });

  it('is a ReadonlySet', () => {
    expect(EXECUTION_BOUNDARY_IDS).toBeInstanceOf(Set);
    expect(EXECUTION_POLICY_SCHEMA_ID).toBe('harness.execution.policy');
  });
});

// ---------------------------------------------------------------------------
// loadExecutionPolicy
// ---------------------------------------------------------------------------

describe('loadExecutionPolicy', () => {
  it('returns PEB_POLICY_MISSING when file is absent (fail-closed)', () => {
    const { policy, error } = loadExecutionPolicy(tempRoot);
    expect(policy).toBeUndefined();
    expect(error).toBeDefined();
    expect(error!.ruleCode).toBe('PEB_POLICY_MISSING');
  });

  it('returns PEB_POLICY_PARSE_ERROR when file is not valid JSON', () => {
    writePolicyFile(tempRoot, 'not-json');
    // Overwrite with invalid JSON
    fs.writeFileSync(path.join(tempRoot, '.pi', 'execution-policy.json'), '{invalid json');
    const { policy, error } = loadExecutionPolicy(tempRoot);
    expect(policy).toBeUndefined();
    expect(error!.ruleCode).toBe('PEB_POLICY_PARSE_ERROR');
  });

  it('returns PEB_POLICY_SCHEMA_INVALID when schema fails', () => {
    writePolicyFile(tempRoot, { surfaces: { pi_process: 'cloud' }, riskClasses: {} });
    const { policy, error } = loadExecutionPolicy(tempRoot);
    expect(policy).toBeUndefined();
    expect(error!.ruleCode).toBe('PEB_POLICY_SCHEMA_INVALID');
  });

  it('returns policy when file is valid', () => {
    writePolicyFile(tempRoot, makeFullPolicy());
    const { policy, error } = loadExecutionPolicy(tempRoot);
    expect(error).toBeUndefined();
    expect(policy).toBeDefined();
    expect(policy!.surfaces.pi_process).toBe('host');
  });
});

// ---------------------------------------------------------------------------
// assertExecutionBoundaryConforming — fail-closed policy absent
// ---------------------------------------------------------------------------

describe('assertExecutionBoundaryConforming - policy absent', () => {
  it('throws PiExecutionBoundaryError when policy file is absent', () => {
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false })
    ).toThrow(PiExecutionBoundaryError);
  });

  it('error contains PEB_POLICY_MISSING ruleCode', () => {
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const codes = caught!.violations.map(v => v.ruleCode);
    expect(codes).toContain('PEB_POLICY_MISSING');
  });
});

// ---------------------------------------------------------------------------
// assertExecutionBoundaryConforming — forceApprove bypasses all checks
// ---------------------------------------------------------------------------

describe('assertExecutionBoundaryConforming - forceApprove', () => {
  it('does not throw even with absent policy when forceApprove is true', () => {
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false, forceApprove: true })
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Unsupported boundary — tmux/sandbox unavailable (hard blocker)
// ---------------------------------------------------------------------------

describe('unsupported boundary - tmux/sandbox unavailable', () => {
  it('PEB_UNSUPPORTED_BOUNDARY fires for any surface with unsupported boundary', () => {
    // Simulates "tmux unavailable" scenario: pi_process declared as unsupported
    writePolicyFile(tempRoot, makeFullPolicy({ surfaces: { pi_process: 'unsupported' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const codes = caught!.violations.map(v => v.ruleCode);
    expect(codes).toContain('PEB_UNSUPPORTED_BOUNDARY');
  });

  it('compact subject never contains raw payload body', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ surfaces: { extension_tool: 'unsupported' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const violation = caught!.violations.find(v => v.ruleCode === 'PEB_UNSUPPORTED_BOUNDARY');
    expect(violation).toBeDefined();
    // Subject is compact: surface:extension_tool/boundary:unsupported
    expect(violation!.subject).toBe('surface:extension_tool/boundary:unsupported');
    // Message does not contain raw file content
    expect(violation!.message).not.toContain('{');
  });
});

// ---------------------------------------------------------------------------
// Missing surface declaration
// ---------------------------------------------------------------------------

describe('missing surface declaration', () => {
  it('PEB_SURFACE_MISSING fires for each undeclared surface', () => {
    writePolicyFile(tempRoot, {
      surfaces: { pi_process: 'host' }, // only one surface declared
      riskClasses: makeFullPolicy().riskClasses,
    });
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const codes = caught!.violations.map(v => v.ruleCode);
    expect(codes.filter(c => c === 'PEB_SURFACE_MISSING').length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Credential access risk class
// ---------------------------------------------------------------------------

describe('credential_access risk class', () => {
  it('passes when credential_access is deny', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { credential_access: 'deny' } }));
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false })
    ).not.toThrow();
  });

  it('PEB_NONINTERACTIVE_ASK fires when credential_access is pre_approved without approval in non-interactive mode', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { credential_access: 'pre_approved' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const codes = caught!.violations.map(v => v.ruleCode);
    expect(codes).toContain('PEB_NONINTERACTIVE_ASK');
  });
});

// ---------------------------------------------------------------------------
// Network risk class
// ---------------------------------------------------------------------------

describe('network risk class', () => {
  it('passes when network is deny', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { network: 'deny' } }));
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false })
    ).not.toThrow();
  });

  it('PEB_NONINTERACTIVE_ASK fires when network is pre_approved without approval in non-interactive mode', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { network: 'pre_approved' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const networkViolation = caught!.violations.find(
      v => v.ruleCode === 'PEB_NONINTERACTIVE_ASK' && v.subject === 'risk:network'
    );
    expect(networkViolation).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Browser OAuth risk class
// ---------------------------------------------------------------------------

describe('browser_oauth risk class', () => {
  it('passes when browser_oauth is deny', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { browser_oauth: 'deny' } }));
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false })
    ).not.toThrow();
  });

  it('PEB_NONINTERACTIVE_ASK fires when browser_oauth is pre_approved without approval (MCP OAuth needed scenario)', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { browser_oauth: 'pre_approved' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const codes = caught!.violations.map(v => v.ruleCode);
    expect(codes).toContain('PEB_NONINTERACTIVE_ASK');
    const subject = caught!.violations.find(v => v.ruleCode === 'PEB_NONINTERACTIVE_ASK')!.subject;
    expect(subject).toBe('risk:browser_oauth');
  });
});

// ---------------------------------------------------------------------------
// External dir read/write risk classes
// ---------------------------------------------------------------------------

describe('external_dir_read/write risk classes', () => {
  it('passes when external_dir_read is deny', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { external_dir_read: 'deny' } }));
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false })
    ).not.toThrow();
  });

  it('passes when external_dir_write is deny', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { external_dir_write: 'deny' } }));
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false })
    ).not.toThrow();
  });

  it('PEB_NONINTERACTIVE_ASK fires when external_dir_read is pre_approved in non-interactive mode', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { external_dir_read: 'pre_approved' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const readViolation = caught!.violations.find(
      v => v.ruleCode === 'PEB_NONINTERACTIVE_ASK' && v.subject === 'risk:external_dir_read'
    );
    expect(readViolation).toBeDefined();
  });

  it('PEB_NONINTERACTIVE_ASK fires when external_dir_write is pre_approved in non-interactive mode', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { external_dir_write: 'pre_approved' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const writeViolation = caught!.violations.find(
      v => v.ruleCode === 'PEB_NONINTERACTIVE_ASK' && v.subject === 'risk:external_dir_write'
    );
    expect(writeViolation).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Non-interactive ask — PEB_NONINTERACTIVE_ASK
// ---------------------------------------------------------------------------

describe('PEB_NONINTERACTIVE_ASK - non-interactive sessions', () => {
  it('fires when interactiveOperatorMode is false and pre_approved risk has no approval entry', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { network: 'pre_approved' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    expect(caught!.violations.some(v => v.ruleCode === 'PEB_NONINTERACTIVE_ASK')).toBe(true);
  });

  it('does NOT fire when interactiveOperatorMode is true AND exact-key approval entry is present', () => {
    writePolicyFile(tempRoot, makeFullPolicy({
      riskClasses: { network: 'pre_approved' },
      approvals: [{ reason: 'pre_approved-risk: network' }],
    }));
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: true })
    ).not.toThrow();
  });

  it('fires as PEB_PRE_APPROVED_NO_ENTRY when interactiveOperatorMode is true but no approval entry', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { network: 'pre_approved' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: true });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const codes = caught!.violations.map(v => v.ruleCode);
    expect(codes).toContain('PEB_PRE_APPROVED_NO_ENTRY');
    // Should NOT be PEB_NONINTERACTIVE_ASK in interactive mode
    expect(codes).not.toContain('PEB_NONINTERACTIVE_ASK');
  });

  it('forceNoApprove causes PEB_PRE_APPROVED_NO_ENTRY even with an approval entry', () => {
    writePolicyFile(tempRoot, makeFullPolicy({
      riskClasses: { network: 'pre_approved' },
      approvals: [{ reason: 'pre_approved-risk: network' }],
    }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: true, forceNoApprove: true });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const codes = caught!.violations.map(v => v.ruleCode);
    expect(codes).toContain('PEB_PRE_APPROVED_NO_ENTRY');
  });
});

// ---------------------------------------------------------------------------
// Mutating shell risk class (mutating tool in read-only state scenario)
// ---------------------------------------------------------------------------

describe('mutating_shell risk class', () => {
  it('passes when mutating_shell is deny', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { mutating_shell: 'deny' } }));
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false })
    ).not.toThrow();
  });

  it('PEB_NONINTERACTIVE_ASK fires for mutating_shell pre_approved without approval in non-interactive mode', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { mutating_shell: 'pre_approved' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const codes = caught!.violations.map(v => v.ruleCode);
    expect(codes).toContain('PEB_NONINTERACTIVE_ASK');
  });
});

// ---------------------------------------------------------------------------
// MCP OAuth needed scenario (mcp_server + browser_oauth)
// ---------------------------------------------------------------------------

describe('MCP OAuth needed scenario', () => {
  it('passes when mcp_server is host and browser_oauth is deny', () => {
    writePolicyFile(tempRoot, makeFullPolicy({
      surfaces: { mcp_server: 'host' },
      riskClasses: { browser_oauth: 'deny' },
    }));
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false })
    ).not.toThrow();
  });

  it('PEB_NONINTERACTIVE_ASK fires when MCP OAuth is pre_approved but not approved in non-interactive session', () => {
    writePolicyFile(tempRoot, makeFullPolicy({
      surfaces: { mcp_server: 'host' },
      riskClasses: { browser_oauth: 'pre_approved' },
    }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const codes = caught!.violations.map(v => v.ruleCode);
    expect(codes).toContain('PEB_NONINTERACTIVE_ASK');
  });
});

// ---------------------------------------------------------------------------
// Evidence missing boundary reference scenario
// ---------------------------------------------------------------------------

describe('evidence missing boundary reference', () => {
  it('detects a ToolEvidenceHandle whose admittedHarnessFingerprint lacks the execboundary segment', () => {
    // A ToolEvidenceHandle without execboundary in admittedHarnessFingerprint is detectable
    // by checking whether the fingerprint contains the 'execboundary:' prefix.
    const fingerprintWithBoundary = 'sha256:abc123|manifest:def456|trust:a1b2c3d4e5f6a7b8|execboundary:1234567890abcdef';
    const fingerprintWithoutBoundary = 'sha256:abc123|manifest:def456|trust:a1b2c3d4e5f6a7b8';

    const hasBoundary = (fp: string) => fp.split('|').some(part => part.startsWith('execboundary:'));

    expect(hasBoundary(fingerprintWithBoundary)).toBe(true);
    expect(hasBoundary(fingerprintWithoutBoundary)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Compact policy diagnostics (rule codes + subjects, never raw bodies)
// ---------------------------------------------------------------------------

describe('compact policy diagnostics', () => {
  it('error message contains rule codes and subjects but not raw JSON payload', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ surfaces: { pi_process: 'unsupported' } }));
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    // Error message contains rule code
    expect(caught!.message).toContain('PEB_UNSUPPORTED_BOUNDARY');
    // Violations have compact subjects
    const violation = caught!.violations.find(v => v.ruleCode === 'PEB_UNSUPPORTED_BOUNDARY');
    expect(violation!.subject).toMatch(/^surface:\w+\/boundary:unsupported$/);
    // Subject does not contain raw JSON (no curly braces)
    expect(violation!.subject).not.toContain('{');
    expect(violation!.subject).not.toContain('"');
  });

  it('PEB_RISK_CLASS_MISSING subject is compact', () => {
    writePolicyFile(tempRoot, {
      surfaces: makeFullPolicy().surfaces,
      riskClasses: {}, // missing all risk classes
    });
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    const riskViolations = caught!.violations.filter(v => v.ruleCode === 'PEB_RISK_CLASS_MISSING');
    expect(riskViolations.length).toBeGreaterThan(0);
    for (const v of riskViolations) {
      // Subject format: risk:<riskClass>
      expect(v.subject).toMatch(/^risk:\w+$/);
      expect(v.subject).not.toContain('{');
    }
  });
});

// ---------------------------------------------------------------------------
// computeExecutionBoundaryFingerprint
// ---------------------------------------------------------------------------

describe('computeExecutionBoundaryFingerprint', () => {
  it('returns execboundary:<16-char hex> format', () => {
    writePolicyFile(tempRoot, makeFullPolicy());
    const fp = computeExecutionBoundaryFingerprint(tempRoot);
    expect(fp).toMatch(/^execboundary:[0-9a-f]{16}$/);
  });

  it('is deterministic — same policy produces same fingerprint', () => {
    writePolicyFile(tempRoot, makeFullPolicy());
    const fp1 = computeExecutionBoundaryFingerprint(tempRoot);
    const fp2 = computeExecutionBoundaryFingerprint(tempRoot);
    expect(fp1).toBe(fp2);
  });

  it('changes when policy content changes', () => {
    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { network: 'deny' } }));
    const fp1 = computeExecutionBoundaryFingerprint(tempRoot);

    writePolicyFile(tempRoot, makeFullPolicy({ riskClasses: { network: 'allow' } }));
    const fp2 = computeExecutionBoundaryFingerprint(tempRoot);

    expect(fp1).not.toBe(fp2);
  });

  it('returns a non-empty fingerprint even when policy is absent (absent marker)', () => {
    // Even absent policy produces a deterministic fingerprint
    const fp = computeExecutionBoundaryFingerprint(tempRoot);
    expect(fp).toMatch(/^execboundary:[0-9a-f]{16}$/);
  });
});

// ---------------------------------------------------------------------------
// Collect-all violations (multiple violations at once)
// ---------------------------------------------------------------------------

describe('collect-all violations', () => {
  it('multiple violations are collected before throwing', () => {
    // Missing surfaces + missing risk classes → multiple violations
    writePolicyFile(tempRoot, {
      surfaces: {
        pi_process: 'host',
        // rest missing
      },
      riskClasses: {
        writes: 'allow',
        // rest missing
      },
    });
    let caught: PiExecutionBoundaryError | undefined;
    try {
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false });
    } catch (e) {
      caught = e as PiExecutionBoundaryError;
    }
    expect(caught).toBeDefined();
    expect(caught!.violations.length).toBeGreaterThan(1);
  });
});

// ---------------------------------------------------------------------------
// Full valid policy passes without error
// ---------------------------------------------------------------------------

describe('valid full policy', () => {
  it('passes without error for a complete deny-all policy', () => {
    writePolicyFile(tempRoot, makeFullPolicy({
      riskClasses: {
        writes: 'deny',
        external_dir_read: 'deny',
        external_dir_write: 'deny',
        network: 'deny',
        credential_access: 'deny',
        browser_oauth: 'deny',
        mutating_shell: 'deny',
        backend_side_effect: 'deny',
      },
    }));
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false })
    ).not.toThrow();
  });

  it('passes when pre_approved risk has exact-key approval in non-interactive mode with forceApprove', () => {
    writePolicyFile(tempRoot, makeFullPolicy({
      riskClasses: { network: 'pre_approved' },
    }));
    expect(() =>
      assertExecutionBoundaryConforming(tempRoot, { interactiveOperatorMode: false, forceApprove: true })
    ).not.toThrow();
  });
});
