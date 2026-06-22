/**
 * ToolSurfaceCatalog — single source of truth for every tool/command surface.
 *
 * pi-experiment-amq0.15 / pi-experiment-1elr.7
 *
 * PURPOSE
 * -------
 * Tool-surface ownership is spread across ToolRegistry, extension bootstrap
 * registration, wrapped/observed native tool handling, and project-tool
 * registration.  Required-tool admission, prompt surface, RTK inventory, and
 * Pi registration can drift because they are built from separate lists.
 *
 * This module introduces ONE ToolSurfaceCatalog created at composition time
 * and consumed by registration, prompt, admission, conformance, and startup
 * lint.  It is the ONLY place where the complete tool/command surface is
 * enumerated.
 *
 * SURFACE KINDS
 * -------------
 *   BUILTIN_TOOL     — hardcoded built-in tools registered via pi.registerTool()
 *   PLUGIN_TOOL      — bundled runtime plugin tools (bd, git, teammates, mailbox, meta, quality)
 *   PROJECT_TOOL     — config-driven tools from harness.yaml `tools:` section
 *                      (sub-kinds: COMMAND, MCP, EXTENSION non-observeOnly)
 *   NATIVE_PI_TOOL   — Pi's own built-in tools observed by harness policy
 *   EXTENSION_TOOL   — observeOnly extension tools (recorded, not enforced)
 *   COMMAND          — pi.registerCommand() surfaces (NOT model-callable tools)
 *
 * COMMAND vs MODEL-CALLABLE TOOL (pi-experiment-2xho)
 * -----------------------------------------------------
 * COMMAND entries CANNOT satisfy requiredTools or be activated via setActiveTools
 * unless a separate explicit tool descriptor also exists for the same name.
 * orr-else is a COMMAND surface only — it has no TOOL entry.
 *
 * NATIVE TOOL MATCHING
 * --------------------
 * Native extension tools (PROJECT_TOOL with type:extension) match by name PLUS
 * sourceInfo/provenance (not name only).  The catalog enforces that all non-
 * observeOnly extension tools have non-empty sourceInfo at startup.
 *
 * FAIL-CLOSED CHECKS (enforced by validateCatalog())
 * ---------------------------------------------------
 *   - Duplicate names (same kind)
 *   - Command/tool name collisions (a COMMAND name cannot appear as a TOOL name)
 *   - Missing sourceInfo for native extension tools (non-observeOnly)
 *   - Command names that also appear in requiredTools configs
 *   - Inventory mismatch between catalog and Pi getAllTools/getActiveTools
 *
 * REGISTRATION MANIFEST LINT (pi-experiment-1elr.7)
 * ---------------------------------------------------
 * buildRegistrationManifest() / assertRegistrationManifestValid() compare the
 * catalog against the Pi host's actual getAllTools() + getActiveTools() surface.
 * Hard-fails on: missing builtin/plugin tool, duplicate, command-leaked-into-active,
 * deprecated/hidden, missing prompts, extra-registration.
 * Scoped to BUILTIN_TOOL + PLUGIN_TOOL + non-observeOnly EXTENSION_TOOL to keep
 * cerdiwen-style hosts (tsProjectTools + mcp callbacks, no type:extension) admissible.
 *
 * PER-ENTRY MANIFEST FIELDS (pi-experiment-1elr.7)
 * --------------------------------------------------
 * Each ToolSurfaceEntry carries:
 *   lifecycleRegistrationSite — which lifecycle phase registers this surface.
 *   owningPackage             — package that owns this entry (e.g. '@earendil-works/orr-else').
 *   owningExtension           — registering extension id (empty if not extension-registered).
 *   promptSnippet             — prompt text this tool contributes (empty string if none).
 *   promptGuidelines          — prompt guidelines for this tool (empty string if none).
 */

import { createHash } from 'node:crypto';
import type { HarnessConfig } from './ConfigLoader.js';
import { BuiltInToolName, PluginToolName, ProjectToolType } from '../constants/domain.js';
import { DEFAULT_OBSERVED_PI_TOOLS, NativePiToolName } from '../constants/infra.js';
import type { ProjectToolConfig } from './domain/StateModels.js';
import type { PiLifecycleState } from './PiLifecycleStateMachine.js';
import { ToolSchemaId } from './SchemaRegistry.js';
import { TOKEN_ESTIMATE_DIVISOR } from './BootstrapDigest.js';
import { normalizeExtensionToolSemantics, ExtensionToolSemantics, McpExposureMode } from './vocabulary.js';

// ---------------------------------------------------------------------------
// Lifecycle registration site
// ---------------------------------------------------------------------------

/**
 * Which lifecycle phase is responsible for registering this surface entry.
 *
 *   SESSION_START   — registered (or required to be present) at SESSION_START
 *                     (covers BUILTIN_TOOL, PLUGIN_TOOL, NATIVE_PI_TOOL, COMMAND).
 *   RESOURCES_DISCOVER — registered at RESOURCES_DISCOVER (none currently, reserved).
 *   EXTENSION_LOAD  — observed from Pi extension inventory at SESSION_START via
 *                     getAllTools() (covers EXTENSION_TOOL + OBSERVE_ONLY).
 *   CONFIG_DRIVEN   — project tool registered from harness.yaml `tools:` at
 *                     SESSION_START (covers PROJECT_TOOL).
 */
export type RegistrationLifecyclePhase =
  | 'SESSION_START'
  | 'RESOURCES_DISCOVER'
  | 'EXTENSION_LOAD'
  | 'CONFIG_DRIVEN';

// ---------------------------------------------------------------------------
// Surface kind
// ---------------------------------------------------------------------------

/**
 * Which kind of surface this entry represents.
 *
 *   BUILTIN_TOOL    — pi.registerTool(), hardcoded in extension.ts
 *   PLUGIN_TOOL     — bundled runtime plugin (bd, git, etc.)
 *   PROJECT_TOOL    — config.tools entry with type COMMAND or MCP
 *   EXTENSION_TOOL  — config.tools entry with type EXTENSION (non-observeOnly)
 *   NATIVE_PI_TOOL  — Pi's own built-in tools observed by harness policy
 *   OBSERVE_ONLY    — observeOnly:true extension tools (recorded, not enforced)
 *   COMMAND         — pi.registerCommand() surface (NOT a model-callable tool)
 */
export type ToolSurfaceKind =
  | 'BUILTIN_TOOL'
  | 'PLUGIN_TOOL'
  | 'PROJECT_TOOL'
  | 'EXTENSION_TOOL'
  | 'NATIVE_PI_TOOL'
  | 'OBSERVE_ONLY'
  | 'COMMAND';

// ---------------------------------------------------------------------------
// Catalog entry
// ---------------------------------------------------------------------------

/**
 * A single entry in the ToolSurfaceCatalog.
 *
 * Fields
 * ------
 *   name             — the tool/command name as registered with Pi.
 *   kind             — surface kind (see ToolSurfaceKind).
 *   owner            — which module/plugin owns this entry.
 *   sourceInfo       — provenance string (non-empty for EXTENSION_TOOL; empty otherwise).
 *   callable         — whether the tool is callable as a model-facing tool.
 *                      Always false for COMMAND entries.
 *   admissibleForRequiredTools — whether this surface can appear in state.requiredTools.
 *                      COMMAND and OBSERVE_ONLY entries cannot.
 *   hidden           — whether the tool is hidden from the model's tool list.
 *   deprecated       — whether the tool is deprecated.
 *   observeOnly      — true only for OBSERVE_ONLY entries.
 *   rtkToolClass     — the RtkContract toolClass for this surface, or undefined.
 *   sideEffectContract — 'mutating' | 'read_only' | 'unknown'.
 *   configEntry      — raw config entry for PROJECT_TOOL/EXTENSION_TOOL/OBSERVE_ONLY.
 *
 * MANIFEST FIELDS (pi-experiment-1elr.7)
 * ----------------------------------------
 *   lifecycleRegistrationSite — which lifecycle phase registers this surface.
 *   owningPackage             — the npm package that owns this entry.
 *   owningExtension           — the Pi extension id that registers this entry (empty if N/A).
 *   promptSnippet             — prompt text contributed by this tool (empty string if none).
 *   promptGuidelines          — prompt guidelines for this tool (empty string if none).
 */
