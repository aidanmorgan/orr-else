/**
 * RequiredToolContractLint — pi-experiment-1elr.3
 *
 * Validates the full required-tool callability + evidence-contract invariants
 * over the fully-registered ToolSurfaceCatalog.
 *
 * Rules enforced (collect-all, not fail-fast):
 *
 *   (a) CALLABILITY: every requiredTools name must be in
 *       catalog.getAdmissibleRequiredToolNames(). A verifier-only registration
 *       (registry.has(name)) that is NOT in the admissible catalog set is NOT
 *       callable → blocker. COMMAND and OBSERVE_ONLY names → blocker.
 *
 *   (b) MISSING-VERIFIER: every expectsVerify:true entry whose name has no
 *       registered verify() callback is reported with its state/action/
 *       routeEvidence location.
 *
 *   (c) NATIVE-OBSERVED EVIDENCE: any requiredTool whose catalog entry is a
 *       native observed tool (EXTENSION_TOOL/NATIVE_PI_TOOL/OBSERVE_ONLY) used
 *       as gate evidence must be GATE_SATISFYING (extensionSemantics===
 *       ExtensionToolSemantics.GATE_SATISFYING) AND carry resultSchemaId===
 *       ToolSchemaId.EVIDENCE_HANDLE. observeOnly/NOT_CALLABLE result → blocker.
 *
 *   (d) COMMAND/tsProjectTool EVIDENCE-CONTRACT: any requiredTool that is a
 *       PROJECT_TOOL used by a verifier gate (expectsVerify:true OR has a
 *       registered verify()) must carry resultSchemaId===EVIDENCE_HANDLE.
 *
 *   (e) DUPLICATE/SHADOW: detect duplicate or shadowed tool names across the
 *       full catalog surface by reusing catalog.validate() DUPLICATE_NAME /
 *       COMMAND_TOOL_COLLISION plus a cross-kind shadow check.
 *
 *   (f) CONDITION-TOKEN: scan every requiredTool.when.writeSetIncludesAny/All
 *       template string and assert each {{token}} resolves to a known token;
 *       an unknown token is a blocker.
 */

import type { HarnessConfig } from './ConfigLoader.js';
import type { RequiredTool, RequiredToolCondition } from './domain/StateModels.js';
import type { Registry, VerifyCallback } from '../contract.js';
import { ToolSchemaId } from './SchemaRegistry.js';
import { ExtensionToolSemantics } from './vocabulary.js';
import type { ToolSurfaceCatalog } from './ToolSurfaceCatalog.js';

// ---------------------------------------------------------------------------
// Known template tokens (mirrors RequiredToolResolver.templateValue logic)
// ---------------------------------------------------------------------------

/** Direct top-level context tokens that are always resolvable. */
const KNOWN_DIRECT_TOKENS: ReadonlySet<string> = new Set([
  'projectRoot',
  'worktreePath',
  'beadId',
  'stateId',
]);

/** Prefixes for namespaced tokens (resolved dynamically from config). */
const KNOWN_TOKEN_PREFIXES: readonly string[] = [
  'artifacts.templates.',
  'settings.artifacts.templates.',
  'roots.',
];

const TEMPLATE_PATTERN = /\{\{\s*([^}]+?)\s*\}\}/g;

/**
 * Check whether a single template token key is known.
 *
 * A token is known if it is:
 *   - A direct context variable (projectRoot, worktreePath, beadId, stateId).
 *   - An artifact template name (config.settings.artifacts.templates.*).
 *   - A root name (config.settings.roots.*).
 *   - A token with a recognized prefix (artifacts.templates.*, settings.artifacts.templates.*, roots.*).
 */
function isKnownToken(key: string, config: HarnessConfig): boolean {
  const trimmed = key.trim();
  if (KNOWN_DIRECT_TOKENS.has(trimmed)) return true;
  if (KNOWN_TOKEN_PREFIXES.some(p => trimmed.startsWith(p))) return true;

  // Check against declared artifact template names directly (no prefix)
  const artifactTemplates = config.settings?.artifacts?.templates ?? {};
  if (Object.prototype.hasOwnProperty.call(artifactTemplates, trimmed)) return true;

  // Check roots directly (no prefix)
  const roots = config.settings?.roots ?? {};
  if (Object.prototype.hasOwnProperty.call(roots, trimmed)) return true;

  return false;
}

/**
 * Scan a condition value string for unknown template tokens.
 *
 * Returns the list of unknown token keys found (empty if all are known).
 */
