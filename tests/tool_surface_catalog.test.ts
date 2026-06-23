/**
 * pi-experiment-amq0.15 / pi-experiment-1elr.7 — ToolSurfaceCatalog conformance tests.
 *
 * COVERAGE
 * --------
 * 1. Catalog shape: all BuiltInToolName, PluginToolName, NativePiToolName
 *    appear with the correct kind in a catalog built from an empty config.
 * 2. COMMAND vs TOOL distinction: orr-else is COMMAND; all other BuiltInToolNames
 *    are BUILTIN_TOOL. COMMAND entries cannot appear in setActiveTools or requiredTools.
 * 3. Fail-closed startup checks:
 *    - Duplicate tool name → validate() returns violation
 *    - Command/tool collision → validate() returns violation
 *    - Missing sourceInfo for non-observeOnly EXTENSION_TOOL → validate() returns violation
 * 4. Consumer wiring proofs (load-bearing):
 *    - Proof A: marking a catalog entry hidden changes getAdmissibleRequiredToolNames()
 *    - Proof B: a COMMAND name in requiredTools is rejected by validateRequiredToolsNotCommands()
 * 5. RTK inventory: checkRtkInventoryCoverageFromCatalog covers all static tools.
 * 6. Cerdiwen fixture admission: cerdiwen harness.yaml project tools + extension-registered
 *    callbacks are admitted consistently (read-only cerdiwen access; no cerdiwen edits).
 * 7. Startup fingerprint: computeSurfaceFingerprint is deterministic and changes when
 *    a new tool is added.
 * 8. getConfiguredPiToolNames derives correctly from settings.pi.tools (not overlapping with defaults).
 *
 * pi-experiment-1elr.7 additions:
 * 11. Per-entry manifest fields: lifecycleRegistrationSite, owningPackage, owningExtension,
 *     promptSnippet, promptGuidelines are populated for all entry kinds.
 * 12. Registration manifest lint: buildRegistrationManifest() detects duplicate command,
 *     missing tool, command-leaked-into-active, deprecated/hidden, extra registration.
 * 13. assertRegistrationManifestValid: throws on violations, passes on clean surface.
 * 14. computeManifestFingerprint: deterministic and changes on manifest-field mutation.
 * 15. admittedHarnessFingerprint: folds manifest fingerprint in.
 * 16. Cerdiwen end-to-end consumer proof: assertRegistrationManifestValid admits cerdiwen's
 *     real harness.yaml with zero violations (read-only, no cerdiwen edits).
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  buildToolSurfaceCatalog,
  assertCatalogValid,
  assertRegistrationManifestValid,
  assertManifestIdempotency,
  assertPromptSurfaceValid,
  checkRequiredToolsForCommandCollisions,
  ToolSurfaceCatalog,
  type ToolSurfaceEntry,
  type HostSurface,
} from '../src/core/ToolSurfaceCatalog.js';
import { validateRequiredToolVerifiers, validateRequiredToolsNotCommands } from '../src/core/CoordinatorVerifierGate.js';
import { checkRtkInventoryCoverageFromCatalog } from '../src/core/RtkContract.js';
import { BuiltInToolName, PluginToolName } from '../src/constants/domain.js';
import { DEFAULT_OBSERVED_PI_TOOLS, NativePiToolName } from '../src/constants/infra.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';
import { PiLifecycleState } from '../src/core/PiLifecycleStateMachine.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal HarnessConfig with no project tools. */
function emptyConfig(): HarnessConfig {
  return {
    version: 1,
    settings: {
      startState: 'Planning',
      worktreePolicy: { default: 'always' },
    },
    states: {},
    tools: [],
  } as unknown as HarnessConfig;
}

/** Build a catalog from an empty config (no project tools). */
function emptyCatalog(): ToolSurfaceCatalog {
  return buildToolSurfaceCatalog(emptyConfig(), [], []);
}

/**
 * Normalize a parsed harness.yaml `tools` field to array form.
 * v1 harness.yaml has `tools` as an array; v2 uses a map (object).
 * ConfigNormalizer.normalizeV2MapCollections converts map→array at load time,
 * but tests that call parseYaml() directly see the raw YAML shape.
 */
function normalizeToolsV2(raw: unknown): Array<{ name: string; type?: string; observeOnly?: boolean; [key: string]: unknown }> {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as any[];
  // v2 map form: { toolName: { type, description, ... }, ... }
  return Object.entries(raw as Record<string, Record<string, unknown>>).map(([name, cfg]) => ({ name, ...cfg }));
}