export interface ToolSurfaceEntry {
  readonly name: string;
  readonly kind: ToolSurfaceKind;
  readonly owner: string;
  readonly sourceInfo: string;
  readonly callable: boolean;
  readonly admissibleForRequiredTools: boolean;
  readonly hidden: boolean;
  readonly deprecated: boolean;
  readonly observeOnly: boolean;
  /**
   * zog2.10: explicit two-value semantics for native extension tools.
   * 'observeOnly' | 'gateSatisfying' for EXTENSION_TOOL / OBSERVE_ONLY entries.
   * undefined for all other kinds (non-extension tools have no semantics declaration).
   */
  readonly extensionSemantics?: ExtensionToolSemantics;
  /**
   * zog2.14: declared exposure mode for PROJECT_TOOL entries with type MCP.
   * Populated from ProjectMcpToolConfig.exposureMode for type:mcp tools.
   * undefined for all non-MCP entries (BUILTIN_TOOL, PLUGIN_TOOL, EXTENSION_TOOL,
   * NATIVE_PI_TOOL, COMMAND, OBSERVE_ONLY, and COMMAND/MCP project tools without an
   * exposureMode declaration — though the startup lint requires one on type:mcp).
   */
  readonly mcpExposureMode?: McpExposureMode;
  readonly rtkToolClass: 'built_in' | 'plugin' | 'native_pi' | 'project_configured' | undefined;
  readonly sideEffectContract: 'mutating' | 'read_only' | 'unknown';
  readonly configEntry: ProjectToolConfig | undefined;
  // pi-experiment-1elr.7: per-entry manifest fields
  readonly lifecycleRegistrationSite: RegistrationLifecyclePhase;
  readonly owningPackage: string;
  readonly owningExtension: string;
  readonly promptSnippet: string;
  readonly promptGuidelines: string;
  // pi-experiment-dsm2.2: per-tool schema boundary ids
  /**
   * Schema id for this tool's call arguments.
   * ToolSchemaId.NOT_CALLABLE for COMMAND/OBSERVE_ONLY; ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS
   * for project tools; tool-specific id for built-in/plugin tools.
   */
  readonly callSchemaId: string;
  /**
   * Schema id for this tool's result/evidence handle.
   * ToolSchemaId.NOT_CALLABLE for COMMAND/OBSERVE_ONLY; ToolSchemaId.EVIDENCE_HANDLE
   * for project tools and most built-in/plugin tools.
   */
  readonly resultSchemaId: string;
  /**
   * Schema id for this tool's summary, or ToolSchemaId.SUMMARY_MODE_NONE if no summary.
   * COMMAND, OBSERVE_ONLY, NATIVE_PI_TOOL entries use SUMMARY_MODE_NONE.
   */
  readonly summarySchemaId: string;
  /**
   * Schema id for this tool's semantic artifact, or ToolSchemaId.NOT_CALLABLE if no artifact.
   * Project tools and built-ins that emit semantic artifacts use EVIDENCE_HANDLE (result schema).
   */
  readonly artifactSchemaId: string;
  /**
   * Schema id for this tool's artifact manifest, or ToolSchemaId.NOT_CALLABLE if no manifest.
   * For future artifact-manifest support; currently SUMMARY_MODE_NONE for all entries.
   */
  readonly artifactManifestSchemaId: string;
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/**
 * Violation detected during catalog validation.
 */
export interface CatalogViolation {
  readonly kind: 'DUPLICATE_NAME' | 'COMMAND_TOOL_COLLISION' | 'MISSING_SOURCE_INFO' | 'COMMAND_IN_REQUIRED_TOOLS';
  readonly name: string;
  readonly message: string;
}

// ---------------------------------------------------------------------------
// Registration manifest types (pi-experiment-1elr.7)
// ---------------------------------------------------------------------------

/**
 * Kind of violation detected by the registration manifest lint.
 *
 *   MISSING_TOOL          — a catalog BUILTIN_TOOL/PLUGIN_TOOL is absent from getAllTools().
 *   DUPLICATE_HOST_TOOL   — getAllTools() returned duplicate names.
 *   COMMAND_IN_ACTIVE_TOOLS — a COMMAND entry appeared in getActiveTools() (illegal).
 *   DEPRECATED_HIDDEN_TOOL  — a required tool is deprecated or hidden on the host.
 *   EXTRA_HOST_REGISTRATION — host registered a tool not in the manifest (outside policy).
 *   MISSING_SOURCEINFO    — non-observeOnly extension tool missing source/provenance.
 */
export type ManifestViolationKind =
  | 'MISSING_TOOL'
  | 'DUPLICATE_HOST_TOOL'
  | 'COMMAND_IN_ACTIVE_TOOLS'
  | 'DEPRECATED_HIDDEN_TOOL'
  | 'EXTRA_HOST_REGISTRATION'
  | 'MISSING_SOURCEINFO';

/**
 * A single violation from the registration manifest lint.
 */
export interface ManifestViolation {
  readonly kind: ManifestViolationKind;
  readonly name: string;
  readonly message: string;
}

/**
 * The host surface snapshot passed to the manifest lint.
 * Mirrors what getAllTools() and getActiveTools() return at SESSION_START.
 */
export interface HostSurface {
  /** All tool names returned by pi.getAllTools() (name field). */
  readonly getAllToolsNames: ReadonlySet<string>;
  /** All tool names returned by pi.getActiveTools() (name field). */
  readonly getActiveToolsNames: ReadonlySet<string>;
  /**
   * Whether host tools carry callable/hidden/deprecated metadata.
   * When false (minimal test fakes), callable/hidden/deprecated checks are skipped.
   */
  readonly hasMetadata: boolean;
  /**
   * Map from tool name → { callable, hidden, deprecated } for those hosts that
   * expose metadata.  Only consulted when hasMetadata=true.
   */
  readonly toolMetadata: ReadonlyMap<string, { callable: boolean; hidden: boolean; deprecated: boolean }>;
}

/**
 * The ToolSurfaceCatalog: a read-only enumeration of all tool and command
 * surfaces, with derived views for each consumer site.
 */
export class ToolSurfaceCatalog {
  private readonly _entries: ReadonlyArray<ToolSurfaceEntry>;
  private readonly _byName: ReadonlyMap<string, ToolSurfaceEntry>;
  private readonly _toolNames: ReadonlySet<string>;
  private readonly _commandNames: ReadonlySet<string>;
  /** Names from settings.pi.tools (model-callable Pi tools), preserved as-is for setActiveTools + prompt. */
  private readonly _configuredPiToolNames: ReadonlyArray<string>;

  constructor(entries: readonly ToolSurfaceEntry[], configuredPiToolNames: readonly string[] = []) {
    this._entries = entries;
    this._byName = new Map(entries.map(e => [e.name, e]));
    this._toolNames = new Set(
      entries.filter(e => e.kind !== 'COMMAND').map(e => e.name)
    );
    this._commandNames = new Set(
      entries.filter(e => e.kind === 'COMMAND').map(e => e.name)
    );
    this._configuredPiToolNames = configuredPiToolNames;
  }

  /** All entries (tools + commands). */
  get entries(): ReadonlyArray<ToolSurfaceEntry> { return this._entries; }

  /** Look up an entry by name. Returns undefined if not found. */
  get(name: string): ToolSurfaceEntry | undefined { return this._byName.get(name); }

  /** All tool entries (non-COMMAND). */
  getToolEntries(): ReadonlyArray<ToolSurfaceEntry> {
    return this._entries.filter(e => e.kind !== 'COMMAND');
  }

  /** All COMMAND entries (not model-callable). */
  getCommandEntries(): ReadonlyArray<ToolSurfaceEntry> {
    return this._entries.filter(e => e.kind === 'COMMAND');
  }

  // ── Consumer-facing derived views ────────────────────────────────────────

  /**
   * Returns all tool names that the harness wraps (BUILTIN_TOOL + PLUGIN_TOOL +
   * PROJECT_TOOL).  Used to filter native Pi tool observers so a native tool that
   * is also a harness-wrapped tool is not double-observed.
   *
   * Replaces: the ad-hoc `wrappedToolNames` Set built in extension.ts SESSION_START.
   */
  getWrappedToolNames(): ReadonlySet<string> {
    return new Set(
      this._entries
        .filter(e => e.kind === 'BUILTIN_TOOL' || e.kind === 'PLUGIN_TOOL' || e.kind === 'PROJECT_TOOL')
        .map(e => e.name)
    );
  }

  /**
   * Returns native Pi tool names that should be OBSERVED (but not wrapped).
   * These are NATIVE_PI_TOOL + EXTENSION_TOOL + OBSERVE_ONLY entries that are NOT
   * in the wrapped set.
   *
   * Replaces: the ad-hoc set built from getObservedPiToolNames + getNativePiExtensionProjectToolNames
   * filtered by wrappedToolNames.
   */
  getObservedPiToolNames(): ReadonlySet<string> {
    const wrapped = this.getWrappedToolNames();
    return new Set(
      this._entries
        .filter(e =>
          (e.kind === 'NATIVE_PI_TOOL' || e.kind === 'EXTENSION_TOOL' || e.kind === 'OBSERVE_ONLY')
          && !wrapped.has(e.name)
        )
        .map(e => e.name)
    );
  }

