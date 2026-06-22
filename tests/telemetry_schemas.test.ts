/**
 * telemetry_schemas.test.ts — pi-experiment-dsm2.6
 *
 * Tests for TelemetrySchemas module:
 *   - Schemas are registered in SchemaRegistry
 *   - Positive fixtures accepted, negative fixtures rejected
 *   - Missing correlation/required fields rejected
 *   - Malformed telemetry attributes rejected
 *   - Payload factories stamp schemaId + schemaVersion
 *   - validateTelemetryPayload returns {ok, errors} and never throws
 *   - Bounded dropped-counter increments on failure
 *   - Non-authoritative invariant: no gate/transition/progress module imports telemetry
 *
 * AC1: structured-log and OTel payloads validate with schemaId and validated
 *      correlation fields, and reject missing-correlation / malformed attributes.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  STRUCTURED_LOG_SCHEMA_ID,
  OTEL_SPAN_SCHEMA_ID,
  STRUCTURED_LOG_SCHEMA_VERSION,
  OTEL_SPAN_SCHEMA_VERSION,
  TELEMETRY_BOUNDARY_IDS,
  buildStructuredLogPayload,
  buildOtelSpanPayload,
  validateTelemetryPayload,
  getDroppedCount,
  resetTelemetryCounters,
  TELEMETRY_DIAGNOSTIC_CAP,
} from '../src/core/TelemetrySchemas.js';
import { schemaRegistry } from '../src/core/SchemaRegistry.js';

// ---------------------------------------------------------------------------
// 1. Schema registration
// ---------------------------------------------------------------------------

describe('TelemetrySchemas — schema registration', () => {
  it('registers harness.telemetry.structuredLogRecord in schemaRegistry', () => {
    expect(schemaRegistry.has(STRUCTURED_LOG_SCHEMA_ID)).toBe(true);
  });

  it('registers harness.telemetry.otelSpanRecord in schemaRegistry', () => {
    expect(schemaRegistry.has(OTEL_SPAN_SCHEMA_ID)).toBe(true);
  });

  it('TELEMETRY_BOUNDARY_IDS contains both schema ids', () => {
    expect(TELEMETRY_BOUNDARY_IDS.has(STRUCTURED_LOG_SCHEMA_ID)).toBe(true);
    expect(TELEMETRY_BOUNDARY_IDS.has(OTEL_SPAN_SCHEMA_ID)).toBe(true);
    expect(TELEMETRY_BOUNDARY_IDS.size).toBe(2);
  });

  it('structuredLogRecord entry has replayPolicy NONE', () => {
    const entry = schemaRegistry.getEntry(STRUCTURED_LOG_SCHEMA_ID);
    expect(entry.replayPolicy).toBe('NONE');
  });

  it('otelSpanRecord entry has replayPolicy NONE', () => {
    const entry = schemaRegistry.getEntry(OTEL_SPAN_SCHEMA_ID);
    expect(entry.replayPolicy).toBe('NONE');
  });

  it('both schemas have named_extension_map unknownPropertyPolicy', () => {
    for (const id of [STRUCTURED_LOG_SCHEMA_ID, OTEL_SPAN_SCHEMA_ID]) {
      const entry = schemaRegistry.getEntry(id);
      expect(typeof entry.unknownPropertyPolicy).toBe('object');
      const pol = entry.unknownPropertyPolicy as { kind: string };
      expect(pol.kind).toBe('named_extension_map');
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Positive fixtures — must accept valid payloads
// ---------------------------------------------------------------------------

describe('TelemetrySchemas — positive fixture acceptance', () => {
  it('structuredLogRecord: all positive fixtures accepted', () => {
    const entry = schemaRegistry.getEntry(STRUCTURED_LOG_SCHEMA_ID);
    const validate = schemaRegistry.getValidator(STRUCTURED_LOG_SCHEMA_ID);
    for (const fixture of entry.positiveFixtures) {
      const ok = validate(fixture.value);
      expect(ok, `fixture "${fixture.label}" should be accepted`).toBe(true);
    }
  });

  it('otelSpanRecord: all positive fixtures accepted', () => {
    const entry = schemaRegistry.getEntry(OTEL_SPAN_SCHEMA_ID);
    const validate = schemaRegistry.getValidator(OTEL_SPAN_SCHEMA_ID);
    for (const fixture of entry.positiveFixtures) {
      const ok = validate(fixture.value);
      expect(ok, `fixture "${fixture.label}" should be accepted`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Negative fixtures — must reject invalid payloads
// ---------------------------------------------------------------------------

describe('TelemetrySchemas — negative fixture rejection', () => {
  it('structuredLogRecord: every negative fixture is rejected by the validator', () => {
    const entry = schemaRegistry.getEntry(STRUCTURED_LOG_SCHEMA_ID);
    const validate = schemaRegistry.getValidator(STRUCTURED_LOG_SCHEMA_ID);
    let anyRejected = false;
    for (const fixture of entry.negativeFixtures) {
      if (!validate(fixture.value)) {
        anyRejected = true;
      }
    }
    expect(anyRejected, 'at least one negative fixture must be rejected').toBe(true);
    // Also verify ALL are rejected
    for (const fixture of entry.negativeFixtures) {
      expect(validate(fixture.value), `fixture "${fixture.label}" should be REJECTED`).toBe(false);
    }
  });

  it('otelSpanRecord: every negative fixture is rejected by the validator', () => {
    const entry = schemaRegistry.getEntry(OTEL_SPAN_SCHEMA_ID);
    const validate = schemaRegistry.getValidator(OTEL_SPAN_SCHEMA_ID);
    for (const fixture of entry.negativeFixtures) {
      expect(validate(fixture.value), `fixture "${fixture.label}" should be REJECTED`).toBe(false);
    }
  });

  it('structuredLogRecord: rejects missing schemaId (required field)', () => {
    const validate = schemaRegistry.getValidator(STRUCTURED_LOG_SCHEMA_ID);
    const bad = {
      schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
      level: 'info',
      component: 'Test',
      message: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
    };
    expect(validate(bad)).toBe(false);
  });

  it('structuredLogRecord: rejects malformed correlation field (empty runId)', () => {
    const validate = schemaRegistry.getValidator(STRUCTURED_LOG_SCHEMA_ID);
    const bad = {
      schemaId: STRUCTURED_LOG_SCHEMA_ID,
      schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
      level: 'info',
      component: 'Test',
      message: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
      runId: '', // empty string violates pattern
    };
    expect(validate(bad)).toBe(false);
  });

  it('structuredLogRecord: rejects wrong-typed beadId (number instead of string)', () => {
    const validate = schemaRegistry.getValidator(STRUCTURED_LOG_SCHEMA_ID);
    const bad = {
      schemaId: STRUCTURED_LOG_SCHEMA_ID,
      schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
      level: 'info',
      component: 'Test',
      message: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
      beadId: 12345, // must be string
    };
    expect(validate(bad)).toBe(false);
  });

  it('otelSpanRecord: rejects missing traceId', () => {
    const validate = schemaRegistry.getValidator(OTEL_SPAN_SCHEMA_ID);
    const bad = {
      schemaId: OTEL_SPAN_SCHEMA_ID,
      schemaVersion: OTEL_SPAN_SCHEMA_VERSION,
      spanId: 'def456',
      name: 'test',
      kind: 1,
      startTimeUnixNano: '1700000000000000000',
      endTimeUnixNano: '1700000001000000000',
      status: { code: 1 },
    };
    expect(validate(bad)).toBe(false);
  });

  it('otelSpanRecord: rejects malformed orr_else.bead_id (number instead of string)', () => {
    const validate = schemaRegistry.getValidator(OTEL_SPAN_SCHEMA_ID);
    const bad = {
      schemaId: OTEL_SPAN_SCHEMA_ID,
      schemaVersion: OTEL_SPAN_SCHEMA_VERSION,
      traceId: 'abc123',
      spanId: 'def456',
      name: 'test',
      kind: 1,
      startTimeUnixNano: '1700000000000000000',
      endTimeUnixNano: '1700000001000000000',
      status: { code: 1 },
      attributes: {
        'orr_else.bead_id': 99999, // must be string
      },
    };
    expect(validate(bad)).toBe(false);
  });

  it('otelSpanRecord: rejects wrong schemaId const', () => {
    const validate = schemaRegistry.getValidator(OTEL_SPAN_SCHEMA_ID);
    const bad = {
      schemaId: 'harness.telemetry.wrong',
      schemaVersion: OTEL_SPAN_SCHEMA_VERSION,
      traceId: 'abc123',
      spanId: 'def456',
      name: 'test',
      kind: 1,
      startTimeUnixNano: '1700000000000000000',
      endTimeUnixNano: '1700000001000000000',
      status: { code: 1 },
    };
    expect(validate(bad)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. Payload factories — stamp schemaId + schemaVersion
// ---------------------------------------------------------------------------

describe('TelemetrySchemas — payload factories', () => {
  it('buildStructuredLogPayload stamps schemaId', () => {
    const payload = buildStructuredLogPayload({
      level: 'info',
      component: 'Test',
      message: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    expect(payload['schemaId']).toBe(STRUCTURED_LOG_SCHEMA_ID);
  });

  it('buildStructuredLogPayload stamps schemaVersion', () => {
    const payload = buildStructuredLogPayload({
      level: 'info',
      component: 'Test',
      message: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    expect(payload['schemaVersion']).toBe(STRUCTURED_LOG_SCHEMA_VERSION);
  });

  it('buildStructuredLogPayload produces a valid payload (accepted by validator)', () => {
    const payload = buildStructuredLogPayload({
      level: 'info',
      component: 'Test',
      message: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    const validate = schemaRegistry.getValidator(STRUCTURED_LOG_SCHEMA_ID);
    expect(validate(payload)).toBe(true);
  });

  it('buildStructuredLogPayload passes through correlation fields', () => {
    const payload = buildStructuredLogPayload({
      level: 'info',
      component: 'Test',
      message: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
      beadId: 'bead-001',
      stateId: 'Planning',
    });
    expect(payload['beadId']).toBe('bead-001');
    expect(payload['stateId']).toBe('Planning');
  });

  it('buildOtelSpanPayload stamps schemaId', () => {
    const payload = buildOtelSpanPayload({
      traceId: 'abc123',
      spanId: 'def456',
      name: 'test',
      kind: 1,
      startTimeUnixNano: '1700000000000000000',
      endTimeUnixNano: '1700000001000000000',
      status: { code: 1 },
    });
    expect(payload['schemaId']).toBe(OTEL_SPAN_SCHEMA_ID);
  });

  it('buildOtelSpanPayload stamps schemaVersion', () => {
    const payload = buildOtelSpanPayload({
      traceId: 'abc123',
      spanId: 'def456',
      name: 'test',
      kind: 1,
      startTimeUnixNano: '1700000000000000000',
      endTimeUnixNano: '1700000001000000000',
      status: { code: 1 },
    });
    expect(payload['schemaVersion']).toBe(OTEL_SPAN_SCHEMA_VERSION);
  });

  it('buildOtelSpanPayload produces a valid payload (accepted by validator)', () => {
    const payload = buildOtelSpanPayload({
      traceId: 'abc123def456abc123def456abc12345',
      spanId: 'aabb1122ccdd3344',
      name: 'test.span',
      kind: 1,
      startTimeUnixNano: '1700000000000000000',
      endTimeUnixNano: '1700000001000000000',
      status: { code: 1 },
    });
    const validate = schemaRegistry.getValidator(OTEL_SPAN_SCHEMA_ID);
    expect(validate(payload)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. validateTelemetryPayload — never throws, returns {ok, errors}
// ---------------------------------------------------------------------------

describe('TelemetrySchemas — validateTelemetryPayload', () => {
  beforeEach(() => {
    resetTelemetryCounters(STRUCTURED_LOG_SCHEMA_ID);
    resetTelemetryCounters(OTEL_SPAN_SCHEMA_ID);
  });

  it('returns {ok: true} for a valid structured-log payload', () => {
    const payload = buildStructuredLogPayload({
      level: 'info',
      component: 'Test',
      message: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    const result = validateTelemetryPayload(STRUCTURED_LOG_SCHEMA_ID, payload);
    expect(result.ok).toBe(true);
  });

  it('returns {ok: false, errors} for a malformed payload', () => {
    const result = validateTelemetryPayload(STRUCTURED_LOG_SCHEMA_ID, {
      // missing all required fields
      someRandomKey: 'value',
    });
    expect(result.ok).toBe(false);
    expect(Array.isArray(result.errors)).toBe(true);
    expect((result.errors?.length ?? 0)).toBeGreaterThan(0);
  });

  it('never throws for an unknown schemaId', () => {
    expect(() =>
      validateTelemetryPayload('harness.telemetry.nonExistent', { foo: 'bar' })
    ).not.toThrow();
    const result = validateTelemetryPayload('harness.telemetry.nonExistent', { foo: 'bar' });
    expect(result.ok).toBe(false);
  });

  it('never throws for a null payload', () => {
    expect(() =>
      validateTelemetryPayload(STRUCTURED_LOG_SCHEMA_ID, null)
    ).not.toThrow();
  });

  it('never throws for undefined payload', () => {
    expect(() =>
      validateTelemetryPayload(STRUCTURED_LOG_SCHEMA_ID, undefined)
    ).not.toThrow();
  });

  it('increments dropped counter on validation failure', () => {
    const before = getDroppedCount(STRUCTURED_LOG_SCHEMA_ID);
    validateTelemetryPayload(STRUCTURED_LOG_SCHEMA_ID, { invalid: true });
    const after = getDroppedCount(STRUCTURED_LOG_SCHEMA_ID);
    expect(after).toBe(before + 1);
  });

  it('does not increment dropped counter on validation success', () => {
    const payload = buildStructuredLogPayload({
      level: 'info',
      component: 'Test',
      message: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    const before = getDroppedCount(STRUCTURED_LOG_SCHEMA_ID);
    validateTelemetryPayload(STRUCTURED_LOG_SCHEMA_ID, payload);
    expect(getDroppedCount(STRUCTURED_LOG_SCHEMA_ID)).toBe(before);
  });

  it('TELEMETRY_DIAGNOSTIC_CAP is a positive bounded number', () => {
    expect(typeof TELEMETRY_DIAGNOSTIC_CAP).toBe('number');
    expect(TELEMETRY_DIAGNOSTIC_CAP).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 6. Non-authoritative invariant — no gate/transition/progress module imports telemetry
// ---------------------------------------------------------------------------

describe('TelemetrySchemas — non-authoritative invariant (static import guard)', () => {
  const gateFiles = [
    'src/core/VerifierGate.ts',
    'src/core/CoordinatorVerifierGate.ts',
    'src/core/V2GateAggregator.ts',
    'src/core/RequiredToolResolver.ts',
    'src/core/ProgressManager.ts',
  ];

  const worktreeRoot = path.resolve(import.meta.dirname, '..');

  for (const relFile of gateFiles) {
    it(`${relFile} does NOT import HarnessLogQuery, OtelSpanQuery, or TelemetrySchemas`, () => {
      const filePath = path.join(worktreeRoot, relFile);
      if (!fs.existsSync(filePath)) return; // skip if file doesn't exist
      const content = fs.readFileSync(filePath, 'utf8');
      expect(content).not.toMatch(/HarnessLogQuery|OtelSpanQuery|TelemetrySchemas/);
    });
  }
});

// ---------------------------------------------------------------------------
// 7. Boundary inventory coverage — telemetry schema ids appear in inventory
// ---------------------------------------------------------------------------

describe('TelemetrySchemas — boundary inventory coverage', () => {
  it('structuredLogRecord is covered in boundary inventory with STRUCTURED_LOG category', async () => {
    const { buildBoundaryConformanceInventory } = await import('../src/core/BoundaryConformanceInventory.js');
    const { schemaRegistry: reg } = await import('../src/core/SchemaRegistry.js');
    const { buildToolSurfaceCatalog } = await import('../src/core/ToolSurfaceCatalog.js');

    const emptyConfig = {
      version: 1,
      settings: { startState: 'Planning', worktreePolicy: { default: 'always' } },
      states: {},
      tools: [],
    } as any;
    const catalog = buildToolSurfaceCatalog(emptyConfig, [], []);
    const inv = buildBoundaryConformanceInventory(emptyConfig, catalog, reg);

    const entry = inv.find(e => e.schemaId === STRUCTURED_LOG_SCHEMA_ID);
    expect(entry).toBeDefined();
    expect(entry?.category).toBe('STRUCTURED_LOG');
  });

  it('otelSpanRecord is covered in boundary inventory with OTEL_PAYLOAD category', async () => {
    const { buildBoundaryConformanceInventory } = await import('../src/core/BoundaryConformanceInventory.js');
    const { schemaRegistry: reg } = await import('../src/core/SchemaRegistry.js');
    const { buildToolSurfaceCatalog } = await import('../src/core/ToolSurfaceCatalog.js');

    const emptyConfig = {
      version: 1,
      settings: { startState: 'Planning', worktreePolicy: { default: 'always' } },
      states: {},
      tools: [],
    } as any;
    const catalog = buildToolSurfaceCatalog(emptyConfig, [], []);
    const inv = buildBoundaryConformanceInventory(emptyConfig, catalog, reg);

    const entry = inv.find(e => e.schemaId === OTEL_SPAN_SCHEMA_ID);
    expect(entry).toBeDefined();
    expect(entry?.category).toBe('OTEL_PAYLOAD');
  });
});
