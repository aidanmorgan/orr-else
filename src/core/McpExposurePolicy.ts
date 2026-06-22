/**
 * McpExposurePolicy — zog2.14
 *
 * Fail-closed startup lint for harness-level MCP-backed tools (type: mcp /
 * ProjectMcpToolConfig) and native-Pi MCP surfaces.
 *
 * RULES (fail-closed)
 * -------------------
 *   MISSING_EXPOSURE_MODE        — every PROJECT_TOOL MCP entry MUST declare exposureMode.
 *   UNBOUNDED_DIRECT_EXPOSURE    — direct_allowlist MUST declare a non-empty bounded operations allowlist.
 *   DIRECT_SURFACE_OVER_BUDGET   — direct_allowlist: estimated per-op prompt token surface > directTokenBudget.
 *   MISSING_BACKEND_READINESS_POLICY — direct/denylist exposure MUST reference a resolvable backend entry.
 *   RAW_BACKEND_TOOL_LEAKAGE     — raw backend op name in state/action requiredTools.
 *   ALIAS_REJECTED               — fuzzy/alias op in requiredTools (rejection guidance only; never normalized).
 *   PROXY_LIMITS_MISSING         — proxy mode MUST declare explicit result+token limits.
 *   FIRST_RUN_CACHE_MISS         — direct_allowlist missing metadataCacheFingerprint (first-run).
 *   STALE_METADATA               — direct_allowlist metadataCacheFingerprint diverges from recomputed value.
 *
 * METADATA FINGERPRINT
 * --------------------
 * computeMcpMetadataFingerprint(config) computes a stable sha256 hex digest over:
 *   server + sorted(Object.keys(operations)) + sorted(Object.keys(argumentAllowlist))
 * A direct_allowlist tool must set metadataCacheFingerprint to this value.
 * Mismatch => STALE_METADATA; absent => FIRST_RUN_CACHE_MISS.
 *
 * NO ALIAS REWRITING
 * ------------------
 * Fuzzy/alias matches are rejection guidance ONLY. ALIAS_REJECTED is emitted as
 * a violation; aliases are NEVER silently accepted as valid calls. There is no code
 * path that rewrites an alias into a successful harness tool invocation.
 * RAW_BACKEND_TOOL_LEAKAGE and ALIAS_REJECTED are strictly rejection codes.
 * Callers must use the harness tool name (not the raw backend op name).
 */

import { createHash } from 'node:crypto';
import { McpExposureMode } from './vocabulary.js';
import type { ProjectMcpToolConfig } from './domain/StateModels.js';
import { ProjectToolType } from '../constants/domain.js';
import { TOKEN_ESTIMATE_DIVISOR } from './BootstrapDigest.js';
import type { ToolSurfaceCatalog } from './ToolSurfaceCatalog.js';
import type { HarnessConfig } from './ConfigLoader.js';
import type { SchemaRegistry } from './SchemaRegistry.js';
import type { BackendManifest } from './BackendReadiness.js';

// ---------------------------------------------------------------------------
// Violation types
// ---------------------------------------------------------------------------

export type McpExposureViolationCode =
  | 'MISSING_EXPOSURE_MODE'
  | 'UNBOUNDED_DIRECT_EXPOSURE'
  | 'DIRECT_SURFACE_OVER_BUDGET'
  | 'MISSING_BACKEND_READINESS_POLICY'
  | 'RAW_BACKEND_TOOL_LEAKAGE'
  | 'ALIAS_REJECTED'
  | 'PROXY_LIMITS_MISSING'
  | 'FIRST_RUN_CACHE_MISS'
  | 'STALE_METADATA';

