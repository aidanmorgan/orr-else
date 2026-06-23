/**
 * pi-experiment-zog2.13 — Prompt-surface conformance lint tests.
 *
 * COVERAGE
 * --------
 * 1. Flat-guideline ambiguity (missing tool name) is REJECTED (AMBIGUOUS_THIS_TOOL).
 * 2. Accepting-alias wording in model-facing prompt surface is REJECTED (ACCEPTING_ALIAS_TABLE).
 * 3. Oversized direct MCP prompt surface is REJECTED (OVERSIZED_DIRECT_SURFACE).
 * 4. StringEnum enforcement: MCP project tool with finite ops should NOT have alias wording.
 * 5. prepareArguments / unknown-alias-key rejection: additionalProperties:false rejects unknown keys.
 * 6. Hidden/deprecated/OBSERVE_ONLY/COMMAND entries contribute zero prompt surface (no leakage).
 * 7. Command-only (orr-else COMMAND) has empty promptSnippet/guidelines.
 * 8. Measured-or-approved token budget: oversized is rejected unless operator-approved fingerprint.
 * 9. Derived snippets/guidelines for callable entries are non-empty and name the tool.
 * 10. assertPromptSurfaceValid passes on the default surface (empty config catalog).
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  buildToolSurfaceCatalog,
  assertPromptSurfaceValid,
  validatePromptSurface,
  deriveToolPromptSurface,
  PROMPT_SURFACE_TOKEN_BUDGET,
  ToolSurfaceCatalog,
  type ToolSurfaceEntry,
} from '../src/core/ToolSurfaceCatalog.js';
import { BuiltInToolName } from '../src/constants/domain.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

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

function emptyCatalog(): ToolSurfaceCatalog {
  return buildToolSurfaceCatalog(emptyConfig(), [], []);
}

/**
 * Normalize a parsed harness.yaml `tools` field to array form.
 * v1 has tools as array; v2 uses a map. Tests that call parseYaml() directly see raw YAML shape.
 */
function normalizeToolsV2(raw: unknown): Array<{ name: string; type?: string; observeOnly?: boolean; [key: string]: unknown }> {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as any[];
  return Object.entries(raw as Record<string, Record<string, unknown>>).map(([name, cfg]) => ({ name, ...cfg }));
}

