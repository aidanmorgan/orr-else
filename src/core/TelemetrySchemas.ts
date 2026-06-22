/**
 * TelemetrySchemas — pi-experiment-dsm2.6
 *
 * PURPOSE
 * -------
 * Defines and registers JSON Schemas for structured-log and OTel telemetry
 * payloads in the harness SchemaRegistry.
 *
 * TELEMETRY IS NON-AUTHORITATIVE
 * --------------------------------
 * These schemas describe DERIVED, observability-only payloads. They MUST NOT:
 *   - feed a verifier gate, state transition, or requiredTool satisfaction check
 *   - be used as authority for progress claims
 *   - ever throw on the emit path (malformed → drop + bounded counter)
 *
 * The validated correlation fields (runId, beadId, stateId, etc.) are type-
 * validated only. Their values derive from validated domain events / boundary
 * objects — never from free-text parsing or LLM output.
 *
 * SCHEMAS REGISTERED
 * ------------------
 *   harness.telemetry.structuredLogRecord — winston JSON log records
 *   harness.telemetry.otelSpanRecord      — OTel JSONL span records
 *
 * EXPORTS
 * -------
 *   TELEMETRY_BOUNDARY_IDS     — set of registered schema ids
 *   STRUCTURED_LOG_SCHEMA_ID   — id constant for the log record schema
 *   OTEL_SPAN_SCHEMA_ID        — id constant for the OTel span schema
 *   buildStructuredLogPayload  — factory that stamps schemaId+version
 *   buildOtelSpanPayload       — factory that stamps schemaId+version
 *   validateTelemetryPayload   — validates a payload; returns {ok, errors} — NEVER throws
 */

import { schemaRegistry, type SchemaRegistryEntry } from './SchemaRegistry.js';

// ---------------------------------------------------------------------------
// Schema id constants
// ---------------------------------------------------------------------------

export const STRUCTURED_LOG_SCHEMA_ID = 'harness.telemetry.structuredLogRecord';
export const OTEL_SPAN_SCHEMA_ID = 'harness.telemetry.otelSpanRecord';
export const STRUCTURED_LOG_SCHEMA_VERSION = '1.0.0';
export const OTEL_SPAN_SCHEMA_VERSION = '1.0.0';

// ---------------------------------------------------------------------------
// Correlation field pattern (UUIDv7 or generic non-empty string)
// ---------------------------------------------------------------------------

/** Pattern for optional correlation id fields (non-empty string, relaxed). */
const CORRELATION_PATTERN = '^.{1,256}$';

// ---------------------------------------------------------------------------
// harness.telemetry.structuredLogRecord — winston structured-log record schema
//
// Required: schemaId (const), schemaVersion, level, component, message, timestamp.
// Optional: correlation fields (runId, restartId, beadId, stateId, actionId,
//   toolInvocationId, eventId) — OPTIONAL but type+pattern-validated when present.
// Open: additionalProperties (open for winston metadata) with named_extension_map.
//
// replayPolicy: NONE   — logs are not on any replay path
// compatibilityPolicy: ADDITIVE_ONLY
// ---------------------------------------------------------------------------

