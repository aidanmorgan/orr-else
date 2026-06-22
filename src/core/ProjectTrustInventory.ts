/**
 * ProjectTrustInventory — Pi project-trust, package, and active-tool policy (1elr.11).
 *
 * PURPOSE
 * -------
 * Computes a deterministic trust fingerprint from the Pi project's trusted surface:
 *   - .pi/settings.json (package pins, tool policy)
 *   - .pi/npm/package-lock.json (resolved package versions)
 *   - .pi/extensions/ (extension entrypoints)
 *   - .pi/skills/ (skill entrypoints)
 *   - .pi/prompts/ (prompt files)
 *   - harness.yaml (workflow config)
 *   - host SDK fingerprint (resolveHostSdkFingerprint)
 *   - active/disabled/hidden tool set (getActiveTools)
 *   - trust approval policy (.pi/trust-approval-policy.json)
 *
 * FAIL-CLOSED STARTUP ADMISSION
 * ------------------------------
 * assertProjectTrustConforming throws a ProjectTrustError BEFORE HARNESS_STARTED
 * if the project surface is untrusted and the approval policy does not admit it.
 *
 * APPROVAL POLICY
 * ---------------
 * .pi/trust-approval-policy.json is absent → no approvals → any drift fails.
 * Each approval entry admits one deviation class deterministically.
 *
 * WIRING
 * ------
 * Called from StartupLint.ts: checkProjectTrustConforming →
 * assertProjectTrustConforming.
 *
 * The trust fingerprint is folded into admittedHarnessFingerprint in extension.ts
 * after the manifest fingerprint fold.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { schemaRegistry } from './SchemaRegistry.js';
import type { SchemaRegistryEntry } from './SchemaRegistry.js';
import type { HostSdkFingerprint } from './PackageConformance.js';

// ---------------------------------------------------------------------------
// Schema ID
// ---------------------------------------------------------------------------

/** Stable schema id for the harness trust approval policy document. */
export const TRUST_APPROVAL_POLICY_SCHEMA_ID = 'harness.trust.approvalPolicy';

// ---------------------------------------------------------------------------
// Schema registration (on import)
// ---------------------------------------------------------------------------

const trustApprovalPolicySchema: SchemaRegistryEntry = {
  id: TRUST_APPROVAL_POLICY_SCHEMA_ID,
  version: '1.0.0',
  owner: 'src/core/ProjectTrustInventory.ts',
  replayPolicy: 'NONE',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['approvals'],
    additionalProperties: false,
    properties: {
      approvals: {
        type: 'array',
        items: {
          type: 'object',
          required: ['reason'],
          additionalProperties: false,
          properties: {
            reason: { type: 'string', minLength: 1 },
          },
        },
      },
    },
  },
  positiveFixtures: [
    { label: 'empty approvals', value: { approvals: [] } },
    {
      label: 'single approval entry',
      value: { approvals: [{ reason: 'sdk-peer-drift: orr-else@1.0.1-local.4 vs resolved 1.0.1-local.5' }] },
    },
  ],
  negativeFixtures: [
    { label: 'missing approvals key', value: {} },
    { label: 'approvals not array', value: { approvals: 'not-an-array' } },
    { label: 'approval entry missing reason', value: { approvals: [{}] } },
  ],
};

schemaRegistry.register(trustApprovalPolicySchema);

/**
 * Anti-drift boundary inventory for ProjectTrustInventory schemas (dsm2.2).
 * Used by assertSchemaRegistryValid to confirm this schema is inventory-listed.
 */
export const TRUST_BOUNDARY_IDS: ReadonlySet<string> = new Set<string>([
  TRUST_APPROVAL_POLICY_SCHEMA_ID,
]);

// ---------------------------------------------------------------------------
// Trust approval policy type
// ---------------------------------------------------------------------------

/** One approval entry: admits a named deviation class. */
export interface TrustApprovalEntry {
  /** Human-readable description of the approved deviation. */
  reason: string;
}

