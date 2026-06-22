/**
 * pi-experiment-6q0y.5 — promptSnippet/promptGuidelines passthrough tests.
 *
 * COVERAGE
 * --------
 * 1. Config-provided snippet overrides the derived snippet on the catalog entry.
 * 2. Config-provided guidelines override the derived guidelines on the catalog entry.
 * 3. A tool WITHOUT a configured snippet keeps its prior derived surface (unchanged).
 * 4. Volatile-content lint rejects bead-id, absolute path, ISO date, {{placeholder}}.
 * 5. A clean snippet passes volatile-content lint.
 * 6. Registrar forwards promptSnippet+promptGuidelines into the Pi ToolDefinition object.
 * 7. compact listing: describeConfiguredProjectTools uses snippet over description when present.
 */

import { describe, expect, it } from 'vitest';
import {
  buildToolSurfaceCatalog,
  assertPromptSurfaceValid,
} from '../src/core/ToolSurfaceCatalog.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';
import { describeConfiguredProjectTools } from '../src/plugins/projectTools.js';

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

function configWithTool(toolOverrides: Record<string, unknown>): HarnessConfig {
  return {
    ...emptyConfig(),
    tools: [{
      name: 'my_tool',
      type: 'command',
      command: 'echo',
      description: 'Full provider schema description for my_tool.',
      ...toolOverrides,
    }] as any,
  };
}

// ---------------------------------------------------------------------------
// 1 & 2. Config-provided snippet/guidelines override derived values
// ---------------------------------------------------------------------------

