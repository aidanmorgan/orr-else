/**
 * pi-experiment-qggd.1 — unit tests for the conformance fixture registry.
 *
 * Tests registration + retrieval with FAKE (non-cerdiwen) fixtures only.
 * No cerdiwen tool names appear here — the harness ships zero consumer fixtures.
 */

import { describe, it, expect } from 'vitest';
import {
  conformanceFixtures,
  ConformanceFixtureValidationError,
  validateToolClassificationFixture,
  validateBackendManifestFixture,
  validateSchemaExampleFixture,
  checkToolClassificationCoverage,
  checkSchemaExampleCoverage,
  checkToolSummaryDeclarations,
  type ToolClassificationFixture,
  type BackendManifestFixture,
  type SchemaExampleFixture,
} from '../src/contract.js';
import { createFreshRegistrySet, buildConformanceFixturePort } from '../src/core/ContractRegistrySet.js';

// ---------------------------------------------------------------------------
// Helpers: fake fixtures that contain NO cerdiwen tool/backend/schema names.
// ---------------------------------------------------------------------------

function fakeToolClassification(overrides?: Partial<ToolClassificationFixture>): ToolClassificationFixture {
  return {
    toolName: 'fake_lint_tool',
    evidenceClass: 'VERIFIER_BACKED_SEMANTIC_ARTIFACT',
    expectsVerify: true,
    hasVerifyCallback: true,
    verifyOwner: 'consumer-extension',
    summaryDeclaration: 'summary',
    notes: 'fake tool for qggd.1 tests',
    ...overrides,
  };
}

function fakeBackendManifest(overrides?: Partial<BackendManifestFixture>): BackendManifestFixture {
  return {
    backends: [
      {
        name: 'fake_db',
        host: 'localhost',
        port: 5432,
        required: true,
        remediation: 'docker compose up fake_db',
        description: 'Fake database for testing',
      },
    ],
    ...overrides,
  };
}