/** The parsed .pi/trust-approval-policy.json document. */
export interface TrustApprovalPolicy {
  approvals: TrustApprovalEntry[];
}

// ---------------------------------------------------------------------------
// ProjectTrustError
// ---------------------------------------------------------------------------

/** Thrown by assertProjectTrustConforming when the trust check fails. */
export class ProjectTrustError extends Error {
  readonly violations: ReadonlyArray<ProjectTrustViolation>;

  constructor(violations: ReadonlyArray<ProjectTrustViolation>) {
    const lines = violations.map(v => `[${v.ruleCode}] ${v.subject}`).join('\n');
    super(
      `Project trust conformance check failed (${violations.length} violation(s)):\n` +
      lines
    );
    this.name = 'ProjectTrustError';
    this.violations = violations;
  }
}

/** A single violation from the project trust check. */
export interface ProjectTrustViolation {
  /**
   * Compact rule code identifying the violation kind.
   *
   *   PTI_SETTINGS_MISSING         — .pi/settings.json absent or unreadable
   *   PTI_LOCK_MISSING             — .pi/npm/package-lock.json absent or unreadable
   *   PTI_SETTINGS_PARSE_ERROR     — .pi/settings.json is not valid JSON
   *   PTI_LOCK_PARSE_ERROR         — package-lock.json is not valid JSON
   *   PTI_PACKAGE_VERSION_DRIFT    — resolved lock version != pinned settings version
   *   PTI_SDK_PEER_DRIFT           — host SDK version differs from installed lock
   *   PTI_POLICY_PARSE_ERROR       — trust-approval-policy.json parse failed
   *   PTI_POLICY_SCHEMA_INVALID    — trust-approval-policy.json failed schema validation
   */
  readonly ruleCode:
    | 'PTI_SETTINGS_MISSING'
    | 'PTI_LOCK_MISSING'
    | 'PTI_SETTINGS_PARSE_ERROR'
    | 'PTI_LOCK_PARSE_ERROR'
    | 'PTI_PACKAGE_VERSION_DRIFT'
    | 'PTI_SDK_PEER_DRIFT'
    | 'PTI_POLICY_PARSE_ERROR'
    | 'PTI_POLICY_SCHEMA_INVALID';
  /** Short human-readable subject (package name, field, etc). Never a raw payload body. */
  readonly subject: string;
  /** Human-readable description of the violation. */
  readonly message: string;
}

// ---------------------------------------------------------------------------
// Internal SHA-256 helper
// ---------------------------------------------------------------------------

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function compactSha256(content: string | Buffer): string {
  return sha256Hex(content).slice(0, 16);
}

// ---------------------------------------------------------------------------
// loadTrustApprovalPolicy
// ---------------------------------------------------------------------------

/**
 * Read and validate .pi/trust-approval-policy.json.
 *
 * Absent file → returns empty policy (no approvals).
 * Present but invalid → returns an error.
 */
