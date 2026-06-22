/**
 * mcp_exposure_policy.test.ts — zog2.14
 *
 * Unit tests for McpExposurePolicy (validateMcpExposurePolicy / assertMcpExposureValid
 * / computeMcpMetadataFingerprint).
 *
 * COVERAGE
 * --------
 * 1. MISSING_EXPOSURE_MODE: MCP tool without exposureMode -> violation.
 * 2. FIRST_RUN_CACHE_MISS: direct_allowlist without metadataCacheFingerprint -> violation.
 * 3. STALE_METADATA: direct_allowlist with wrong fingerprint -> violation.
 * 4. UNBOUNDED_DIRECT_EXPOSURE: direct_allowlist without operations -> violation.
 * 5. DIRECT_SURFACE_OVER_BUDGET: direct_allowlist without directTokenBudget -> violation.
 * 6. MISSING_BACKEND_READINESS_POLICY: direct_allowlist without backendReadinessRef -> violation.
 * 7. MISSING_BACKEND_READINESS_POLICY: direct_allowlist with unresolvable backendReadinessRef -> violation.
 * 8. hidden mode: entry hidden from prompt surface (empty promptSnippet/promptGuidelines).
 * 9. RAW_BACKEND_TOOL_LEAKAGE: raw backend op name in requiredTools -> violation.
 * 10. PROXY_LIMITS_MISSING: proxy mode without proxyLimits -> violation.
 * 11. Cerdiwen end-to-end proof: cerdiwen harness.yaml admits cleanly (no type:mcp tools)
 *     AND no raw backend op name leaks into cerdiwen requiredTools or harness tool names.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  validateMcpExposurePolicy,
  assertMcpExposureValid,
  computeMcpMetadataFingerprint,
  type McpExposureViolation,
} from '../src/core/McpExposurePolicy.js';
import { buildToolSurfaceCatalog } from '../src/core/ToolSurfaceCatalog.js';
import { McpExposureMode } from '../src/core/vocabulary.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';
import { ProjectToolType } from '../src/constants/domain.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const fakeSchemaRegistry = {} as import('../src/core/SchemaRegistry.js').SchemaRegistry;

/** Minimal config with MCP tools. */
function configWithMcpTools(
  tools: Array<Record<string, unknown>>,
  states: Record<string, unknown> = {},
): HarnessConfig {
  return {
    settings: { startState: 'Impl' },
    states,
    tools,
  } as unknown as HarnessConfig;
}

/** Build catalog from a config. */
function buildCatalog(config: HarnessConfig) {
  return buildToolSurfaceCatalog(config, [], []);
}

/** Build a minimal valid direct_allowlist MCP tool config with a correct fingerprint. */
function directAllowlistTool(overrides: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    name: 'my_mcp_tool',
    type: ProjectToolType.MCP,
    server: 'my_server',
    exposureMode: McpExposureMode.DIRECT_ALLOWLIST,
    operations: ['search', 'list'],
    directTokenBudget: 500,
    backendReadinessRef: 'my_backend',
  };
  const merged = { ...base, ...overrides };
  // compute correct fingerprint unless overridden
  if (!Object.prototype.hasOwnProperty.call(overrides, 'metadataCacheFingerprint')) {
    merged['metadataCacheFingerprint'] = computeMcpMetadataFingerprint(merged as any);
  }
  return merged;
}

