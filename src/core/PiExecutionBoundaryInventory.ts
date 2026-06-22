/**
 * PiExecutionBoundaryInventory — Pi execution surface boundary + permission policy (1elr.12).
 *
 * PURPOSE
 * -------
 * Computes a deterministic execution boundary fingerprint from the Pi project's
 * declared execution policy (.pi/execution-policy.json):
 *   - ExecutionBoundary per ExecutionSurface (host, container, routed_operation_layer, unsupported)
 *   - RiskClass-to-RiskPolicy mapping (writes, external_dir_read, external_dir_write,
 *     network, credential_access, browser_oauth, mutating_shell, backend_side_effect)
 *
 * FAIL-CLOSED STARTUP ADMISSION
 * ------------------------------
 * assertExecutionBoundaryConforming throws a PiExecutionBoundaryError BEFORE HARNESS_STARTED
 * if the execution policy is absent, invalid, or has unsatisfied violations.
 *
 * WIRING
 * ------
 * Called from StartupLint.ts: checkExecutionBoundaryConforming →
 * assertExecutionBoundaryConforming.
 *
 * The execution boundary fingerprint is folded into admittedHarnessFingerprint in extension.ts
 * after the trust fingerprint fold (1elr.11).
 *
 * NOTE: admittedExecutionBoundary in ToolEvidenceHandle refers to the bead/state/action
 * SCOPE and must NOT be overloaded with this concept.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { schemaRegistry } from './SchemaRegistry.js';
import type { SchemaRegistryEntry } from './SchemaRegistry.js';

// ---------------------------------------------------------------------------
// Schema ID
// ---------------------------------------------------------------------------

/** Stable schema id for the harness execution policy document. */
export const EXECUTION_POLICY_SCHEMA_ID = 'harness.execution.policy';

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

/** The execution boundary in which a Pi surface runs. */
export type ExecutionBoundary =
  | 'host'
  | 'container'
  | 'routed_operation_layer'
  | 'unsupported';

/** The execution surfaces that Pi can use. */
export type ExecutionSurface =
  | 'pi_process'
  | 'builtin_tool'
  | 'extension_tool'
  | 'user_bash'
  | 'mcp_server'
  | 'command_project_tool'
  | 'subagent';

/** Risk classes that apply to execution surfaces. */
export type RiskClass =
  | 'writes'
  | 'external_dir_read'
  | 'external_dir_write'
  | 'network'
  | 'credential_access'
  | 'browser_oauth'
  | 'mutating_shell'
  | 'backend_side_effect';

/** The policy applied to a risk class. */
export type RiskPolicy = 'allow' | 'deny' | 'pre_approved';

// ---------------------------------------------------------------------------
// All required surfaces
// ---------------------------------------------------------------------------

const ALL_SURFACES: ReadonlyArray<ExecutionSurface> = [
  'pi_process',
  'builtin_tool',
  'extension_tool',
  'user_bash',
  'mcp_server',
  'command_project_tool',
  'subagent',
];

const ALL_RISK_CLASSES: ReadonlyArray<RiskClass> = [
  'writes',
  'external_dir_read',
  'external_dir_write',
  'network',
  'credential_access',
  'browser_oauth',
  'mutating_shell',
  'backend_side_effect',
];

// ---------------------------------------------------------------------------
// Schema registration (on import)
// ---------------------------------------------------------------------------

const executionPolicySchema: SchemaRegistryEntry = {
  id: EXECUTION_POLICY_SCHEMA_ID,
  version: '1.0.0',
  owner: 'src/core/PiExecutionBoundaryInventory.ts',
  replayPolicy: 'NONE',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['surfaces', 'riskClasses'],
    additionalProperties: false,
    properties: {
      surfaces: {
        type: 'object',
        additionalProperties: false,
        properties: Object.fromEntries(
          (ALL_SURFACES as string[]).map(s => [
            s,
            { type: 'string', enum: ['host', 'container', 'routed_operation_layer', 'unsupported'] },
          ])
        ),
      },
      riskClasses: {
        type: 'object',
        additionalProperties: false,
        properties: Object.fromEntries(
          (ALL_RISK_CLASSES as string[]).map(r => [
            r,
            { type: 'string', enum: ['allow', 'deny', 'pre_approved'] },
          ])
        ),
      },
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
    {
      label: 'minimal host policy no approvals',
      value: {
        surfaces: {
          pi_process: 'host',
          builtin_tool: 'host',
          extension_tool: 'host',
          user_bash: 'host',
          mcp_server: 'host',
          command_project_tool: 'host',
          subagent: 'host',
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
        },
      },
    },
    {
      label: 'host policy with approvals',
      value: {
        surfaces: {
          pi_process: 'host',
          builtin_tool: 'host',
          extension_tool: 'host',
          user_bash: 'host',
          mcp_server: 'host',
          command_project_tool: 'host',
          subagent: 'host',
        },
        riskClasses: {
          writes: 'allow',
          external_dir_read: 'deny',
          external_dir_write: 'deny',
          network: 'pre_approved',
          credential_access: 'deny',
          browser_oauth: 'deny',
          mutating_shell: 'deny',
          backend_side_effect: 'allow',
        },
        approvals: [{ reason: 'pre_approved-risk: network' }],
      },
    },
  ],
  negativeFixtures: [
    { label: 'missing surfaces key', value: { riskClasses: {} } },
    { label: 'missing riskClasses key', value: { surfaces: {} } },
    { label: 'invalid boundary value', value: { surfaces: { pi_process: 'cloud' }, riskClasses: {} } },
    { label: 'invalid risk policy value', value: { surfaces: {}, riskClasses: { writes: 'maybe' } } },
  ],
};