export function loadTrustApprovalPolicy(projectRoot: string): {
  policy: TrustApprovalPolicy | undefined;
  error: ProjectTrustViolation | undefined;
} {
  const policyPath = path.join(projectRoot, '.pi', 'trust-approval-policy.json');
  if (!fs.existsSync(policyPath)) {
    return { policy: { approvals: [] }, error: undefined };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(policyPath, 'utf8');
  } catch {
    return {
      policy: undefined,
      error: {
        ruleCode: 'PTI_POLICY_PARSE_ERROR',
        subject: policyPath,
        message: `Failed to read trust-approval-policy.json at ${policyPath}`,
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      policy: undefined,
      error: {
        ruleCode: 'PTI_POLICY_PARSE_ERROR',
        subject: policyPath,
        message: `trust-approval-policy.json is not valid JSON at ${policyPath}`,
      },
    };
  }

  // Schema-validate
  let validate: import('ajv').ValidateFunction;
  try {
    validate = schemaRegistry.getValidator(TRUST_APPROVAL_POLICY_SCHEMA_ID);
  } catch {
    // Registry not ready — treat as empty policy (best-effort)
    return { policy: { approvals: [] }, error: undefined };
  }

  if (!validate(parsed)) {
    const errors = (validate.errors ?? [])
      .map(e => `${e.instancePath || '(root)'} ${e.message}`)
      .join('; ');
    return {
      policy: undefined,
      error: {
        ruleCode: 'PTI_POLICY_SCHEMA_INVALID',
        subject: policyPath,
        message: `trust-approval-policy.json failed schema validation: ${errors}`,
      },
    };
  }

  return { policy: parsed as TrustApprovalPolicy, error: undefined };
}

// ---------------------------------------------------------------------------
// computeTrustFingerprint
// ---------------------------------------------------------------------------

/**
 * Inputs for computing the project trust fingerprint.
 *
 * All fields are best-effort — absent/unknown values produce deterministic
 * 'unknown' markers so the fingerprint is always non-empty.
 */
export interface TrustFingerprintInputs {
  /** Absolute path to the project root. */
  projectRoot: string;
  /** Host SDK fingerprint (from PackageConformance.resolveHostSdkFingerprint). */
  hostSdkFingerprint: HostSdkFingerprint | undefined;
  /** Active tool names (from Pi getActiveTools). Empty array when unavailable. */
  activeToolNames: string[];
}

/**
 * Compute a compact, deterministic trust fingerprint from the Pi project surface.
 *
 * Reads: .pi/settings.json, .pi/npm/package-lock.json, .pi/extensions/ names,
 * .pi/skills/ names, .pi/prompts/ names, harness.yaml, host SDK version,
 * active tool set, and trust-approval-policy.json.
 *
 * Returns `trust:<16-char hex>`.
 */
export function computeTrustFingerprint(inputs: TrustFingerprintInputs): string {
  const { projectRoot, hostSdkFingerprint, activeToolNames } = inputs;

  const parts: string[] = [];

  // harness.yaml hash
  const harnessYamlPath = path.join(projectRoot, 'harness.yaml');
  try {
    const content = fs.readFileSync(harnessYamlPath);
    parts.push(`harness.yaml:${compactSha256(content)}`);
  } catch {
    parts.push('harness.yaml:unknown');
  }

  // .pi/settings.json hash
  const settingsPath = path.join(projectRoot, '.pi', 'settings.json');
  try {
    const content = fs.readFileSync(settingsPath);
    parts.push(`settings:${compactSha256(content)}`);
  } catch {
    parts.push('settings:unknown');
  }

  // .pi/npm/package-lock.json hash
  const lockPath = path.join(projectRoot, '.pi', 'npm', 'package-lock.json');
  try {
    const content = fs.readFileSync(lockPath);
    parts.push(`lock:${compactSha256(content)}`);
  } catch {
    parts.push('lock:unknown');
  }

  // .pi/extensions/ sorted names
  const extensionsDir = path.join(projectRoot, '.pi', 'extensions');
  try {
    const names = fs.readdirSync(extensionsDir).filter(n => !n.startsWith('.')).sort();
    parts.push(`extensions:${compactSha256(names.join(','))}`);
  } catch {
    parts.push('extensions:empty');
  }

  // .pi/skills/ sorted names
  const skillsDir = path.join(projectRoot, '.pi', 'skills');
  try {
    const names = fs.readdirSync(skillsDir).filter(n => !n.startsWith('.')).sort();
    parts.push(`skills:${compactSha256(names.join(','))}`);
  } catch {
    parts.push('skills:empty');
  }

  // .pi/prompts/ sorted names
  const promptsDir = path.join(projectRoot, '.pi', 'prompts');
  try {
    const names = _listFilesRecursively(promptsDir).sort();
    parts.push(`prompts:${compactSha256(names.join(','))}`);
  } catch {
    parts.push('prompts:empty');
  }

  // host SDK fingerprint
  if (hostSdkFingerprint) {
    parts.push(`sdk:${hostSdkFingerprint.fingerprint}`);
  } else {
    parts.push('sdk:unknown');
  }

  // active tool set (sorted for determinism)
  const sortedTools = [...activeToolNames].sort();
  parts.push(`tools:${compactSha256(sortedTools.join(','))}`);

  // trust-approval-policy.json hash
  const policyPath = path.join(projectRoot, '.pi', 'trust-approval-policy.json');
  try {
    const content = fs.readFileSync(policyPath);
    parts.push(`policy:${compactSha256(content)}`);
  } catch {
    parts.push('policy:absent');
  }

  const raw = parts.join('|');
  const digest = compactSha256(raw);
  return `trust:${digest}`;
}

/** Recursively list file paths under dir (relative to dir). */
function _listFilesRecursively(dir: string): string[] {
  const results: string[] = [];
  function walk(current: string, prefix: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name), rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  }
  walk(dir, '');
  return results;
}