export interface McpExposureViolation {
  readonly code: McpExposureViolationCode;
  /** The harness tool name (or raw op name for leakage violations). */
  readonly subject: string;
  /** Deterministic diagnostic message. */
  readonly message: string;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface McpExposurePolicyOpts {
  /** Registered backend manifests (from conformanceFixtures). Defaults to []. */
  backendManifest?: readonly BackendManifest[];
}

// ---------------------------------------------------------------------------
// Metadata fingerprint
// ---------------------------------------------------------------------------

/**
 * Compute a stable sha256 fingerprint for a type:mcp tool's metadata.
 *
 * The fingerprint covers: server + sorted(operation keys) + sorted(argumentAllowlist keys).
 * A direct_allowlist tool's declared metadataCacheFingerprint must match this value.
 * Mismatch => STALE_METADATA; absent => FIRST_RUN_CACHE_MISS.
 *
 * Deterministic: no Date.now(), no Math.random(), no pid.
 */
export function computeMcpMetadataFingerprint(config: ProjectMcpToolConfig): string {
  const server = config.server ?? '';
  const operationKeys: string[] = [];
  if (config.operations) {
    if (Array.isArray(config.operations)) {
      operationKeys.push(...config.operations);
    } else {
      operationKeys.push(...Object.keys(config.operations));
    }
  }
  operationKeys.sort();
  const allowlistKeys = Object.keys(config.argumentAllowlist ?? {}).sort();
  const raw = `${server}|${operationKeys.join(',')}|${allowlistKeys.join(',')}`;
  return createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

// ---------------------------------------------------------------------------
// Policy validator
// ---------------------------------------------------------------------------

/**
 * Validate the MCP exposure policy for all PROJECT_TOOL MCP entries in the catalog.
 *
 * Rules (fail-closed):
 *   (a) MISSING_EXPOSURE_MODE: every PROJECT_TOOL MCP entry MUST declare exposureMode.
 *   (b) UNBOUNDED_DIRECT_EXPOSURE: direct_allowlist MUST declare a non-empty operations allowlist.
 *   (c) DIRECT_SURFACE_OVER_BUDGET: direct_allowlist per-op token estimate must be <= directTokenBudget.
 *   (d) MISSING_BACKEND_READINESS_POLICY: direct/denylist MUST reference a resolvable backend entry.
 *   (e) RAW_BACKEND_TOOL_LEAKAGE: no raw backend op name may appear in any state/action requiredTools.
 *   (f) PROXY_LIMITS_MISSING: proxy mode MUST declare explicit integer result+token limits.
 *   (g) FIRST_RUN_CACHE_MISS: direct_allowlist missing metadataCacheFingerprint.
 *   (h) STALE_METADATA: direct_allowlist metadataCacheFingerprint diverges from recomputed value.
 *
 * Returns an empty array when all rules are satisfied (the typical cerdiwen case: zero type:mcp tools).
 */
export function validateMcpExposurePolicy(
  catalog: ToolSurfaceCatalog,
  config: HarnessConfig,
  _registry: SchemaRegistry,
  opts: McpExposurePolicyOpts = {},
): ReadonlyArray<McpExposureViolation> {
  const violations: McpExposureViolation[] = [];
  const backendManifests = opts.backendManifest ?? [];

  // Build the set of all backend entry names across registered manifests.
  const registeredBackendNames = new Set<string>();
  for (const manifest of backendManifests) {
    for (const entry of manifest.backends ?? []) {
      if (entry.name) registeredBackendNames.add(entry.name);
    }
  }

  // Collect all requiredTool names from all states and actions.
  const requiredToolNames = new Set<string>();
  for (const state of Object.values(config.states ?? {})) {
    const s = state as import('./domain/StateModels.js').SDLCState;
    for (const rt of s.requiredTools ?? []) {
      requiredToolNames.add(typeof rt === 'string' ? rt : rt.name);
    }
    for (const action of s.actions ?? []) {
      for (const rt of action.requiredTools ?? []) {
        requiredToolNames.add(typeof rt === 'string' ? rt : rt.name);
      }
    }
  }

  // Build set of raw backend op names and op alias names from all MCP tools (for leakage detection).
  const rawBackendOpNames = new Set<string>();
  const harnessToolNames = new Set<string>();
  // Alias keys from operations Record<alias, backendOp> — must not appear in requiredTools.
  const harnessOpAliasNames = new Set<string>();

  for (const tool of config.tools ?? []) {
    if (tool.type !== ProjectToolType.MCP) continue;
    const mcpTool = tool as ProjectMcpToolConfig;
    harnessToolNames.add(mcpTool.name);
    if (mcpTool.operations) {
      if (Array.isArray(mcpTool.operations)) {
        for (const op of mcpTool.operations) rawBackendOpNames.add(op);
      } else {
        // operations is Record<string, string> — keys are harness op aliases, values are backend op names
        for (const [aliasKey, backendOp] of Object.entries(mcpTool.operations)) {
          rawBackendOpNames.add(backendOp);
          // Alias keys (operation-level names) are NOT valid harness tool names.
          // Using them in requiredTools is ALIAS_REJECTED (rejection guidance only).
          harnessOpAliasNames.add(aliasKey);
        }
      }
    }
  }

  // Check each PROJECT_TOOL MCP entry.
  for (const entry of catalog.entries) {
    if (entry.kind !== 'PROJECT_TOOL') continue;
    if (!entry.configEntry || entry.configEntry.type !== ProjectToolType.MCP) continue;

    const mcpConfig = entry.configEntry as ProjectMcpToolConfig;
    const mode = mcpConfig.exposureMode;

    // Rule (a): exposureMode MUST be declared
    if (!mode) {
      violations.push({
        code: 'MISSING_EXPOSURE_MODE',
        subject: mcpConfig.name,
        message:
          `[zog2.14] MCP tool "${mcpConfig.name}" does not declare exposureMode. ` +
          `Every type:mcp tool must explicitly declare one of: ${Object.values(McpExposureMode).join(', ')}. ` +
          `Fail-closed: absent exposureMode is a startup blocker.`,
      });
      // Cannot apply further rules without a known mode
      continue;
    }

    if (mode === McpExposureMode.DIRECT_ALLOWLIST) {
      // Rule (b): MUST declare a non-empty operations allowlist
      const ops = mcpConfig.operations;
      const hasOps = ops && (Array.isArray(ops) ? ops.length > 0 : Object.keys(ops).length > 0);
      if (!hasOps) {
        violations.push({
          code: 'UNBOUNDED_DIRECT_EXPOSURE',
          subject: mcpConfig.name,
          message:
            `[zog2.14] MCP tool "${mcpConfig.name}" declares exposureMode: direct_allowlist but ` +
            `does not declare a non-empty operations allowlist. ` +
            `direct_allowlist requires a bounded operations field to prevent unbounded backend exposure.`,
        });
      }

      // Rule (c): per-op token estimate <= directTokenBudget
      if (mcpConfig.directTokenBudget !== undefined) {
        // Estimate: sum of operation name lengths as a proxy for prompt surface bytes
        const opKeys: string[] = ops
          ? (Array.isArray(ops) ? ops : Object.keys(ops))
          : [];
        const opCount = Math.max(opKeys.length, 1);
        const totalSurfaceBytes = opKeys.reduce((sum, k) => sum + k.length, 0);
        const perOpTokenEstimate = Math.ceil(totalSurfaceBytes / opCount / TOKEN_ESTIMATE_DIVISOR);
        if (perOpTokenEstimate > mcpConfig.directTokenBudget) {
          violations.push({
            code: 'DIRECT_SURFACE_OVER_BUDGET',
            subject: mcpConfig.name,
            message:
              `[zog2.14] MCP tool "${mcpConfig.name}" estimated per-op token surface (${perOpTokenEstimate}) ` +
              `exceeds directTokenBudget (${mcpConfig.directTokenBudget}). ` +
              `Reduce the operation name surface or increase directTokenBudget.`,
          });
        }
      } else {
        // directTokenBudget MUST be declared for direct_allowlist
        violations.push({
          code: 'DIRECT_SURFACE_OVER_BUDGET',
          subject: mcpConfig.name,
          message:
            `[zog2.14] MCP tool "${mcpConfig.name}" declares exposureMode: direct_allowlist but ` +
            `omits directTokenBudget. direct_allowlist requires an explicit directTokenBudget ` +
            `to bound the per-op prompt token surface.`,
        });
      }

      // Rule (d): MUST reference a resolvable backend entry (for direct_allowlist)
      if (!mcpConfig.backendReadinessRef) {
        violations.push({
          code: 'MISSING_BACKEND_READINESS_POLICY',
          subject: mcpConfig.name,
          message:
            `[zog2.14] MCP tool "${mcpConfig.name}" declares exposureMode: direct_allowlist but ` +
            `omits backendReadinessRef. direct_allowlist requires a backend readiness reference.`,
        });
      } else if (
        registeredBackendNames.size > 0 &&
        !registeredBackendNames.has(mcpConfig.backendReadinessRef)
      ) {
        violations.push({
          code: 'MISSING_BACKEND_READINESS_POLICY',
          subject: mcpConfig.name,
          message:
            `[zog2.14] MCP tool "${mcpConfig.name}" backendReadinessRef "${mcpConfig.backendReadinessRef}" ` +
            `is not resolvable in the registered BackendManifest. ` +
            `Known backend names: ${[...registeredBackendNames].join(', ')}.`,
        });
      }

      // Rule (g)/(h): metadata fingerprint check
      const recomputed = computeMcpMetadataFingerprint(mcpConfig);
      if (!mcpConfig.metadataCacheFingerprint) {
        violations.push({
          code: 'FIRST_RUN_CACHE_MISS',
          subject: mcpConfig.name,
          message:
            `[zog2.14] MCP tool "${mcpConfig.name}" declares exposureMode: direct_allowlist but ` +
            `has no metadataCacheFingerprint (first-run cache miss). ` +
            `Set metadataCacheFingerprint: "${recomputed}" in your harness.yaml after first metadata resolution.`,
        });
      } else if (mcpConfig.metadataCacheFingerprint !== recomputed) {
        violations.push({
          code: 'STALE_METADATA',
          subject: mcpConfig.name,
          message:
            `[zog2.14] MCP tool "${mcpConfig.name}" metadataCacheFingerprint "${mcpConfig.metadataCacheFingerprint}" ` +
            `does not match recomputed fingerprint "${recomputed}" (stale metadata). ` +
            `Update metadataCacheFingerprint in harness.yaml to "${recomputed}".`,
        });
      }
    }

    if (mode === McpExposureMode.DIRECT_DENYLIST) {
      // Rule (d): MUST reference a resolvable backend entry
      if (!mcpConfig.backendReadinessRef) {
        violations.push({
          code: 'MISSING_BACKEND_READINESS_POLICY',
          subject: mcpConfig.name,
          message:
            `[zog2.14] MCP tool "${mcpConfig.name}" declares exposureMode: direct_denylist but ` +
            `omits backendReadinessRef. direct_denylist requires a backend readiness reference.`,
        });
      } else if (
        registeredBackendNames.size > 0 &&
        !registeredBackendNames.has(mcpConfig.backendReadinessRef)
      ) {
        violations.push({
          code: 'MISSING_BACKEND_READINESS_POLICY',
          subject: mcpConfig.name,
          message:
            `[zog2.14] MCP tool "${mcpConfig.name}" backendReadinessRef "${mcpConfig.backendReadinessRef}" ` +
            `is not resolvable in the registered BackendManifest. ` +
            `Known backend names: ${[...registeredBackendNames].join(', ')}.`,
        });
      }
    }

    if (mode === McpExposureMode.PROXY) {
      // Rule (f): proxy mode MUST declare explicit integer result+token limits.
      // We look for a proxyLimits field on the config (config extension point).
      // proxyLimits must be an object with integer maxResults and maxTokensPerResult fields.
      const proxyLimits = (mcpConfig as unknown as { proxyLimits?: unknown }).proxyLimits;
      if (!proxyLimits || typeof proxyLimits !== 'object') {
        violations.push({
          code: 'PROXY_LIMITS_MISSING',
          subject: mcpConfig.name,
          message:
            `[zog2.14] MCP tool "${mcpConfig.name}" declares exposureMode: proxy but ` +
            `omits proxyLimits. proxy mode requires explicit integer result+token limits ` +
            `(e.g. proxyLimits: { maxResults: 10, maxTokensPerResult: 500 }).`,
        });
      } else {
        // Validate that proxyLimits contains the required integer fields.
        const limits = proxyLimits as Record<string, unknown>;
        const maxResults = limits['maxResults'];
        const maxTokensPerResult = limits['maxTokensPerResult'];
        const missing: string[] = [];
        if (typeof maxResults !== 'number' || !Number.isInteger(maxResults) || maxResults < 1) {
          missing.push('maxResults (positive integer required)');
        }
        if (typeof maxTokensPerResult !== 'number' || !Number.isInteger(maxTokensPerResult) || maxTokensPerResult < 1) {
          missing.push('maxTokensPerResult (positive integer required)');
        }
        if (missing.length > 0) {
          violations.push({
            code: 'PROXY_LIMITS_MISSING',
            subject: mcpConfig.name,
            message:
              `[zog2.14] MCP tool "${mcpConfig.name}" declares exposureMode: proxy but ` +
              `proxyLimits is missing required integer fields: ${missing.join(', ')}. ` +
              `proxy mode requires explicit positive integer result+token limits ` +
              `(e.g. proxyLimits: { maxResults: 10, maxTokensPerResult: 500 }).`,
          });
        }
      }
    }
  }

  // Rule (e): no raw backend op name or harness alias op name may appear in requiredTools.
  // RAW_BACKEND_TOOL_LEAKAGE and ALIAS_REJECTED are rejection guidance only — aliases are
  // NEVER silently normalized into accepted harness tool calls.
  for (const rtName of requiredToolNames) {
    // If the name is a known harness tool name, it is admissible — skip.
    if (harnessToolNames.has(rtName)) continue;
    // If the name is a raw backend op name — reject with RAW_BACKEND_TOOL_LEAKAGE.
    if (rawBackendOpNames.has(rtName)) {
      violations.push({
        code: 'RAW_BACKEND_TOOL_LEAKAGE',
        subject: rtName,
        message:
          `[zog2.14] requiredTools references raw backend operation name "${rtName}" which ` +
          `is not a harness tool name. Only harness tool names (the MCP tool's "name" field) ` +
          `may appear in requiredTools — raw backend op names must not leak. ` +
          `Replace "${rtName}" with the corresponding harness tool name.`,
      });
    // If the name is a harness operation alias key — reject with ALIAS_REJECTED.
    // Operation alias keys (from operations Record<alias, backendOp>) are per-operation
    // identifiers, not harness tool names. They must never appear in requiredTools.
    } else if (harnessOpAliasNames.has(rtName)) {
      violations.push({
        code: 'ALIAS_REJECTED',
        subject: rtName,
        message:
          `[zog2.14] requiredTools references operation alias name "${rtName}" which ` +
          `is a per-operation alias key, not a harness tool name. ` +
          `Only the harness tool's "name" field may appear in requiredTools — ` +
          `operation alias keys are rejection guidance only and are never normalized into ` +
          `accepted harness tool calls.`,
      });
    }
  }

  return violations;
}

/**
 * Assert that the MCP exposure policy is valid, throwing on any violation.
 *
 * Called at SESSION_START startup (fail-closed). Throws with all violation
 * messages combined if any violations are found.
 */
export function assertMcpExposureValid(
  catalog: ToolSurfaceCatalog,
  config: HarnessConfig,
  registry: SchemaRegistry,
  opts: McpExposurePolicyOpts = {},
): void {
  const violations = validateMcpExposurePolicy(catalog, config, registry, opts);
  if (violations.length === 0) return;
  const details = violations.map(v => `  [${v.code}] ${v.subject}: ${v.message}`).join('\n');
  throw new Error(
    `MCP exposure policy violations (${violations.length}):\n${details}\n` +
    `Fail-closed: fix all violations before startup can proceed (zog2.14).`
  );
}