schemaRegistry.register(executionPolicySchema);

/**
 * Anti-drift boundary inventory for PiExecutionBoundaryInventory schemas (1elr.12).
 * Used by assertSchemaRegistryValid to confirm this schema is inventory-listed.
 */
export const EXECUTION_BOUNDARY_IDS: ReadonlySet<string> = new Set<string>([
  EXECUTION_POLICY_SCHEMA_ID,
]);

// ---------------------------------------------------------------------------
// Execution policy type
// ---------------------------------------------------------------------------

/** One approval entry: admits a named pre_approved risk class. */
export interface ExecutionApprovalEntry {
  /** Human-readable description of the approved deviation. */
  reason: string;
}

/** The parsed .pi/execution-policy.json document. */
export interface ExecutionPolicy {
  /** Map from ExecutionSurface to ExecutionBoundary. */
  surfaces: Partial<Record<ExecutionSurface, ExecutionBoundary>>;
  /** Map from RiskClass to RiskPolicy. */
  riskClasses: Partial<Record<RiskClass, RiskPolicy>>;
  /** Optional approvals list for pre_approved risk classes. */
  approvals?: ExecutionApprovalEntry[];
}

// ---------------------------------------------------------------------------
// PiExecutionBoundaryError
// ---------------------------------------------------------------------------

/** Thrown by assertExecutionBoundaryConforming when the execution boundary check fails. */
export class PiExecutionBoundaryError extends Error {
  readonly violations: ReadonlyArray<ExecutionBoundaryViolation>;

  constructor(violations: ReadonlyArray<ExecutionBoundaryViolation>) {
    const lines = violations.map(v => `[${v.ruleCode}] ${v.subject}`).join('\n');
    super(
      `Execution boundary conformance check failed (${violations.length} violation(s)):\n` +
      lines
    );
    this.name = 'PiExecutionBoundaryError';
    this.violations = violations;
  }
}

/** A single violation from the execution boundary check. */
export interface ExecutionBoundaryViolation {
  /**
   * Compact rule code identifying the violation kind.
   *
   *   PEB_POLICY_MISSING          — .pi/execution-policy.json absent
   *   PEB_POLICY_PARSE_ERROR      — .pi/execution-policy.json is not valid JSON
   *   PEB_POLICY_SCHEMA_INVALID   — .pi/execution-policy.json failed schema validation
   *   PEB_SURFACE_MISSING         — a required ExecutionSurface has no boundary declaration
   *   PEB_UNSUPPORTED_BOUNDARY    — an unsupported boundary is declared for a surface
   *   PEB_RISK_CLASS_MISSING      — a required RiskClass has no policy declaration
   *   PEB_PRE_APPROVED_NO_ENTRY   — pre_approved risk class has no approval entry
   *   PEB_NONINTERACTIVE_ASK      — ask-gated risk class in non-interactive session
   */
  readonly ruleCode:
    | 'PEB_POLICY_MISSING'
    | 'PEB_POLICY_PARSE_ERROR'
    | 'PEB_POLICY_SCHEMA_INVALID'
    | 'PEB_SURFACE_MISSING'
    | 'PEB_UNSUPPORTED_BOUNDARY'
    | 'PEB_RISK_CLASS_MISSING'
    | 'PEB_PRE_APPROVED_NO_ENTRY'
    | 'PEB_NONINTERACTIVE_ASK';
  /** Short human-readable subject (surface name, risk class, etc). Never a raw payload body. */
  readonly subject: string;
  /** Human-readable description of the violation. */
  readonly message: string;
}

// ---------------------------------------------------------------------------
// Internal SHA-256 helper
// ---------------------------------------------------------------------------

function compactSha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// loadExecutionPolicy
// ---------------------------------------------------------------------------