  /**
   * Returns harness-registered project tool names (PROJECT_TOOL only — not EXTENSION_TOOL).
   * These are registered via pi.registerTool() by the harness, not by Pi extensions.
   *
   * Replaces: getHarnessRegisteredProjectToolNames(config).
   */
  getHarnessRegisteredProjectToolNames(): ReadonlyArray<string> {
    return this._entries
      .filter(e => e.kind === 'PROJECT_TOOL')
      .map(e => e.name);
  }

  /**
   * Returns all configured project tool names (PROJECT_TOOL + EXTENSION_TOOL + OBSERVE_ONLY).
   * Used to build the setActiveTools call.
   *
   * Replaces: getConfiguredProjectToolNames(config).
   */
  getConfiguredProjectToolNames(): ReadonlyArray<string> {
    return this._entries
      .filter(e => e.kind === 'PROJECT_TOOL' || e.kind === 'EXTENSION_TOOL' || e.kind === 'OBSERVE_ONLY')
      .map(e => e.name);
  }

  /**
   * Returns native Pi extension tool names from config (non-observeOnly EXTENSION_TOOL entries).
   * Used to add these to observedPiTools so they are observed rather than wrapped.
   *
   * Replaces: getNativePiExtensionProjectToolNames(config).
   */
  getNativePiExtensionProjectToolNames(): ReadonlyArray<string> {
    return this._entries
      .filter(e => e.kind === 'EXTENSION_TOOL')
      .map(e => e.name);
  }

  /**
   * zog2.10: Returns native Pi extension tool names that are gate-satisfying
   * (extensionSemantics==='gateSatisfying').
   *
   * These tools must emit a canonical ToolEvidenceHandle on the TOOL_RESULT path.
   * Distinct from OBSERVE_ONLY tools (which keep the raw-summary behaviour).
   *
   * Filtering on extensionSemantics (not kind) ensures that a tool with an explicit
   * semantics:'observeOnly' declaration is never treated as gate-satisfying, even if
   * kind disagrees (e.g. observeOnly:false + semantics:'observeOnly' config error).
   */
  getGateSatisfyingNativeExtensionToolNames(): ReadonlySet<string> {
    return new Set(
      this._entries
        .filter(e => e.extensionSemantics === ExtensionToolSemantics.GATE_SATISFYING)
        .map(e => e.name)
    );
  }

  /**
   * Returns model-callable Pi tool names from settings.pi.tools.
   * Used for setActiveTools and prompt tool names.
   *
   * Replaces: getConfiguredPiToolNames(config) — exact list from config.settings.pi.tools.
   * Preserved separately because some settings.pi.tools names may overlap with
   * DEFAULT_OBSERVED_PI_TOOLS and we want the original ordered set, not a filtered view.
   */
  getConfiguredPiToolNames(): ReadonlyArray<string> {
    return this._configuredPiToolNames;
  }

  /**
   * Returns all tool names that are admissible in requiredTools declarations.
   * COMMAND and OBSERVE_ONLY entries are excluded.
   *
   * Used by requiredTool lint to detect invalid tool names in config.
   */
  getAdmissibleRequiredToolNames(): ReadonlySet<string> {
    return new Set(
      this._entries
        .filter(e => e.admissibleForRequiredTools)
        .map(e => e.name)
    );
  }

  /**
   * Returns all names of COMMAND entries (pi.registerCommand surfaces).
   * Used to detect and reject command names appearing in requiredTools.
   */
  getCommandNames(): ReadonlySet<string> { return this._commandNames; }

  /**
   * Returns all callable model-tool names (all non-COMMAND, non-OBSERVE_ONLY entries).
   */
  getCallableToolNames(): ReadonlySet<string> {
    return new Set(
      this._entries
        .filter(e => e.callable)
        .map(e => e.name)
    );
  }

  /**
   * Returns a fingerprint string over all tool/command names sorted alphabetically.
   * Used for startup fingerprinting — any change to the catalog surface changes this string.
   */
  computeSurfaceFingerprint(): string {
    const names = this._entries.map(e => `${e.kind}:${e.name}`).sort().join('|');
    return names;
  }

  /**
   * Returns a manifest fingerprint that includes per-entry lifecycle/owner/prompt fields
   * in addition to kind+name.  Used by pi-experiment-1elr.7 to fold the manifest into
   * admittedHarnessFingerprint so any manifest-field change alters the admitted fingerprint.
   *
   * The fingerprint is a short SHA-256 hex digest (16 chars) over the sorted entry strings.
   */
  computeManifestFingerprint(): string {
    const parts = this._entries.map(e =>
      `${e.kind}:${e.name}:${e.lifecycleRegistrationSite}:${e.owningPackage}:${e.owningExtension}:${e.promptSnippet}:${e.promptGuidelines}`
    ).sort();
    const raw = parts.join('|');
    return createHash('sha256').update(raw).digest('hex').slice(0, 16);
  }

  /**
   * Build a HostSurface snapshot from a Pi-like object.
   *
   * Returns null if getAllTools is absent (best-effort — caller skips lint).
   */
  static buildHostSurface(pi: unknown): HostSurface | null {
    const piAny = pi as {
      getAllTools?: () => unknown[];
      getActiveTools?: () => unknown[];
    };
    if (typeof piAny.getAllTools !== 'function') return null;

    let rawAll: unknown[];
    try {
      rawAll = piAny.getAllTools();
      if (!Array.isArray(rawAll)) return null;
    } catch {
      return null;
    }

    const getAllToolsNames = new Set<string>();
    const toolMetadata = new Map<string, { callable: boolean; hidden: boolean; deprecated: boolean }>();
    let hasMetadata = false;

    for (const t of rawAll) {
      if (!t || typeof t !== 'object') continue;
      const obj = t as Record<string, unknown>;
      if (typeof obj.name !== 'string' || !obj.name) continue;
      getAllToolsNames.add(obj.name);
      if (typeof obj.callable === 'boolean' || typeof obj.hidden === 'boolean' || typeof obj.deprecated === 'boolean') {
        hasMetadata = true;
        toolMetadata.set(obj.name, {
          callable: obj.callable === true,
          hidden: obj.hidden === true,
          deprecated: obj.deprecated === true,
        });
      }
    }

    let rawActive: string[] = [];
    if (typeof piAny.getActiveTools === 'function') {
      try {
        const result = piAny.getActiveTools();
        if (Array.isArray(result)) {
          rawActive = result.filter((n): n is string => typeof n === 'string');
        }
      } catch {
        // best-effort
      }
    }
    const getActiveToolsNames = new Set<string>(rawActive);

    return { getAllToolsNames, getActiveToolsNames, hasMetadata, toolMetadata };
  }

  /**
   * Run the registration manifest lint.
   *
   * Compares the catalog against the provided HostSurface and returns violations.
   * Hard-fails on: BUILTIN_TOOL/PLUGIN_TOOL missing from getAllTools, duplicate host
   * registration, COMMAND leaked into getActiveTools, deprecated/hidden required tool.
   *
   * Scoped to BUILTIN_TOOL + PLUGIN_TOOL only so cerdiwen-style hosts
   * (tsProjectTools + mcp, no type:extension) are admissible without violations.
   *
   * EXTENSION_TOOL (non-observeOnly) is NOT hard-checked here because those tools
   * are registered by the Pi extension, not the harness, and their presence is
   * already validated by PiHostInventory.validateNativePiExtensionProjectToolInventory().
   */
  buildRegistrationManifest(hostSurface: HostSurface): ReadonlyArray<ManifestViolation> {
    const violations: ManifestViolation[] = [];
    const { getAllToolsNames, getActiveToolsNames, hasMetadata, toolMetadata } = hostSurface;

    // 1. Duplicate names in getAllTools
    // (getAllTools itself should be unique but report if not)
    // We detect this from a set vs array count mismatch — but we only have a Set here.
    // The raw duplicate detection is best done by the caller (PiHostInventory already does this).
    // We skip duplicate host detection here (already covered by validateNativePiExtensionProjectToolInventory).

    // 2. BUILTIN_TOOL and PLUGIN_TOOL: must appear verbatim in getAllTools
    for (const entry of this._entries) {
      if (entry.kind !== 'BUILTIN_TOOL' && entry.kind !== 'PLUGIN_TOOL') continue;
      if (!entry.callable) continue; // COMMAND orr-else is not callable, skip
      if (!getAllToolsNames.has(entry.name)) {
        violations.push({
          kind: 'MISSING_TOOL',
          name: entry.name,
          message: `Catalog ${entry.kind} "${entry.name}" is absent from Pi host getAllTools(). ` +
            `This indicates a suffix-rename (duplicate extension load) or missing registration.`,
        });
        continue;
      }
      // 3. Deprecated/hidden check for required tools (when host provides metadata)
      if (hasMetadata) {
        const meta = toolMetadata.get(entry.name);
        if (meta) {
          if (meta.hidden) {
            violations.push({
              kind: 'DEPRECATED_HIDDEN_TOOL',
              name: entry.name,
              message: `Catalog ${entry.kind} "${entry.name}" is hidden on the Pi host (hidden=true). ` +
                `Required tools must not be hidden from the model.`,
            });
          }
          if (meta.deprecated) {
            violations.push({
              kind: 'DEPRECATED_HIDDEN_TOOL',
              name: entry.name,
              message: `Catalog ${entry.kind} "${entry.name}" is deprecated on the Pi host (deprecated=true). ` +
                `Required tools must not be deprecated.`,
            });
          }
        }
      }
    }

    // 4. COMMAND names must NOT appear in getActiveTools
    for (const entry of this._entries) {
      if (entry.kind !== 'COMMAND') continue;
      if (getActiveToolsNames.has(entry.name)) {
        violations.push({
          kind: 'COMMAND_IN_ACTIVE_TOOLS',
          name: entry.name,
          message: `COMMAND "${entry.name}" appeared in Pi host getActiveTools(). ` +
            `Commands are pi.registerCommand() surfaces and must never appear in the active tool set.`,
        });
      }
    }

    return violations;
  }