function fakeSchemaExample(overrides?: Partial<SchemaExampleFixture>): SchemaExampleFixture {
  return {
    schemaId: 'fake.schema.v1',
    positiveFixtures: [{ label: 'valid', value: { type: 'ok' } }],
    negativeFixtures: [{ label: 'invalid', value: { type: 123 } }],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Registration + retrieval
// ---------------------------------------------------------------------------

describe('conformanceFixtures — registration and retrieval', () => {
  it('registers a ToolClassificationFixture and retrieves it via toolClassifications()', () => {
    const port = buildConformanceFixturePort();
    const fixture = fakeToolClassification({ toolName: 'fake_tool_qggd_reg' });
    port.registerToolClassification(fixture);
    const retrieved = port.toolClassifications();
    expect(retrieved).toHaveLength(1);
    expect(retrieved[0].toolName).toBe('fake_tool_qggd_reg');
    expect(retrieved[0].evidenceClass).toBe('VERIFIER_BACKED_SEMANTIC_ARTIFACT');
  });

  it('registers a BackendManifestFixture and retrieves it via backendManifests()', () => {
    const port = buildConformanceFixturePort();
    const fixture = fakeBackendManifest();
    port.registerBackendManifest(fixture);
    const retrieved = port.backendManifests();
    expect(retrieved).toHaveLength(1);
    expect(retrieved[0].backends[0].name).toBe('fake_db');
  });

  it('registers a SchemaExampleFixture and retrieves it via schemaExamples()', () => {
    const port = buildConformanceFixturePort();
    const fixture = fakeSchemaExample({ schemaId: 'fake.schema.retrieve.v1' });
    port.registerSchemaExample(fixture);
    const retrieved = port.schemaExamples();
    expect(retrieved).toHaveLength(1);
    expect(retrieved[0].schemaId).toBe('fake.schema.retrieve.v1');
    expect(retrieved[0].positiveFixtures).toHaveLength(1);
    expect(retrieved[0].negativeFixtures).toHaveLength(1);
  });

  it('toolClassificationNames() returns registered tool names', () => {
    const port = buildConformanceFixturePort();
    port.registerToolClassification(fakeToolClassification({ toolName: 'tool_a' }));
    port.registerToolClassification(fakeToolClassification({ toolName: 'tool_b' }));
    expect(port.toolClassificationNames()).toEqual(['tool_a', 'tool_b']);
  });

  it('schemaExampleIds() returns registered schema ids', () => {
    const port = buildConformanceFixturePort();
    port.registerSchemaExample(fakeSchemaExample({ schemaId: 'schema.a' }));
    port.registerSchemaExample(fakeSchemaExample({ schemaId: 'schema.b' }));
    expect(port.schemaExampleIds()).toEqual(['schema.a', 'schema.b']);
  });

  it('multiple BackendManifestFixtures are accumulated in order', () => {
    const port = buildConformanceFixturePort();
    port.registerBackendManifest({ backends: [{ name: 'svc_a', port: 3000, required: true, remediation: 'start svc_a' }] });
    port.registerBackendManifest({ backends: [{ name: 'svc_b', port: 3001, required: false, remediation: 'start svc_b' }] });
    const manifests = port.backendManifests();
    expect(manifests).toHaveLength(2);
    expect(manifests[0].backends[0].name).toBe('svc_a');
    expect(manifests[1].backends[0].name).toBe('svc_b');
  });
});

// ---------------------------------------------------------------------------
// Last-wins override semantics (with warn logging)
// ---------------------------------------------------------------------------

describe('conformanceFixtures — last-wins override', () => {
  it('registerToolClassification last-wins: second registration replaces first and warns', () => {
    const warnings: string[] = [];
    const port = buildConformanceFixturePort();
    // Inject a capturing logger via the global singleton (test seam)
    // Since buildConformanceFixturePort doesn't expose withLogger, we use the
    // global singleton for the last-wins warn test.
    const captureLogger = { warn: (m: string) => warnings.push(m) };
    conformanceFixtures.withLogger(captureLogger);

    conformanceFixtures.registerToolClassification(fakeToolClassification({ toolName: 'lastwins_tool_qggd', evidenceClass: 'PRESENCE_ONLY' }));
    conformanceFixtures.registerToolClassification(fakeToolClassification({ toolName: 'lastwins_tool_qggd', evidenceClass: 'CONTROL_PLANE_ACK' }));

    const all = conformanceFixtures.toolClassifications().filter(f => f.toolName === 'lastwins_tool_qggd');
    expect(all).toHaveLength(1);
    expect(all[0].evidenceClass).toBe('CONTROL_PLANE_ACK');
    expect(warnings.some(w => w.includes('lastwins_tool_qggd') && w.toLowerCase().includes('last-wins'))).toBe(true);

    // Reset logger
    conformanceFixtures.withLogger({ warn: () => {} });
  });

  it('registerSchemaExample last-wins: second registration replaces first and warns', () => {
    const warnings: string[] = [];
    conformanceFixtures.withLogger({ warn: (m: string) => warnings.push(m) });

    conformanceFixtures.registerSchemaExample(fakeSchemaExample({ schemaId: 'schema.lastwins.qggd', positiveFixtures: [{ value: 1 }], negativeFixtures: [{ value: 'x' }] }));
    conformanceFixtures.registerSchemaExample(fakeSchemaExample({ schemaId: 'schema.lastwins.qggd', positiveFixtures: [{ value: 2 }], negativeFixtures: [{ value: 'y' }] }));

    const all = conformanceFixtures.schemaExamples().filter(f => f.schemaId === 'schema.lastwins.qggd');
    expect(all).toHaveLength(1);
    expect(all[0].positiveFixtures[0].value).toBe(2);
    expect(warnings.some(w => w.includes('schema.lastwins.qggd') && w.toLowerCase().includes('last-wins'))).toBe(true);

    conformanceFixtures.withLogger({ warn: () => {} });
  });
});

// ---------------------------------------------------------------------------
// Validator: validateToolClassificationFixture
// ---------------------------------------------------------------------------

describe('validateToolClassificationFixture — throws on malformed input', () => {
  it('rejects null', () => {
    expect(() => validateToolClassificationFixture(null)).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects empty toolName', () => {
    expect(() => validateToolClassificationFixture(fakeToolClassification({ toolName: '' }))).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects missing toolName', () => {
    const bad = { ...fakeToolClassification() };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (bad as any).toolName;
    expect(() => validateToolClassificationFixture(bad)).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects invalid evidenceClass', () => {
    expect(() => validateToolClassificationFixture(fakeToolClassification({ evidenceClass: 'INVALID' as never }))).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects non-boolean expectsVerify', () => {
    expect(() => validateToolClassificationFixture({ ...fakeToolClassification(), expectsVerify: 'yes' as never })).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects non-boolean hasVerifyCallback', () => {
    expect(() => validateToolClassificationFixture({ ...fakeToolClassification(), hasVerifyCallback: 1 as never })).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects invalid verifyOwner', () => {
    expect(() => validateToolClassificationFixture(fakeToolClassification({ verifyOwner: 'unknown' as never }))).toThrow(ConformanceFixtureValidationError);
  });

  it('accepts all valid evidenceClass values', () => {
    expect(() => validateToolClassificationFixture(fakeToolClassification({ evidenceClass: 'VERIFIER_BACKED_SEMANTIC_ARTIFACT' }))).not.toThrow();
    expect(() => validateToolClassificationFixture(fakeToolClassification({ evidenceClass: 'CONTROL_PLANE_ACK' }))).not.toThrow();
    expect(() => validateToolClassificationFixture(fakeToolClassification({ evidenceClass: 'PRESENCE_ONLY' }))).not.toThrow();
  });

  it('accepts all valid verifyOwner values', () => {
    expect(() => validateToolClassificationFixture(fakeToolClassification({ verifyOwner: 'harness' }))).not.toThrow();
    expect(() => validateToolClassificationFixture(fakeToolClassification({ verifyOwner: 'consumer-extension' }))).not.toThrow();
    expect(() => validateToolClassificationFixture(fakeToolClassification({ verifyOwner: 'none' }))).not.toThrow();
  });

  it('rejects missing summaryDeclaration', () => {
    const bad = { ...fakeToolClassification() };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (bad as any).summaryDeclaration;
    expect(() => validateToolClassificationFixture(bad)).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects invalid summaryDeclaration value', () => {
    expect(() => validateToolClassificationFixture(fakeToolClassification({ summaryDeclaration: 'both' as never }))).toThrow(ConformanceFixtureValidationError);
  });

  it('accepts summaryDeclaration:"summary"', () => {
    expect(() => validateToolClassificationFixture(fakeToolClassification({ summaryDeclaration: 'summary' }))).not.toThrow();
  });

  it('accepts summaryDeclaration:"none"', () => {
    expect(() => validateToolClassificationFixture(fakeToolClassification({ summaryDeclaration: 'none' }))).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Validator: validateBackendManifestFixture
// ---------------------------------------------------------------------------

describe('validateBackendManifestFixture — throws on malformed input', () => {
  it('rejects null', () => {
    expect(() => validateBackendManifestFixture(null)).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects empty backends array', () => {
    expect(() => validateBackendManifestFixture({ backends: [] })).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects missing backends field', () => {
    expect(() => validateBackendManifestFixture({})).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects backend with empty name', () => {
    expect(() => validateBackendManifestFixture({ backends: [{ name: '', port: 5432, required: true, remediation: 'fix' }] })).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects port out of range (0)', () => {
    expect(() => validateBackendManifestFixture({ backends: [{ name: 'svc', port: 0, required: true, remediation: 'fix' }] })).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects port out of range (65536)', () => {
    expect(() => validateBackendManifestFixture({ backends: [{ name: 'svc', port: 65536, required: true, remediation: 'fix' }] })).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects non-integer port', () => {
    expect(() => validateBackendManifestFixture({ backends: [{ name: 'svc', port: 80.5, required: true, remediation: 'fix' }] })).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects non-boolean required', () => {
    expect(() => validateBackendManifestFixture({ backends: [{ name: 'svc', port: 80, required: 'yes' as never, remediation: 'fix' }] })).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects missing remediation', () => {
    expect(() => validateBackendManifestFixture({ backends: [{ name: 'svc', port: 80, required: true }] })).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects empty remediation', () => {
    expect(() => validateBackendManifestFixture({ backends: [{ name: 'svc', port: 80, required: true, remediation: '' }] })).toThrow(ConformanceFixtureValidationError);
  });

  it('accepts valid port boundaries (1 and 65535)', () => {
    expect(() => validateBackendManifestFixture({ backends: [{ name: 'svc', port: 1, required: true, remediation: 'fix' }] })).not.toThrow();
    expect(() => validateBackendManifestFixture({ backends: [{ name: 'svc', port: 65535, required: false, remediation: 'fix' }] })).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Validator: validateSchemaExampleFixture
// ---------------------------------------------------------------------------

describe('validateSchemaExampleFixture — throws on malformed input', () => {
  it('rejects null', () => {
    expect(() => validateSchemaExampleFixture(null)).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects empty schemaId', () => {
    expect(() => validateSchemaExampleFixture(fakeSchemaExample({ schemaId: '' }))).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects zero positive fixtures', () => {
    expect(() => validateSchemaExampleFixture(fakeSchemaExample({ positiveFixtures: [] }))).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects zero negative fixtures', () => {
    expect(() => validateSchemaExampleFixture(fakeSchemaExample({ negativeFixtures: [] }))).toThrow(ConformanceFixtureValidationError);
  });

  it('rejects missing positiveFixtures', () => {
    const bad = { schemaId: 'x', negativeFixtures: [{ value: 1 }] };
    expect(() => validateSchemaExampleFixture(bad)).toThrow(ConformanceFixtureValidationError);
  });

  it('accepts valid fixture with multiple examples', () => {
    expect(() => validateSchemaExampleFixture({
      schemaId: 'fake.schema.multi',
      positiveFixtures: [{ value: 1 }, { value: 2 }],
      negativeFixtures: [{ label: 'bad', value: null }],
    })).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Generic drift-check scaffolding
// ---------------------------------------------------------------------------

describe('checkToolClassificationCoverage — generic drift check', () => {
  const registeredFixtures: ToolClassificationFixture[] = [
    fakeToolClassification({ toolName: 'tool_x' }),
    fakeToolClassification({ toolName: 'tool_y' }),
  ];

  it('reports no missing/extra when registered matches required exactly', () => {
    const result = checkToolClassificationCoverage(registeredFixtures, ['tool_x', 'tool_y']);
    expect(result.missing).toEqual([]);
    expect(result.extra).toEqual([]);
  });

  it('reports missing tools not in registered set', () => {
    const result = checkToolClassificationCoverage(registeredFixtures, ['tool_x', 'tool_y', 'tool_z']);
    expect(result.missing).toEqual(['tool_z']);
    expect(result.extra).toEqual([]);
  });

  it('reports extra tools in registered but not in required', () => {
    const result = checkToolClassificationCoverage(registeredFixtures, ['tool_x']);
    expect(result.missing).toEqual([]);
    expect(result.extra).toEqual(['tool_y']);
  });

  it('reports both missing and extra when sets diverge', () => {
    const result = checkToolClassificationCoverage(registeredFixtures, ['tool_x', 'tool_z']);
    expect(result.missing).toEqual(['tool_z']);
    expect(result.extra).toEqual(['tool_y']);
  });

  it('handles empty registered set against non-empty required', () => {
    const result = checkToolClassificationCoverage([], ['tool_a', 'tool_b']);
    expect(result.missing).toEqual(['tool_a', 'tool_b']);
    expect(result.extra).toEqual([]);
  });

  it('handles empty required set against non-empty registered', () => {
    const result = checkToolClassificationCoverage(registeredFixtures, []);
    expect(result.missing).toEqual([]);
    expect(result.extra).toContain('tool_x');
    expect(result.extra).toContain('tool_y');
  });
});

describe('checkSchemaExampleCoverage — generic drift check', () => {
  const registeredExamples: SchemaExampleFixture[] = [
    fakeSchemaExample({ schemaId: 'schema.p' }),
    fakeSchemaExample({ schemaId: 'schema.q' }),
  ];

  it('reports no missing/extra when registered matches required exactly', () => {
    const result = checkSchemaExampleCoverage(registeredExamples, ['schema.p', 'schema.q']);
    expect(result.missing).toEqual([]);
    expect(result.extra).toEqual([]);
  });

  it('reports missing schema ids not in registered set', () => {
    const result = checkSchemaExampleCoverage(registeredExamples, ['schema.p', 'schema.q', 'schema.r']);
    expect(result.missing).toEqual(['schema.r']);
    expect(result.extra).toEqual([]);
  });

  it('reports extra schema ids in registered but not in required', () => {
    const result = checkSchemaExampleCoverage(registeredExamples, ['schema.p']);
    expect(result.missing).toEqual([]);
    expect(result.extra).toEqual(['schema.q']);
  });
});

// ---------------------------------------------------------------------------
// checkToolSummaryDeclarations — startup lint for summary declarations
// ---------------------------------------------------------------------------

describe('checkToolSummaryDeclarations — startup lint', () => {
  const summaryTool = fakeToolClassification({ toolName: 'fake_summarized_tool', summaryDeclaration: 'summary' });
  const noneTool = fakeToolClassification({ toolName: 'fake_none_tool', summaryDeclaration: 'none' });

  it('returns empty missingDeclaration when all required tools have registered fixtures', () => {
    const result = checkToolSummaryDeclarations([summaryTool, noneTool], ['fake_summarized_tool', 'fake_none_tool']);
    expect(result.missingDeclaration).toEqual([]);
  });

  it('flags a required tool with no registered fixture (missing-declaration failure)', () => {
    const result = checkToolSummaryDeclarations([summaryTool], ['fake_summarized_tool', 'fake_missing_tool']);
    expect(result.missingDeclaration).toEqual(['fake_missing_tool']);
  });

  it('returns empty missingDeclaration for empty required set', () => {
    const result = checkToolSummaryDeclarations([summaryTool, noneTool], []);
    expect(result.missingDeclaration).toEqual([]);
  });

  it('flags all required tools when no fixtures are registered', () => {
    const result = checkToolSummaryDeclarations([], ['tool_a', 'tool_b']);
    expect(result.missingDeclaration).toEqual(['tool_a', 'tool_b']);
  });

  it('does not flag tools not in the required set (extras are ignored)', () => {
    // Only flag REQUIRED tools with no declaration; extra registered tools are irrelevant
    const result = checkToolSummaryDeclarations([summaryTool, noneTool], ['fake_summarized_tool']);
    expect(result.missingDeclaration).toEqual([]);
  });

  it('one summarized tool + one none tool: both declared, no missing', () => {
    // AC pattern: one 'summary' + one 'none' — both must be present
    const result = checkToolSummaryDeclarations([summaryTool, noneTool], ['fake_summarized_tool', 'fake_none_tool']);
    expect(result.missingDeclaration).toEqual([]);
    expect(summaryTool.summaryDeclaration).toBe('summary');
    expect(noneTool.summaryDeclaration).toBe('none');
  });
});

// ---------------------------------------------------------------------------
// Ship-zero-fixtures guard: no cerdiwen tool/backend names in the registry code
// ---------------------------------------------------------------------------

describe('ship-zero-fixtures guard', () => {
  it('the new fixture registry code contains NO cerdiwen tool names', async () => {
    const CERDIWEN_TOOL_NAMES = [
      'sonarqube', 'python_lsp', 'codemap', 'plan_contract',
      'requirements_schema', 'ast_grep', 'smt_lib', 'reference_docs',
      'CERDIWEN_',
    ];
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.resolve(import.meta.dirname, '..', 'src', 'contract.ts'),
      'utf8'
    );
    // Only check section (6) and (7) — the new conformance fixture sections
    const newSection = src.slice(src.indexOf('// ---------------------------------------------------------------------------\n// (6) Conformance Fixture'));
    for (const name of CERDIWEN_TOOL_NAMES) {
      expect(newSection, `contract.ts section (6)+(7) must not mention "${name}"`).not.toContain(name);
    }
  });
});

// ---------------------------------------------------------------------------
// ContractRegistrySet drains conformanceFixtures (peer to verifier/skeletons/projections)
// ---------------------------------------------------------------------------

describe('ContractRegistrySet — drainFromGlobals copies conformanceFixtures', () => {
  it('drains a globally-registered fake fixture into a fresh per-runtime set', () => {
    // Register a unique fake tool into the global singleton
    const uniqueToolName = `drain_test_tool_${Date.now()}`;
    conformanceFixtures.registerToolClassification(fakeToolClassification({ toolName: uniqueToolName }));

    // Create a fresh per-runtime set and drain globals into it
    const freshSet = createFreshRegistrySet();
    freshSet.drainFromGlobals();

    // The fresh set must now include the globally-registered fixture
    const drained = freshSet.conformanceFixtures.toolClassifications();
    const found = drained.find(f => f.toolName === uniqueToolName);
    expect(found).toBeDefined();
    expect(found?.evidenceClass).toBe('VERIFIER_BACKED_SEMANTIC_ARTIFACT');
  });

  it('drains a globally-registered schema example into a fresh per-runtime set', () => {
    const uniqueSchemaId = `fake.drain.schema.${Date.now()}`;
    conformanceFixtures.registerSchemaExample(fakeSchemaExample({ schemaId: uniqueSchemaId }));

    const freshSet = createFreshRegistrySet();
    freshSet.drainFromGlobals();

    const drained = freshSet.conformanceFixtures.schemaExamples();
    const found = drained.find(f => f.schemaId === uniqueSchemaId);
    expect(found).toBeDefined();
  });

  it('drains a globally-registered backend manifest into a fresh per-runtime set', () => {
    const countBefore = conformanceFixtures.backendManifests().length;
    conformanceFixtures.registerBackendManifest(fakeBackendManifest());

    const freshSet = createFreshRegistrySet();
    freshSet.drainFromGlobals();

    // The fresh set should have at least one manifest (the one we just added)
    expect(freshSet.conformanceFixtures.backendManifests().length).toBeGreaterThan(0);
    // The global count has grown by 1
    expect(conformanceFixtures.backendManifests().length).toBeGreaterThan(countBefore);
  });

  it('fresh set starts with empty conformanceFixtures before drain', () => {
    // A freshly-created set has its own empty fixture store
    const freshSet = createFreshRegistrySet();
    // The fresh set's conformanceFixtures should be empty before drain
    // (we register a unique tool and verify the fresh set doesn't see it before drain)
    const uniqueToolName = `pre_drain_check_${Date.now()}`;
    conformanceFixtures.registerToolClassification(fakeToolClassification({ toolName: uniqueToolName }));

    // Before drain: not present
    expect(freshSet.conformanceFixtures.toolClassifications().find(f => f.toolName === uniqueToolName)).toBeUndefined();

    // After drain: present
    freshSet.drainFromGlobals();
    expect(freshSet.conformanceFixtures.toolClassifications().find(f => f.toolName === uniqueToolName)).toBeDefined();
  });
});