function unknownTokensIn(value: string, config: HarnessConfig): string[] {
  const unknown: string[] = [];
  let match: RegExpExecArray | null;
  TEMPLATE_PATTERN.lastIndex = 0;
  while ((match = TEMPLATE_PATTERN.exec(value)) !== null) {
    const key = match[1];
    if (!isKnownToken(key, config)) {
      unknown.push(key.trim());
    }
  }
  return unknown;
}

/**
 * Scan a RequiredToolCondition for unknown template tokens.
 * Returns violation messages.
 */
function scanConditionForUnknownTokens(
  condition: RequiredToolCondition | undefined,
  toolName: string,
  location: string,
  config: HarnessConfig,
): string[] {
  if (!condition) return [];
  const violations: string[] = [];
  for (const values of [condition.writeSetIncludesAny, condition.writeSetIncludesAll]) {
    for (const value of values ?? []) {
      const unknown = unknownTokensIn(value, config);
      for (const token of unknown) {
        violations.push(
          `${location} requiredTool "${toolName}": condition template "{{${token}}}" is an unknown token. ` +
          `Known tokens: ${[...KNOWN_DIRECT_TOKENS].join(', ')}, roots.*, artifacts.templates.*, settings.artifacts.templates.*.`
        );
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Location type for reporting
// ---------------------------------------------------------------------------

/** Where a requiredTool declaration was found in the config. */
interface RequiredToolLocation {
  stateId: string;
  actionId?: string;
  routeOutcome?: string;
}

// ---------------------------------------------------------------------------
// Main validation function
// ---------------------------------------------------------------------------

/**
 * Validate the full required-tool callability + evidence-contract invariants.
 *
 * Collects ALL violations (collect-all, not fail-fast) and throws an Error
 * listing every violation when any are found.
 *
 * MUST be called after the ToolSurfaceCatalog is fully built and the verifier
 * registry is fully populated (i.e. at startup, after all extensions have loaded).
 */
export function validateRequiredToolContract(
  config: HarnessConfig,
  catalog: ToolSurfaceCatalog,
  registry: Pick<Registry<VerifyCallback>, 'has'>,
): void {
  const violations: string[] = [];

  // ── (e) DUPLICATE/SHADOW — reuse catalog.validate() ──────────────────────
  // catalog.validate() already checks DUPLICATE_NAME, COMMAND_TOOL_COLLISION,
  // MISSING_SOURCE_INFO. Report any failures here.
  const catalogViolations = catalog.validate();
  for (const v of catalogViolations) {
    if (v.kind === 'DUPLICATE_NAME' || v.kind === 'COMMAND_TOOL_COLLISION') {
      violations.push(`[DUPLICATE_SHADOW] ${v.message}`);
    }
  }

  // Cross-kind shadow check: same name appearing under multiple kinds.
  // (catalog.validate() checks COMMAND vs tool, but not tool vs tool across different non-COMMAND kinds)
  const nameKindMap = new Map<string, Set<string>>();
  for (const entry of catalog.entries) {
    let kinds = nameKindMap.get(entry.name);
    if (!kinds) { kinds = new Set(); nameKindMap.set(entry.name, kinds); }
    kinds.add(entry.kind);
  }
  for (const [name, kinds] of nameKindMap) {
    const nonCommandKinds = [...kinds].filter(k => k !== 'COMMAND');
    if (nonCommandKinds.length > 1) {
      violations.push(
        `[DUPLICATE_SHADOW] Tool name "${name}" appears under multiple surface kinds: ` +
        `${nonCommandKinds.join(', ')}. Names must be unique across all non-COMMAND surfaces.`
      );
    }
  }

  const admissibleNames = catalog.getAdmissibleRequiredToolNames();
  const commandNames = catalog.getCommandNames();

  // Collect all requiredTools with their locations.
  const allRequiredTools: Array<{ tool: RequiredTool; location: RequiredToolLocation }> = [];

  for (const [stateId, state] of Object.entries(config.states || {})) {
    for (const tool of (state as { requiredTools?: RequiredTool[] }).requiredTools ?? []) {
      allRequiredTools.push({ tool, location: { stateId } });
    }
    for (const action of (state as { actions?: Array<{ id?: string; requiredTools?: RequiredTool[] }> }).actions ?? []) {
      for (const tool of action.requiredTools ?? []) {
        allRequiredTools.push({ tool, location: { stateId, actionId: action.id ?? '' } });
      }
    }
    for (const [outcome, tools] of Object.entries((state as { routeEvidence?: Record<string, RequiredTool[]> }).routeEvidence ?? {})) {
      for (const tool of tools) {
        allRequiredTools.push({ tool, location: { stateId, routeOutcome: outcome } });
      }
    }
  }

  for (const { tool, location } of allRequiredTools) {
    const name = typeof tool === 'string' ? tool : tool.name;
    const locationStr = location.routeOutcome !== undefined
      ? `State "${location.stateId}" routeEvidence["${location.routeOutcome}"]`
      : location.actionId !== undefined
        ? `State "${location.stateId}" action "${location.actionId}"`
        : `State "${location.stateId}"`;

    // ── (a) CALLABILITY ────────────────────────────────────────────────────
    if (commandNames.has(name)) {
      violations.push(
        `[CALLABILITY] ${locationStr}: requiredTool "${name}" is a COMMAND surface (pi.registerCommand). ` +
        `Commands cannot satisfy requiredTools — only model-callable tools can.`
      );
    } else if (!admissibleNames.has(name)) {
      violations.push(
        `[CALLABILITY] ${locationStr}: requiredTool "${name}" is not admissible as a required tool. ` +
        `It is not present in the catalog as a callable, admissible surface ` +
        `(check: not a PROJECT_TOOL, BUILTIN_TOOL, PLUGIN_TOOL, NATIVE_PI_TOOL, or EXTENSION_TOOL).`
      );
    }

    const entry = catalog.get(name);
    const isExpectsVerify = typeof tool !== 'string' && (tool as { expectsVerify?: boolean }).expectsVerify === true;
    const hasVerifyCallback = registry.has(name);
    const isVerifierGate = isExpectsVerify || (hasVerifyCallback && entry !== undefined);

    // ── (b) MISSING-VERIFIER ───────────────────────────────────────────────
    if (isExpectsVerify && !registry.has(name)) {
      violations.push(
        `[MISSING_VERIFIER] ${locationStr}: requiredTool "${name}" declares expectsVerify:true ` +
        `but no verify() callback is registered in the gate process. ` +
        `Register a verify() via the contract \`verifier\` registry.`
      );
    }

    if (entry) {
      // ── (c) NATIVE-OBSERVED EVIDENCE ───────────────────────────────────
      if (
        (entry.kind === 'EXTENSION_TOOL' || entry.kind === 'OBSERVE_ONLY' || entry.kind === 'NATIVE_PI_TOOL') &&
        isVerifierGate
      ) {
        // Gate evidence: must be GATE_SATISFYING and carry EVIDENCE_HANDLE
        if (entry.kind === 'OBSERVE_ONLY') {
          violations.push(
            `[NATIVE_OBSERVED_EVIDENCE] ${locationStr}: requiredTool "${name}" is OBSERVE_ONLY ` +
            `and cannot serve as gate evidence. OBSERVE_ONLY tools are not gate-satisfying.`
          );
        } else if (entry.extensionSemantics !== undefined && entry.extensionSemantics !== ExtensionToolSemantics.GATE_SATISFYING) {
          violations.push(
            `[NATIVE_OBSERVED_EVIDENCE] ${locationStr}: requiredTool "${name}" has ` +
            `extensionSemantics="${entry.extensionSemantics}" but gate evidence requires GATE_SATISFYING.`
          );
        } else if (entry.resultSchemaId !== ToolSchemaId.EVIDENCE_HANDLE) {
          violations.push(
            `[NATIVE_OBSERVED_EVIDENCE] ${locationStr}: requiredTool "${name}" is used as gate evidence ` +
            `but its resultSchemaId="${entry.resultSchemaId}" is not EVIDENCE_HANDLE ("${ToolSchemaId.EVIDENCE_HANDLE}"). ` +
            `Native observed gate-evidence tools must carry a canonical EVIDENCE_HANDLE result schema.`
          );
        }
      }

      // ── (d) COMMAND/tsProjectTool EVIDENCE-CONTRACT ────────────────────
      if (entry.kind === 'PROJECT_TOOL' && isVerifierGate) {
        if (entry.resultSchemaId !== ToolSchemaId.EVIDENCE_HANDLE) {
          violations.push(
            `[EVIDENCE_CONTRACT] ${locationStr}: requiredTool "${name}" (PROJECT_TOOL) is used as a ` +
            `verifier gate but its resultSchemaId="${entry.resultSchemaId}" is not EVIDENCE_HANDLE ` +
            `("${ToolSchemaId.EVIDENCE_HANDLE}"). ` +
            `Verifier-gate project tools must carry a canonical EVIDENCE_HANDLE result schema (no outputFile-only shapes).`
          );
        }
      }
    }

    // ── (f) CONDITION-TOKEN ────────────────────────────────────────────────
    if (typeof tool !== 'string' && tool.when) {
      const conditionViolations = scanConditionForUnknownTokens(tool.when, name, locationStr, config);
      violations.push(...conditionViolations);
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Required-tool contract lint failed (${violations.length} violation(s)):\n` +
      violations.map(v => `  - ${v}`).join('\n')
    );
  }
}