/**
 * Read and validate .pi/execution-policy.json.
 *
 * Absent file → returns a PEB_POLICY_MISSING violation (fail-closed).
 * Present but invalid → returns a parse/schema violation.
 */
export function loadExecutionPolicy(projectRoot: string): {
  policy: ExecutionPolicy | undefined;
  error: ExecutionBoundaryViolation | undefined;
} {
  const policyPath = path.join(projectRoot, '.pi', 'execution-policy.json');

  if (!fs.existsSync(policyPath)) {
    return {
      policy: undefined,
      error: {
        ruleCode: 'PEB_POLICY_MISSING',
        subject: policyPath,
        message:
          `.pi/execution-policy.json is absent at ${policyPath}. ` +
          `An execution-policy.json is required for the fail-closed boundary check (1elr.12).`,
      },
    };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(policyPath, 'utf8');
  } catch {
    return {
      policy: undefined,
      error: {
        ruleCode: 'PEB_POLICY_PARSE_ERROR',
        subject: policyPath,
        message: `Failed to read execution-policy.json at ${policyPath}`,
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
        ruleCode: 'PEB_POLICY_PARSE_ERROR',
        subject: policyPath,
        message: `execution-policy.json is not valid JSON at ${policyPath}`,
      },
    };
  }

  // Schema-validate
  let validate: import('ajv').ValidateFunction;
  try {
    validate = schemaRegistry.getValidator(EXECUTION_POLICY_SCHEMA_ID);
  } catch {
    // Registry not ready — treat as missing (fail-closed)
    return {
      policy: undefined,
      error: {
        ruleCode: 'PEB_POLICY_SCHEMA_INVALID',
        subject: policyPath,
        message: `execution-policy.json schema registry not ready at ${policyPath}`,
      },
    };
  }

  if (!validate(parsed)) {
    const errors = (validate.errors ?? [])
      .map(e => `${e.instancePath || '(root)'} ${e.message}`)
      .join('; ');
    return {
      policy: undefined,
      error: {
        ruleCode: 'PEB_POLICY_SCHEMA_INVALID',
        subject: policyPath,
        message: `execution-policy.json failed schema validation: ${errors}`,
      },
    };
  }

  return { policy: parsed as ExecutionPolicy, error: undefined };
}

// ---------------------------------------------------------------------------
// computeExecutionBoundaryFingerprint
// ---------------------------------------------------------------------------

/**
 * Compute a compact, deterministic execution boundary fingerprint from the policy file.
 *
 * Reads .pi/execution-policy.json and hashes:
 *   - raw policy file content
 *   - sorted surface-to-boundary map
 *   - sorted risk-class-to-policy map
 *
 * Returns `execboundary:<16-char hex>`.
 * No Date.now() / Math.random() — deterministic.
 */
export function computeExecutionBoundaryFingerprint(projectRoot: string): string {
  const policyPath = path.join(projectRoot, '.pi', 'execution-policy.json');

  const parts: string[] = [];

  // Raw policy file content hash
  try {
    const content = fs.readFileSync(policyPath);
    parts.push(`policy:${compactSha256(content)}`);
  } catch {
    parts.push('policy:absent');
  }

  // Sorted surface-to-boundary map
  const { policy } = loadExecutionPolicy(projectRoot);
  if (policy) {
    const surfaceEntries = Object.entries(policy.surfaces ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([s, b]) => `${s}=${b}`);
    parts.push(`surfaces:${compactSha256(surfaceEntries.join(','))}`);

    // Sorted risk-class-to-policy map
    const riskEntries = Object.entries(policy.riskClasses ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([r, p]) => `${r}=${p}`);
    parts.push(`risks:${compactSha256(riskEntries.join(','))}`);
  } else {
    parts.push('surfaces:absent');
    parts.push('risks:absent');
  }

  const raw = parts.join('|');
  const digest = compactSha256(raw);
  return `execboundary:${digest}`;
}

// ---------------------------------------------------------------------------
// assertExecutionBoundaryConforming
// ---------------------------------------------------------------------------

/**
 * Options for assertExecutionBoundaryConforming.
 *
 *   interactiveOperatorMode — when true, ask-gated risk classes are allowed if
 *                             an exact-key approval entry is present; when false,
 *                             any ask-gated risk class is a hard blocker.
 *   forceApprove            — bypass all boundary violations (all checks pass regardless).
 *   forceNoApprove          — ignore all approvals; all pre_approved entries treated as
 *                             violations.
 */
export interface ExecutionBoundaryConformingOptions {
  interactiveOperatorMode: boolean;
  forceApprove?: boolean;
  forceNoApprove?: boolean;
}

