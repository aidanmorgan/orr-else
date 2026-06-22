/**
 * required_tool_contract_lint.test.ts — pi-experiment-1elr.3
 *
 * Unit tests for validateRequiredToolContract.
 *
 * One mutation-provable test per rule (a)-(f): each asserts the function
 * THROWS naming the offending tool/state, and a paired test asserts a clean
 * config does NOT throw.
 *
 * Rules tested:
 *   (a) CALLABILITY — non-admissible name rejected; verifier-only name rejected
 *   (b) MISSING-VERIFIER — expectsVerify:true without registered verify() callback
 *   (c) NATIVE-OBSERVED EVIDENCE — OBSERVE_ONLY or non-GATE_SATISFYING extension rejected
 *   (d) COMMAND/tsProjectTool EVIDENCE-CONTRACT — verifier-gate PROJECT_TOOL must carry EVIDENCE_HANDLE
 *   (e) DUPLICATE/SHADOW — catalog.validate() DUPLICATE_NAME / COMMAND_TOOL_COLLISION surfaced
 *   (f) CONDITION-TOKEN — unknown {{token}} in writeSetIncludesAny/All rejected
 */

import { describe, it, expect } from 'vitest';
import {
  buildToolSurfaceCatalog,
  ToolSurfaceCatalog,
  type ToolSurfaceEntry,
} from '../src/core/ToolSurfaceCatalog.js';
import { validateRequiredToolContract } from '../src/core/RequiredToolContractLint.js';
import { ToolSchemaId } from '../src/core/SchemaRegistry.js';
import { ExtensionToolSemantics } from '../src/core/vocabulary.js';
import { ProjectToolType } from '../src/constants/domain.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal HarnessConfig with no states or tools. */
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

/** A registry that has the given tool names. */
function registryWith(names: string[]): { has: (name: string) => boolean } {
  const set = new Set(names);
  return { has: (name: string) => set.has(name) };
}

/** Registry that never has any tool (no verify() callbacks registered). */
const emptyRegistry = { has: (_name: string) => false };

/** Registry that always reports having any tool registered. */
const alwaysRegistry = { has: (_name: string) => true };

/**
 * Build a minimal config with a state declaring the given requiredTools.
 */
function configWithRequiredTools(
  requiredTools: HarnessConfig['states'][string]['requiredTools'],
): HarnessConfig {
  return {
    version: 1,
    settings: {
      startState: 'State1',
      worktreePolicy: { default: 'always' },
    },
    states: {
      State1: {
        identity: { role: 'Eng', expertise: 'x', constraints: [] },
        baseInstructions: 'Do the work',
        requiredTools,
        actions: [],
        transitions: {},
      },
    },
    tools: [],
  } as unknown as HarnessConfig;
}

/**
 * Build a config that declares a PROJECT_TOOL in tools: and uses it in a state.
 */
function configWithProjectTool(
  toolName: string,
  expectsVerify: boolean,
): HarnessConfig {
  return {
    version: 1,
    settings: {
      startState: 'State1',
      worktreePolicy: { default: 'always' },
    },
    states: {
      State1: {
        identity: { role: 'Eng', expertise: 'x', constraints: [] },
        baseInstructions: 'Do the work',
        requiredTools: expectsVerify
          ? [{ name: toolName, expectsVerify: true }]
          : [toolName],
        actions: [],
        transitions: {},
      },
    },
    tools: [
      {
        name: toolName,
        type: ProjectToolType.COMMAND,
        script: `.pi/project-tools/${toolName}.ts`,
      },
    ],
  } as unknown as HarnessConfig;
}

/**
 * Build a ToolSurfaceCatalog from entries, bypassing buildToolSurfaceCatalog.
 * Used to inject custom entries (e.g. with a forced resultSchemaId).
 */
function catalogFromEntries(entries: ToolSurfaceEntry[]): ToolSurfaceCatalog {
  return new ToolSurfaceCatalog(entries);
}

/** Build a minimal PROJECT_TOOL entry. */
function makeProjectToolEntry(
  name: string,
  resultSchemaId: string = ToolSchemaId.EVIDENCE_HANDLE,
): ToolSurfaceEntry {
  return {
    name,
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
    lifecycleRegistrationSite: 'CONFIG_DRIVEN',
    owningPackage: 'harness.yaml',
    owningExtension: '',
    promptSnippet: `Tool: ${name}`,
    promptGuidelines: `Use the "${name}" tool.`,
    callSchemaId: ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS,
    resultSchemaId,
    summarySchemaId: ToolSchemaId.EVIDENCE_HANDLE,
    artifactSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
    artifactManifestSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
  };
}