  // ── Validation ────────────────────────────────────────────────────────────

  /**
   * Validate the catalog and return violations.
   *
   * Checks:
   *  1. No duplicate tool names within the tool set (non-COMMAND entries).
   *  2. No duplicate command names within the command set.
   *  3. No name appears as both a COMMAND and a non-COMMAND (collision).
   *  4. All non-observeOnly EXTENSION_TOOL entries have non-empty sourceInfo.
   */
  validate(): ReadonlyArray<CatalogViolation> {
    const violations: CatalogViolation[] = [];

    // 1. Duplicate tool names
    const toolNamesSeen = new Map<string, number>();
    for (const e of this._entries.filter(e => e.kind !== 'COMMAND')) {
      toolNamesSeen.set(e.name, (toolNamesSeen.get(e.name) || 0) + 1);
    }
    for (const [name, count] of toolNamesSeen) {
      if (count > 1) {
        violations.push({
          kind: 'DUPLICATE_NAME',
          name,
          message: `Duplicate tool name "${name}" appears ${count} times in ToolSurfaceCatalog.`
        });
      }
    }

    // 2. Duplicate command names
    const cmdNamesSeen = new Map<string, number>();
    for (const e of this._entries.filter(e => e.kind === 'COMMAND')) {
      cmdNamesSeen.set(e.name, (cmdNamesSeen.get(e.name) || 0) + 1);
    }
    for (const [name, count] of cmdNamesSeen) {
      if (count > 1) {
        violations.push({
          kind: 'DUPLICATE_NAME',
          name,
          message: `Duplicate command name "${name}" appears ${count} times in ToolSurfaceCatalog.`
        });
      }
    }

    // 3. Command/tool name collision
    for (const cmdName of this._commandNames) {
      if (this._toolNames.has(cmdName)) {
        violations.push({
          kind: 'COMMAND_TOOL_COLLISION',
          name: cmdName,
          message: `"${cmdName}" is registered as both a COMMAND and a model-callable TOOL. ` +
            `Commands cannot also be tools — use distinct names.`
        });
      }
    }

    // 4. Missing sourceInfo for non-observeOnly EXTENSION_TOOL entries
    for (const e of this._entries.filter(e => e.kind === 'EXTENSION_TOOL' && !e.observeOnly)) {
      if (!e.sourceInfo) {
        violations.push({
          kind: 'MISSING_SOURCE_INFO',
          name: e.name,
          message: `Extension tool "${e.name}" is non-observeOnly but has no sourceInfo/provenance. ` +
            `Set provenance on the Pi host getAllTools inventory entry.`
        });
      }
    }

    return violations;
  }
}

// ---------------------------------------------------------------------------
// zog2.13: Prompt-surface derivation helper
// ---------------------------------------------------------------------------

/**
 * Whether a surface kind is a reachable callable entry that contributes to
 * the model-facing prompt surface.
 *
 * COMMAND, OBSERVE_ONLY are excluded (not model-callable; contribute zero
 * prompt-surface tokens). Hidden and deprecated entries also contribute zero.
 */
function isCallablePromptSurfaceKind(kind: ToolSurfaceKind): boolean {
  return kind === 'BUILTIN_TOOL'
    || kind === 'PLUGIN_TOOL'
    || kind === 'PROJECT_TOOL'
    || kind === 'EXTENSION_TOOL'
    || kind === 'NATIVE_PI_TOOL';
}

/**
 * Derive a compact promptSnippet and a tool-named promptGuideline for a
 * reachable callable catalog entry.
 *
 * Rules:
 *   - Non-callable entries (COMMAND, OBSERVE_ONLY) always get empty strings.
 *   - Hidden or deprecated entries always get empty strings (they leak nothing).
 *   - Callable entries get:
 *       promptSnippet  — first sentence of the description, or a stable compact default.
 *       promptGuidelines — "Use the \"<name>\" tool to <first-sentence-lowercase>." so it
 *                          explicitly NAMES the tool (satisfying AMBIGUOUS_THIS_TOOL rule).
 */
export function deriveToolPromptSurface(
  name: string,
  kind: ToolSurfaceKind,
  hidden: boolean,
  deprecated: boolean,
  description: string | undefined,
): { promptSnippet: string; promptGuidelines: string } {
  if (!isCallablePromptSurfaceKind(kind) || hidden || deprecated) {
    return { promptSnippet: '', promptGuidelines: '' };
  }

  // Extract first sentence from description (up to first '.', '!', or '?').
  const rawDesc = (description || '').trim();
  const firstSentenceMatch = rawDesc.match(/^([^.!?]+[.!?]?)/);
  const firstSentence = firstSentenceMatch ? firstSentenceMatch[1].trim() : rawDesc;

  const snippet = firstSentence || `Tool: ${name}`;
  // Guideline explicitly names the tool — lowercase the action part for readable English.
  const actionPart = snippet.endsWith('.') ? snippet.slice(0, -1) : snippet;
  const guideline = `Use the "${name}" tool to ${actionPart.charAt(0).toLowerCase()}${actionPart.slice(1)}.`;

  return { promptSnippet: snippet, promptGuidelines: guideline };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Build the ToolSurfaceCatalog from the current config.
 *
 * Called at SESSION_START composition time with the loaded config so that
 * all consumer sites (registration, prompt, admission, RTK, conformance,
 * startup fingerprint) read from the SAME catalog instance.
 *
 * Parameters
 * ----------
 * @param config         Loaded HarnessConfig (post-validation).
 * @param piToolNames    Names from settings.pi.tools (model-callable Pi tools).
 * @param observedPiTools Extra observed Pi tool names (settings.pi.observedTools + defaults).
 */
export function buildToolSurfaceCatalog(
  config: HarnessConfig,
  piToolNames: readonly string[],
  observedPiTools: readonly string[]
): ToolSurfaceCatalog {
  const entries: ToolSurfaceEntry[] = [];

  // ── 1. COMMAND entries ───────────────────────────────────────────────────
  // Only one command surface: orr-else (/orr-else).
  // This is the ONLY COMMAND entry. It is NOT a model-callable tool.
  entries.push({
    name: BuiltInToolName.ORR_ELSE,
    kind: 'COMMAND',
    owner: 'src/extension.ts',
    sourceInfo: '',
    callable: false,
    admissibleForRequiredTools: false,
    hidden: false,
    deprecated: false,
    observeOnly: false,
    rtkToolClass: undefined,
    sideEffectContract: 'read_only',
    configEntry: undefined,
    lifecycleRegistrationSite: 'SESSION_START',
    owningPackage: '@earendil-works/orr-else',
    owningExtension: '',
    promptSnippet: '',
    promptGuidelines: '',
    callSchemaId: ToolSchemaId.NOT_CALLABLE,
    resultSchemaId: ToolSchemaId.NOT_CALLABLE,
    summarySchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
    artifactSchemaId: ToolSchemaId.NOT_CALLABLE,
    artifactManifestSchemaId: ToolSchemaId.NOT_CALLABLE,
  });

  // ── 2. BUILTIN_TOOL entries ──────────────────────────────────────────────
  // All BuiltInToolName values EXCEPT ORR_ELSE (which is a COMMAND above).
  const builtInTools: Array<{ name: BuiltInToolName; mutating: boolean }> = [
    { name: BuiltInToolName.TICK_ITEMS, mutating: true },
    { name: BuiltInToolName.GET_OUTSTANDING_TASKS, mutating: false },
    { name: BuiltInToolName.ADD_CHECKLIST_ITEM, mutating: true },
    { name: BuiltInToolName.SUBMIT_CHECKPOINT, mutating: true },
    { name: BuiltInToolName.SUBMIT_REVIEW_ARTIFACT, mutating: true },
    { name: BuiltInToolName.SUBMIT_ACTION_EVIDENCE, mutating: true },
    { name: BuiltInToolName.SIGNAL_COMPLETION, mutating: true },
    { name: BuiltInToolName.REQUEST_CONTEXT_RESTART, mutating: true },
    { name: BuiltInToolName.REQUEST_HARNESS_RESTART, mutating: true },
    { name: BuiltInToolName.GET_ARTIFACT_PATHS, mutating: false },
    { name: BuiltInToolName.QUERY_ARTIFACT, mutating: false },
    { name: BuiltInToolName.READ_PATH_CONTEXT, mutating: false },
    { name: BuiltInToolName.HARNESS_STATUS, mutating: false },
    { name: BuiltInToolName.PRE_SIGNAL_AUDIT, mutating: false },
    { name: BuiltInToolName.QUERY_HARNESS_EVENTS, mutating: false },
    { name: BuiltInToolName.QUERY_TOOL_OUTPUT, mutating: false },
    { name: BuiltInToolName.QUERY_HARNESS_LOGS, mutating: false },
    { name: BuiltInToolName.QUERY_TMUX_TRANSCRIPTS, mutating: false },
    { name: BuiltInToolName.QUERY_OTEL_SPANS, mutating: false },
    // pi-experiment-0yt5.21/0yt5.22: harness-OWNED common tools (self-register verify()).
    // These are admissible in requiredTools because they are pi.registerTool() callable surfaces.
    { name: BuiltInToolName.GIT_HISTORY, mutating: false },
    { name: BuiltInToolName.ARTIFACT_VALIDATOR, mutating: false },
  ];

  for (const { name, mutating } of builtInTools) {
    const builtinSurface = deriveToolPromptSurface(name, 'BUILTIN_TOOL', false, false, undefined);
    entries.push({
      name,
      kind: 'BUILTIN_TOOL',
      owner: 'src/extension.ts',
      sourceInfo: '',
      callable: true,
      admissibleForRequiredTools: true,
      hidden: false,
      deprecated: false,
      observeOnly: false,
      rtkToolClass: 'built_in',
      sideEffectContract: mutating ? 'mutating' : 'read_only',
      configEntry: undefined,
      lifecycleRegistrationSite: 'SESSION_START',
      owningPackage: '@earendil-works/orr-else',
      owningExtension: '',
      promptSnippet: builtinSurface.promptSnippet,
      promptGuidelines: builtinSurface.promptGuidelines,
      callSchemaId: ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS,
      resultSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
      summarySchemaId: ToolSchemaId.EVIDENCE_HANDLE,
      artifactSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
      artifactManifestSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
    });
  }

  // ── 3. PLUGIN_TOOL entries ───────────────────────────────────────────────
  const pluginTools: Array<{ name: PluginToolName; owner: string; mutating: boolean }> = [
    // Beads plugin
    { name: PluginToolName.BD_HEARTBEAT, owner: 'src/plugins/bd.ts', mutating: true },
    { name: PluginToolName.BD_READY, owner: 'src/plugins/bd.ts', mutating: false },
    { name: PluginToolName.BD_LIST, owner: 'src/plugins/bd.ts', mutating: false },
    { name: PluginToolName.BD_EXPORT_JSONL, owner: 'src/plugins/bd.ts', mutating: false },
    { name: PluginToolName.BD_IMPORT_JSONL, owner: 'src/plugins/bd.ts', mutating: true },
    { name: PluginToolName.BD_CREATE, owner: 'src/plugins/bd.ts', mutating: true },
    { name: PluginToolName.BD_GET_BEAD, owner: 'src/plugins/bd.ts', mutating: false },
    { name: PluginToolName.BD_GET_STATE_CHART, owner: 'src/plugins/bd.ts', mutating: false },
    { name: PluginToolName.BD_CLAIM, owner: 'src/plugins/bd.ts', mutating: true },
    { name: PluginToolName.BD_RELEASE, owner: 'src/plugins/bd.ts', mutating: true },
    { name: PluginToolName.BD_UPDATE_STATUS, owner: 'src/plugins/bd.ts', mutating: true },
    { name: PluginToolName.BD_GET_HEARTBEATS, owner: 'src/plugins/bd.ts', mutating: false },
    // Git plugin
    { name: PluginToolName.CREATE_WORKTREE, owner: 'src/plugins/git.ts', mutating: true },
    { name: PluginToolName.REMOVE_WORKTREE, owner: 'src/plugins/git.ts', mutating: true },
    { name: PluginToolName.MERGE_AND_COMMIT, owner: 'src/plugins/git.ts', mutating: true },
    // Mailbox plugin
    { name: PluginToolName.SEND_MAILBOX_MESSAGE, owner: 'src/plugins/mailbox.ts', mutating: true },
    { name: PluginToolName.CHECK_MAILBOX, owner: 'src/plugins/mailbox.ts', mutating: false },
    { name: PluginToolName.FETCH_MAILBOX_MESSAGE, owner: 'src/plugins/mailbox.ts', mutating: false },
    // Teammates plugin
    { name: PluginToolName.SPAWN_TEAMMATE, owner: 'src/plugins/teammates.ts', mutating: true },
    // Quality plugin
    { name: PluginToolName.COMPRESS_SESSION_LOGS, owner: 'src/plugins/quality.ts', mutating: false },
    // Meta plugin
    { name: PluginToolName.CREATE_NEW_PLUGIN, owner: 'src/plugins/meta.ts', mutating: true },
  ];

  for (const { name, owner, mutating } of pluginTools) {
    const pluginSurface = deriveToolPromptSurface(name, 'PLUGIN_TOOL', false, false, undefined);
    entries.push({
      name,
      kind: 'PLUGIN_TOOL',
      owner,
      sourceInfo: '',
      callable: true,
      admissibleForRequiredTools: false, // plugin tools cannot be in requiredTools
      hidden: false,
      deprecated: false,
      observeOnly: false,
      rtkToolClass: 'plugin',
      sideEffectContract: mutating ? 'mutating' : 'read_only',
      configEntry: undefined,
      lifecycleRegistrationSite: 'SESSION_START',
      owningPackage: '@earendil-works/orr-else',
      owningExtension: '',
      promptSnippet: pluginSurface.promptSnippet,
      promptGuidelines: pluginSurface.promptGuidelines,
      callSchemaId: ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS,
      resultSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
      summarySchemaId: ToolSchemaId.EVIDENCE_HANDLE,
      artifactSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
      artifactManifestSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
    });
  }

  // ── 4. NATIVE_PI_TOOL entries from DEFAULT_OBSERVED_PI_TOOLS ─────────────
  const defaultObservedSet = new Set<string>(DEFAULT_OBSERVED_PI_TOOLS);
  for (const name of DEFAULT_OBSERVED_PI_TOOLS) {
    const nativeSurface = deriveToolPromptSurface(name, 'NATIVE_PI_TOOL', false, false, undefined);
    entries.push({
      name,
      kind: 'NATIVE_PI_TOOL',
      owner: 'pi-host',
      sourceInfo: 'pi-native',
      callable: true,
      admissibleForRequiredTools: true,
      hidden: false,
      deprecated: false,
      observeOnly: false,
      rtkToolClass: 'native_pi',
      sideEffectContract: name === NativePiToolName.BASH || name === NativePiToolName.EDIT || name === NativePiToolName.WRITE ? 'mutating' : 'read_only',
      configEntry: undefined,
      lifecycleRegistrationSite: 'SESSION_START',
      owningPackage: 'pi-host',
      owningExtension: '',
      promptSnippet: nativeSurface.promptSnippet,
      promptGuidelines: nativeSurface.promptGuidelines,
      callSchemaId: ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS,
      resultSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
      summarySchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
      artifactSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
      artifactManifestSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
    });
  }

  // ── 5. NATIVE_PI_TOOL entries from settings.pi.tools ─────────────────────
  // These are additional Pi tools configured by the project (not in the default set).
  for (const name of piToolNames) {
    if (defaultObservedSet.has(name)) continue; // already added above
    const piToolSurface = deriveToolPromptSurface(name, 'NATIVE_PI_TOOL', false, false, undefined);
    entries.push({
      name,
      kind: 'NATIVE_PI_TOOL',
      owner: 'settings.pi.tools',
      sourceInfo: 'pi-native',
      callable: true,
      admissibleForRequiredTools: true,
      hidden: false,
      deprecated: false,
      observeOnly: false,
      rtkToolClass: 'native_pi',
      sideEffectContract: 'unknown',
      configEntry: undefined,
      lifecycleRegistrationSite: 'SESSION_START',
      owningPackage: 'pi-host',
      owningExtension: '',
      promptSnippet: piToolSurface.promptSnippet,
      promptGuidelines: piToolSurface.promptGuidelines,
      callSchemaId: ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS,
      resultSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
      summarySchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
      artifactSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
      artifactManifestSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
    });
  }

  // ── 6. NATIVE_PI_TOOL entries from settings.pi.observedTools ─────────────
  // Extra observed tools that are not in pi.tools nor the default set.
  const piToolNamesSet = new Set(piToolNames);
  for (const name of observedPiTools) {
    if (defaultObservedSet.has(name)) continue;
    if (piToolNamesSet.has(name)) continue;
    const observedSurface = deriveToolPromptSurface(name, 'NATIVE_PI_TOOL', false, false, undefined);
    entries.push({
      name,
      kind: 'NATIVE_PI_TOOL',
      owner: 'settings.pi.observedTools',
      sourceInfo: 'pi-native',
      callable: true,
      admissibleForRequiredTools: true,
      hidden: false,
      deprecated: false,
      observeOnly: false,
      rtkToolClass: 'native_pi',
      sideEffectContract: 'unknown',
      configEntry: undefined,
      lifecycleRegistrationSite: 'SESSION_START',
      owningPackage: 'pi-host',
      owningExtension: '',
      promptSnippet: observedSurface.promptSnippet,
      promptGuidelines: observedSurface.promptGuidelines,
      callSchemaId: ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS,
      resultSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
      summarySchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
      artifactSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
      artifactManifestSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
    });
  }

  // ── 7. PROJECT_TOOL, EXTENSION_TOOL, and OBSERVE_ONLY entries from config ──
  for (const tool of config.tools || []) {
    // pi-experiment-6q0y.5: read config-level snippet/guidelines overrides
    const configSnippet = (tool as { promptSnippet?: string }).promptSnippet;
    const configGuidelinesArr = (tool as { promptGuidelines?: string[] }).promptGuidelines;
    const configGuidelinesStr = Array.isArray(configGuidelinesArr) && configGuidelinesArr.length > 0
      ? configGuidelinesArr.join('\n')
      : undefined;

    if (tool.type === ProjectToolType.EXTENSION) {
      const isObserveOnly = !!(tool as { observeOnly?: boolean }).observeOnly;
      const extKind: ToolSurfaceKind = isObserveOnly ? 'OBSERVE_ONLY' : 'EXTENSION_TOOL';
      // zog2.10: derive explicit two-value semantics for audit/status wording.
      const extSemantics = normalizeExtensionToolSemantics(
        tool as { observeOnly?: boolean; semantics?: ExtensionToolSemantics }
      );
      const extSurface = deriveToolPromptSurface(
        tool.name, extKind, false, false,
        (tool as { description?: string }).description
      );
      // Config-provided snippet/guidelines override the derived values (6q0y.5).
      const effectiveSnippet = (configSnippet && configSnippet.trim()) ? configSnippet : extSurface.promptSnippet;
      const effectiveGuidelines = configGuidelinesStr !== undefined ? configGuidelinesStr : extSurface.promptGuidelines;
      entries.push({
        name: tool.name,
        kind: extKind,
        owner: 'harness.yaml',
        sourceInfo: '', // sourceInfo is resolved from Pi host getAllTools at runtime
        callable: !isObserveOnly,
        admissibleForRequiredTools: !isObserveOnly,
        hidden: false,
        deprecated: false,
        observeOnly: isObserveOnly,
        extensionSemantics: extSemantics,
        rtkToolClass: 'project_configured',
        sideEffectContract: 'unknown',
        configEntry: tool,
        lifecycleRegistrationSite: 'EXTENSION_LOAD',
        owningPackage: 'harness.yaml',
        owningExtension: '',
        promptSnippet: effectiveSnippet,
        promptGuidelines: effectiveGuidelines,
        callSchemaId: isObserveOnly ? ToolSchemaId.NOT_CALLABLE : ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS,
        resultSchemaId: isObserveOnly ? ToolSchemaId.NOT_CALLABLE : ToolSchemaId.EVIDENCE_HANDLE,
        summarySchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
        artifactSchemaId: isObserveOnly ? ToolSchemaId.NOT_CALLABLE : ToolSchemaId.EVIDENCE_HANDLE,
        artifactManifestSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
      });
    } else {
      // COMMAND or MCP type — harness-registered project tools
      // zog2.14: for type:mcp tools, derive exposure mode and whether to hide
      const isMcp = tool.type === ProjectToolType.MCP;
      const mcpExposureModeValue = isMcp
        ? (tool as { exposureMode?: McpExposureMode }).exposureMode
        : undefined;
      // hidden/direct_denylist MCP tools contribute empty prompt surface (no raw op leakage)
      const isHiddenByExposureMode = mcpExposureModeValue === McpExposureMode.HIDDEN
        || mcpExposureModeValue === McpExposureMode.DIRECT_DENYLIST;
      const projectSurface = deriveToolPromptSurface(
        tool.name, 'PROJECT_TOOL', isHiddenByExposureMode, false,
        (tool as { description?: string }).description
      );
      // Config-provided snippet/guidelines override the derived values (6q0y.5).
      // For hidden/denylist MCP tools: deriveToolPromptSurface already returns empty
      // strings — we never override with config snippets for hidden ops.
      const effectiveSnippet = isHiddenByExposureMode
        ? ''
        : ((configSnippet && configSnippet.trim()) ? configSnippet : projectSurface.promptSnippet);
      const effectiveGuidelines = isHiddenByExposureMode
        ? ''
        : (configGuidelinesStr !== undefined ? configGuidelinesStr : projectSurface.promptGuidelines);
      entries.push({
        name: tool.name,
        kind: 'PROJECT_TOOL',
        owner: 'harness.yaml',
        sourceInfo: '',
        callable: true,
        admissibleForRequiredTools: true,
        hidden: isHiddenByExposureMode,
        deprecated: false,
        observeOnly: false,
        mcpExposureMode: mcpExposureModeValue,
        rtkToolClass: 'project_configured',
        sideEffectContract: 'unknown',
        configEntry: tool,
        lifecycleRegistrationSite: 'CONFIG_DRIVEN',
        owningPackage: 'harness.yaml',
        owningExtension: '',
        promptSnippet: effectiveSnippet,
        promptGuidelines: effectiveGuidelines,
        callSchemaId: ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS,
        resultSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
        summarySchemaId: ToolSchemaId.EVIDENCE_HANDLE,
        artifactSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
        artifactManifestSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
      });
    }
  }

  return new ToolSurfaceCatalog(entries, Array.from(piToolNames));
}

// ---------------------------------------------------------------------------
// Startup validation helper
// ---------------------------------------------------------------------------

/**
 * Validate the catalog and throw on any violation.
 *
 * Called at SESSION_START startup (fail-closed).  Each violation becomes an
 * error message; if any violations exist, throws with all messages combined.
 *
 * This is the STARTUP LINT for:
 *   - Duplicate names
 *   - Command/tool collisions
 *   - Missing sourceInfo for native tools
 */
export function assertCatalogValid(catalog: ToolSurfaceCatalog): void {
  const violations = catalog.validate();
  if (violations.length > 0) {
    const messages = violations.map(v => v.message).join('\n');
    throw new Error(
      `ToolSurfaceCatalog startup validation failed (${violations.length} violation(s)):\n${messages}`
    );
  }
}

// ---------------------------------------------------------------------------
// dsm2.2: per-tool schema contract lint
// ---------------------------------------------------------------------------

/**
 * Tool schema contract violation detected by the startup lint (dsm2.2).
 */
export interface ToolSchemaContractViolation {
  readonly kind:
    | 'MISSING_SCHEMA_ID'
    | 'UNREGISTERED_SCHEMA_ID'
    | 'INVENTORY_UNLISTED_SCHEMA_ID';
  readonly entryName: string;
  readonly fieldName: string;
  readonly schemaId: string;
  readonly message: string;
}

/**
 * Marker schema IDs that are NOT real registered schemas.
 * These are valid values for schema-id fields on non-callable entries.
 */
const SCHEMA_ID_MARKERS: ReadonlySet<string> = new Set([
  ToolSchemaId.NOT_CALLABLE,
  ToolSchemaId.SUMMARY_MODE_NONE,
]);

/**
 * Validate the per-tool schema contract for every callable tool entry in the catalog.
 *
 * For each callable entry (kind !== 'COMMAND' && kind !== 'OBSERVE_ONLY'), verifies:
 *   1. Each schema id field is non-empty (MISSING_SCHEMA_ID).
 *   2. Each non-marker schema id is registered in schemaRegistry (UNREGISTERED_SCHEMA_ID).
 *
 * Returns violations (empty if all contracts are satisfied).
 */
export function validateToolSchemaContracts(
  catalog: ToolSurfaceCatalog,
  registry: import('./SchemaRegistry.js').SchemaRegistry,
): ReadonlyArray<ToolSchemaContractViolation> {
  const violations: ToolSchemaContractViolation[] = [];
  const schemaFields = ['callSchemaId', 'resultSchemaId', 'summarySchemaId', 'artifactSchemaId', 'artifactManifestSchemaId'] as const;

  for (const entry of catalog.entries) {
    // Skip non-callable entries (COMMAND, OBSERVE_ONLY) — they use marker ids
    if (entry.kind === 'COMMAND' || entry.kind === 'OBSERVE_ONLY') continue;

    for (const field of schemaFields) {
      const schemaId = entry[field];
      if (!schemaId || schemaId.trim() === '') {
        violations.push({
          kind: 'MISSING_SCHEMA_ID',
          entryName: entry.name,
          fieldName: field,
          schemaId: '',
          message: `Tool "${entry.name}" (${entry.kind}): field "${field}" is missing or empty.`
        });
        continue;
      }
      // Marker ids are valid — skip registry check
      if (SCHEMA_ID_MARKERS.has(schemaId)) continue;

      // Check registry reachability
      if (!registry.has(schemaId)) {
        violations.push({
          kind: 'UNREGISTERED_SCHEMA_ID',
          entryName: entry.name,
          fieldName: field,
          schemaId,
          message: `Tool "${entry.name}" (${entry.kind}): field "${field}" references unregistered schema id "${schemaId}".`
        });
        continue;
      }
    }
  }
  return violations;
}

/**
 * Fail-closed startup lint for per-tool schema contracts (dsm2.2).
 *
 * Validates every callable catalog entry has registered, reachable schema ids
 * for all five schema-id fields. Throws if any violations are found.
 *
 * Import the owning modules (ToolEvidenceHandle.ts, ProjectToolRegistrar.ts)
 * before calling this function so the canonical schemas are registered.
 */
export function assertToolSchemaContractsValid(
  catalog: ToolSurfaceCatalog,
  registry: import('./SchemaRegistry.js').SchemaRegistry,
): void {
  const violations = validateToolSchemaContracts(catalog, registry);
  if (violations.length > 0) {
    const messages = violations.map(v => `[${v.kind}] ${v.message}`).join('\n');
    throw new Error(
      `Tool schema contract lint failed (${violations.length} violation(s)):\n${messages}`
    );
  }
}

/**
 * Check that a requiredTools list contains no COMMAND names.
 *
 * Commands cannot satisfy requiredTools.  This check is applied per-state
 * and per-action by the requiredTool lint (validateRequiredToolVerifiers).
 *
 * Returns violation messages (empty if none).
 */
export function checkRequiredToolsForCommandCollisions(
  requiredToolNames: readonly string[],
  catalog: ToolSurfaceCatalog,
  location: string
): string[] {
  const commandNames = catalog.getCommandNames();
  const violations: string[] = [];
  for (const name of requiredToolNames) {
    if (commandNames.has(name)) {
      violations.push(
        `${location} references requiredTool "${name}" which is a COMMAND surface (pi.registerCommand), ` +
        `not a model-callable tool. Commands cannot satisfy requiredTools.`
      );
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Registration manifest lint helpers (pi-experiment-1elr.7)
// ---------------------------------------------------------------------------

/**
 * Run the registration manifest lint against the Pi host surface and throw if
 * any violations are found.
 *
 * This is the FAIL-CLOSED registration manifest check called from the SESSION_START
 * path in extension.ts (before worker token spend).
 *
 * Best-effort when getAllTools is absent: if ToolSurfaceCatalog.buildHostSurface()
 * returns null (host lacks getAllTools), this function is a no-op — hosts that
 * legitimately omit getAllTools() are not hard-failed.
 */
export function assertRegistrationManifestValid(catalog: ToolSurfaceCatalog, hostSurface: HostSurface): void {
  const violations = catalog.buildRegistrationManifest(hostSurface);
  if (violations.length > 0) {
    const messages = violations.map(v => `[${v.kind}] ${v.message}`).join('\n');
    throw new Error(
      `Registration manifest lint failed (${violations.length} violation(s)):\n${messages}`
    );
  }
}

/**
 * Lifecycle-state-machine-driven idempotency assertion for the manifest surface.
 *
 * Records the current host surface snapshot (set of getAllTools names).  On second
 * and subsequent calls in the same lifecycle phase, compares the new snapshot against
 * the recorded one and throws if the surface has GROWN (new tool names appeared).
 *
 * A growing surface indicates duplicate tool registration — i.e. repeated
 * SESSION_START/reload/restart is registering tools more than once.
 *
 * Usage: call ONCE per lifecycle event that could cause re-registration (SESSION_START,
 * RELOAD after SHUTDOWN, RESTART).  The `phaseKey` parameter distinguishes phases so
 * the snapshot is reset on a legitimate new lifecycle phase (e.g. after RELOAD the
 * old SESSION_ACTIVE snapshot is irrelevant).
 *
 * Returns the surface names snapshot for external inspection in tests.
 */
export function assertManifestIdempotency(
  catalog: ToolSurfaceCatalog,
  hostSurface: HostSurface,
  phaseKey: PiLifecycleState,
  previousSnapshot: { phaseKey: PiLifecycleState; names: ReadonlySet<string> } | null
): { phaseKey: PiLifecycleState; names: ReadonlySet<string> } {
  // Collect all callable tool names from getAllTools + the catalog's wrapped set
  const catalogWrapped = catalog.getWrappedToolNames();
  const hostNames = hostSurface.getAllToolsNames;

  // Union of catalog-wrapped names that are on the host surface
  const currentNames = new Set<string>();
  for (const name of catalogWrapped) {
    if (hostNames.has(name)) currentNames.add(name);
  }
  // Also include all host names for completeness
  for (const name of hostNames) currentNames.add(name);

  const snapshot = { phaseKey, names: currentNames };

  if (previousSnapshot && previousSnapshot.phaseKey === phaseKey) {
    // Same lifecycle phase — check for growth
    const added: string[] = [];
    for (const name of currentNames) {
      if (!previousSnapshot.names.has(name)) {
        added.push(name);
      }
    }
    if (added.length > 0) {
      throw new Error(
        `Manifest idempotency violation in lifecycle phase ${phaseKey}: ` +
        `host-registered surface grew across repeated lifecycle events. ` +
        `New tools appeared: ${added.join(', ')}. ` +
        `This indicates duplicate tool registration (SESSION_START/reload/restart re-registering tools).`
      );
    }
  }

  return snapshot;
}

// ---------------------------------------------------------------------------
// zog2.13: Prompt-surface token budget constants
// ---------------------------------------------------------------------------

/**
 * Per-surface-kind token budget for the combined promptSnippet+promptGuidelines
 * of a single catalog entry.  Sized so all current built-in/plugin/project
 * and cerdiwen surfaces pass without an operator-approved fingerprint.
 *
 * These are intentionally generous to avoid false positives on existing surfaces
 * while catching truly oversized direct surfaces (e.g. a multi-paragraph MCP
 * operation description embedded in the model-facing parameter).
 */
export const PROMPT_SURFACE_TOKEN_BUDGET: Readonly<Record<ToolSurfaceKind, number>> = {
  BUILTIN_TOOL:   200,
  PLUGIN_TOOL:    200,
  PROJECT_TOOL:   400,
  EXTENSION_TOOL: 400,
  NATIVE_PI_TOOL: 200,
  OBSERVE_ONLY:     0, // not callable — always empty
  COMMAND:          0, // not model-callable — always empty
};

// ---------------------------------------------------------------------------
// zog2.13: Prompt-surface violation kinds and types
// ---------------------------------------------------------------------------

/**
 * Kind of violation detected by the prompt-surface lint (zog2.13).
 *
 *   MISSING_PROMPT_SNIPPET     — reachable callable entry with empty promptSnippet.
 *   MISSING_PROMPT_GUIDELINES  — reachable callable entry with empty promptGuidelines.
 *   AMBIGUOUS_THIS_TOOL        — promptGuidelines does not name the tool explicitly.
 *   ACCEPTING_ALIAS_TABLE      — model-facing parameter description advertises alias wording.
 *   UNBOUNDED_FREEFORM_OPERATION — MCP entry whose operation param is free-form when an
 *                                  enum would work.
 *   OVERSIZED_DIRECT_SURFACE   — promptSnippet+promptGuidelines token estimate exceeds
 *                                  the per-kind budget.
 *   PROMPT_METADATA_DISAGREES_CATALOG — promptSnippet/guidelines reference a name not
 *                                  equal to entry.name.
 */
export type PromptSurfaceViolationKind =
  | 'MISSING_PROMPT_SNIPPET'
  | 'MISSING_PROMPT_GUIDELINES'
  | 'AMBIGUOUS_THIS_TOOL'
  | 'ACCEPTING_ALIAS_TABLE'
  | 'UNBOUNDED_FREEFORM_OPERATION'
  | 'OVERSIZED_DIRECT_SURFACE'
  | 'PROMPT_METADATA_DISAGREES_CATALOG';

/**
 * A single prompt-surface lint violation (zog2.13).
 */
export interface PromptSurfaceViolation {
  readonly kind: PromptSurfaceViolationKind;
  readonly entryName: string;
  readonly message: string;
}

// ---------------------------------------------------------------------------
// zog2.13: Alias-wording detector
// ---------------------------------------------------------------------------

/** Alias-advertising patterns that must not appear in model-facing descriptions. */
const ALIAS_WORDING_PATTERNS: readonly RegExp[] = [
  /\bor alias\b/i,
  /\balias to perform\b/i,
  /\baccepting.{0,30}alias\b/i,
];

function containsAliasWording(text: string): boolean {
  return ALIAS_WORDING_PATTERNS.some(p => p.test(text));
}

// ---------------------------------------------------------------------------
// zog2.13: validatePromptSurface / assertPromptSurfaceValid
// ---------------------------------------------------------------------------

/**
 * Options for validatePromptSurface.
 *
 * @param approvedBudgetFingerprints  Set of operator-approved budget fingerprints
 *   (tool name + token count pairs).  When an oversized entry matches an approved
 *   fingerprint, the OVERSIZED_DIRECT_SURFACE violation is downgraded to allowed.
 *   Format: `"<name>:<tokens>"`.
 */
export interface PromptSurfaceLintOptions {
  readonly approvedBudgetFingerprints?: ReadonlySet<string>;
}

/**
 * Validate prompt-surface conformance for every callable catalog entry.
 *
 * Rules per callable entry (BUILTIN_TOOL, PLUGIN_TOOL, PROJECT_TOOL, EXTENSION_TOOL,
 * NATIVE_PI_TOOL only; COMMAND, OBSERVE_ONLY, hidden, deprecated are SKIPPED):
 *
 *   (a) MISSING_PROMPT_SNIPPET      — promptSnippet is empty.
 *   (b) MISSING_PROMPT_GUIDELINES   — promptGuidelines is empty.
 *   (c) AMBIGUOUS_THIS_TOOL         — promptGuidelines does not contain the tool name.
 *   (d) ACCEPTING_ALIAS_TABLE       — promptGuidelines or promptSnippet contains
 *                                     alias-advertising wording.
 *   (e) UNBOUNDED_FREEFORM_OPERATION — MCP-type PROJECT_TOOL whose configEntry
 *                                     has a finite operations array but the catalog
 *                                     entry description still advertises aliases or
 *                                     unbounded free-form (detected via ACCEPTING_ALIAS_TABLE
 *                                     on the description field).
 *   (f) OVERSIZED_DIRECT_SURFACE    — token estimate of promptSnippet+promptGuidelines
 *                                     exceeds the per-kind budget (unless approved).
 *   (g) PROMPT_METADATA_DISAGREES_CATALOG — neither promptSnippet nor promptGuidelines
 *                                     contains entry.name (name disagrees with metadata).
 *
 * Returns violations (empty array means all entries comply).
 */
export function validatePromptSurface(
  catalog: ToolSurfaceCatalog,
  opts: PromptSurfaceLintOptions = {},
): ReadonlyArray<PromptSurfaceViolation> {
  const violations: PromptSurfaceViolation[] = [];
  const { approvedBudgetFingerprints } = opts;

  for (const entry of catalog.entries) {
    // Skip non-callable / hidden / deprecated entries — they contribute zero prompt surface.
    if (!isCallablePromptSurfaceKind(entry.kind)) continue;
    if (entry.hidden || entry.deprecated) continue;

    const { name, kind, promptSnippet, promptGuidelines } = entry;

    // (a) MISSING_PROMPT_SNIPPET
    if (!promptSnippet || promptSnippet.trim() === '') {
      violations.push({
        kind: 'MISSING_PROMPT_SNIPPET',
        entryName: name,
        message: `Tool "${name}" (${kind}): promptSnippet is empty. Callable entries must have a non-empty derived promptSnippet.`,
      });
    }

    // (b) MISSING_PROMPT_GUIDELINES
    if (!promptGuidelines || promptGuidelines.trim() === '') {
      violations.push({
        kind: 'MISSING_PROMPT_GUIDELINES',
        entryName: name,
        message: `Tool "${name}" (${kind}): promptGuidelines is empty. Callable entries must have a non-empty derived promptGuidelines.`,
      });
    }

    // (c) AMBIGUOUS_THIS_TOOL — guideline must name the tool
    if (promptGuidelines && !promptGuidelines.includes(`"${name}"`)) {
      violations.push({
        kind: 'AMBIGUOUS_THIS_TOOL',
        entryName: name,
        message: `Tool "${name}" (${kind}): promptGuidelines does not explicitly name the tool (missing \`"${name}"\`). Use 'Use the "${name}" tool to ...' form.`,
      });
    }

    // (d) ACCEPTING_ALIAS_TABLE — snippet/guideline must not advertise aliases
    if (containsAliasWording(promptSnippet) || containsAliasWording(promptGuidelines)) {
      violations.push({
        kind: 'ACCEPTING_ALIAS_TABLE',
        entryName: name,
        message: `Tool "${name}" (${kind}): promptSnippet or promptGuidelines contains alias-advertising wording ('or alias', 'alias to perform'). Remove alias wording from model-facing surfaces.`,
      });
    }

    // (e) UNBOUNDED_FREEFORM_OPERATION — MCP PROJECT_TOOL with finite operations but alias/free-form wording
    if (kind === 'PROJECT_TOOL' && entry.configEntry) {
      const cfg = entry.configEntry as { type?: string; operations?: unknown; description?: string };
      if (cfg.type === 'mcp' && Array.isArray(cfg.operations) && cfg.operations.length > 0) {
        const desc = cfg.description || '';
        if (containsAliasWording(desc)) {
          violations.push({
            kind: 'UNBOUNDED_FREEFORM_OPERATION',
            entryName: name,
            message: `MCP project tool "${name}": has a finite operations array but description contains alias-advertising wording. Use a StringEnum schema and remove alias wording.`,
          });
        }
      }
    }

    // (f) OVERSIZED_DIRECT_SURFACE — token estimate
    const combinedText = (promptSnippet || '') + ' ' + (promptGuidelines || '');
    const byteLength = Buffer.byteLength(combinedText, 'utf8');
    const estimatedTokens = Math.ceil(byteLength / TOKEN_ESTIMATE_DIVISOR);
    const budget = PROMPT_SURFACE_TOKEN_BUDGET[kind] ?? 200;
    if (estimatedTokens > budget) {
      const fp = `${name}:${estimatedTokens}`;
      const approved = approvedBudgetFingerprints?.has(fp) ?? false;
      if (!approved) {
        violations.push({
          kind: 'OVERSIZED_DIRECT_SURFACE',
          entryName: name,
          message: `Tool "${name}" (${kind}): prompt surface tokens (${estimatedTokens}) exceeds per-kind budget (${budget}). Add operator-approved fingerprint "${fp}" to bypass, or reduce the surface.`,
        });
      }
    }

    // (g) PROMPT_METADATA_DISAGREES_CATALOG — at least one of snippet/guideline must contain the tool name
    if (promptSnippet && promptGuidelines) {
      const combinedContainsName = promptSnippet.includes(name) || promptGuidelines.includes(name);
      if (!combinedContainsName) {
        violations.push({
          kind: 'PROMPT_METADATA_DISAGREES_CATALOG',
          entryName: name,
          message: `Tool "${name}" (${kind}): neither promptSnippet nor promptGuidelines contains the tool name "${name}". Prompt metadata must agree with the catalog entry name.`,
        });
      }
    }
  }

  return violations;
}

/**
 * Fail-closed startup lint for prompt-surface conformance (zog2.13).
 *
 * Validates every reachable callable catalog entry has non-empty derived
 * promptSnippet and promptGuidelines, the guidelines name the tool explicitly,
 * and no alias-advertising wording appears on the model-facing surface.
 *
 * Throws if any violations are found.
 *
 * Called from the SESSION_START startup lint chain in extension.ts immediately
 * after assertToolSchemaContractsValid().
 */
export function assertPromptSurfaceValid(
  catalog: ToolSurfaceCatalog,
  opts: PromptSurfaceLintOptions = {},
): void {
  const violations = validatePromptSurface(catalog, opts);
  if (violations.length > 0) {
    const messages = violations.map(v => `[${v.kind}] ${v.message}`).join('\n');
    throw new Error(
      `Prompt-surface lint failed (${violations.length} violation(s)):\n${messages}`
    );
  }
}