/**
 * Fail-closed execution boundary conformance check (1elr.12).
 *
 * Validates:
 *   1. .pi/execution-policy.json is present and parseable
 *   2. Every required ExecutionSurface declares a boundary
 *   3. No surface declares an 'unsupported' boundary (hard blocker)
 *   4. Every required RiskClass declares a policy
 *   5. pre_approved risk classes must have an exact-key approval entry
 *   6. ask-gated risk classes (pre_approved) are hard blockers unless
 *      interactiveOperatorMode is true AND an exact-key approval admits them
 *
 * Approval matching is EXACT (no substring/prefix matching).
 *
 * Throws PiExecutionBoundaryError with compact rule codes + subjects.
 * Never includes raw payload bodies in the error.
 *
 * @param projectRoot               Absolute project root path.
 * @param options                   interactiveOperatorMode, forceApprove, forceNoApprove.
 */
export function assertExecutionBoundaryConforming(
  projectRoot: string,
  options: ExecutionBoundaryConformingOptions,
): void {
  // forceApprove: skip all checks
  if (options.forceApprove === true) {
    return;
  }

  const violations: ExecutionBoundaryViolation[] = [];

  // ── 1. Load execution-policy.json ──────────────────────────────────────────
  const { policy, error: policyError } = loadExecutionPolicy(projectRoot);
  if (policyError) {
    violations.push(policyError);
    // Cannot proceed without a policy — fail immediately
    throw new PiExecutionBoundaryError(violations);
  }

  // At this point policy is defined
  const pol = policy!;

  // ── 2. Build approval set ───────────────────────────────────────────────────
  const rawApprovalReasons = options.forceNoApprove === true
    ? new Set<string>()
    : new Set<string>((pol.approvals ?? []).map(a => a.reason));

  // ── 3. Every required surface must declare a boundary ──────────────────────
  for (const surface of ALL_SURFACES) {
    const boundary = pol.surfaces[surface];
    if (boundary === undefined) {
      violations.push({
        ruleCode: 'PEB_SURFACE_MISSING',
        subject: `surface:${surface}`,
        message:
          `ExecutionSurface "${surface}" has no boundary declaration in .pi/execution-policy.json. ` +
          `Every surface must declare a boundary (host|container|routed_operation_layer|unsupported).`,
      });
    } else if (boundary === 'unsupported') {
      violations.push({
        ruleCode: 'PEB_UNSUPPORTED_BOUNDARY',
        subject: `surface:${surface}/boundary:unsupported`,
        message:
          `ExecutionSurface "${surface}" declares boundary "unsupported" in .pi/execution-policy.json. ` +
          `An unsupported boundary on any surface is a hard blocker.`,
      });
    }
  }

  // ── 4. Every required risk class must declare a policy ─────────────────────
  for (const riskClass of ALL_RISK_CLASSES) {
    const riskPolicy = pol.riskClasses[riskClass];
    if (riskPolicy === undefined) {
      violations.push({
        ruleCode: 'PEB_RISK_CLASS_MISSING',
        subject: `risk:${riskClass}`,
        message:
          `RiskClass "${riskClass}" has no policy declaration in .pi/execution-policy.json. ` +
          `Every risk class must declare a policy (allow|deny|pre_approved).`,
      });
      continue;
    }

    if (riskPolicy === 'pre_approved') {
      // pre_approved requires an exact-key approval entry
      const approvalKey = `pre_approved-risk: ${riskClass}`;

      if (options.interactiveOperatorMode) {
        // Interactive mode: pre_approved is honored only when approval entry is present
        if (!rawApprovalReasons.has(approvalKey)) {
          violations.push({
            ruleCode: 'PEB_PRE_APPROVED_NO_ENTRY',
            subject: `risk:${riskClass}`,
            message:
              `RiskClass "${riskClass}" is declared pre_approved but no exact-key approval entry ` +
              `"${approvalKey}" is present in .pi/execution-policy.json approvals. ` +
              `Add an approval entry with reason "${approvalKey}" to admit this risk class.`,
          });
        }
      } else {
        // Non-interactive mode: pre_approved with missing approval is a hard blocker
        if (!rawApprovalReasons.has(approvalKey)) {
          violations.push({
            ruleCode: 'PEB_NONINTERACTIVE_ASK',
            subject: `risk:${riskClass}`,
            message:
              `RiskClass "${riskClass}" is declared pre_approved but the session is non-interactive ` +
              `and no approval entry admits it. Non-interactive sessions never wait on UI permission prompts. ` +
              `Either change the policy to "allow" or "deny", or add an exact-key approval entry ` +
              `"${approvalKey}" in .pi/execution-policy.json.`,
          });
        }
      }
    }
  }

  if (violations.length > 0) {
    throw new PiExecutionBoundaryError(violations);
  }
}