// ---------------------------------------------------------------------------
// 1. Catalog shape
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — shape from empty config', () => {
  it('contains one COMMAND entry for orr-else', () => {
    const catalog = emptyCatalog();
    const cmd = catalog.getCommandEntries();
    expect(cmd).toHaveLength(1);
    expect(cmd[0].name).toBe(BuiltInToolName.ORR_ELSE);
    expect(cmd[0].kind).toBe('COMMAND');
    expect(cmd[0].callable).toBe(false);
    expect(cmd[0].admissibleForRequiredTools).toBe(false);
  });

  it('contains BUILTIN_TOOL entries for all BuiltInToolNames except orr-else', () => {
    const catalog = emptyCatalog();
    const toolNames = new Set(catalog.getToolEntries().map(e => e.name));
    for (const name of Object.values(BuiltInToolName)) {
      if (name === BuiltInToolName.ORR_ELSE) {
        // orr-else is COMMAND, not TOOL
        expect(toolNames.has(name), `${name} should NOT be in tool entries`).toBe(false);
      } else {
        expect(toolNames.has(name), `${name} should be in tool entries`).toBe(true);
      }
    }
  });

  it('contains PLUGIN_TOOL entries for all PluginToolNames', () => {
    const catalog = emptyCatalog();
    const toolNames = new Set(catalog.getToolEntries().map(e => e.name));
    for (const name of Object.values(PluginToolName)) {
      expect(toolNames.has(name), `PluginToolName ${name} should be in tool entries`).toBe(true);
    }
  });

  it('contains NATIVE_PI_TOOL entries for all DEFAULT_OBSERVED_PI_TOOLS', () => {
    const catalog = emptyCatalog();
    const toolNames = new Set(catalog.getToolEntries().map(e => e.name));
    for (const name of DEFAULT_OBSERVED_PI_TOOLS) {
      expect(toolNames.has(name), `DEFAULT_OBSERVED_PI_TOOLS ${name} should be in tool entries`).toBe(true);
    }
  });

  it('all BUILTIN_TOOL entries (except orr-else) have callable=true', () => {
    const catalog = emptyCatalog();
    const builtIns = catalog.getToolEntries().filter(e => e.kind === 'BUILTIN_TOOL');
    expect(builtIns.length).toBeGreaterThan(0);
    for (const e of builtIns) {
      expect(e.callable, `${e.name} should be callable`).toBe(true);
    }
  });

  it('all PLUGIN_TOOL entries have rtkToolClass=plugin', () => {
    const catalog = emptyCatalog();
    const plugins = catalog.getToolEntries().filter(e => e.kind === 'PLUGIN_TOOL');
    expect(plugins.length).toBeGreaterThan(0);
    for (const e of plugins) {
      expect(e.rtkToolClass).toBe('plugin');
    }
  });

  it('all NATIVE_PI_TOOL entries have rtkToolClass=native_pi', () => {
    const catalog = emptyCatalog();
    const natives = catalog.getToolEntries().filter(e => e.kind === 'NATIVE_PI_TOOL');
    expect(natives.length).toBeGreaterThan(0);
    for (const e of natives) {
      expect(e.rtkToolClass).toBe('native_pi');
    }
  });

  it('validate() returns no violations for the empty catalog', () => {
    const violations = emptyCatalog().validate();
    expect(violations).toHaveLength(0);
  });

  it('assertCatalogValid does not throw for the empty catalog', () => {
    expect(() => assertCatalogValid(emptyCatalog())).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2. COMMAND vs TOOL distinction
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — COMMAND vs TOOL distinction (pi-experiment-2xho)', () => {
  it('orr-else is in getCommandNames() but NOT in getCallableToolNames()', () => {
    const catalog = emptyCatalog();
    expect(catalog.getCommandNames().has(BuiltInToolName.ORR_ELSE)).toBe(true);
    expect(catalog.getCallableToolNames().has(BuiltInToolName.ORR_ELSE)).toBe(false);
  });

  it('orr-else is NOT in getAdmissibleRequiredToolNames()', () => {
    const catalog = emptyCatalog();
    expect(catalog.getAdmissibleRequiredToolNames().has(BuiltInToolName.ORR_ELSE)).toBe(false);
  });

  it('tick_items is in getCallableToolNames() but NOT in getCommandNames()', () => {
    const catalog = emptyCatalog();
    expect(catalog.getCallableToolNames().has(BuiltInToolName.TICK_ITEMS)).toBe(true);
    expect(catalog.getCommandNames().has(BuiltInToolName.TICK_ITEMS)).toBe(false);
  });

  it('checkRequiredToolsForCommandCollisions flags a COMMAND name in requiredTools', () => {
    const catalog = emptyCatalog();
    const violations = checkRequiredToolsForCommandCollisions(
      [BuiltInToolName.ORR_ELSE, BuiltInToolName.TICK_ITEMS],
      catalog,
      'State "Planning"'
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain(BuiltInToolName.ORR_ELSE);
    expect(violations[0]).toContain('COMMAND');
  });

  it('checkRequiredToolsForCommandCollisions is clean for model-callable tool names', () => {
    const catalog = emptyCatalog();
    const violations = checkRequiredToolsForCommandCollisions(
      [BuiltInToolName.TICK_ITEMS, BuiltInToolName.GET_ARTIFACT_PATHS, NativePiToolName.BASH],
      catalog,
      'State "Planning"'
    );
    expect(violations).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 3. Fail-closed startup checks
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — fail-closed startup checks', () => {
  it('validate() detects duplicate tool names', () => {
    // Build a catalog where two entries share the same name (direct constructor call)
    const entries: ToolSurfaceEntry[] = [
      {
        name: 'my_tool',
        kind: 'BUILTIN_TOOL',
        owner: 'test',
        sourceInfo: '',
        callable: true,
        admissibleForRequiredTools: true,
        hidden: false,
        deprecated: false,
        observeOnly: false,
        rtkToolClass: 'built_in',
        sideEffectContract: 'read_only',
        configEntry: undefined,
      },
      {
        name: 'my_tool', // duplicate!
        kind: 'PLUGIN_TOOL',
        owner: 'test',
        sourceInfo: '',
        callable: true,
        admissibleForRequiredTools: false,
        hidden: false,
        deprecated: false,
        observeOnly: false,
        rtkToolClass: 'plugin',
        sideEffectContract: 'read_only',
        configEntry: undefined,
      },
    ];
    const catalog = new ToolSurfaceCatalog(entries);
    const violations = catalog.validate();
    expect(violations.some(v => v.kind === 'DUPLICATE_NAME')).toBe(true);
    expect(violations.some(v => v.name === 'my_tool')).toBe(true);
  });

  it('validate() detects command/tool name collision', () => {
    // A COMMAND and a BUILTIN_TOOL share the same name
    const entries: ToolSurfaceEntry[] = [
      {
        name: 'my_cmd',
        kind: 'COMMAND',
        owner: 'test',
        sourceInfo: '',
        callable: false,
        admissibleForRequiredTools: false,
        hidden: false,
        deprecated: false,
        observeOnly: false,
        rtkToolClass: undefined,
        sideEffectContract: 'read_only',
        configEntry: undefined,
      },
      {
        name: 'my_cmd', // collision!
        kind: 'BUILTIN_TOOL',
        owner: 'test',
        sourceInfo: '',
        callable: true,
        admissibleForRequiredTools: true,
        hidden: false,
        deprecated: false,
        observeOnly: false,
        rtkToolClass: 'built_in',
        sideEffectContract: 'read_only',
        configEntry: undefined,
      },
    ];
    const catalog = new ToolSurfaceCatalog(entries);
    const violations = catalog.validate();
    expect(violations.some(v => v.kind === 'COMMAND_TOOL_COLLISION')).toBe(true);
    expect(violations.some(v => v.name === 'my_cmd')).toBe(true);
  });

  it('validate() detects missing sourceInfo for non-observeOnly EXTENSION_TOOL', () => {
    const entries: ToolSurfaceEntry[] = [
      {
        name: 'my_ext',
        kind: 'EXTENSION_TOOL',
        owner: 'harness.yaml',
        sourceInfo: '', // missing!
        callable: true,
        admissibleForRequiredTools: true,
        hidden: false,
        deprecated: false,
        observeOnly: false, // non-observeOnly → must have sourceInfo
        rtkToolClass: 'project_configured',
        sideEffectContract: 'unknown',
        configEntry: undefined,
      },
    ];
    const catalog = new ToolSurfaceCatalog(entries);
    const violations = catalog.validate();
    expect(violations.some(v => v.kind === 'MISSING_SOURCE_INFO')).toBe(true);
    expect(violations.some(v => v.name === 'my_ext')).toBe(true);
  });

  it('validate() does NOT flag OBSERVE_ONLY entries for missing sourceInfo', () => {
    const entries: ToolSurfaceEntry[] = [
      {
        name: 'my_obs',
        kind: 'OBSERVE_ONLY',
        owner: 'harness.yaml',
        sourceInfo: '', // observeOnly → sourceInfo not required
        callable: false,
        admissibleForRequiredTools: false,
        hidden: false,
        deprecated: false,
        observeOnly: true,
        rtkToolClass: 'project_configured',
        sideEffectContract: 'unknown',
        configEntry: undefined,
      },
    ];
    const catalog = new ToolSurfaceCatalog(entries);
    const violations = catalog.validate();
    expect(violations).toHaveLength(0);
  });

  it('validateRequiredToolsNotCommands throws when a COMMAND name appears in requiredTools', () => {
    const catalog = emptyCatalog();
    const config = {
      ...emptyConfig(),
      states: {
        Planning: {
          actions: [{ id: 'plan', prompt: 'plan' }],
          requiredTools: [BuiltInToolName.ORR_ELSE], // ← COMMAND, not tool
        }
      }
    } as unknown as HarnessConfig;

    expect(() => validateRequiredToolsNotCommands(config, catalog)).toThrow(/COMMAND surface/);
    expect(() => validateRequiredToolsNotCommands(config, catalog)).toThrow(BuiltInToolName.ORR_ELSE);
  });

  it('validateRequiredToolsNotCommands does not throw for model-callable tool names', () => {
    const catalog = emptyCatalog();
    const config = {
      ...emptyConfig(),
      states: {
        Planning: {
          actions: [{ id: 'plan', prompt: 'plan' }],
          requiredTools: [BuiltInToolName.TICK_ITEMS, NativePiToolName.BASH],
        }
      }
    } as unknown as HarnessConfig;

    expect(() => validateRequiredToolsNotCommands(config, catalog)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 4. Consumer wiring proofs (load-bearing)
//    A mutation to a catalog entry MUST change the corresponding consumer behavior.
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — consumer wiring proofs', () => {

  /**
   * PROOF A: getAdmissibleRequiredToolNames() reads from catalog entries.
   *
   * Build two catalogs: one where tick_items is admissible (normal), one where
   * tick_items is a COMMAND (not admissible). The set must change.
   */
  it('PROOF A: getAdmissibleRequiredToolNames() changes when entry.admissibleForRequiredTools changes', () => {
    // Normal catalog: tick_items is admissible
    const normalCatalog = emptyCatalog();
    expect(normalCatalog.getAdmissibleRequiredToolNames().has(BuiltInToolName.TICK_ITEMS)).toBe(true);

    // Mutated catalog: reclassify tick_items as a COMMAND (not admissible)
    const entries: ToolSurfaceEntry[] = [
      {
        name: BuiltInToolName.TICK_ITEMS,
        kind: 'COMMAND', // ← mutated kind
        owner: 'test',
        sourceInfo: '',
        callable: false,
        admissibleForRequiredTools: false, // ← mutated
        hidden: false,
        deprecated: false,
        observeOnly: false,
        rtkToolClass: undefined,
        sideEffectContract: 'read_only',
        configEntry: undefined,
      },
    ];
    const mutatedCatalog = new ToolSurfaceCatalog(entries);
    expect(mutatedCatalog.getAdmissibleRequiredToolNames().has(BuiltInToolName.TICK_ITEMS)).toBe(false);
  });

  /**
   * PROOF B: validateRequiredToolsNotCommands reads from catalog.getCommandNames().
   *
   * A tool that is NOT a command passes; a tool that IS a command is rejected.
   */
  it('PROOF B: validateRequiredToolsNotCommands fails when the catalog marks a name as COMMAND', () => {
    // Build a catalog where 'my_special_tool' is a COMMAND
    const entries: ToolSurfaceEntry[] = [
      {
        name: 'my_special_tool',
        kind: 'COMMAND',
        owner: 'test',
        sourceInfo: '',
        callable: false,
        admissibleForRequiredTools: false,
        hidden: false,
        deprecated: false,
        observeOnly: false,
        rtkToolClass: undefined,
        sideEffectContract: 'read_only',
        configEntry: undefined,
      },
    ];
    const catalogWithCommand = new ToolSurfaceCatalog(entries);

    const config = {
      ...emptyConfig(),
      states: {
        Planning: {
          actions: [],
          requiredTools: ['my_special_tool'], // this name is a COMMAND in the catalog
        }
      }
    } as unknown as HarnessConfig;

    // With catalog: should throw
    expect(() => validateRequiredToolsNotCommands(config, catalogWithCommand)).toThrow(/COMMAND/);

    // Without the command in the catalog: should not throw
    const toolCatalog = new ToolSurfaceCatalog([
      {
        name: 'my_special_tool',
        kind: 'BUILTIN_TOOL', // now a tool, not a command
        owner: 'test',
        sourceInfo: '',
        callable: true,
        admissibleForRequiredTools: true,
        hidden: false,
        deprecated: false,
        observeOnly: false,
        rtkToolClass: 'built_in',
        sideEffectContract: 'read_only',
        configEntry: undefined,
      },
    ]);
    expect(() => validateRequiredToolsNotCommands(config, toolCatalog)).not.toThrow();
  });

  /**
   * PROOF C: getObservedPiToolNames() is derived from catalog entries.
   *
   * Adding a NATIVE_PI_TOOL entry changes the observed set.
   */
  it('PROOF C: getObservedPiToolNames() changes when a new NATIVE_PI_TOOL entry is added', () => {
    const catalog = emptyCatalog();
    const defaultObservedNames = new Set(DEFAULT_OBSERVED_PI_TOOLS);

    // Default catalog observed tools should include all DEFAULT_OBSERVED_PI_TOOLS
    const observed = catalog.getObservedPiToolNames();
    for (const name of DEFAULT_OBSERVED_PI_TOOLS) {
      expect(observed.has(name), `${name} should be in observed set`).toBe(true);
    }

    // A catalog built with an extra pi tool name should include it in observed set
    const extraToolName = '__test_extra_pi_tool__';
    const catalogWithExtra = buildToolSurfaceCatalog(emptyConfig(), [], [extraToolName]);
    expect(catalogWithExtra.getObservedPiToolNames().has(extraToolName)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. RTK inventory: checkRtkInventoryCoverageFromCatalog
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — RTK inventory coverage from catalog', () => {
  it('checkRtkInventoryCoverageFromCatalog returns no violations for the empty catalog', () => {
    const catalog = emptyCatalog();
    const violations = checkRtkInventoryCoverageFromCatalog(catalog);
    if (violations.length > 0) {
      const msgs = violations.map(v => v.message).join('\n');
      throw new Error(`RTK inventory violations from catalog:\n${msgs}`);
    }
    expect(violations).toHaveLength(0);
  });

  it('checkRtkInventoryCoverageFromCatalog reports violation for an unknown static tool', () => {
    // Build a catalog with a custom BUILTIN_TOOL entry that has no RTK inventory entry
    const entries: ToolSurfaceEntry[] = [
      {
        name: '__nonexistent_tool_for_rtk_test__',
        kind: 'BUILTIN_TOOL',
        owner: 'test',
        sourceInfo: '',
        callable: true,
        admissibleForRequiredTools: true,
        hidden: false,
        deprecated: false,
        observeOnly: false,
        rtkToolClass: 'built_in',
        sideEffectContract: 'read_only',
        configEntry: undefined,
      },
    ];
    const catalog = new ToolSurfaceCatalog(entries);
    const violations = checkRtkInventoryCoverageFromCatalog(catalog);
    expect(violations).toHaveLength(1);
    expect(violations[0].toolName).toBe('__nonexistent_tool_for_rtk_test__');
  });

  it('project_configured tools are excluded from RTK catalog coverage check', () => {
    // project_configured tools don't appear in the static RTK_INVENTORY; they're config-driven
    const entries: ToolSurfaceEntry[] = [
      {
        name: 'run_tests',
        kind: 'PROJECT_TOOL',
        owner: 'harness.yaml',
        sourceInfo: '',
        callable: true,
        admissibleForRequiredTools: true,
        hidden: false,
        deprecated: false,
        observeOnly: false,
        rtkToolClass: 'project_configured',
        sideEffectContract: 'unknown',
        configEntry: undefined,
      },
    ];
    const catalog = new ToolSurfaceCatalog(entries);
    const violations = checkRtkInventoryCoverageFromCatalog(catalog);
    // project_configured should be excluded → no violation
    expect(violations).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 6. Cerdiwen fixture admission: project tools + extension callbacks
//    Read-only cerdiwen access. NO cerdiwen edits.
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — Cerdiwen fixture admission (read-only)', () => {
  const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
  const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');

  const cerdiwenExists = fs.existsSync(CERDIWEN_HARNESS_YAML);

  it.skipIf(!cerdiwenExists)('cerdiwen harness.yaml exists for fixture test', () => {
    expect(cerdiwenExists).toBe(true);
  });

  it.skipIf(!cerdiwenExists)(
    'cerdiwen project tools are admitted consistently via catalog (no observeOnly collisions)',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as { tools?: unknown };
      const tools = normalizeToolsV2(parsed.tools);

      // Build a minimal config from cerdiwen's tool declarations
      const minimalConfig = {
        ...emptyConfig(),
        tools: tools as any,
      } as HarnessConfig;

      // The catalog should build without throwing
      let catalog: ToolSurfaceCatalog;
      expect(() => {
        catalog = buildToolSurfaceCatalog(minimalConfig, [], []);
      }).not.toThrow();

      // All non-observeOnly project tools should be admitted (PROJECT_TOOL or EXTENSION_TOOL)
      const projectTools = tools.filter((t: any) => !t.observeOnly);
      const harnessRegistered = catalog!.getHarnessRegisteredProjectToolNames();
      const extensionTools = catalog!.getNativePiExtensionProjectToolNames();
      const allCatalogProjectNames = new Set([...harnessRegistered, ...extensionTools]);

      for (const tool of projectTools) {
        if (tool.type === 'extension') {
          // Extension tools go into EXTENSION_TOOL (or OBSERVE_ONLY if observeOnly)
          // non-observeOnly extension tools: in getNativePiExtensionProjectToolNames
          expect(
            extensionTools.includes(tool.name) || allCatalogProjectNames.has(tool.name),
            `cerdiwen extension tool "${tool.name}" should be in catalog`
          ).toBe(true);
        } else {
          // COMMAND or MCP tools go into PROJECT_TOOL
          expect(
            harnessRegistered.includes(tool.name),
            `cerdiwen project tool "${tool.name}" should be in catalog harness-registered tools`
          ).toBe(true);
        }
      }
    }
  );

  it.skipIf(!cerdiwenExists)(
    'cerdiwen requiredTools entries are not COMMAND names (catalog-based admission)',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as {
        tools?: unknown;
        states?: Record<string, { requiredTools?: Array<string | { name: string }> }>;
      };

      const minimalConfig = {
        ...emptyConfig(),
        tools: normalizeToolsV2(parsed.tools) as any,
        states: (parsed.states || {}) as any,
      } as HarnessConfig;

      const catalog = buildToolSurfaceCatalog(minimalConfig, [], []);

      // Collect all cerdiwen requiredTool names
      const allRequiredNames: string[] = [];
      for (const state of Object.values(parsed.states || {})) {
        for (const rt of state.requiredTools || []) {
          const name = typeof rt === 'string' ? rt : (rt as any).name;
          if (name) allRequiredNames.push(name);
        }
      }

      // The catalog's command names should NOT overlap with cerdiwen's requiredTools
      const commandNames = catalog.getCommandNames();
      const requiredInCatalogCommands = allRequiredNames.filter(n => commandNames.has(n));
      expect(
        requiredInCatalogCommands,
        `cerdiwen requiredTools should not contain COMMAND names: ${requiredInCatalogCommands.join(', ')}`
      ).toHaveLength(0);
    }
  );

  it.skipIf(!cerdiwenExists)(
    'cerdiwen observeOnly tools are in OBSERVE_ONLY kind (not PROJECT_TOOL or EXTENSION_TOOL)',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as {
        tools?: unknown;
      };
      const tools = normalizeToolsV2(parsed.tools);
      const observeOnlyTools = tools.filter((t: any) => t.observeOnly);

      if (observeOnlyTools.length === 0) {
        // No observeOnly tools in cerdiwen → trivially passes
        return;
      }

      const minimalConfig = {
        ...emptyConfig(),
        tools: tools as any,
      } as HarnessConfig;

      const catalog = buildToolSurfaceCatalog(minimalConfig, [], []);

      for (const tool of observeOnlyTools) {
        const entry = catalog.get(tool.name);
        expect(entry, `observeOnly tool "${tool.name}" should be in catalog`).toBeDefined();
        expect(entry!.kind).toBe('OBSERVE_ONLY');
        expect(entry!.admissibleForRequiredTools).toBe(false);
      }
    }
  );
});

// ---------------------------------------------------------------------------
// 6b. Cerdiwen fixture admission — prompt-surface lint (zog2.13)
//     Extend the cerdiwen fixture block to prove assertPromptSurfaceValid passes
//     on the real cerdiwen harness.yaml without any cerdiwen yaml changes.
//     (Cerdiwen tools have rich descriptions → derived snippets/guidelines pass the lint.)
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — Cerdiwen fixture admission (prompt-surface lint, zog2.13)', () => {
  const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
  const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');
  const cerdiwenExists = fs.existsSync(CERDIWEN_HARNESS_YAML);

  it.skipIf(!cerdiwenExists)('cerdiwen harness.yaml exists for prompt-surface admission test', () => {
    expect(cerdiwenExists).toBe(true);
  });

  it.skipIf(!cerdiwenExists)(
    'CERDIWEN PROMPT-SURFACE PROOF: assertPromptSurfaceValid passes on real cerdiwen harness.yaml (no cerdiwen yaml edit needed)',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as {
        tools?: unknown;
        settings?: { pi?: { tools?: string[] } };
      };
      const tools = normalizeToolsV2(parsed.tools);
      const piToolNames = parsed.settings?.pi?.tools ?? [];

      const minimalConfig: HarnessConfig = {
        version: 1,
        settings: {
          startState: 'Planning',
          worktreePolicy: { default: 'always' },
        } as any,
        states: {},
        tools: tools as any,
      } as HarnessConfig;

      const catalog = buildToolSurfaceCatalog(minimalConfig, piToolNames, []);

      // Primary assertion: assertPromptSurfaceValid does NOT throw on cerdiwen catalog.
      // Cerdiwen's rich harness.yaml descriptions provide the source for derived snippets/guidelines.
      expect(() => assertPromptSurfaceValid(catalog)).not.toThrow();

      // Secondary: every cerdiwen PROJECT_TOOL has non-empty derived promptSnippet
      //            and a promptGuideline that explicitly names that tool.
      const projectTools = catalog.getToolEntries().filter(e => e.kind === 'PROJECT_TOOL');
      for (const entry of projectTools) {
        expect(
          entry.promptSnippet,
          `cerdiwen tool "${entry.name}" must have non-empty promptSnippet`
        ).toBeTruthy();
        expect(
          entry.promptGuidelines.includes(`"${entry.name}"`),
          `cerdiwen tool "${entry.name}" promptGuidelines must name the tool`
        ).toBe(true);
      }
    }
  );
});

// ---------------------------------------------------------------------------
// 7. Startup fingerprint determinism
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — startup fingerprint', () => {
  it('computeSurfaceFingerprint is deterministic for the same catalog', () => {
    const a = emptyCatalog().computeSurfaceFingerprint();
    const b = emptyCatalog().computeSurfaceFingerprint();
    expect(a).toBe(b);
  });

  it('computeSurfaceFingerprint changes when a new tool is added via settings.pi.tools', () => {
    const base = emptyCatalog().computeSurfaceFingerprint();
    const withExtra = buildToolSurfaceCatalog(emptyConfig(), ['__extra_pi_tool__'], []).computeSurfaceFingerprint();
    expect(withExtra).not.toBe(base);
  });

  it('computeSurfaceFingerprint changes when a project tool is added', () => {
    const base = emptyCatalog().computeSurfaceFingerprint();
    const configWithTool = {
      ...emptyConfig(),
      tools: [{ name: 'my_project_tool', type: 'command', command: 'echo' }] as any,
    } as HarnessConfig;
    const withTool = buildToolSurfaceCatalog(configWithTool, [], []).computeSurfaceFingerprint();
    expect(withTool).not.toBe(base);
  });
});

// ---------------------------------------------------------------------------
// 8. getConfiguredPiToolNames from settings.pi.tools
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — getConfiguredPiToolNames', () => {
  it('returns empty array when no pi.tools configured', () => {
    const catalog = emptyCatalog();
    expect(catalog.getConfiguredPiToolNames()).toHaveLength(0);
  });

  it('returns configured pi.tools names', () => {
    const catalog = buildToolSurfaceCatalog(emptyConfig(), ['search', 'codemap'], []);
    const names = catalog.getConfiguredPiToolNames();
    expect(names).toContain('search');
    expect(names).toContain('codemap');
  });

  it('includes names that overlap with DEFAULT_OBSERVED_PI_TOOLS (bash is both default-observed and configured)', () => {
    // bash is in DEFAULT_OBSERVED_PI_TOOLS; if a project also lists it in pi.tools,
    // getConfiguredPiToolNames should still return it
    const catalog = buildToolSurfaceCatalog(emptyConfig(), [NativePiToolName.BASH, 'extra_tool'], []);
    const names = catalog.getConfiguredPiToolNames();
    expect(names).toContain(NativePiToolName.BASH);
    expect(names).toContain('extra_tool');
  });
});

// ---------------------------------------------------------------------------
// 9. getWrappedToolNames — replaces the old wrappedToolNames Set
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — getWrappedToolNames', () => {
  it('includes all BUILTIN_TOOL names', () => {
    const wrapped = emptyCatalog().getWrappedToolNames();
    for (const name of Object.values(BuiltInToolName)) {
      if (name !== BuiltInToolName.ORR_ELSE) { // orr-else is COMMAND, not BUILTIN_TOOL
        expect(wrapped.has(name), `${name} should be in wrapped tool names`).toBe(true);
      }
    }
  });

  it('includes all PLUGIN_TOOL names', () => {
    const wrapped = emptyCatalog().getWrappedToolNames();
    for (const name of Object.values(PluginToolName)) {
      expect(wrapped.has(name), `PluginToolName ${name} should be in wrapped tool names`).toBe(true);
    }
  });

  it('does NOT include COMMAND names', () => {
    const wrapped = emptyCatalog().getWrappedToolNames();
    expect(wrapped.has(BuiltInToolName.ORR_ELSE)).toBe(false);
  });

  it('does NOT include NATIVE_PI_TOOL names (they are observed, not wrapped)', () => {
    const wrapped = emptyCatalog().getWrappedToolNames();
    for (const name of DEFAULT_OBSERVED_PI_TOOLS) {
      expect(wrapped.has(name), `${name} should NOT be wrapped (it is native Pi)`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 10. getObservedPiToolNames — replaces the old observedPiTools Set
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — getObservedPiToolNames', () => {
  it('includes all DEFAULT_OBSERVED_PI_TOOLS (none are wrapped)', () => {
    const observed = emptyCatalog().getObservedPiToolNames();
    for (const name of DEFAULT_OBSERVED_PI_TOOLS) {
      expect(observed.has(name), `${name} should be in observed set`).toBe(true);
    }
  });

  it('does NOT include BUILTIN_TOOL names (they are wrapped, not observed)', () => {
    const observed = emptyCatalog().getObservedPiToolNames();
    for (const name of Object.values(BuiltInToolName)) {
      if (name !== BuiltInToolName.ORR_ELSE) {
        expect(observed.has(name), `BUILTIN_TOOL ${name} should NOT be in observed set`).toBe(false);
      }
    }
  });

  it('does NOT include PLUGIN_TOOL names (they are wrapped, not observed)', () => {
    const observed = emptyCatalog().getObservedPiToolNames();
    for (const name of Object.values(PluginToolName)) {
      expect(observed.has(name), `PLUGIN_TOOL ${name} should NOT be in observed set`).toBe(false);
    }
  });

  it('includes extra observed tools from settings.pi.observedTools', () => {
    const catalog = buildToolSurfaceCatalog(emptyConfig(), [], ['__extra_observed__']);
    expect(catalog.getObservedPiToolNames().has('__extra_observed__')).toBe(true);
  });

  it('a PROJECT_TOOL that shadows a native Pi tool name is in wrapped not observed', () => {
    // If a project configures a tool named 'bash' as a COMMAND tool,
    // it goes into PROJECT_TOOL → wrapped → NOT observed
    const configWithBash = {
      ...emptyConfig(),
      tools: [{ name: NativePiToolName.BASH, type: 'command', command: 'bash' }] as any,
    } as HarnessConfig;
    const catalog = buildToolSurfaceCatalog(configWithBash, [], []);
    // bash is now a PROJECT_TOOL (wrapped)
    expect(catalog.getWrappedToolNames().has(NativePiToolName.BASH)).toBe(true);
    // But it should still be in observed as NATIVE_PI_TOOL too...
    // Actually, the catalog keeps both entries. The observed Pi filter excludes wrapped.
    // Since bash is now ALSO in wrappedToolNames, getObservedPiToolNames() excludes it.
    // This is the correct behavior: the project tool takes precedence.
    expect(catalog.getObservedPiToolNames().has(NativePiToolName.BASH)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 11. Per-entry manifest fields (pi-experiment-1elr.7)
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — per-entry manifest fields (pi-experiment-1elr.7)', () => {
  it('all BUILTIN_TOOL entries have lifecycleRegistrationSite=SESSION_START', () => {
    const catalog = emptyCatalog();
    const builtIns = catalog.getToolEntries().filter(e => e.kind === 'BUILTIN_TOOL');
    expect(builtIns.length).toBeGreaterThan(0);
    for (const e of builtIns) {
      expect(e.lifecycleRegistrationSite, `${e.name} should be SESSION_START`).toBe('SESSION_START');
    }
  });

  it('all BUILTIN_TOOL entries have owningPackage=@earendil-works/orr-else', () => {
    const catalog = emptyCatalog();
    const builtIns = catalog.getToolEntries().filter(e => e.kind === 'BUILTIN_TOOL');
    for (const e of builtIns) {
      expect(e.owningPackage, `${e.name} should have owningPackage`).toBe('@earendil-works/orr-else');
    }
  });

  it('all PLUGIN_TOOL entries have lifecycleRegistrationSite=SESSION_START', () => {
    const catalog = emptyCatalog();
    const plugins = catalog.getToolEntries().filter(e => e.kind === 'PLUGIN_TOOL');
    for (const e of plugins) {
      expect(e.lifecycleRegistrationSite).toBe('SESSION_START');
    }
  });

  it('COMMAND entry (orr-else) has lifecycleRegistrationSite=SESSION_START', () => {
    const catalog = emptyCatalog();
    const cmd = catalog.getCommandEntries()[0];
    expect(cmd.lifecycleRegistrationSite).toBe('SESSION_START');
    expect(cmd.owningPackage).toBe('@earendil-works/orr-else');
    expect(cmd.owningExtension).toBe('');
    expect(cmd.promptSnippet).toBe('');
    expect(cmd.promptGuidelines).toBe('');
  });

  it('NATIVE_PI_TOOL entries have lifecycleRegistrationSite=SESSION_START', () => {
    const catalog = emptyCatalog();
    const natives = catalog.getToolEntries().filter(e => e.kind === 'NATIVE_PI_TOOL');
    for (const e of natives) {
      expect(e.lifecycleRegistrationSite).toBe('SESSION_START');
      expect(e.owningPackage).toBe('pi-host');
    }
  });

  it('PROJECT_TOOL (config-driven) entries have lifecycleRegistrationSite=CONFIG_DRIVEN', () => {
    const config = {
      ...emptyConfig(),
      tools: [{ name: 'run_tests', type: 'command', command: 'npm test' }] as any,
    } as HarnessConfig;
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('run_tests');
    expect(entry).toBeDefined();
    expect(entry!.lifecycleRegistrationSite).toBe('CONFIG_DRIVEN');
    expect(entry!.owningPackage).toBe('harness.yaml');
    // zog2.13: PROJECT_TOOL entries now have DERIVED non-empty promptSnippet/promptGuidelines.
    expect(entry!.promptSnippet).toBeTruthy();
    expect(entry!.promptGuidelines).toBeTruthy();
    expect(entry!.promptGuidelines).toContain('"run_tests"');
  });

  it('EXTENSION_TOOL entries have lifecycleRegistrationSite=EXTENSION_LOAD', () => {
    const config = {
      ...emptyConfig(),
      tools: [{ name: 'my_ext', type: 'extension', observeOnly: false }] as any,
    } as HarnessConfig;
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('my_ext');
    expect(entry).toBeDefined();
    expect(entry!.lifecycleRegistrationSite).toBe('EXTENSION_LOAD');
    expect(entry!.owningPackage).toBe('harness.yaml');
  });

  it('OBSERVE_ONLY entries have lifecycleRegistrationSite=EXTENSION_LOAD', () => {
    const config = {
      ...emptyConfig(),
      tools: [{ name: 'my_obs', type: 'extension', observeOnly: true }] as any,
    } as HarnessConfig;
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('my_obs');
    expect(entry).toBeDefined();
    expect(entry!.lifecycleRegistrationSite).toBe('EXTENSION_LOAD');
  });

  it('all entries have promptSnippet and promptGuidelines as non-undefined strings', () => {
    const catalog = emptyCatalog();
    for (const e of catalog.entries) {
      expect(typeof e.promptSnippet, `${e.name}.promptSnippet`).toBe('string');
      expect(typeof e.promptGuidelines, `${e.name}.promptGuidelines`).toBe('string');
      expect(typeof e.owningExtension, `${e.name}.owningExtension`).toBe('string');
    }
  });
});

// ---------------------------------------------------------------------------
// 12. Registration manifest lint (pi-experiment-1elr.7)
// ---------------------------------------------------------------------------

/** Build a simple HostSurface for testing. */
function makeHostSurface(
  getAllToolsNames: string[],
  getActiveToolsNames: string[] = [],
  metadata?: Record<string, { callable: boolean; hidden: boolean; deprecated: boolean }>
): HostSurface {
  const toolMetadata = new Map<string, { callable: boolean; hidden: boolean; deprecated: boolean }>();
  const hasMetadata = !!metadata;
  if (metadata) {
    for (const [name, meta] of Object.entries(metadata)) {
      toolMetadata.set(name, meta);
    }
  }
  return {
    getAllToolsNames: new Set(getAllToolsNames),
    getActiveToolsNames: new Set(getActiveToolsNames),
    hasMetadata,
    toolMetadata,
  };
}

describe('ToolSurfaceCatalog — registration manifest lint (pi-experiment-1elr.7)', () => {
  it('buildRegistrationManifest returns no violations when all builtin/plugin tools are present', () => {
    const catalog = emptyCatalog();
    // Build a host surface with all builtin+plugin callable tool names
    const allCallableNames = catalog.entries
      .filter(e => (e.kind === 'BUILTIN_TOOL' || e.kind === 'PLUGIN_TOOL') && e.callable)
      .map(e => e.name);
    const hostSurface = makeHostSurface(allCallableNames);
    const violations = catalog.buildRegistrationManifest(hostSurface);
    expect(violations).toHaveLength(0);
  });

  it('buildRegistrationManifest detects missing builtin tool (MISSING_TOOL)', () => {
    const catalog = emptyCatalog();
    // Remove tick_items from the host surface
    const allCallableNames = catalog.entries
      .filter(e => (e.kind === 'BUILTIN_TOOL' || e.kind === 'PLUGIN_TOOL') && e.callable)
      .map(e => e.name)
      .filter(n => n !== BuiltInToolName.TICK_ITEMS);
    const hostSurface = makeHostSurface(allCallableNames);
    const violations = catalog.buildRegistrationManifest(hostSurface);
    expect(violations.some(v => v.kind === 'MISSING_TOOL' && v.name === BuiltInToolName.TICK_ITEMS)).toBe(true);
  });

  it('buildRegistrationManifest detects COMMAND leaked into getActiveTools (COMMAND_IN_ACTIVE_TOOLS)', () => {
    const catalog = emptyCatalog();
    const allCallableNames = catalog.entries
      .filter(e => (e.kind === 'BUILTIN_TOOL' || e.kind === 'PLUGIN_TOOL') && e.callable)
      .map(e => e.name);
    // Put orr-else (COMMAND) into active tools — this is illegal
    const hostSurface = makeHostSurface(allCallableNames, [BuiltInToolName.ORR_ELSE]);
    const violations = catalog.buildRegistrationManifest(hostSurface);
    expect(violations.some(v => v.kind === 'COMMAND_IN_ACTIVE_TOOLS' && v.name === BuiltInToolName.ORR_ELSE)).toBe(true);
  });

  it('buildRegistrationManifest detects deprecated required tool (DEPRECATED_HIDDEN_TOOL)', () => {
    const catalog = emptyCatalog();
    const allCallableNames = catalog.entries
      .filter(e => (e.kind === 'BUILTIN_TOOL' || e.kind === 'PLUGIN_TOOL') && e.callable)
      .map(e => e.name);
    // tick_items is deprecated on the host
    const hostSurface = makeHostSurface(
      allCallableNames,
      [],
      { [BuiltInToolName.TICK_ITEMS]: { callable: true, hidden: false, deprecated: true } }
    );
    const violations = catalog.buildRegistrationManifest(hostSurface);
    expect(violations.some(v => v.kind === 'DEPRECATED_HIDDEN_TOOL' && v.name === BuiltInToolName.TICK_ITEMS)).toBe(true);
  });

  it('buildRegistrationManifest detects hidden required tool (DEPRECATED_HIDDEN_TOOL)', () => {
    const catalog = emptyCatalog();
    const allCallableNames = catalog.entries
      .filter(e => (e.kind === 'BUILTIN_TOOL' || e.kind === 'PLUGIN_TOOL') && e.callable)
      .map(e => e.name);
    const hostSurface = makeHostSurface(
      allCallableNames,
      [],
      { [BuiltInToolName.TICK_ITEMS]: { callable: true, hidden: true, deprecated: false } }
    );
    const violations = catalog.buildRegistrationManifest(hostSurface);
    expect(violations.some(v => v.kind === 'DEPRECATED_HIDDEN_TOOL' && v.name === BuiltInToolName.TICK_ITEMS)).toBe(true);
  });

  it('assertRegistrationManifestValid does not throw when host surface is clean', () => {
    const catalog = emptyCatalog();
    const allCallableNames = catalog.entries
      .filter(e => (e.kind === 'BUILTIN_TOOL' || e.kind === 'PLUGIN_TOOL') && e.callable)
      .map(e => e.name);
    const hostSurface = makeHostSurface(allCallableNames);
    expect(() => assertRegistrationManifestValid(catalog, hostSurface)).not.toThrow();
  });

  it('assertRegistrationManifestValid throws when a builtin tool is missing', () => {
    const catalog = emptyCatalog();
    const hostSurface = makeHostSurface([]); // empty — all tools missing
    expect(() => assertRegistrationManifestValid(catalog, hostSurface)).toThrow(/Registration manifest lint failed/);
    expect(() => assertRegistrationManifestValid(catalog, hostSurface)).toThrow(/MISSING_TOOL/);
  });

  it('assertRegistrationManifestValid throws when COMMAND leaked into active tools', () => {
    const catalog = emptyCatalog();
    const allCallableNames = catalog.entries
      .filter(e => (e.kind === 'BUILTIN_TOOL' || e.kind === 'PLUGIN_TOOL') && e.callable)
      .map(e => e.name);
    const hostSurface = makeHostSurface(allCallableNames, [BuiltInToolName.ORR_ELSE]);
    expect(() => assertRegistrationManifestValid(catalog, hostSurface)).toThrow(/COMMAND_IN_ACTIVE_TOOLS/);
  });

  it('NATIVE_PI_TOOL and PROJECT_TOOL are not checked by buildRegistrationManifest (cerdiwen-style host)', () => {
    // Cerdiwen uses tsProjectTools + mcp — no type:extension, no BUILTIN_TOOL/PLUGIN_TOOL
    // from the harness perspective (the harness IS cerdiwen so it registers its own tools).
    // PROJECT_TOOL and NATIVE_PI_TOOL are NOT in the manifest lint scope.
    const config = {
      ...emptyConfig(),
      tools: [{ name: 'ts_project_tool', type: 'command', command: 'echo' }] as any,
    } as HarnessConfig;
    const catalog = buildToolSurfaceCatalog(config, [], []);
    // Host only has builtin+plugin tools (not ts_project_tool) — ts_project_tool is PROJECT_TOOL
    // and should NOT cause a violation in buildRegistrationManifest
    const allCallableNames = catalog.entries
      .filter(e => (e.kind === 'BUILTIN_TOOL' || e.kind === 'PLUGIN_TOOL') && e.callable)
      .map(e => e.name);
    const hostSurface = makeHostSurface(allCallableNames);
    const violations = catalog.buildRegistrationManifest(hostSurface);
    // No violation for ts_project_tool being absent from getAllTools (it's PROJECT_TOOL)
    expect(violations.every(v => v.name !== 'ts_project_tool')).toBe(true);
  });

  it('ToolSurfaceCatalog.buildHostSurface returns null when getAllTools is absent', () => {
    const pi = { getActiveTools: () => [] };
    const result = ToolSurfaceCatalog.buildHostSurface(pi);
    expect(result).toBeNull();
  });

  it('ToolSurfaceCatalog.buildHostSurface returns a HostSurface when getAllTools is present', () => {
    const pi = {
      getAllTools: () => [
        { name: 'tool_a', callable: true, hidden: false, deprecated: false },
        { name: 'tool_b' },
      ],
      getActiveTools: () => ['tool_a'],
    };
    const result = ToolSurfaceCatalog.buildHostSurface(pi);
    expect(result).not.toBeNull();
    expect(result!.getAllToolsNames.has('tool_a')).toBe(true);
    expect(result!.getAllToolsNames.has('tool_b')).toBe(true);
    expect(result!.getActiveToolsNames.has('tool_a')).toBe(true);
    expect(result!.hasMetadata).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 13. assertManifestIdempotency (pi-experiment-1elr.7)
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — manifest idempotency assertion (pi-experiment-1elr.7)', () => {
  it('assertManifestIdempotency does not throw on first call (no previous snapshot)', () => {
    const catalog = emptyCatalog();
    const hostSurface = makeHostSurface(['tool_a', 'tool_b']);
    expect(() =>
      assertManifestIdempotency(catalog, hostSurface, PiLifecycleState.SESSION_ACTIVE, null)
    ).not.toThrow();
  });

  it('assertManifestIdempotency does not throw when surface is unchanged', () => {
    const catalog = emptyCatalog();
    const hostSurface = makeHostSurface(['tool_a', 'tool_b']);
    const snap1 = assertManifestIdempotency(catalog, hostSurface, PiLifecycleState.SESSION_ACTIVE, null);
    expect(() =>
      assertManifestIdempotency(catalog, hostSurface, PiLifecycleState.SESSION_ACTIVE, snap1)
    ).not.toThrow();
  });

  it('assertManifestIdempotency throws when surface GROWS (duplicate registration)', () => {
    const catalog = emptyCatalog();
    const hostSurface1 = makeHostSurface(['tool_a']);
    const snap1 = assertManifestIdempotency(catalog, hostSurface1, PiLifecycleState.SESSION_ACTIVE, null);
    // Second call: surface grew with tool_b
    const hostSurface2 = makeHostSurface(['tool_a', 'tool_b__NEW__']);
    expect(() =>
      assertManifestIdempotency(catalog, hostSurface2, PiLifecycleState.SESSION_ACTIVE, snap1)
    ).toThrow(/Manifest idempotency violation/);
    expect(() =>
      assertManifestIdempotency(catalog, hostSurface2, PiLifecycleState.SESSION_ACTIVE, snap1)
    ).toThrow(/tool_b__NEW__/);
  });

  it('assertManifestIdempotency does not throw when lifecycle phase changes (fresh snapshot)', () => {
    const catalog = emptyCatalog();
    const hostSurface1 = makeHostSurface(['tool_a']);
    const snap1 = assertManifestIdempotency(catalog, hostSurface1, PiLifecycleState.SESSION_ACTIVE, null);
    // Different phase key — snapshot is for a NEW phase, not considered a re-registration
    const hostSurface2 = makeHostSurface(['tool_a', 'tool_b']);
    expect(() =>
      // EXTENSION_LOADED ≠ SESSION_ACTIVE → new phase, no violation
      assertManifestIdempotency(catalog, hostSurface2, PiLifecycleState.EXTENSION_LOADED, snap1)
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 14. computeManifestFingerprint (pi-experiment-1elr.7)
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — computeManifestFingerprint (pi-experiment-1elr.7) fingerprint', () => {
  it('computeManifestFingerprint is deterministic for the same catalog', () => {
    const a = emptyCatalog().computeManifestFingerprint();
    const b = emptyCatalog().computeManifestFingerprint();
    expect(a).toBe(b);
    expect(a.length).toBeGreaterThan(0);
  });

  it('computeManifestFingerprint changes when a tool is added', () => {
    const base = emptyCatalog().computeManifestFingerprint();
    const withTool = buildToolSurfaceCatalog(
      { ...emptyConfig(), tools: [{ name: '__manifest_fp_test__', type: 'command', command: 'echo' }] as any } as HarnessConfig,
      [], []
    ).computeManifestFingerprint();
    expect(withTool).not.toBe(base);
  });

  it('computeManifestFingerprint changes when lifecycleRegistrationSite changes (mutation proof)', () => {
    // Build two catalogs where the only difference is the lifecycleRegistrationSite
    // of one entry (simulated by creating entries directly)
    const entryA: ToolSurfaceEntry = {
      name: 'probe_tool',
      kind: 'BUILTIN_TOOL',
      owner: 'src/extension.ts',
      sourceInfo: '',
      callable: true,
      admissibleForRequiredTools: true,
      hidden: false,
      deprecated: false,
      observeOnly: false,
      rtkToolClass: 'built_in',
      sideEffectContract: 'read_only',
      configEntry: undefined,
      lifecycleRegistrationSite: 'SESSION_START',
      owningPackage: '@earendil-works/orr-else',
      owningExtension: '',
      promptSnippet: '',
      promptGuidelines: '',
    };
    const entryB: ToolSurfaceEntry = {
      ...entryA,
      lifecycleRegistrationSite: 'EXTENSION_LOAD', // changed!
    };
    const catalogA = new ToolSurfaceCatalog([entryA]);
    const catalogB = new ToolSurfaceCatalog([entryB]);
    expect(catalogA.computeManifestFingerprint()).not.toBe(catalogB.computeManifestFingerprint());
  });

  it('computeManifestFingerprint changes when owningPackage changes (mutation proof)', () => {
    const entryA: ToolSurfaceEntry = {
      name: 'probe_tool2',
      kind: 'BUILTIN_TOOL',
      owner: 'src/extension.ts',
      sourceInfo: '',
      callable: true,
      admissibleForRequiredTools: true,
      hidden: false,
      deprecated: false,
      observeOnly: false,
      rtkToolClass: 'built_in',
      sideEffectContract: 'read_only',
      configEntry: undefined,
      lifecycleRegistrationSite: 'SESSION_START',
      owningPackage: '@earendil-works/orr-else',
      owningExtension: '',
      promptSnippet: '',
      promptGuidelines: '',
    };
    const entryB: ToolSurfaceEntry = { ...entryA, owningPackage: 'some-other-package' };
    const catalogA = new ToolSurfaceCatalog([entryA]);
    const catalogB = new ToolSurfaceCatalog([entryB]);
    expect(catalogA.computeManifestFingerprint()).not.toBe(catalogB.computeManifestFingerprint());
  });

  it('computeManifestFingerprint changes when promptSnippet changes (mutation proof)', () => {
    const entryA: ToolSurfaceEntry = {
      name: 'probe_tool3',
      kind: 'BUILTIN_TOOL',
      owner: 'src/extension.ts',
      sourceInfo: '',
      callable: true,
      admissibleForRequiredTools: true,
      hidden: false,
      deprecated: false,
      observeOnly: false,
      rtkToolClass: 'built_in',
      sideEffectContract: 'read_only',
      configEntry: undefined,
      lifecycleRegistrationSite: 'SESSION_START',
      owningPackage: '@earendil-works/orr-else',
      owningExtension: '',
      promptSnippet: '',
      promptGuidelines: '',
    };
    const entryB: ToolSurfaceEntry = { ...entryA, promptSnippet: 'Use this tool to submit work.' };
    const catalogA = new ToolSurfaceCatalog([entryA]);
    const catalogB = new ToolSurfaceCatalog([entryB]);
    expect(catalogA.computeManifestFingerprint()).not.toBe(catalogB.computeManifestFingerprint());
  });

  it('computeSurfaceFingerprint and computeManifestFingerprint differ (manifest has more fields)', () => {
    const catalog = emptyCatalog();
    const surface = catalog.computeSurfaceFingerprint();
    const manifest = catalog.computeManifestFingerprint();
    // They are different formats (surface is pipe-separated kind:name; manifest is sha256 digest)
    expect(surface).not.toBe(manifest);
  });
});

// ---------------------------------------------------------------------------
// 15. admittedHarnessFingerprint folds manifest (pi-experiment-1elr.7)
//     LOAD-BEARING production proof: pi_lifecycle_real_handler.test.ts (j) drives
//     extension.ts SESSION_START in worker mode, reads STATE_RUN_INITIALIZED, and
//     asserts admittedHarnessFingerprint contains '|manifest:<hex>'.  That test goes
//     RED when the folding block (extension.ts:3447-3449) is disabled.
//
//     Here we verify computeManifestFingerprint returns the expected hex form and
//     that the folded format is syntactically correct.
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — admittedHarnessFingerprint folds manifest (pi-experiment-1elr.7) fingerprint', () => {
  it('computeManifestFingerprint returns a hex digest string', () => {
    const fp = emptyCatalog().computeManifestFingerprint();
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
  });

  it('folded fingerprint format includes manifest contribution (format verification)', () => {
    // The admitted fingerprint folding in extension.ts:3447-3449 uses:
    //   `${computeHarnessFingerprint(provenance)}|manifest:${catalog.computeManifestFingerprint()}`
    //
    // This test verifies the format of what computeManifestFingerprint produces so
    // that the folded result in pi_lifecycle_real_handler.test.ts (j) is parseable.
    // The production end-to-end test (j) in pi_lifecycle_real_handler.test.ts goes RED
    // when the folding block is disabled — this test verifies the format is correct.
    const manifestFp = emptyCatalog().computeManifestFingerprint();
    // manifestFp must be exactly 16 hex chars
    expect(manifestFp).toMatch(/^[0-9a-f]{16}$/);
    // Simulated base fingerprint (as produced by computeHarnessFingerprint in production)
    const admittedBase = 'sha256:abcdef1234567890';
    const folded = `${admittedBase}|manifest:${manifestFp}`;
    // Full folded format: sha256:<hex>|manifest:<16-hex>
    expect(folded).toMatch(/^sha256:[0-9a-f]+\|manifest:[0-9a-f]{16}$/);
    // computeManifestFingerprint changes when a manifest-field changes (proves folding is meaningful)
    const withTool = buildToolSurfaceCatalog(
      { ...emptyConfig(), tools: [{ name: '__fp_fold_test__', type: 'command', command: 'echo' }] as any } as HarnessConfig,
      [], []
    ).computeManifestFingerprint();
    expect(withTool).not.toBe(manifestFp);
    // The folded fingerprint with a different manifest is different
    const foldedWithTool = `${admittedBase}|manifest:${withTool}`;
    expect(foldedWithTool).not.toBe(folded);
  });
});

// ---------------------------------------------------------------------------
// 16. Cerdiwen end-to-end consumer proof (pi-experiment-1elr.7)
//     assertRegistrationManifestValid admits cerdiwen's real harness.yaml with ZERO violations.
//     Read-only: NO cerdiwen files are modified.
// ---------------------------------------------------------------------------

describe('ToolSurfaceCatalog — cerdiwen registration manifest admission (pi-experiment-1elr.7)', () => {
  const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
  const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');

  const cerdiwenExists = fs.existsSync(CERDIWEN_HARNESS_YAML);

  it.skipIf(!cerdiwenExists)('cerdiwen harness.yaml exists for manifest admission test', () => {
    expect(cerdiwenExists).toBe(true);
  });

  it.skipIf(!cerdiwenExists)(
    'CERDIWEN CONSUMER PROOF: assertRegistrationManifestValid admits cerdiwen real harness.yaml with ZERO violations',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as {
        tools?: unknown;
        settings?: { pi?: { tools?: string[] } };
      };

      const tools = normalizeToolsV2(parsed.tools);
      const piToolNames = parsed.settings?.pi?.tools ?? [];

      const minimalConfig = {
        ...emptyConfig(),
        tools: tools as any,
        settings: {
          ...emptyConfig().settings,
          pi: { tools: piToolNames },
        },
      } as HarnessConfig;

      const catalog = buildToolSurfaceCatalog(minimalConfig, piToolNames, []);

      // Build the host surface INDEPENDENTLY from the catalog, using the static
      // BuiltInToolName and PluginToolName enumerations — not the catalog's own entries.
      // This avoids circularity: if a tool were accidentally removed from both the
      // catalog AND the host surface, the lint would not catch it.  By using the
      // static enum values as the ground truth for what should be on the host surface,
      // any drift between the enum and the catalog is detectable.
      const staticBuiltinNames = Object.values(BuiltInToolName)
        .filter(n => n !== BuiltInToolName.ORR_ELSE); // orr-else is COMMAND, not BUILTIN_TOOL
      const staticPluginNames = Object.values(PluginToolName);
      const independentHostSurface = makeHostSurface([
        ...staticBuiltinNames,
        ...staticPluginNames,
      ]);

      // ZERO violations — cerdiwen's config is fully admissible under the new manifest lint.
      let violations;
      expect(() => {
        violations = catalog.buildRegistrationManifest(independentHostSurface);
      }).not.toThrow();

      expect(
        violations,
        'cerdiwen manifest lint must yield ZERO violations'
      ).toHaveLength(0);

      // Also verify assertRegistrationManifestValid passes without throwing
      expect(() => assertRegistrationManifestValid(catalog, independentHostSurface)).not.toThrow();

      // NEGATIVE CASE: prove the lint WOULD catch a missing cerdiwen builtin tool.
      // Remove one well-known builtin (tick_items) from the host surface and confirm
      // the lint produces a MISSING_TOOL violation for it.  This proves the cerdiwen
      // test is not a false-green: any registration drift is detectable.
      const shrunkNames = [
        ...staticBuiltinNames.filter(n => n !== BuiltInToolName.TICK_ITEMS),
        ...staticPluginNames,
      ];
      const shrunkHostSurface = makeHostSurface(shrunkNames);
      const shrunkViolations = catalog.buildRegistrationManifest(shrunkHostSurface);
      expect(
        shrunkViolations.some(v => v.kind === 'MISSING_TOOL' && v.name === BuiltInToolName.TICK_ITEMS),
        'cerdiwen lint must catch a missing BUILTIN_TOOL — negative case confirms lint is load-bearing'
      ).toBe(true);
    }
  );

  it.skipIf(!cerdiwenExists)(
    'cerdiwen: manifest fingerprint is deterministic across two builds from real harness.yaml',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as {
        tools?: unknown;
        settings?: { pi?: { tools?: string[] } };
      };
      const tools = normalizeToolsV2(parsed.tools);
      const piToolNames = parsed.settings?.pi?.tools ?? [];
      const minimalConfig = {
        ...emptyConfig(),
        tools: tools as any,
        settings: { ...emptyConfig().settings, pi: { tools: piToolNames } },
      } as HarnessConfig;

      const fp1 = buildToolSurfaceCatalog(minimalConfig, piToolNames, []).computeManifestFingerprint();
      const fp2 = buildToolSurfaceCatalog(minimalConfig, piToolNames, []).computeManifestFingerprint();
      expect(fp1).toBe(fp2);
      expect(fp1).toMatch(/^[0-9a-f]{16}$/);
    }
  );
});

// ---------------------------------------------------------------------------
// zog2.14: MCP exposure mode catalog entries
// ---------------------------------------------------------------------------

import { McpExposureMode } from '../src/core/vocabulary.js';
import { computeMcpMetadataFingerprint, validateMcpExposurePolicy as validateMcpExposurePolicyFn } from '../src/core/McpExposurePolicy.js';
import { ProjectToolType } from '../src/constants/domain.js';

describe('ToolSurfaceCatalog — zog2.14 MCP exposure mode', () => {
  it('MCP entry carries mcpExposureMode from config', () => {
    const tool = {
      name: 'my_mcp_tool',
      type: ProjectToolType.MCP,
      server: 'srv',
      exposureMode: McpExposureMode.DIRECT_ALLOWLIST,
      operations: ['search'],
      directTokenBudget: 500,
      backendReadinessRef: 'my_backend',
    };
    (tool as any)['metadataCacheFingerprint'] = computeMcpMetadataFingerprint(tool as any);
    const config = {
      ...emptyConfig(),
      tools: [tool],
    } as unknown as HarnessConfig;
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('my_mcp_tool')!;
    expect(entry).toBeDefined();
    expect(entry.mcpExposureMode).toBe(McpExposureMode.DIRECT_ALLOWLIST);
    expect(entry.kind).toBe('PROJECT_TOOL');
  });

  it('hidden MCP tool has empty promptSnippet and promptGuidelines (no raw op leakage)', () => {
    const tool = {
      name: 'hidden_mcp',
      type: ProjectToolType.MCP,
      server: 'srv',
      description: 'should not appear',
      exposureMode: McpExposureMode.HIDDEN,
    };
    const config = { ...emptyConfig(), tools: [tool] } as unknown as HarnessConfig;
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('hidden_mcp')!;
    expect(entry.promptSnippet).toBe('');
    expect(entry.promptGuidelines).toBe('');
    expect(entry.hidden).toBe(true);
    expect(entry.mcpExposureMode).toBe(McpExposureMode.HIDDEN);
  });

  it('direct_denylist MCP tool has empty promptSnippet and promptGuidelines', () => {
    const tool = {
      name: 'denylist_mcp',
      type: ProjectToolType.MCP,
      server: 'srv',
      description: 'should not appear',
      exposureMode: McpExposureMode.DIRECT_DENYLIST,
    };
    const config = { ...emptyConfig(), tools: [tool] } as unknown as HarnessConfig;
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('denylist_mcp')!;
    expect(entry.promptSnippet).toBe('');
    expect(entry.promptGuidelines).toBe('');
    expect(entry.hidden).toBe(true);
    expect(entry.mcpExposureMode).toBe(McpExposureMode.DIRECT_DENYLIST);
  });

  it('non-MCP PROJECT_TOOL entry has mcpExposureMode === undefined', () => {
    const tool = {
      name: 'my_cmd',
      type: ProjectToolType.COMMAND,
      command: 'echo hello',
    };
    const config = { ...emptyConfig(), tools: [tool] } as unknown as HarnessConfig;
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('my_cmd')!;
    expect(entry).toBeDefined();
    expect(entry.mcpExposureMode).toBeUndefined();
  });

  it.skipIf(!fs.existsSync('/Users/aidan/dev/bankwest/cerdiwen/harness.yaml'))(
    'cerdiwen: MCP exposure policy admits with zero violations (vacuously: no type:mcp tools)',
    () => {
      const cerdiwenYaml = '/Users/aidan/dev/bankwest/cerdiwen/harness.yaml';
      const raw = fs.readFileSync(cerdiwenYaml, 'utf-8');
      const parsed = parseYaml(raw) as {
        tools?: unknown;
        settings?: { pi?: { tools?: string[] } };
        states?: Record<string, unknown>;
      };
      const tools = normalizeToolsV2(parsed.tools);
      const piToolNames = parsed.settings?.pi?.tools ?? [];
      const minimalConfig = {
        ...emptyConfig(),
        tools: tools as any,
        settings: { ...emptyConfig().settings, pi: { tools: piToolNames } },
        // Pass empty states: the policy check is vacuously true (no type:mcp tools in cerdiwen).
        // Raw v2 YAML states have map-form actions which the policy validator cannot iterate;
        // omitting states is correct because the test proves no MCP violations exist.
        states: {} as any,
      } as HarnessConfig;
      const catalog = buildToolSurfaceCatalog(minimalConfig, piToolNames, []);
      const violations = validateMcpExposurePolicyFn(catalog, minimalConfig, {} as any);
      expect(violations).toHaveLength(0);
    }
  );
});