/** Build a minimal ToolSurfaceEntry for testing. */
function makeEntry(overrides: Partial<ToolSurfaceEntry>): ToolSurfaceEntry {
  return {
    name: 'test_tool',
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
    lifecycleRegistrationSite: 'SESSION_START',
    owningPackage: '@earendil-works/orr-else',
    owningExtension: '',
    promptSnippet: 'Tool: test_tool',
    promptGuidelines: 'Use the "test_tool" tool to test things.',
    callSchemaId: 'orr-else/tsProjectToolCallArgs/1.0',
    resultSchemaId: 'orr-else/evidenceHandle/1.0',
    summarySchemaId: 'orr-else/evidenceHandle/1.0',
    artifactSchemaId: 'orr-else/evidenceHandle/1.0',
    artifactManifestSchemaId: 'SUMMARY_MODE_NONE',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Flat-guideline ambiguity (AMBIGUOUS_THIS_TOOL)
// ---------------------------------------------------------------------------

describe('Prompt-surface lint — AMBIGUOUS_THIS_TOOL', () => {
  it('rejects promptGuidelines that uses "this tool" without naming the tool', () => {
    const entry = makeEntry({
      name: 'my_tool',
      promptSnippet: 'Does something.',
      promptGuidelines: 'Use this tool to do something.', // no tool name
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    expect(violations.some(v => v.kind === 'AMBIGUOUS_THIS_TOOL' && v.entryName === 'my_tool')).toBe(true);
  });

  it('accepts promptGuidelines that explicitly names the tool', () => {
    const entry = makeEntry({
      name: 'my_tool',
      promptSnippet: 'Does something.',
      promptGuidelines: 'Use the "my_tool" tool to do something.',
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    expect(violations.some(v => v.kind === 'AMBIGUOUS_THIS_TOOL')).toBe(false);
  });

  it('rejects guideline that has empty string (AMBIGUOUS_THIS_TOOL fires after MISSING_PROMPT_GUIDELINES)', () => {
    const entry = makeEntry({
      name: 'some_tool',
      promptSnippet: 'Does something.',
      promptGuidelines: '',
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    // At minimum MISSING_PROMPT_GUIDELINES fires; AMBIGUOUS_THIS_TOOL may or may not
    expect(violations.some(v => v.kind === 'MISSING_PROMPT_GUIDELINES')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Accepting-alias wording (ACCEPTING_ALIAS_TABLE)
// ---------------------------------------------------------------------------

describe('Prompt-surface lint — ACCEPTING_ALIAS_TABLE', () => {
  it('rejects promptGuidelines containing "or alias"', () => {
    const entry = makeEntry({
      name: 'mcp_tool',
      promptSnippet: 'Runs an MCP operation.',
      promptGuidelines: 'Use the "mcp_tool" tool to run the configured MCP operation or alias.',
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    expect(violations.some(v => v.kind === 'ACCEPTING_ALIAS_TABLE' && v.entryName === 'mcp_tool')).toBe(true);
  });

  it('rejects promptSnippet containing "alias to perform"', () => {
    const entry = makeEntry({
      name: 'mcp_tool2',
      promptSnippet: 'The configured MCP operation or alias to perform.',
      promptGuidelines: 'Use the "mcp_tool2" tool to run an operation.',
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    expect(violations.some(v => v.kind === 'ACCEPTING_ALIAS_TABLE' && v.entryName === 'mcp_tool2')).toBe(true);
  });

  it('accepts prompt surface with no alias wording', () => {
    const entry = makeEntry({
      name: 'clean_tool',
      promptSnippet: 'Runs a configured operation.',
      promptGuidelines: 'Use the "clean_tool" tool to run a configured operation.',
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    expect(violations.some(v => v.kind === 'ACCEPTING_ALIAS_TABLE')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. Oversized direct MCP surface (OVERSIZED_DIRECT_SURFACE)
// ---------------------------------------------------------------------------

describe('Prompt-surface lint — OVERSIZED_DIRECT_SURFACE', () => {
  it('rejects an entry whose combined token estimate exceeds the per-kind budget', () => {
    const budget = PROMPT_SURFACE_TOKEN_BUDGET['BUILTIN_TOOL'];
    // Generate text that is definitely over budget (4 bytes ≈ 1 token)
    const oversized = 'x'.repeat((budget + 10) * 4);
    const entry = makeEntry({
      name: 'fat_tool',
      promptSnippet: oversized,
      promptGuidelines: `Use the "fat_tool" tool to ${oversized.toLowerCase()}.`,
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    expect(violations.some(v => v.kind === 'OVERSIZED_DIRECT_SURFACE' && v.entryName === 'fat_tool')).toBe(true);
  });

  it('allows an oversized entry when an operator-approved fingerprint is present', () => {
    const budget = PROMPT_SURFACE_TOKEN_BUDGET['BUILTIN_TOOL'];
    const oversized = 'x'.repeat((budget + 10) * 4);
    const entry = makeEntry({
      name: 'approved_tool',
      promptSnippet: oversized,
      promptGuidelines: `Use the "approved_tool" tool to ${oversized.toLowerCase()}.`,
    });
    const catalog = new ToolSurfaceCatalog([entry]);

    // First: confirm it fails without approval
    const failViolations = validatePromptSurface(catalog);
    const overViolation = failViolations.find(v => v.kind === 'OVERSIZED_DIRECT_SURFACE' && v.entryName === 'approved_tool');
    expect(overViolation).toBeDefined();

    // Extract the fingerprint from the violation message
    const fpMatch = overViolation!.message.match(/"(approved_tool:\d+)"/);
    expect(fpMatch).toBeTruthy();
    const fp = fpMatch![1];

    // Now: passes with the approved fingerprint
    const passViolations = validatePromptSurface(catalog, {
      approvedBudgetFingerprints: new Set([fp]),
    });
    expect(passViolations.some(v => v.kind === 'OVERSIZED_DIRECT_SURFACE' && v.entryName === 'approved_tool')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. StringEnum enforcement for MCP operations
// ---------------------------------------------------------------------------

describe('Prompt-surface lint — StringEnum / UNBOUNDED_FREEFORM_OPERATION', () => {
  it('rejects an MCP PROJECT_TOOL whose description contains alias wording with finite operations', () => {
    const config: HarnessConfig = {
      ...emptyConfig(),
      tools: [{
        name: 'mcp_alias_tool',
        type: 'mcp',
        description: 'Runs the configured MCP operation or alias to perform.',
        operations: ['op_a', 'op_b'],
        server: 'test-server',
      }] as any,
    };
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const violations = validatePromptSurface(catalog);
    expect(
      violations.some(v => v.kind === 'UNBOUNDED_FREEFORM_OPERATION' && v.entryName === 'mcp_alias_tool')
    ).toBe(true);
  });

  it('accepts an MCP PROJECT_TOOL with finite operations and clean description', () => {
    const config: HarnessConfig = {
      ...emptyConfig(),
      tools: [{
        name: 'clean_mcp_tool',
        type: 'mcp',
        description: 'Runs a configured MCP operation.',
        operations: ['op_a', 'op_b'],
        server: 'test-server',
      }] as any,
    };
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const violations = validatePromptSurface(catalog);
    expect(violations.some(v => v.kind === 'UNBOUNDED_FREEFORM_OPERATION')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. prepareArguments / unknown-alias-key rejection
//    The MCP call-args schema uses additionalProperties:false, so unknown keys
//    (including old alias parameter names) are rejected at the schema boundary.
// ---------------------------------------------------------------------------

describe('Prompt-surface lint — additionalProperties:false rejects unknown/alias keys', () => {
  it('the TS_PROJECT_TOOL_CALL_ARGS schema has additionalProperties:false', async () => {
    // Import the schema registry after ProjectToolRegistrar has registered the schema.
    const { schemaRegistry, ToolSchemaId } = await import('../src/core/SchemaRegistry.js');
    await import('../src/plugins/projectTools/ProjectToolRegistrar.js');

    const entry = schemaRegistry.getEntry(ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS);
    expect(entry).toBeDefined();
    expect(entry.jsonSchema.additionalProperties).toBe(false);
  });

  it('the call-args schema validator rejects an unknown/alias field', async () => {
    const { schemaRegistry, ToolSchemaId } = await import('../src/core/SchemaRegistry.js');
    await import('../src/plugins/projectTools/ProjectToolRegistrar.js');

    const validator = schemaRegistry.getValidator(ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS);
    // Known good input
    expect(validator({ arguments: ['--file', 'foo.ts'] })).toBe(true);
    // Unknown field (alias key or any extra field)
    expect(validator({ unknownField: 'oops' })).toBe(false);
    expect(validator({ alias_operation: 'do_something' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. Hidden/deprecated/OBSERVE_ONLY/COMMAND entries contribute ZERO prompt surface
// ---------------------------------------------------------------------------

describe('Prompt-surface lint — zero leakage for non-callable entries', () => {
  it('COMMAND entry (orr-else) has empty promptSnippet and promptGuidelines', () => {
    const catalog = emptyCatalog();
    const cmd = catalog.getCommandEntries().find(e => e.name === BuiltInToolName.ORR_ELSE);
    expect(cmd).toBeDefined();
    expect(cmd!.promptSnippet).toBe('');
    expect(cmd!.promptGuidelines).toBe('');
  });

  it('COMMAND entry is NOT flagged by validatePromptSurface (it is skipped)', () => {
    // A COMMAND entry with empty snippets should NOT produce violations
    const entry = makeEntry({
      name: 'my_command',
      kind: 'COMMAND',
      callable: false,
      admissibleForRequiredTools: false,
      promptSnippet: '',
      promptGuidelines: '',
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    expect(violations.filter(v => v.entryName === 'my_command')).toHaveLength(0);
  });

  it('OBSERVE_ONLY entry is NOT flagged by validatePromptSurface (it is skipped)', () => {
    const entry = makeEntry({
      name: 'my_observed',
      kind: 'OBSERVE_ONLY',
      callable: false,
      admissibleForRequiredTools: false,
      observeOnly: true,
      promptSnippet: '',
      promptGuidelines: '',
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    expect(violations.filter(v => v.entryName === 'my_observed')).toHaveLength(0);
  });

  it('hidden callable entry is NOT flagged (hidden entries contribute zero prompt surface)', () => {
    const entry = makeEntry({
      name: 'hidden_tool',
      kind: 'BUILTIN_TOOL',
      hidden: true,
      promptSnippet: '',
      promptGuidelines: '',
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    expect(violations.filter(v => v.entryName === 'hidden_tool')).toHaveLength(0);
  });

  it('deprecated callable entry is NOT flagged (deprecated entries contribute zero prompt surface)', () => {
    const entry = makeEntry({
      name: 'deprecated_tool',
      kind: 'BUILTIN_TOOL',
      deprecated: true,
      promptSnippet: '',
      promptGuidelines: '',
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    const violations = validatePromptSurface(catalog);
    expect(violations.filter(v => v.entryName === 'deprecated_tool')).toHaveLength(0);
  });

  it('deriveToolPromptSurface returns empty strings for COMMAND kind', () => {
    const result = deriveToolPromptSurface('my_cmd', 'COMMAND', false, false, 'some description');
    expect(result.promptSnippet).toBe('');
    expect(result.promptGuidelines).toBe('');
  });

  it('deriveToolPromptSurface returns empty strings for OBSERVE_ONLY kind', () => {
    const result = deriveToolPromptSurface('my_obs', 'OBSERVE_ONLY', false, false, 'some description');
    expect(result.promptSnippet).toBe('');
    expect(result.promptGuidelines).toBe('');
  });

  it('deriveToolPromptSurface returns empty strings for hidden entries', () => {
    const result = deriveToolPromptSurface('my_tool', 'BUILTIN_TOOL', true /* hidden */, false, 'some description');
    expect(result.promptSnippet).toBe('');
    expect(result.promptGuidelines).toBe('');
  });
});

// ---------------------------------------------------------------------------
// 7. Command-only (orr-else) zero-leakage
// ---------------------------------------------------------------------------

describe('Prompt-surface lint — orr-else COMMAND zero-leakage', () => {
  it('orr-else COMMAND is not in callable surface and has empty prompt surface', () => {
    const catalog = emptyCatalog();
    const orrElse = catalog.get(BuiltInToolName.ORR_ELSE);
    expect(orrElse).toBeDefined();
    expect(orrElse!.kind).toBe('COMMAND');
    expect(orrElse!.callable).toBe(false);
    expect(orrElse!.promptSnippet).toBe('');
    expect(orrElse!.promptGuidelines).toBe('');
  });

  it('validatePromptSurface does NOT flag orr-else (it is skipped as a COMMAND)', () => {
    const catalog = emptyCatalog();
    const violations = validatePromptSurface(catalog);
    expect(violations.some(v => v.entryName === BuiltInToolName.ORR_ELSE)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 8. Measured/approved token budget
// ---------------------------------------------------------------------------

describe('Prompt-surface lint — token budget baseline', () => {
  it('assertPromptSurfaceValid passes on the default built-in+plugin surface (empty config)', () => {
    const catalog = emptyCatalog();
    expect(() => assertPromptSurfaceValid(catalog)).not.toThrow();
  });

  it('each callable entry in the default catalog is within its per-kind budget', () => {
    const catalog = emptyCatalog();
    const violations = validatePromptSurface(catalog);
    const budgetViolations = violations.filter(v => v.kind === 'OVERSIZED_DIRECT_SURFACE');
    if (budgetViolations.length > 0) {
      throw new Error(
        `Default catalog entries exceed prompt-surface budget:\n` +
        budgetViolations.map(v => v.message).join('\n')
      );
    }
    expect(budgetViolations).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 9. Derived snippets/guidelines for callable entries
// ---------------------------------------------------------------------------

describe('Prompt-surface lint — derived prompt surface for callable entries', () => {
  it('all BUILTIN_TOOL entries in empty catalog have non-empty derived promptSnippet', () => {
    const catalog = emptyCatalog();
    const builtins = catalog.getToolEntries().filter(e => e.kind === 'BUILTIN_TOOL');
    expect(builtins.length).toBeGreaterThan(0);
    for (const entry of builtins) {
      expect(entry.promptSnippet, `${entry.name}.promptSnippet`).toBeTruthy();
    }
  });

  it('all BUILTIN_TOOL entries have promptGuidelines containing the tool name', () => {
    const catalog = emptyCatalog();
    const builtins = catalog.getToolEntries().filter(e => e.kind === 'BUILTIN_TOOL');
    for (const entry of builtins) {
      expect(
        entry.promptGuidelines.includes(`"${entry.name}"`),
        `${entry.name}.promptGuidelines should contain the tool name`
      ).toBe(true);
    }
  });

  it('all PLUGIN_TOOL entries have non-empty derived promptSnippet and name-bearing guideline', () => {
    const catalog = emptyCatalog();
    const plugins = catalog.getToolEntries().filter(e => e.kind === 'PLUGIN_TOOL');
    expect(plugins.length).toBeGreaterThan(0);
    for (const entry of plugins) {
      expect(entry.promptSnippet, `${entry.name}.promptSnippet`).toBeTruthy();
      expect(
        entry.promptGuidelines.includes(`"${entry.name}"`),
        `${entry.name}.promptGuidelines should name the tool`
      ).toBe(true);
    }
  });

  it('PROJECT_TOOL with description gets a derived snippet from description', () => {
    const config: HarnessConfig = {
      ...emptyConfig(),
      tools: [{
        name: 'run_tests',
        type: 'command',
        command: 'npm test',
        description: 'Runs the test suite.',
      }] as any,
    };
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('run_tests');
    expect(entry).toBeDefined();
    expect(entry!.promptSnippet).toContain('Runs the test suite');
    expect(entry!.promptGuidelines).toContain('"run_tests"');
  });

  it('PROJECT_TOOL without description falls back to stable default snippet', () => {
    const config: HarnessConfig = {
      ...emptyConfig(),
      tools: [{
        name: 'no_desc_tool',
        type: 'command',
        command: 'echo',
      }] as any,
    };
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('no_desc_tool');
    expect(entry).toBeDefined();
    expect(entry!.promptSnippet).toBeTruthy();
    expect(entry!.promptGuidelines).toContain('"no_desc_tool"');
  });

  it('deriveToolPromptSurface uses first sentence of description', () => {
    const result = deriveToolPromptSurface(
      'my_tool', 'PROJECT_TOOL', false, false,
      'Does something useful. Also does other things. And more.'
    );
    expect(result.promptSnippet).toBe('Does something useful.');
    expect(result.promptGuidelines).toContain('"my_tool"');
  });
});

// ---------------------------------------------------------------------------
// 10. assertPromptSurfaceValid passes on the default surface
// ---------------------------------------------------------------------------

describe('Prompt-surface lint — assertPromptSurfaceValid on default surface', () => {
  it('assertPromptSurfaceValid does not throw for empty config catalog', () => {
    expect(() => assertPromptSurfaceValid(emptyCatalog())).not.toThrow();
  });

  it('assertPromptSurfaceValid throws when a callable entry has empty promptSnippet', () => {
    const entry = makeEntry({
      name: 'bad_tool',
      promptSnippet: '',
      promptGuidelines: 'Use the "bad_tool" tool.',
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    expect(() => assertPromptSurfaceValid(catalog)).toThrow(/MISSING_PROMPT_SNIPPET/);
  });

  it('assertPromptSurfaceValid throws when guideline does not name the tool', () => {
    const entry = makeEntry({
      name: 'bad_tool2',
      promptSnippet: 'Does something.',
      promptGuidelines: 'Use this tool to do something.', // missing tool name
    });
    const catalog = new ToolSurfaceCatalog([entry]);
    expect(() => assertPromptSurfaceValid(catalog)).toThrow(/AMBIGUOUS_THIS_TOOL/);
  });
});

// ---------------------------------------------------------------------------
// 11. Cerdiwen fixture admission via prompt-surface lint
// ---------------------------------------------------------------------------

describe('Cerdiwen fixture admission — prompt-surface lint (zog2.13)', () => {
  const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
  const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');
  const cerdiwenExists = fs.existsSync(CERDIWEN_HARNESS_YAML);

  it.skipIf(!cerdiwenExists)('cerdiwen harness.yaml exists for prompt-surface test', () => {
    expect(cerdiwenExists).toBe(true);
  });

  it.skipIf(!cerdiwenExists)(
    'CERDIWEN PROMPT-SURFACE PROOF: assertPromptSurfaceValid passes on real cerdiwen harness.yaml',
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

      // Primary assertion: assertPromptSurfaceValid does NOT throw
      expect(() => assertPromptSurfaceValid(catalog)).not.toThrow();

      // Secondary: every cerdiwen PROJECT_TOOL has non-empty derived promptSnippet
      //            and a promptGuideline that explicitly names the tool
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

  it.skipIf(!cerdiwenExists)(
    'MUTATION CHECK: removing promptGuidelines from a cerdiwen tool causes validatePromptSurface to fail',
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

      // Pick any PROJECT_TOOL and blank its promptGuidelines
      const projectTool = catalog.getToolEntries().find(e => e.kind === 'PROJECT_TOOL');
      if (!projectTool) return; // no project tools → trivially passes

      // Build a catalog with the mutated entry
      const mutatedEntries = catalog.entries.map(e =>
        e.name === projectTool.name
          ? { ...e, promptGuidelines: '' }
          : e
      );
      const mutatedCatalog = new ToolSurfaceCatalog(mutatedEntries as ToolSurfaceEntry[]);

      // The lint MUST fail on the mutated catalog
      const violations = validatePromptSurface(mutatedCatalog);
      expect(
        violations.some(v => v.entryName === projectTool.name),
        `Mutation check: blank promptGuidelines on "${projectTool.name}" must cause a violation`
      ).toBe(true);
    }
  );
});