const structuredLogRecordSchema: SchemaRegistryEntry = {
  id: STRUCTURED_LOG_SCHEMA_ID,
  version: STRUCTURED_LOG_SCHEMA_VERSION,
  owner: 'src/core/TelemetrySchemas.ts',
  replayPolicy: 'NONE',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  // Winston log records carry open metadata fields — declare as named_extension_map.
  unknownPropertyPolicy: {
    kind: 'named_extension_map',
    valueSchemaId: STRUCTURED_LOG_SCHEMA_ID,
    replayImpact: 'NONE',
  },
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    // Open for winston metadata fields (named_extension_map)
    additionalProperties: true, // unknownPropertyPolicy: named_extension_map
    required: ['schemaId', 'schemaVersion', 'level', 'component', 'message', 'timestamp'],
    properties: {
      schemaId: { type: 'string', const: STRUCTURED_LOG_SCHEMA_ID },
      schemaVersion: { type: 'string', const: STRUCTURED_LOG_SCHEMA_VERSION },
      level: { type: 'string', minLength: 1 },
      component: { type: 'string', minLength: 1 },
      message: { type: 'string' },
      timestamp: { type: 'string', minLength: 1 },
      // Optional correlation fields — type+pattern validated when present (non-authoritative)
      runId:             { type: 'string', pattern: CORRELATION_PATTERN },
      restartId:         { type: 'string', pattern: CORRELATION_PATTERN },
      beadId:            { type: 'string', pattern: CORRELATION_PATTERN },
      stateId:           { type: 'string', pattern: CORRELATION_PATTERN },
      actionId:          { type: 'string', pattern: CORRELATION_PATTERN },
      toolInvocationId:  { type: 'string', pattern: CORRELATION_PATTERN },
      eventId:           { type: 'string', pattern: CORRELATION_PATTERN },
    },
  },
  positiveFixtures: [
    {
      label: 'minimal valid structured log record',
      value: {
        schemaId: STRUCTURED_LOG_SCHEMA_ID,
        schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
        level: 'info',
        component: 'Observability',
        message: 'Initialized OpenTelemetry observability',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    },
    {
      label: 'log record with all optional correlation fields',
      value: {
        schemaId: STRUCTURED_LOG_SCHEMA_ID,
        schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
        level: 'warn',
        component: 'FlowManager',
        message: 'Transition blocked',
        timestamp: '2026-01-01T00:00:00.000Z',
        runId: 'run-abc123',
        restartId: 'restart-001',
        beadId: 'bead-abc',
        stateId: 'Planning',
        actionId: 'formulate-plan',
        toolInvocationId: '01935c28-1234-7abc-def0-123456789abc',
        eventId: 'evt-001',
        // Extra metadata field — allowed by named_extension_map
        pid: 12345,
      },
    },
  ],
  negativeFixtures: [
    {
      label: 'missing required schemaId field',
      value: {
        schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
        level: 'info',
        component: 'Test',
        message: 'hello',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    },
    {
      label: 'schemaId const mismatch (wrong value rejects)',
      value: {
        schemaId: 'harness.telemetry.wrongSchema',
        schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
        level: 'info',
        component: 'Test',
        message: 'hello',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    },
    {
      label: 'runId present but empty string (pattern violation)',
      value: {
        schemaId: STRUCTURED_LOG_SCHEMA_ID,
        schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
        level: 'info',
        component: 'Test',
        message: 'hello',
        timestamp: '2026-01-01T00:00:00.000Z',
        runId: '', // pattern requires at least 1 char
      },
    },
    {
      label: 'beadId present but wrong type (number instead of string)',
      value: {
        schemaId: STRUCTURED_LOG_SCHEMA_ID,
        schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
        level: 'info',
        component: 'Test',
        message: 'hello',
        timestamp: '2026-01-01T00:00:00.000Z',
        beadId: 12345, // must be string when present
      },
    },
  ],
};

// ---------------------------------------------------------------------------
// harness.telemetry.otelSpanRecord — OTel JSONL span record schema
//
// Required: schemaId (const), schemaVersion, traceId, spanId, name, kind,
//   startTimeUnixNano, endTimeUnixNano, status.
// Optional: orr_else.* correlation attributes validated when present.
// Closed: additionalProperties false (OTel span records have a defined shape).
//
// replayPolicy: NONE   — OTel spans are not on any replay path
// compatibilityPolicy: ADDITIVE_ONLY
// ---------------------------------------------------------------------------

const otelSpanRecordSchema: SchemaRegistryEntry = {
  id: OTEL_SPAN_SCHEMA_ID,
  version: OTEL_SPAN_SCHEMA_VERSION,
  owner: 'src/core/TelemetrySchemas.ts',
  replayPolicy: 'NONE',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  // OTel span records are open (carry resource/instrumentationScope/events/attributes)
  unknownPropertyPolicy: {
    kind: 'named_extension_map',
    valueSchemaId: OTEL_SPAN_SCHEMA_ID,
    replayImpact: 'NONE',
  },
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    // Open for OTel span fields (events, resource, instrumentationScope, attributes)
    additionalProperties: true, // unknownPropertyPolicy: named_extension_map
    required: [
      'schemaId', 'schemaVersion',
      'traceId', 'spanId', 'name', 'kind',
      'startTimeUnixNano', 'endTimeUnixNano', 'status',
    ],
    properties: {
      schemaId:            { type: 'string', const: OTEL_SPAN_SCHEMA_ID },
      schemaVersion:       { type: 'string', const: OTEL_SPAN_SCHEMA_VERSION },
      traceId:             { type: 'string', minLength: 1 },
      spanId:              { type: 'string', minLength: 1 },
      parentSpanId:        { type: 'string', minLength: 1 },
      name:                { type: 'string', minLength: 1 },
      kind:                { type: 'number' },
      startTimeUnixNano:   { type: 'string', minLength: 1 },
      endTimeUnixNano:     { type: 'string', minLength: 1 },
      durationUnixNano:    { type: 'string', minLength: 1 },
      status: {
        type: 'object',
        additionalProperties: true,
      },
      // attributes: open object (OTel attribute bag)
      attributes: {
        type: 'object',
        additionalProperties: true,
        // Validate orr_else.* correlation attributes when present
        properties: {
          'orr_else.bead_id':            { type: 'string', pattern: CORRELATION_PATTERN },
          'orr_else.state_id':           { type: 'string', pattern: CORRELATION_PATTERN },
          'orr_else.action_id':          { type: 'string', pattern: CORRELATION_PATTERN },
          'orr_else.worker_id':          { type: 'string', pattern: CORRELATION_PATTERN },
          'orr_else.tool_invocation_id': { type: 'string', pattern: CORRELATION_PATTERN },
        },
      },
    },
  },
  positiveFixtures: [
    {
      label: 'minimal valid OTel span record',
      value: {
        schemaId: OTEL_SPAN_SCHEMA_ID,
        schemaVersion: OTEL_SPAN_SCHEMA_VERSION,
        traceId: 'abc123def456abc123def456abc12345',
        spanId: 'aabb1122ccdd3344',
        name: 'harness.session',
        kind: 1,
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000001000000000',
        status: { code: 1 },
      },
    },
    {
      label: 'OTel span record with orr_else correlation attributes',
      value: {
        schemaId: OTEL_SPAN_SCHEMA_ID,
        schemaVersion: OTEL_SPAN_SCHEMA_VERSION,
        traceId: 'abc123def456abc123def456abc12345',
        spanId: 'aabb1122ccdd3344',
        parentSpanId: 'bbcc2233ddee4455',
        name: 'harness.tool.invocation',
        kind: 1,
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000001000000000',
        durationUnixNano: '1000000000',
        status: { code: 1 },
        attributes: {
          'orr_else.bead_id': 'bead-abc',
          'orr_else.state_id': 'Planning',
          'orr_else.action_id': 'formulate-plan',
          'orr_else.worker_id': 'worker-1',
          'orr_else.tool_invocation_id': '01935c28-1234-7abc-def0-123456789abc',
          'service.name': 'orr-else',
        },
        events: [],
        resource: { 'service.name': 'orr-else' },
      },
    },
  ],
  negativeFixtures: [
    {
      label: 'missing required schemaId field',
      value: {
        schemaVersion: OTEL_SPAN_SCHEMA_VERSION,
        traceId: 'abc123',
        spanId: 'def456',
        name: 'test.span',
        kind: 1,
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000001000000000',
        status: { code: 1 },
      },
    },
    {
      label: 'schemaId const mismatch (wrong value)',
      value: {
        schemaId: 'harness.telemetry.wrongSchema',
        schemaVersion: OTEL_SPAN_SCHEMA_VERSION,
        traceId: 'abc123',
        spanId: 'def456',
        name: 'test.span',
        kind: 1,
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000001000000000',
        status: { code: 1 },
      },
    },
    {
      label: 'orr_else.bead_id present but wrong type (number instead of string)',
      value: {
        schemaId: OTEL_SPAN_SCHEMA_ID,
        schemaVersion: OTEL_SPAN_SCHEMA_VERSION,
        traceId: 'abc123',
        spanId: 'def456',
        name: 'test.span',
        kind: 1,
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000001000000000',
        status: { code: 1 },
        attributes: {
          'orr_else.bead_id': 99999, // must be string
        },
      },
    },
    {
      label: 'missing required traceId',
      value: {
        schemaId: OTEL_SPAN_SCHEMA_ID,
        schemaVersion: OTEL_SPAN_SCHEMA_VERSION,
        spanId: 'def456',
        name: 'test.span',
        kind: 1,
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000001000000000',
        status: { code: 1 },
      },
    },
  ],
};

// ---------------------------------------------------------------------------
// Register schemas at module import time (side-effect registration)
// ---------------------------------------------------------------------------

schemaRegistry.register(structuredLogRecordSchema);
schemaRegistry.register(otelSpanRecordSchema);

// ---------------------------------------------------------------------------
// Boundary ID set — union into knownSchemaInventory in extension.ts
// ---------------------------------------------------------------------------

/**
 * The set of telemetry schema ids registered by this module.
 * Union this into knownSchemaInventory in extension.ts assertSchemaRegistryValid call.
 */
export const TELEMETRY_BOUNDARY_IDS: ReadonlySet<string> = new Set<string>([
  STRUCTURED_LOG_SCHEMA_ID,
  OTEL_SPAN_SCHEMA_ID,
]);

// ---------------------------------------------------------------------------
// Payload factories — stamp schemaId + schemaVersion onto a telemetry payload
// ---------------------------------------------------------------------------

/**
 * Build a structured-log telemetry payload, stamping schemaId and schemaVersion.
 * Call validateTelemetryPayload after building to check validity before emit.
 */
export function buildStructuredLogPayload(
  fields: {
    level: string;
    component: string;
    message: string;
    timestamp: string;
    runId?: string;
    restartId?: string;
    beadId?: string;
    stateId?: string;
    actionId?: string;
    toolInvocationId?: string;
    eventId?: string;
    [key: string]: unknown;
  }
): Record<string, unknown> {
  return {
    schemaId: STRUCTURED_LOG_SCHEMA_ID,
    schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
    ...fields,
  };
}

/**
 * Build an OTel span telemetry payload, stamping schemaId and schemaVersion.
 * Call validateTelemetryPayload after building to check validity before emit.
 */
export function buildOtelSpanPayload(
  fields: {
    traceId: string;
    spanId: string;
    name: string;
    kind: number;
    startTimeUnixNano: string;
    endTimeUnixNano: string;
    status: Record<string, unknown>;
    parentSpanId?: string;
    durationUnixNano?: string;
    attributes?: Record<string, unknown>;
    [key: string]: unknown;
  }
): Record<string, unknown> {
  return {
    schemaId: OTEL_SPAN_SCHEMA_ID,
    schemaVersion: OTEL_SPAN_SCHEMA_VERSION,
    ...fields,
  };
}

// ---------------------------------------------------------------------------
// Bounded validation helper
//
// Returns {ok: true} or {ok: false, errors: string[]}.
// NEVER throws — malformed telemetry is drop/quarantine, not crash.
// ---------------------------------------------------------------------------

export interface TelemetryValidationResult {
  readonly ok: boolean;
  readonly errors?: readonly string[];
}

/** Bounded dropped-telemetry counters (module-level, reset only at process restart). */
const _droppedCounters: Record<string, number> = {
  [STRUCTURED_LOG_SCHEMA_ID]: 0,
  [OTEL_SPAN_SCHEMA_ID]: 0,
};

/** Maximum bounded diagnostic messages per schema id (prevents unbounded log flood). */
export const TELEMETRY_DIAGNOSTIC_CAP = 100;

const _diagnosticCounts: Record<string, number> = {
  [STRUCTURED_LOG_SCHEMA_ID]: 0,
  [OTEL_SPAN_SCHEMA_ID]: 0,
};

/**
 * Validate a telemetry payload against the registered schema.
 *
 * FAIL-SAFE: never throws. On unknown schemaId, returns {ok: false}.
 * On validation failure: increments bounded dropped counter and returns errors.
 * The caller (emitter) must drop/quarantine malformed records.
 *
 * Telemetry is NON-AUTHORITATIVE: a failed validation MUST NOT feed any
 * verifier gate, state transition, requiredTool satisfaction, or progress claim.
 */
export function validateTelemetryPayload(
  schemaId: string,
  payload: unknown
): TelemetryValidationResult {
  try {
    const validate = schemaRegistry.getValidator(schemaId);
    const ok = validate(payload) as boolean;
    if (!ok) {
      // Increment bounded counter
      if (schemaId in _droppedCounters) {
        _droppedCounters[schemaId] = (_droppedCounters[schemaId] ?? 0) + 1;
      }
      const errors = (validate.errors ?? []).map((e: { instancePath?: string; message?: string }) =>
        `${e.instancePath ?? ''} ${e.message ?? ''}`.trim()
      );
      return { ok: false, errors };
    }
    return { ok: true };
  } catch {
    // Unknown schemaId or internal error — fail safe
    return { ok: false, errors: ['Unknown schema id or internal validation error'] };
  }
}

/**
 * Returns the current dropped-record count for a telemetry schema id.
 * Used by tests and bounded-diagnostics reporters.
 * Returns 0 for unknown ids.
 */
export function getDroppedCount(schemaId: string): number {
  return _droppedCounters[schemaId] ?? 0;
}

/**
 * Returns the current diagnostic-emission count for a telemetry schema id.
 * Used by emitters to enforce the TELEMETRY_DIAGNOSTIC_CAP.
 * Returns 0 for unknown ids.
 */
export function getDiagnosticCount(schemaId: string): number {
  return _diagnosticCounts[schemaId] ?? 0;
}

/**
 * Increment diagnostic count for a telemetry schema id.
 * Emitters call this each time they emit a dropped-record diagnostic.
 */
export function incrementDiagnosticCount(schemaId: string): void {
  if (schemaId in _diagnosticCounts) {
    _diagnosticCounts[schemaId] = (_diagnosticCounts[schemaId] ?? 0) + 1;
  }
}

/**
 * Reset dropped/diagnostic counters for a given schema id.
 * Used by tests only to isolate counter state between test cases.
 */
export function resetTelemetryCounters(schemaId: string): void {
  if (schemaId in _droppedCounters) _droppedCounters[schemaId] = 0;
  if (schemaId in _diagnosticCounts) _diagnosticCounts[schemaId] = 0;
}