// ---------------------------------------------------------------------------
// assertProjectTrustConforming
// ---------------------------------------------------------------------------

/**
 * Fail-closed project trust conformance check (1elr.11).
 *
 * Validates:
 *   1. .pi/settings.json is present and parseable
 *   2. .pi/npm/package-lock.json is present and parseable
 *   3. trust-approval-policy.json (if present) passes schema validation
 *   4. Package version drift: settings.json pinned version matches resolved lock version
 *      (OR the approval policy admits the drift via a matching reason string)
 *   5. Host SDK peer drift: host SDK version matches the resolved lock (if applicable)
 *      (OR the approval policy admits the drift)
 *
 * Throws ProjectTrustError with compact rule codes + subjects.
 * Never includes raw payload bodies in the error.
 *
 * @param projectRoot   Absolute project root path.
 * @param hostSdkFingerprint  From PackageConformance.resolveHostSdkFingerprint (may be undefined).
 */
export function assertProjectTrustConforming(
  projectRoot: string,
  hostSdkFingerprint: HostSdkFingerprint | undefined,
): void {
  const violations: ProjectTrustViolation[] = [];

  // ── 1. Load trust-approval-policy.json ─────────────────────────────────────
  const { policy, error: policyError } = loadTrustApprovalPolicy(projectRoot);
  if (policyError) {
    violations.push(policyError);
  }
  const approvalReasons = new Set<string>(
    (policy?.approvals ?? []).map(a => a.reason)
  );

  // ── 2. Load and parse .pi/settings.json ────────────────────────────────────
  const settingsPath = path.join(projectRoot, '.pi', 'settings.json');
  let settings: Record<string, unknown> | undefined;

  if (!fs.existsSync(settingsPath)) {
    violations.push({
      ruleCode: 'PTI_SETTINGS_MISSING',
      subject: settingsPath,
      message: `.pi/settings.json is absent at ${settingsPath}`,
    });
  } else {
    try {
      const raw = fs.readFileSync(settingsPath, 'utf8');
      settings = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      violations.push({
        ruleCode: 'PTI_SETTINGS_PARSE_ERROR',
        subject: settingsPath,
        message: `.pi/settings.json could not be read or parsed at ${settingsPath}`,
      });
    }
  }

  // ── 3. Load and parse .pi/npm/package-lock.json ────────────────────────────
  const lockPath = path.join(projectRoot, '.pi', 'npm', 'package-lock.json');
  let lockPackages: Record<string, { version?: string }> | undefined;

  if (!fs.existsSync(lockPath)) {
    violations.push({
      ruleCode: 'PTI_LOCK_MISSING',
      subject: lockPath,
      message: `.pi/npm/package-lock.json is absent at ${lockPath}`,
    });
  } else {
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      // package-lock.json v2/v3 format has "packages" field
      lockPackages = (parsed['packages'] ?? {}) as Record<string, { version?: string }>;
    } catch {
      violations.push({
        ruleCode: 'PTI_LOCK_PARSE_ERROR',
        subject: lockPath,
        message: `.pi/npm/package-lock.json could not be read or parsed at ${lockPath}`,
      });
    }
  }

  // ── 4. Package version drift ───────────────────────────────────────────────
  // Compare each pinned package in settings.json against the lock-resolved version.
  if (settings && lockPackages) {
    const pinnedPackages = (settings['packages'] ?? []) as string[];

    for (const pin of pinnedPackages) {
      // Pin format: "npm:<name>@<version>" or "<name>@<version>"
      const pinMatch = pin.match(/^(?:npm:)?(.+)@(.+)$/);
      if (!pinMatch) continue;
      const [, pkgName, pinnedVersion] = pinMatch;

      // Find the package in lock packages (package-lock v2/v3: key "node_modules/<name>")
      const lockKey = `node_modules/${pkgName}`;
      const lockEntry = lockPackages[lockKey];
      const resolvedVersion = lockEntry?.version;

      if (resolvedVersion === undefined) {
        // Package not in lock — might be ok if not installed, skip drift check
        continue;
      }

      if (resolvedVersion !== pinnedVersion) {
        const subject = `${pkgName}@pinned:${pinnedVersion}/resolved:${resolvedVersion}`;
        // Check if any approval reason matches this drift (substring match)
        const approvalKey = `sdk-peer-drift: ${pkgName}@${pinnedVersion} vs resolved ${resolvedVersion}`;
        const packageApprovalKey = `package-version-drift: ${pkgName}@${pinnedVersion} vs resolved ${resolvedVersion}`;
        if (
          approvalReasons.has(approvalKey) ||
          approvalReasons.has(packageApprovalKey) ||
          _hasMatchingApproval(approvalReasons, pkgName)
        ) {
          // Approved — skip
          continue;
        }
        violations.push({
          ruleCode: 'PTI_PACKAGE_VERSION_DRIFT',
          subject,
          message:
            `Package "${pkgName}" pinned at "${pinnedVersion}" in .pi/settings.json but ` +
            `resolved to "${resolvedVersion}" in package-lock.json. ` +
            `Update the pin or add an approval to .pi/trust-approval-policy.json.`,
        });
      }
    }
  }

  // ── 5. Host SDK peer drift ─────────────────────────────────────────────────
  // If the host SDK is resolved and settings has a peer declaration, compare.
  if (hostSdkFingerprint && settings && lockPackages) {
    const hostSdkName = '@earendil-works/pi-ai';
    const lockKey = `node_modules/${hostSdkName}`;
    const lockEntry = lockPackages[lockKey];
    const resolvedVersion = lockEntry?.version;

    if (resolvedVersion && resolvedVersion !== hostSdkFingerprint.version) {
      const subject = `${hostSdkName}@host:${hostSdkFingerprint.version}/lock:${resolvedVersion}`;
      const approvalKey = `sdk-peer-drift: ${hostSdkName}@${hostSdkFingerprint.version} vs resolved ${resolvedVersion}`;
      if (!approvalReasons.has(approvalKey) && !_hasMatchingApproval(approvalReasons, hostSdkName)) {
        violations.push({
          ruleCode: 'PTI_SDK_PEER_DRIFT',
          subject,
          message:
            `Host SDK "${hostSdkName}" is version "${hostSdkFingerprint.version}" but ` +
            `the lock resolves "${resolvedVersion}". ` +
            `Add an approval to .pi/trust-approval-policy.json to admit this drift.`,
        });
      }
    }
  }

  if (violations.length > 0) {
    throw new ProjectTrustError(violations);
  }
}

/**
 * Returns true if any approval reason contains the package name.
 * Provides flexible matching beyond exact string equality.
 */
function _hasMatchingApproval(approvalReasons: Set<string>, pkgName: string): boolean {
  for (const reason of approvalReasons) {
    if (reason.includes(pkgName)) return true;
  }
  return false;
}