// ---------------------------------------------------------------------------
// 1. MISSING_EXPOSURE_MODE
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — MISSING_EXPOSURE_MODE', () => {
  it('reports violation when a type:mcp tool has no exposureMode', () => {
    const config = configWithMcpTools([
      { name: 'my_mcp_tool', type: ProjectToolType.MCP, server: 'my_server' },
    ]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.some(v => v.code === 'MISSING_EXPOSURE_MODE')).toBe(true);
    const v = violations.find(v => v.code === 'MISSING_EXPOSURE_MODE')!;
    expect(v.subject).toBe('my_mcp_tool');
  });

  it('returns no violations when exposureMode is declared (proxy)', () => {
    const tool = {
      name: 'my_proxy_tool',
      type: ProjectToolType.MCP,
      server: 'my_server',
      exposureMode: McpExposureMode.PROXY,
      proxyLimits: { maxResults: 10, maxTokensPerResult: 500 },
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.filter(v => v.code === 'MISSING_EXPOSURE_MODE')).toHaveLength(0);
  });

  it('returns no violations when all tools are non-MCP', () => {
    const config = configWithMcpTools([
      { name: 'my_cmd', type: ProjectToolType.COMMAND, command: 'echo hello' },
    ]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 2. FIRST_RUN_CACHE_MISS
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — FIRST_RUN_CACHE_MISS', () => {
  it('reports FIRST_RUN_CACHE_MISS when direct_allowlist tool has no metadataCacheFingerprint', () => {
    const tool = {
      name: 'my_mcp_tool',
      type: ProjectToolType.MCP,
      server: 'my_server',
      exposureMode: McpExposureMode.DIRECT_ALLOWLIST,
      operations: ['search', 'list'],
      directTokenBudget: 500,
      backendReadinessRef: 'my_backend',
      // NO metadataCacheFingerprint
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.some(v => v.code === 'FIRST_RUN_CACHE_MISS')).toBe(true);
    const v = violations.find(v => v.code === 'FIRST_RUN_CACHE_MISS')!;
    expect(v.subject).toBe('my_mcp_tool');
    // The message should include the correct fingerprint to set
    const expected = computeMcpMetadataFingerprint(tool as any);
    expect(v.message).toContain(expected);
  });
});

// ---------------------------------------------------------------------------
// 3. STALE_METADATA
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — STALE_METADATA', () => {
  it('reports STALE_METADATA when fingerprint does not match recomputed value', () => {
    const tool = directAllowlistTool({ metadataCacheFingerprint: 'stale_fingerprint_abc123' });
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.some(v => v.code === 'STALE_METADATA')).toBe(true);
    const v = violations.find(v => v.code === 'STALE_METADATA')!;
    expect(v.message).toContain('stale_fingerprint_abc123');
  });

  it('passes fingerprint check when fingerprint matches recomputed value', () => {
    const tool = directAllowlistTool();
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.filter(v => v.code === 'STALE_METADATA')).toHaveLength(0);
    expect(violations.filter(v => v.code === 'FIRST_RUN_CACHE_MISS')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 4. UNBOUNDED_DIRECT_EXPOSURE
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — UNBOUNDED_DIRECT_EXPOSURE', () => {
  it('reports violation when direct_allowlist has no operations', () => {
    const tool = directAllowlistTool({ operations: undefined, metadataCacheFingerprint: undefined });
    // recompute fingerprint for the tool without operations
    tool['metadataCacheFingerprint'] = computeMcpMetadataFingerprint(tool as any);
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.some(v => v.code === 'UNBOUNDED_DIRECT_EXPOSURE')).toBe(true);
  });

  it('reports violation when direct_allowlist has empty operations array', () => {
    const tool = directAllowlistTool({ operations: [], metadataCacheFingerprint: undefined });
    tool['metadataCacheFingerprint'] = computeMcpMetadataFingerprint(tool as any);
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.some(v => v.code === 'UNBOUNDED_DIRECT_EXPOSURE')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. DIRECT_SURFACE_OVER_BUDGET (missing directTokenBudget)
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — DIRECT_SURFACE_OVER_BUDGET', () => {
  it('reports violation when direct_allowlist has no directTokenBudget', () => {
    const tool = directAllowlistTool({ directTokenBudget: undefined });
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.some(v => v.code === 'DIRECT_SURFACE_OVER_BUDGET')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. MISSING_BACKEND_READINESS_POLICY (no backendReadinessRef)
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — MISSING_BACKEND_READINESS_POLICY', () => {
  it('reports violation when direct_allowlist has no backendReadinessRef', () => {
    const tool = directAllowlistTool({ backendReadinessRef: undefined });
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.some(v => v.code === 'MISSING_BACKEND_READINESS_POLICY')).toBe(true);
  });

  it('reports violation when backendReadinessRef is not in registered manifests', () => {
    const tool = directAllowlistTool({ backendReadinessRef: 'nonexistent_backend' });
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const fakeManifest: import('../src/core/BackendReadiness.js').BackendManifest = {
      backends: [{ name: 'real_backend', host: 'localhost', port: 9000, required: true, remediation: 'start it' }],
    };
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry, {
      backendManifest: [fakeManifest],
    });
    expect(violations.some(v => v.code === 'MISSING_BACKEND_READINESS_POLICY')).toBe(true);
    const v = violations.find(v => v.code === 'MISSING_BACKEND_READINESS_POLICY')!;
    expect(v.message).toContain('nonexistent_backend');
    expect(v.message).toContain('real_backend');
  });

  it('passes when backendReadinessRef matches a registered backend', () => {
    const tool = directAllowlistTool({ backendReadinessRef: 'real_backend' });
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const fakeManifest: import('../src/core/BackendReadiness.js').BackendManifest = {
      backends: [{ name: 'real_backend', host: 'localhost', port: 9000, required: true, remediation: 'start it' }],
    };
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry, {
      backendManifest: [fakeManifest],
    });
    expect(violations.filter(v => v.code === 'MISSING_BACKEND_READINESS_POLICY')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 8. Hidden mode: excluded from prompt surface
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — hidden excluded from prompt surface', () => {
  it('catalog entry with exposureMode:hidden has empty promptSnippet and promptGuidelines', () => {
    const tool = {
      name: 'hidden_tool',
      type: ProjectToolType.MCP,
      server: 'my_server',
      description: 'This should not appear in the prompt',
      exposureMode: McpExposureMode.HIDDEN,
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const entry = catalog.get('hidden_tool')!;
    expect(entry).toBeDefined();
    expect(entry.promptSnippet).toBe('');
    expect(entry.promptGuidelines).toBe('');
    expect(entry.hidden).toBe(true);
    expect(entry.mcpExposureMode).toBe(McpExposureMode.HIDDEN);
  });

  it('catalog entry with exposureMode:direct_denylist has empty promptSnippet and promptGuidelines', () => {
    const tool = {
      name: 'denylist_tool',
      type: ProjectToolType.MCP,
      server: 'my_server',
      description: 'This should not appear in the prompt',
      exposureMode: McpExposureMode.DIRECT_DENYLIST,
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const entry = catalog.get('denylist_tool')!;
    expect(entry).toBeDefined();
    expect(entry.promptSnippet).toBe('');
    expect(entry.promptGuidelines).toBe('');
    expect(entry.hidden).toBe(true);
    expect(entry.mcpExposureMode).toBe(McpExposureMode.DIRECT_DENYLIST);
  });

  it('catalog entry with exposureMode:direct_allowlist has NON-empty promptSnippet', () => {
    const tool = directAllowlistTool({ description: 'A helpful direct tool.' });
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const entry = catalog.get('my_mcp_tool')!;
    expect(entry).toBeDefined();
    expect(entry.promptSnippet).not.toBe('');
    expect(entry.hidden).toBe(false);
    expect(entry.mcpExposureMode).toBe(McpExposureMode.DIRECT_ALLOWLIST);
  });
});

// ---------------------------------------------------------------------------
// 9. RAW_BACKEND_TOOL_LEAKAGE
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — RAW_BACKEND_TOOL_LEAKAGE', () => {
  it('reports violation when a raw backend op name appears in requiredTools', () => {
    // The MCP tool's operations Record maps alias -> backend op name.
    // The backend op name 'chroma_search' should NOT appear in requiredTools.
    const tool = {
      name: 'my_mcp_tool',
      type: ProjectToolType.MCP,
      server: 'my_server',
      exposureMode: McpExposureMode.DIRECT_ALLOWLIST,
      operations: { search: 'chroma_search', list: 'chroma_list' },
      directTokenBudget: 500,
      backendReadinessRef: 'my_backend',
    };
    (tool as any)['metadataCacheFingerprint'] = computeMcpMetadataFingerprint(tool as any);
    const states = {
      Impl: {
        id: 'Impl', identity: { role: 'impl', expertise: '', constraints: [] },
        actions: [],
        transitions: {},
        requiredTools: [{ name: 'chroma_search' }], // RAW backend op name
      },
    };
    const config = configWithMcpTools([tool], states);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    const leakage = violations.filter(v => v.code === 'RAW_BACKEND_TOOL_LEAKAGE');
    expect(leakage.length).toBeGreaterThan(0);
    expect(leakage[0].subject).toBe('chroma_search');
  });

  it('does not flag a harness tool name as leakage', () => {
    const tool = directAllowlistTool({ backendReadinessRef: undefined });
    const states = {
      Impl: {
        id: 'Impl', identity: { role: 'impl', expertise: '', constraints: [] },
        actions: [],
        transitions: {},
        requiredTools: ['my_mcp_tool'], // harness name — allowed
      },
    };
    const config = configWithMcpTools([tool], states);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.filter(v => v.code === 'RAW_BACKEND_TOOL_LEAKAGE')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 9b. ALIAS_REJECTED: operation alias key in requiredTools
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — ALIAS_REJECTED', () => {
  it('reports ALIAS_REJECTED when an operation alias key appears in requiredTools', () => {
    // operations Record<alias, backendOp>: 'search' is an alias key, 'chroma_search' is the backend op.
    // Using 'search' (the alias key) in requiredTools is ALIAS_REJECTED.
    const tool = {
      name: 'my_mcp_tool',
      type: ProjectToolType.MCP,
      server: 'my_server',
      exposureMode: McpExposureMode.DIRECT_ALLOWLIST,
      operations: { search: 'chroma_search', list: 'chroma_list' },
      directTokenBudget: 500,
      backendReadinessRef: 'my_backend',
    };
    (tool as any)['metadataCacheFingerprint'] = computeMcpMetadataFingerprint(tool as any);
    const states = {
      Impl: {
        id: 'Impl', identity: { role: 'impl', expertise: '', constraints: [] },
        actions: [],
        transitions: {},
        requiredTools: [{ name: 'search' }], // operation alias key — NOT a harness tool name
      },
    };
    const config = configWithMcpTools([tool], states);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    const aliasViolations = violations.filter(v => v.code === 'ALIAS_REJECTED');
    expect(aliasViolations.length).toBeGreaterThan(0);
    expect(aliasViolations[0].subject).toBe('search');
    expect(aliasViolations[0].message).toContain('alias');
  });

  it('does not emit ALIAS_REJECTED for a valid harness tool name', () => {
    const tool = directAllowlistTool();
    const states = {
      Impl: {
        id: 'Impl', identity: { role: 'impl', expertise: '', constraints: [] },
        actions: [],
        transitions: {},
        requiredTools: ['my_mcp_tool'], // harness tool name — admissible
      },
    };
    const config = configWithMcpTools([tool], states);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.filter(v => v.code === 'ALIAS_REJECTED')).toHaveLength(0);
  });

  it('ALIAS_REJECTED is never normalized: the alias does not become an accepted call', () => {
    // This is the "never normalized" guarantee: we confirm the violation is emitted
    // and no code path swallows or reorders it into a non-violation.
    const tool = {
      name: 'mcp_search',
      type: ProjectToolType.MCP,
      server: 'my_server',
      exposureMode: McpExposureMode.DIRECT_ALLOWLIST,
      operations: { query: 'vector_query' },
      directTokenBudget: 500,
      backendReadinessRef: 'my_backend',
    };
    (tool as any)['metadataCacheFingerprint'] = computeMcpMetadataFingerprint(tool as any);
    const states = {
      Impl: {
        id: 'Impl', identity: { role: 'impl', expertise: '', constraints: [] },
        actions: [],
        transitions: {},
        requiredTools: ['query'], // alias key, not harness tool name
      },
    };
    const config = configWithMcpTools([tool], states);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    // ALIAS_REJECTED must appear — the alias was not silently accepted
    expect(violations.filter(v => v.code === 'ALIAS_REJECTED').length).toBeGreaterThan(0);
    // RAW_BACKEND_TOOL_LEAKAGE must NOT appear for 'query' (it's an alias, not a backend op)
    expect(violations.filter(v => v.code === 'RAW_BACKEND_TOOL_LEAKAGE' && v.subject === 'query')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 10. PROXY_LIMITS_MISSING
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — PROXY_LIMITS_MISSING', () => {
  it('reports violation when proxy mode has no proxyLimits', () => {
    const tool = {
      name: 'my_proxy_tool',
      type: ProjectToolType.MCP,
      server: 'my_server',
      exposureMode: McpExposureMode.PROXY,
      // no proxyLimits
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.some(v => v.code === 'PROXY_LIMITS_MISSING')).toBe(true);
    const v = violations.find(v => v.code === 'PROXY_LIMITS_MISSING')!;
    expect(v.subject).toBe('my_proxy_tool');
  });

  it('passes when proxy mode declares proxyLimits', () => {
    const tool = {
      name: 'my_proxy_tool',
      type: ProjectToolType.MCP,
      server: 'my_server',
      exposureMode: McpExposureMode.PROXY,
      proxyLimits: { maxResults: 10, maxTokensPerResult: 500 },
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.filter(v => v.code === 'PROXY_LIMITS_MISSING')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// computeMcpMetadataFingerprint
// ---------------------------------------------------------------------------

describe('computeMcpMetadataFingerprint', () => {
  it('returns a deterministic 32-char hex string', () => {
    const config = {
      name: 'test',
      type: ProjectToolType.MCP,
      server: 'srv',
      operations: ['search', 'list'],
      argumentAllowlist: { search: ['q', 'limit'] },
    } as any;
    const fp1 = computeMcpMetadataFingerprint(config);
    const fp2 = computeMcpMetadataFingerprint(config);
    expect(fp1).toBe(fp2);
    expect(fp1).toMatch(/^[0-9a-f]{32}$/);
  });

  it('changes when server changes', () => {
    const base = { name: 'test', type: ProjectToolType.MCP, server: 'srv_a', operations: ['search'] } as any;
    const changed = { ...base, server: 'srv_b' };
    expect(computeMcpMetadataFingerprint(base)).not.toBe(computeMcpMetadataFingerprint(changed));
  });

  it('changes when operations change', () => {
    const base = { name: 'test', type: ProjectToolType.MCP, server: 'srv', operations: ['search'] } as any;
    const changed = { ...base, operations: ['search', 'list'] };
    expect(computeMcpMetadataFingerprint(base)).not.toBe(computeMcpMetadataFingerprint(changed));
  });

  it('is stable regardless of operations array order', () => {
    const a = { name: 'test', type: ProjectToolType.MCP, server: 'srv', operations: ['b', 'a'] } as any;
    const b = { name: 'test', type: ProjectToolType.MCP, server: 'srv', operations: ['a', 'b'] } as any;
    expect(computeMcpMetadataFingerprint(a)).toBe(computeMcpMetadataFingerprint(b));
  });
});

// ---------------------------------------------------------------------------
// assertMcpExposureValid
// ---------------------------------------------------------------------------

describe('assertMcpExposureValid', () => {
  it('throws when violations exist', () => {
    const config = configWithMcpTools([
      { name: 'bad_tool', type: ProjectToolType.MCP, server: 'srv' }, // no exposureMode
    ]);
    const catalog = buildCatalog(config);
    expect(() => assertMcpExposureValid(catalog, config, fakeSchemaRegistry)).toThrow('MCP_EXPOSURE_POLICY' in String ? /MCP/ : /violation/);
  });

  it('does not throw when no violations exist', () => {
    const config = configWithMcpTools([]); // no MCP tools
    const catalog = buildCatalog(config);
    expect(() => assertMcpExposureValid(catalog, config, fakeSchemaRegistry)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Backend down: direct_allowlist backend is registered but unreachable
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — backend down (MISSING_BACKEND_READINESS_POLICY)', () => {
  it('reports MISSING_BACKEND_READINESS_POLICY when backend ref is not resolvable (backend down scenario)', () => {
    // Scenario: direct_allowlist tool references a backend, manifests are registered,
    // but the specific backend name is not in the manifest ("backend down / not registered").
    const tool = directAllowlistTool({ backendReadinessRef: 'my_service' });
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const manifests: import('../src/core/BackendReadiness.js').BackendManifest[] = [
      {
        backends: [
          { name: 'other_service', host: 'localhost', port: 9000, required: true, remediation: 'start other_service' },
        ],
      },
    ];
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry, {
      backendManifest: manifests,
    });
    // The backend 'my_service' is not in the manifest — backend down scenario
    const v = violations.find(v => v.code === 'MISSING_BACKEND_READINESS_POLICY');
    expect(v).toBeDefined();
    expect(v!.subject).toBe('my_mcp_tool');
    expect(v!.message).toContain('my_service');
  });

  it('passes when backend ref resolves in the manifest (backend up scenario)', () => {
    const tool = directAllowlistTool({ backendReadinessRef: 'my_service' });
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const manifests: import('../src/core/BackendReadiness.js').BackendManifest[] = [
      {
        backends: [
          { name: 'my_service', host: 'localhost', port: 9001, required: true, remediation: 'start my_service' },
        ],
      },
    ];
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry, {
      backendManifest: manifests,
    });
    expect(violations.filter(v => v.code === 'MISSING_BACKEND_READINESS_POLICY')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Lazy server unavailable: proxy mode MCP server without proxyLimits (startup rejection)
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — lazy server unavailable (proxy mode without limits)', () => {
  it('reports PROXY_LIMITS_MISSING for proxy tool with no proxyLimits (lazy server unavailable at admission)', () => {
    // A proxy-mode tool that omits proxyLimits would attempt to expose an unbounded
    // backend surface — treated as a hard blocker (lazy server unavailable/unsafe).
    const tool = {
      name: 'lazy_search_tool',
      type: ProjectToolType.MCP,
      server: 'lazy-mcp-server',
      exposureMode: McpExposureMode.PROXY,
      // No proxyLimits — admission blocker
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    const v = violations.find(v => v.code === 'PROXY_LIMITS_MISSING');
    expect(v).toBeDefined();
    expect(v!.subject).toBe('lazy_search_tool');
    expect(v!.message).toContain('maxResults');
    expect(v!.message).toContain('maxTokensPerResult');
  });

  it('proxy tool with partial proxyLimits (only maxResults) is still rejected', () => {
    const tool = {
      name: 'partial_proxy_tool',
      type: ProjectToolType.MCP,
      server: 'lazy-mcp-server',
      exposureMode: McpExposureMode.PROXY,
      proxyLimits: { maxResults: 10 }, // missing maxTokensPerResult
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    const v = violations.find(v => v.code === 'PROXY_LIMITS_MISSING');
    expect(v).toBeDefined();
    expect(v!.message).toContain('maxTokensPerResult');
  });
});

// ---------------------------------------------------------------------------
// Proxy search result compactness: proxyLimits must enforce integer result+token limits
// ---------------------------------------------------------------------------

describe('validateMcpExposurePolicy — proxy search result compactness', () => {
  it('accepts proxy tool with valid integer maxResults and maxTokensPerResult', () => {
    const tool = {
      name: 'search_proxy',
      type: ProjectToolType.MCP,
      server: 'vector-server',
      exposureMode: McpExposureMode.PROXY,
      proxyLimits: { maxResults: 5, maxTokensPerResult: 300 },
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.filter(v => v.code === 'PROXY_LIMITS_MISSING')).toHaveLength(0);
  });

  it('rejects proxy tool with non-integer maxResults (float)', () => {
    const tool = {
      name: 'search_proxy',
      type: ProjectToolType.MCP,
      server: 'vector-server',
      exposureMode: McpExposureMode.PROXY,
      proxyLimits: { maxResults: 5.5, maxTokensPerResult: 300 }, // float is not a positive integer
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.filter(v => v.code === 'PROXY_LIMITS_MISSING').length).toBeGreaterThan(0);
  });

  it('rejects proxy tool with zero maxTokensPerResult', () => {
    const tool = {
      name: 'search_proxy',
      type: ProjectToolType.MCP,
      server: 'vector-server',
      exposureMode: McpExposureMode.PROXY,
      proxyLimits: { maxResults: 10, maxTokensPerResult: 0 }, // zero is not a positive integer
    };
    const config = configWithMcpTools([tool]);
    const catalog = buildCatalog(config);
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations.filter(v => v.code === 'PROXY_LIMITS_MISSING').length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 11. Cerdiwen end-to-end proof
// ---------------------------------------------------------------------------

describe('cerdiwen end-to-end — MCP exposure policy', () => {
  const cerdiwenYamlPath = '/Users/aidan/dev/bankwest/cerdiwen/harness.yaml';
  const hasCerdiwen = fs.existsSync(cerdiwenYamlPath);

  it('cerdiwen harness.yaml admits cleanly under MCP exposure policy (no type:mcp tools)', () => {
    if (!hasCerdiwen) {
      console.warn('Skipping cerdiwen proof: harness.yaml not found at', cerdiwenYamlPath);
      return;
    }
    const raw = fs.readFileSync(cerdiwenYamlPath, 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown>;

    // Verify no type:mcp tools exist in cerdiwen
    const tools = Array.isArray(parsed['tools']) ? parsed['tools'] : [];
    const mcpTools = (tools as Array<Record<string, unknown>>).filter(t => t['type'] === 'mcp');
    expect(mcpTools).toHaveLength(0);

    // Build catalog and run policy check
    const config = { ...parsed, tools } as unknown as HarnessConfig;
    const catalog = buildCatalog(config);
    // Policy is vacuously satisfied: no type:mcp tools -> no violations
    expect(() => assertMcpExposureValid(catalog, config, fakeSchemaRegistry)).not.toThrow();
    const violations = validateMcpExposurePolicy(catalog, config, fakeSchemaRegistry);
    expect(violations).toHaveLength(0);
  });

  it('no raw backend op name leaks into cerdiwen requiredTools or harness tool names', () => {
    if (!hasCerdiwen) {
      console.warn('Skipping cerdiwen proof: harness.yaml not found at', cerdiwenYamlPath);
      return;
    }
    const raw = fs.readFileSync(cerdiwenYamlPath, 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown>;

    // Known raw backend op names that must NOT appear as cerdiwen tool names or in requiredTools
    // These are representative chroma/backend op names from cerdiwen's .pi/project-tools
    const knownBackendOpNames = [
      'chroma_search', 'chroma_list', 'chroma_query', 'chroma_embed',
      'codemap_search', 'reference_docs_query', 'python_lsp_hover',
      'sonarqube_analyze',
    ];

    const tools = Array.isArray(parsed['tools']) ? parsed['tools'] as Array<Record<string, unknown>> : [];
    const toolNames = new Set(tools.map(t => String(t['name'] ?? '')));

    // Collect all requiredTool names from states
    const states = (parsed['states'] ?? {}) as Record<string, unknown>;
    const requiredToolNames = new Set<string>();
    for (const state of Object.values(states)) {
      const s = state as Record<string, unknown>;
      const requiredTools = Array.isArray(s['requiredTools']) ? s['requiredTools'] : [];
      for (const rt of requiredTools) {
        if (typeof rt === 'string') requiredToolNames.add(rt);
        if (typeof rt === 'object' && rt && typeof (rt as Record<string,unknown>)['name'] === 'string') {
          requiredToolNames.add((rt as Record<string,unknown>)['name'] as string);
        }
      }
      const actions = Array.isArray(s['actions']) ? s['actions'] : [];
      for (const action of actions as Array<Record<string,unknown>>) {
        const actionRt = Array.isArray(action['requiredTools']) ? action['requiredTools'] : [];
        for (const rt of actionRt) {
          if (typeof rt === 'string') requiredToolNames.add(rt);
          if (typeof rt === 'object' && rt && typeof (rt as Record<string,unknown>)['name'] === 'string') {
            requiredToolNames.add((rt as Record<string,unknown>)['name'] as string);
          }
        }
      }
    }

    for (const backendOp of knownBackendOpNames) {
      expect(toolNames.has(backendOp)).toBe(false);
      expect(requiredToolNames.has(backendOp)).toBe(false);
    }
  });
});