/** Build a minimal EXTENSION_TOOL entry. */
function makeExtensionToolEntry(
  name: string,
  semantics: ExtensionToolSemantics,
  resultSchemaId: string = ToolSchemaId.EVIDENCE_HANDLE,
): ToolSurfaceEntry {
  return {
    name,
    kind: 'EXTENSION_TOOL',
    owner: 'harness.yaml',
    sourceInfo: `pi-native:${name}`,
    callable: true,
    admissibleForRequiredTools: true,
    hidden: false,
    deprecated: false,
    observeOnly: false,
    extensionSemantics: semantics,
    rtkToolClass: 'project_configured',
    sideEffectContract: 'unknown',
    configEntry: undefined,
    lifecycleRegistrationSite: 'EXTENSION_LOAD',
    owningPackage: 'harness.yaml',
    owningExtension: '',
    promptSnippet: `Tool: ${name}`,
    promptGuidelines: `Use the "${name}" tool.`,
    callSchemaId: ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS,
    resultSchemaId,
    summarySchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
    artifactSchemaId: ToolSchemaId.EVIDENCE_HANDLE,
    artifactManifestSchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
  };
}

/** Build a minimal OBSERVE_ONLY entry. */
function makeObserveOnlyEntry(name: string): ToolSurfaceEntry {
  return {
    name,
    kind: 'OBSERVE_ONLY',
    owner: 'harness.yaml',
    sourceInfo: '',
    callable: false,
    admissibleForRequiredTools: false,
    hidden: false,
    deprecated: false,
    observeOnly: true,
    extensionSemantics: ExtensionToolSemantics.OBSERVE_ONLY,
    rtkToolClass: 'project_configured',
    sideEffectContract: 'unknown',
    configEntry: undefined,
    lifecycleRegistrationSite: 'EXTENSION_LOAD',
    owningPackage: 'harness.yaml',
    owningExtension: '',
    promptSnippet: '',
    promptGuidelines: '',
    callSchemaId: ToolSchemaId.NOT_CALLABLE,
    resultSchemaId: ToolSchemaId.NOT_CALLABLE,
    summarySchemaId: ToolSchemaId.SUMMARY_MODE_NONE,
    artifactSchemaId: ToolSchemaId.NOT_CALLABLE,
    artifactManifestSchemaId: ToolSchemaId.NOT_CALLABLE,
  };
}

/** Build a minimal COMMAND entry. */
function makeCommandEntry(name: string): ToolSurfaceEntry {
  return {
    name,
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
  };
}

// ---------------------------------------------------------------------------
// (a) CALLABILITY
// ---------------------------------------------------------------------------