describe('promptSnippet config override — catalog entry', () => {
  it('config-provided promptSnippet overrides the derived snippet', () => {
    const config = configWithTool({
      promptSnippet: 'Compact snippet for my_tool.',
    });
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('my_tool');
    expect(entry).toBeDefined();
    expect(entry!.promptSnippet).toBe('Compact snippet for my_tool.');
    // Must NOT be the derived value (first sentence of description)
    expect(entry!.promptSnippet).not.toContain('Full provider schema description');
  });

  it('config-provided promptGuidelines overrides the derived guidelines', () => {
    const config = configWithTool({
      promptGuidelines: ['Use the "my_tool" tool for compact guidance.'],
    });
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('my_tool');
    expect(entry).toBeDefined();
    expect(entry!.promptGuidelines).toContain('Use the "my_tool" tool for compact guidance.');
  });

  it('config-provided snippet satisfies assertPromptSurfaceValid (naming rule)', () => {
    // The override must still name the tool in guidelines for AMBIGUOUS_THIS_TOOL
    const config = configWithTool({
      promptSnippet: 'Runs a compact operation.',
      promptGuidelines: ['Use the "my_tool" tool to run a compact operation.'],
    });
    const catalog = buildToolSurfaceCatalog(config, [], []);
    expect(() => assertPromptSurfaceValid(catalog)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 3. Tool WITHOUT a configured snippet keeps prior derived surface
// ---------------------------------------------------------------------------

describe('promptSnippet absent — derived surface unchanged', () => {
  it('tool without promptSnippet uses derived snippet from description', () => {
    const config = configWithTool({});
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('my_tool');
    expect(entry).toBeDefined();
    // Derived from first sentence of description
    expect(entry!.promptSnippet).toContain('Full provider schema description');
    expect(entry!.promptGuidelines).toContain('"my_tool"');
  });

  it('tool without promptGuidelines uses derived guidelines', () => {
    const config = configWithTool({});
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('my_tool');
    expect(entry!.promptGuidelines).toContain('"my_tool"');
    // Derived guideline format
    expect(entry!.promptGuidelines).toMatch(/Use the "my_tool" tool to/i);
  });
});

// ---------------------------------------------------------------------------
// 4. Volatile-content lint rejects bad snippets
// ---------------------------------------------------------------------------

describe('volatile-content lint — rejects volatile snippets (bead-id/path/date/placeholder)', () => {
  function loadCerdiwenValidator() {
    // Use ConfigLoader to run validateSemantics
    return import('../src/core/ConfigLoader.js').then(({ ConfigLoader }) => {
      return ConfigLoader;
    });
  }

  it('rejects promptSnippet with {{placeholder}}', async () => {
    const { ConfigLoader } = await import('../src/core/ConfigLoader.js');
    const loader = new ConfigLoader(undefined, '/tmp/fake-root');
    const config: any = {
      ...emptyConfig(),
      tools: [{
        name: 'bad_tool',
        type: 'command',
        command: 'echo',
        promptSnippet: 'Use {{beadId}} to run.',
      }],
    };
    expect(() => loader['validator'].validateSemantics(config)).toThrow(/volatile template placeholder/i);
  });

  it('rejects promptSnippet with absolute path', async () => {
    const { ConfigLoader } = await import('../src/core/ConfigLoader.js');
    const loader = new ConfigLoader(undefined, '/tmp/fake-root');
    const config: any = {
      ...emptyConfig(),
      tools: [{
        name: 'bad_tool',
        type: 'command',
        command: 'echo',
        promptSnippet: 'Run at /Users/aidan/dev.',
      }],
    };
    expect(() => loader['validator'].validateSemantics(config)).toThrow(/absolute machine-specific path/i);
  });

  it('rejects promptSnippet with ISO date', async () => {
    const { ConfigLoader } = await import('../src/core/ConfigLoader.js');
    const loader = new ConfigLoader(undefined, '/tmp/fake-root');
    const config: any = {
      ...emptyConfig(),
      tools: [{
        name: 'bad_tool',
        type: 'command',
        command: 'echo',
        promptSnippet: 'Deployed on 2026-06-21.',
      }],
    };
    expect(() => loader['validator'].validateSemantics(config)).toThrow(/ISO date literal/i);
  });

  it('rejects promptSnippet with bead-id pattern', async () => {
    const { ConfigLoader } = await import('../src/core/ConfigLoader.js');
    const loader = new ConfigLoader(undefined, '/tmp/fake-root');
    const config: any = {
      ...emptyConfig(),
      tools: [{
        name: 'bad_tool',
        type: 'command',
        command: 'echo',
        promptSnippet: 'See bead abc-def.12 for details.',
      }],
    };
    expect(() => loader['validator'].validateSemantics(config)).toThrow(/bead ID/i);
  });

  it('rejects promptGuidelines entry with {{placeholder}}', async () => {
    const { ConfigLoader } = await import('../src/core/ConfigLoader.js');
    const loader = new ConfigLoader(undefined, '/tmp/fake-root');
    const config: any = {
      ...emptyConfig(),
      tools: [{
        name: 'bad_tool',
        type: 'command',
        command: 'echo',
        promptGuidelines: ['Use the "bad_tool" tool for {{taskId}}.'],
      }],
    };
    expect(() => loader['validator'].validateSemantics(config)).toThrow(/volatile template placeholder/i);
  });

  it('accepts a clean promptSnippet with no volatile content', async () => {
    const { ConfigLoader } = await import('../src/core/ConfigLoader.js');
    const loader = new ConfigLoader(undefined, '/tmp/fake-root');
    const config: any = {
      ...emptyConfig(),
      tools: [{
        name: 'clean_tool',
        type: 'command',
        command: 'echo',
        promptSnippet: 'Runs the clean operation.',
      }],
    };
    // Should NOT throw on volatile content (will throw on statechart missing, which is expected)
    // We only care that it doesn't throw on volatile content
    try {
      loader['validator'].validateSemantics(config);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      expect(msg).not.toMatch(/volatile|absolute machine-specific|ISO date|bead ID/i);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Registrar forwards snippet+guidelines into Pi ToolDefinition
// ---------------------------------------------------------------------------

describe('registrar forwards promptSnippet+promptGuidelines into Pi ToolDefinition', () => {
  it('registerConfiguredProjectTools passes snippet to the wrapper call', async () => {
    const { registerConfiguredProjectTools } = await import('../src/plugins/projectTools/ProjectToolRegistrar.js');
    const { buildToolSurfaceCatalog: buildCatalog } = await import('../src/core/ToolSurfaceCatalog.js');

    const config: any = {
      ...emptyConfig(),
      tools: [{
        name: 'snippet_tool',
        type: 'command',
        command: 'echo',
        description: 'Long provider description for snippet_tool.',
        promptSnippet: 'Compact snippet for snippet_tool.',
        promptGuidelines: ['Use the "snippet_tool" tool compactly.'],
      }],
    };
    const catalog = buildCatalog(config, [], []);

    const registered: any[] = [];
    const fakePi = {
      registerTool: (def: any) => { registered.push(def); }
    } as any;

    const fakeWrapper = (tool: any) => ({ ...tool, __wrapped: true });
    const fakeEventStore = {} as any;
    const fakePathFactory = {} as any;
    const fakeEnv = undefined;
    const fakeBackpressure = { shouldThrottle: () => false } as any;

    registerConfiguredProjectTools(
      fakeEventStore, fakePathFactory, fakePi, config, new Set(),
      fakeWrapper, undefined, fakeEnv, fakeBackpressure, '/tmp', catalog
    );

    expect(registered).toHaveLength(1);
    const toolDef = registered[0];
    // The wrapper should have received snippet+guidelines
    expect(toolDef.promptSnippet).toBe('Compact snippet for snippet_tool.');
    expect(toolDef.promptGuidelines).toEqual(['Use the "snippet_tool" tool compactly.']);
    // The full description still reaches Pi (not replaced by snippet)
    expect(toolDef.description).toContain('snippet_tool');
  });

  it('registerConfiguredProjectTools omits snippet/guidelines when not configured', async () => {
    const { registerConfiguredProjectTools } = await import('../src/plugins/projectTools/ProjectToolRegistrar.js');
    const { buildToolSurfaceCatalog: buildCatalog } = await import('../src/core/ToolSurfaceCatalog.js');

    const config: any = {
      ...emptyConfig(),
      tools: [{
        name: 'no_snippet_tool',
        type: 'command',
        command: 'echo',
        description: 'Provider description for no_snippet_tool.',
      }],
    };
    const catalog = buildCatalog(config, [], []);

    const registered: any[] = [];
    const fakePi = {
      registerTool: (def: any) => { registered.push(def); }
    } as any;
    const fakeWrapper = (tool: any) => ({ ...tool });
    registerConfiguredProjectTools(
      {} as any, {} as any, fakePi, config, new Set(),
      fakeWrapper, undefined, undefined, { shouldThrottle: () => false } as any, '/tmp', catalog
    );

    expect(registered).toHaveLength(1);
    const toolDef = registered[0];
    // No snippet configured — promptSnippet/promptGuidelines should be absent
    expect(toolDef.promptSnippet).toBeUndefined();
    expect(toolDef.promptGuidelines).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 7. compact listing: describeConfiguredProjectTools uses snippet over description
// ---------------------------------------------------------------------------

describe('compact listing — describeConfiguredProjectTools uses promptSnippet when present', () => {
  it('uses promptSnippet in stable listing when configured', () => {
    const config: HarnessConfig = {
      ...emptyConfig(),
      tools: [{
        name: 'compact_tool',
        type: 'command',
        command: 'echo',
        description: 'Very long full provider schema description for compact_tool that goes on and on.',
        promptSnippet: 'Short snippet.',
      }] as any,
    };
    const listing = describeConfiguredProjectTools(config as any);
    // The listing should use the snippet, not the full description
    expect(listing).toContain('Short snippet.');
    expect(listing).not.toContain('Very long full provider schema description');
  });

  it('uses description in stable listing when no promptSnippet configured', () => {
    const config: HarnessConfig = {
      ...emptyConfig(),
      tools: [{
        name: 'full_desc_tool',
        type: 'command',
        command: 'echo',
        description: 'Full description for full_desc_tool.',
      }] as any,
    };
    const listing = describeConfiguredProjectTools(config as any);
    expect(listing).toContain('Full description for full_desc_tool.');
  });

  it('profile override takes precedence over promptSnippet in stable listing', () => {
    const config: HarnessConfig = {
      ...emptyConfig(),
      settings: {
        ...emptyConfig().settings,
        toolPromptProfiles: {
          compact: [{ tool: 'override_tool', id: 'compact', text: 'Profile override text.' }],
        },
      },
      tools: [{
        name: 'override_tool',
        type: 'command',
        command: 'echo',
        description: 'Full description.',
        promptSnippet: 'Snippet text.',
      }] as any,
    } as any;
    const listing = describeConfiguredProjectTools(config as any, 'compact');
    // Profile override wins over snippet
    expect(listing).toContain('Profile override text.');
    expect(listing).not.toContain('Snippet text.');
  });
});