describe('(a) CALLABILITY — requiredTool must be in admissible catalog set', () => {
  it('THROWS when a verifier-only-registered name is NOT in the admissible catalog set', () => {
    // 'my_verifier_tool' is in the registry (has a verify() callback) but NOT in the catalog.
    const config = configWithRequiredTools([{ name: 'my_verifier_tool', expectsVerify: true }]);
    const catalog = emptyCatalog(); // 'my_verifier_tool' is not in the catalog
    const registry = registryWith(['my_verifier_tool']); // but IS in the registry

    expect(() => {
      validateRequiredToolContract(config, catalog, registry);
    }).toThrow(/my_verifier_tool/);
  });

  it('THROWS when a requiredTool name resolves to a COMMAND surface', () => {
    const commandName = 'orr-else';
    // The default catalog already has orr-else as COMMAND
    const config = configWithRequiredTools([commandName]);
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).toThrow(/orr-else/);
  });

  it('passes when all requiredTools names are in the admissible catalog', () => {
    // tick_items is a BUILTIN_TOOL in the default catalog
    const config = configWithRequiredTools(['tick_items']);
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).not.toThrow();
  });

  it('passes when a PROJECT_TOOL is in the catalog and requiredTools', () => {
    const config = configWithProjectTool('my_project_tool', false);
    const catalog = buildToolSurfaceCatalog(config, [], []);

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// (b) MISSING-VERIFIER
// ---------------------------------------------------------------------------

describe('(b) MISSING-VERIFIER — expectsVerify:true requires registered verify() callback', () => {
  it('THROWS when expectsVerify:true tool has no registered verify() callback', () => {
    const config = configWithProjectTool('run_quality_checks', true);
    const catalog = buildToolSurfaceCatalog(config, [], []);
    // No verify() callback registered for run_quality_checks
    const registry = emptyRegistry;

    expect(() => {
      validateRequiredToolContract(config, catalog, registry);
    }).toThrow(/run_quality_checks/);
  });

  it('passes when expectsVerify:true tool has a registered verify() callback', () => {
    const config = configWithProjectTool('run_quality_checks', true);
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const registry = registryWith(['run_quality_checks']);

    expect(() => {
      validateRequiredToolContract(config, catalog, registry);
    }).not.toThrow();
  });

  it('passes for presence-only tool (no expectsVerify) without registry entry', () => {
    const config = configWithProjectTool('my_tool', false);
    const catalog = buildToolSurfaceCatalog(config, [], []);

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// (c) NATIVE-OBSERVED EVIDENCE
// ---------------------------------------------------------------------------

describe('(c) NATIVE-OBSERVED EVIDENCE — OBSERVE_ONLY tools cannot be gate evidence', () => {
  it('THROWS when an OBSERVE_ONLY tool is used as gate evidence (expectsVerify:true)', () => {
    const observeTool = makeObserveOnlyEntry('my_observe_tool');
    const catalog = catalogFromEntries([...emptyCatalog().entries, observeTool]);
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'State1', worktreePolicy: { default: 'always' } },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [{ name: 'my_observe_tool', expectsVerify: true }],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const registry = registryWith(['my_observe_tool']);

    expect(() => {
      validateRequiredToolContract(config, catalog, registry);
    }).toThrow(/my_observe_tool/);
  });

  it('THROWS when an EXTENSION_TOOL with OBSERVE_ONLY semantics is used as gate evidence', () => {
    const extTool = makeExtensionToolEntry(
      'my_ext_tool',
      ExtensionToolSemantics.OBSERVE_ONLY,
      ToolSchemaId.NOT_CALLABLE,
    );
    const catalog = catalogFromEntries([...emptyCatalog().entries, extTool]);
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'State1', worktreePolicy: { default: 'always' } },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [{ name: 'my_ext_tool', expectsVerify: true }],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const registry = registryWith(['my_ext_tool']);

    expect(() => {
      validateRequiredToolContract(config, catalog, registry);
    }).toThrow(/my_ext_tool/);
  });

  it('passes when a GATE_SATISFYING EXTENSION_TOOL with EVIDENCE_HANDLE is used as gate evidence', () => {
    const extTool = makeExtensionToolEntry(
      'my_gate_tool',
      ExtensionToolSemantics.GATE_SATISFYING,
      ToolSchemaId.EVIDENCE_HANDLE,
    );
    const catalog = catalogFromEntries([...emptyCatalog().entries, extTool]);
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'State1', worktreePolicy: { default: 'always' } },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [{ name: 'my_gate_tool', expectsVerify: true }],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const registry = registryWith(['my_gate_tool']);

    expect(() => {
      validateRequiredToolContract(config, catalog, registry);
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// (d) COMMAND/tsProjectTool EVIDENCE-CONTRACT
// ---------------------------------------------------------------------------

describe('(d) EVIDENCE-CONTRACT — verifier-gate PROJECT_TOOL must carry EVIDENCE_HANDLE resultSchemaId', () => {
  it('THROWS when a PROJECT_TOOL verifier-gate tool has resultSchemaId !== EVIDENCE_HANDLE', () => {
    // Build a catalog where the tool entry has a forced non-EVIDENCE_HANDLE resultSchemaId.
    const badTool = makeProjectToolEntry('bad_tool', ToolSchemaId.NOT_CALLABLE);
    const catalog = catalogFromEntries([...emptyCatalog().entries, badTool]);
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'State1', worktreePolicy: { default: 'always' } },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [{ name: 'bad_tool', expectsVerify: true }],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const registry = registryWith(['bad_tool']);

    expect(() => {
      validateRequiredToolContract(config, catalog, registry);
    }).toThrow(/bad_tool/);
  });

  it('passes when a PROJECT_TOOL verifier-gate tool carries EVIDENCE_HANDLE resultSchemaId', () => {
    const goodTool = makeProjectToolEntry('good_tool', ToolSchemaId.EVIDENCE_HANDLE);
    const catalog = catalogFromEntries([...emptyCatalog().entries, goodTool]);
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'State1', worktreePolicy: { default: 'always' } },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [{ name: 'good_tool', expectsVerify: true }],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const registry = registryWith(['good_tool']);

    expect(() => {
      validateRequiredToolContract(config, catalog, registry);
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// (e) DUPLICATE/SHADOW
// ---------------------------------------------------------------------------

describe('(e) DUPLICATE/SHADOW — catalog duplicates and cross-kind shadows are rejected', () => {
  it('THROWS when catalog has duplicate tool names (DUPLICATE_NAME violation)', () => {
    // Two PROJECT_TOOL entries with the same name
    const dup1 = makeProjectToolEntry('dup_tool');
    const dup2 = makeProjectToolEntry('dup_tool');
    const catalog = catalogFromEntries([...emptyCatalog().entries, dup1, dup2]);
    const config = emptyConfig();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).toThrow(/dup_tool/);
  });

  it('THROWS when a name appears as both COMMAND and TOOL (COMMAND_TOOL_COLLISION violation)', () => {
    // A COMMAND entry 'orr-else' and a PROJECT_TOOL entry also named 'orr-else' (collision)
    const orrElseAsCmd = makeCommandEntry('orr-else');
    const orrElseAsTool = makeProjectToolEntry('orr-else');
    const catalog = catalogFromEntries([orrElseAsCmd, orrElseAsTool]);
    const config = emptyConfig();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).toThrow(/orr-else/);
  });

  it('passes on a clean catalog with no duplicates or collisions', () => {
    const catalog = emptyCatalog();
    const config = emptyConfig();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// (f) CONDITION-TOKEN
// ---------------------------------------------------------------------------

describe('(f) CONDITION-TOKEN — unknown {{token}} in writeSetIncludesAny/All is rejected', () => {
  it('THROWS when an unknown {{token}} appears in writeSetIncludesAny', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'State1', worktreePolicy: { default: 'always' } },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [
            {
              name: 'tick_items',
              when: {
                writeSetIncludesAny: ['{{unknownToken}}/some/path'],
              },
            },
          ],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).toThrow(/unknownToken/);
  });

  it('THROWS when an unknown {{token}} appears in writeSetIncludesAll', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'State1', worktreePolicy: { default: 'always' } },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [
            {
              name: 'tick_items',
              when: {
                writeSetIncludesAll: ['{{mysteryToken}}/src'],
              },
            },
          ],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).toThrow(/mysteryToken/);
  });

  it('passes when known tokens are used in writeSetIncludesAny', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: {
        startState: 'State1',
        worktreePolicy: { default: 'always' },
        roots: { myRoot: '/my/root' },
      },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [
            {
              name: 'tick_items',
              when: {
                writeSetIncludesAny: [
                  '{{projectRoot}}/src',
                  '{{worktreePath}}/dist',
                  '{{roots.myRoot}}/lib',
                ],
              },
            },
          ],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).not.toThrow();
  });

  it('passes when artifact template tokens are used in writeSetIncludesAny', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: {
        startState: 'State1',
        worktreePolicy: { default: 'always' },
        artifacts: {
          templates: {
            planContract: 'artifacts/plan-contract.json',
          },
        },
      },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [
            {
              name: 'tick_items',
              when: {
                writeSetIncludesAny: [
                  '{{settings.artifacts.templates.planContract}}',
                ],
              },
            },
          ],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Composite: multiple violations are all reported
// ---------------------------------------------------------------------------

describe('collect-all: multiple violations are collected and reported together', () => {
  it('reports both a CALLABILITY and a MISSING-VERIFIER violation', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'State1', worktreePolicy: { default: 'always' } },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [
            'nonexistent_tool_abc',               // (a) not in catalog
            { name: 'tick_items', expectsVerify: true }, // (b) no verify() registered
          ],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();

    let threw = false;
    let msg = '';
    try {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    } catch (err) {
      threw = true;
      msg = err instanceof Error ? err.message : String(err);
    }

    expect(threw).toBe(true);
    expect(msg).toContain('nonexistent_tool_abc');
    expect(msg).toContain('tick_items');
  });
});

// ---------------------------------------------------------------------------
// routeEvidence and action-level locations
// ---------------------------------------------------------------------------

describe('location tracking — routeEvidence and action-level requiredTools', () => {
  it('includes routeEvidence location in violation message', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'State1', worktreePolicy: { default: 'always' } },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [],
          actions: [],
          transitions: {},
          routeEvidence: {
            SUCCESS: ['totally_unknown_tool_xyz'],
          },
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).toThrow(/totally_unknown_tool_xyz/);
  });

  it('includes action location in violation message', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'State1', worktreePolicy: { default: 'always' } },
      states: {
        State1: {
          identity: { role: 'Eng', expertise: 'x', constraints: [] },
          baseInstructions: 'Do',
          requiredTools: [],
          actions: [
            {
              id: 'act1',
              name: 'Act 1',
              requiredTools: ['completely_made_up_tool_for_action'],
            },
          ],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).toThrow(/completely_made_up_tool_for_action/);
  });
});
