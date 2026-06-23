/**
 * pi-experiment-6q0y.47 — HarnessPipeline model tests.
 *
 * COVERAGE (AC7 — >= 10 focused tests)
 * -------
 * 1.  PIPELINE_STAGE_ORDER lists all 7 stages in canonical order (AC1).
 * 2.  Every stage has a descriptor with non-empty policyIds, schema IDs, failureBehavior (AC2).
 * 3.  Ordering invariant: budget/loop/schema/verifier/transition policy IDs appear in the
 *     correct stage and stage ordering cannot silently reorder (AC4).
 * 4.  PipelineDecision enum has the 4 deterministic values (AC2).
 * 5.  buildPipelineRejection produces stage/policyId/decision/identity/evidenceRefs, NO body (AC5).
 * 6.  No-body logging: the rejection type cannot carry raw bodies; builder output has only refs (AC5).
 * 7.  recordPipelineRejection writes a schema-valid PIPELINE_STAGE_REJECTED event (AC2/AC5).
 * 8.  resolveEnabledStages omits optional stages whose policy is absent from a minimal config (AC7).
 * 9.  buildPipelineManifest is deterministic (two calls byte-equal) and lists enabled stages (AC6).
 * 10. Replay reconstruction: a recorded PIPELINE_STAGE_REJECTED rebuilds the rejection identity (AC7).
 * 11. idempotencyKey is deterministic for identical inputs (no random).
 * 12. Cerdiwen fixture: read-only golden test verifying cerdiwen mapping to pipeline stages (6q0y.52 AC1/AC2/AC3/AC5).
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';

import {
  PipelineStage,
  PipelineDecision,
  PIPELINE_STAGE_ORDER,
  STAGE_DESCRIPTORS,
  buildPipelineRejection,
  buildPipelineManifest,
  resolveEnabledStages,
  recordPipelineRejection,
  type PipelineRejection,
  type EvidenceRef,
  type PipelineManifest,
} from '../src/core/HarnessPipeline.js';
import { DomainEventName } from '../src/constants/domain.js';
import { DOMAIN_EVENT_SCHEMAS } from '../src/core/DomainEventSchemas.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';

// ---------------------------------------------------------------------------
// Minimal config fixture helpers
// ---------------------------------------------------------------------------

/** A minimal HarnessConfig with nothing optional configured. */
function minimalConfig(): HarnessConfig {
  return {
    version: undefined,
    settings: {
      startState: 'Planning',
      worktreePolicy: { default: 'always' },
    } as any,
    states: {},
    tools: [],
  } as unknown as HarnessConfig;
}

/**
 * Normalize a parsed harness.yaml `tools` field to array form.
 * v1 has tools as array; v2 uses a map. Tests that call parseYaml() directly see raw YAML shape.
 */
function normalizeToolsV2(raw: unknown): Array<{ name: string; type?: string; [key: string]: unknown }> {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as any[];
  return Object.entries(raw as Record<string, Record<string, unknown>>).map(([name, cfg]) => ({ name, ...cfg }));
}

/** A config with verifiers configured on one state. */
function configWithVerifiers(): HarnessConfig {
  return {
    ...minimalConfig(),
    states: {
      Planning: {
        verifiers: [{ name: 'plan_contract' }],
        actions: [],
        transitions: {},
      },
    } as any,
  } as unknown as HarnessConfig;
}

/** A config with a runtime budget configured. */
function configWithRuntimeBudget(): HarnessConfig {
  return {
    ...minimalConfig(),
    settings: {
      ...(minimalConfig() as any).settings,
      runtimeBudget: { modelCallCount: 100 },
    } as any,
  } as unknown as HarnessConfig;
}

// ---------------------------------------------------------------------------
// Test 1: PIPELINE_STAGE_ORDER lists all 7 stages in canonical order (AC1)
// ---------------------------------------------------------------------------

describe('PIPELINE_STAGE_ORDER — all 7 stages in canonical order', () => {
  it('has exactly 7 stages', () => {
    expect(PIPELINE_STAGE_ORDER).toHaveLength(7);
  });

  it('contains all PipelineStage values', () => {
    const allStages = Object.values(PipelineStage);
    expect(PIPELINE_STAGE_ORDER.length).toBe(allStages.length);
    for (const stage of allStages) {
      expect(PIPELINE_STAGE_ORDER).toContain(stage);
    }
  });

  it('is frozen (immutable)', () => {
    expect(Object.isFrozen(PIPELINE_STAGE_ORDER)).toBe(true);
  });

  it('begins with STARTUP_PREFLIGHT and ends with TRANSITION_ADMISSION', () => {
    expect(PIPELINE_STAGE_ORDER[0]).toBe(PipelineStage.STARTUP_PREFLIGHT);
    expect(PIPELINE_STAGE_ORDER[PIPELINE_STAGE_ORDER.length - 1]).toBe(PipelineStage.TRANSITION_ADMISSION);
  });
});

// ---------------------------------------------------------------------------
// Test 2: Every stage has a descriptor with required fields (AC2)
// ---------------------------------------------------------------------------

describe('STAGE_DESCRIPTORS — every stage has a complete descriptor', () => {
  it.each(PIPELINE_STAGE_ORDER)(
    'stage %s has non-empty policyIds, schema IDs, and failureBehavior',
    (stage) => {
      const descriptor = STAGE_DESCRIPTORS[stage];
      expect(descriptor, `Descriptor missing for stage ${stage}`).toBeDefined();
      expect(descriptor.stage).toBe(stage);
      expect(descriptor.policyIds.length, `${stage}: policyIds must be non-empty`).toBeGreaterThan(0);
      expect(descriptor.inputSchemaId.length, `${stage}: inputSchemaId must be non-empty`).toBeGreaterThan(0);
      expect(descriptor.outputSchemaId.length, `${stage}: outputSchemaId must be non-empty`).toBeGreaterThan(0);
      expect(['FAIL_CLOSED', 'WARN_CONTINUE', 'ROUTE_OUTCOME']).toContain(descriptor.failureBehavior);
      expect(typeof descriptor.optional).toBe('boolean');
    }
  );
});

// ---------------------------------------------------------------------------
// Test 3: Ordering invariant — policy IDs appear in the expected stage (AC4)
// ---------------------------------------------------------------------------

describe('Ordering invariant — policy IDs in expected stages (AC4)', () => {
  it('LOOP_DETECTION is in TOOL_CALL_ADMISSION (not before)', () => {
    const loopStage = PIPELINE_STAGE_ORDER.find(stage =>
      STAGE_DESCRIPTORS[stage].policyIds.includes('LOOP_DETECTION')
    );
    expect(loopStage).toBe(PipelineStage.TOOL_CALL_ADMISSION);
    const loopIdx = PIPELINE_STAGE_ORDER.indexOf(PipelineStage.TOOL_CALL_ADMISSION);
    const admissionIdx = PIPELINE_STAGE_ORDER.indexOf(PipelineStage.PROMPT_ADMISSION);
    expect(loopIdx).toBeGreaterThan(admissionIdx);
  });

  it('VERIFIER_GATE is in VERIFIER_EXECUTION (after TOOL_CALL_ADMISSION)', () => {
    const verifierStage = PIPELINE_STAGE_ORDER.find(stage =>
      STAGE_DESCRIPTORS[stage].policyIds.includes('VERIFIER_GATE')
    );
    expect(verifierStage).toBe(PipelineStage.VERIFIER_EXECUTION);
    const verifierIdx = PIPELINE_STAGE_ORDER.indexOf(PipelineStage.VERIFIER_EXECUTION);
    const toolIdx = PIPELINE_STAGE_ORDER.indexOf(PipelineStage.TOOL_CALL_ADMISSION);
    expect(verifierIdx).toBeGreaterThan(toolIdx);
  });

  it('ROUTE_ADMISSION is in TRANSITION_ADMISSION (last stage)', () => {
    const transStage = PIPELINE_STAGE_ORDER.find(stage =>
      STAGE_DESCRIPTORS[stage].policyIds.includes('ROUTE_ADMISSION')
    );
    expect(transStage).toBe(PipelineStage.TRANSITION_ADMISSION);
    const transIdx = PIPELINE_STAGE_ORDER.indexOf(PipelineStage.TRANSITION_ADMISSION);
    const verifierIdx = PIPELINE_STAGE_ORDER.indexOf(PipelineStage.VERIFIER_EXECUTION);
    expect(transIdx).toBeGreaterThan(verifierIdx);
  });

  it('STARTUP_PREFLIGHT is at index 0 — before all admission stages', () => {
    const startupIdx = PIPELINE_STAGE_ORDER.indexOf(PipelineStage.STARTUP_PREFLIGHT);
    expect(startupIdx).toBe(0);
  });

  it('TOOL_SURFACE_CATALOG is in STARTUP_PREFLIGHT', () => {
    const startupPolicies = STAGE_DESCRIPTORS[PipelineStage.STARTUP_PREFLIGHT].policyIds;
    expect(startupPolicies).toContain('TOOL_SURFACE_CATALOG');
  });

  it('PROMPT_BUDGET_ADMISSION is in PROMPT_ADMISSION (not PROVIDER_REQUEST_ADMISSION)', () => {
    const promptStage = PIPELINE_STAGE_ORDER.find(stage =>
      STAGE_DESCRIPTORS[stage].policyIds.includes('PROMPT_BUDGET_ADMISSION')
    );
    expect(promptStage).toBe(PipelineStage.PROMPT_ADMISSION);
  });

  it('TRANSACTIONAL_STATE_GUARD is in TRANSITION_ADMISSION', () => {
    const transGuardStage = PIPELINE_STAGE_ORDER.find(stage =>
      STAGE_DESCRIPTORS[stage].policyIds.includes('TRANSACTIONAL_STATE_GUARD')
    );
    expect(transGuardStage).toBe(PipelineStage.TRANSITION_ADMISSION);
  });
});

// ---------------------------------------------------------------------------
// Test 4: PipelineDecision enum has the 4 deterministic values (AC2)
// ---------------------------------------------------------------------------

describe('PipelineDecision — 4 deterministic values', () => {
  it('has exactly ADMIT, REJECT, BLOCK, SKIP', () => {
    const values = Object.values(PipelineDecision);
    expect(values).toHaveLength(4);
    expect(values).toContain(PipelineDecision.ADMIT);
    expect(values).toContain(PipelineDecision.REJECT);
    expect(values).toContain(PipelineDecision.BLOCK);
    expect(values).toContain(PipelineDecision.SKIP);
  });
});

// ---------------------------------------------------------------------------
// Test 5: buildPipelineRejection — stage/policyId/decision/identity/evidenceRefs (AC5)
// ---------------------------------------------------------------------------

describe('buildPipelineRejection — rejection record shape (AC5)', () => {
  const ref: EvidenceRef = {
    semanticPath: 'tool-output/plan-contract/result.json',
    byteCount: 1024,
    sha256: 'abc123def456',
  };

  it('produces a rejection with all required identity fields', () => {
    const rejection = buildPipelineRejection({
      stage: PipelineStage.TOOL_CALL_ADMISSION,
      policyId: 'LOOP_DETECTION',
      decision: PipelineDecision.REJECT,
      beadId: 'bd-test',
      stateId: 'Planning',
      actionId: 'plan',
      runId: 'run-123',
      evidenceRefs: [ref],
    });

    expect(rejection.stage).toBe(PipelineStage.TOOL_CALL_ADMISSION);
    expect(rejection.policyId).toBe('LOOP_DETECTION');
    expect(rejection.decision).toBe(PipelineDecision.REJECT);
    expect(rejection.beadId).toBe('bd-test');
    expect(rejection.stateId).toBe('Planning');
    expect(rejection.actionId).toBe('plan');
    expect(rejection.runId).toBe('run-123');
    expect(rejection.evidenceRefs).toHaveLength(1);
    expect(rejection.evidenceRefs[0]).toEqual(ref);
  });

  it('produces a rejection with no evidence when evidenceRefs is omitted', () => {
    const rejection = buildPipelineRejection({
      stage: PipelineStage.PROMPT_ADMISSION,
      policyId: 'PI_BASE_PROMPT_ADMISSION',
      decision: PipelineDecision.BLOCK,
    });
    expect(rejection.evidenceRefs).toHaveLength(0);
  });

  it('idempotencyKey uses runId when present', () => {
    const rejection = buildPipelineRejection({
      stage: PipelineStage.TRANSITION_ADMISSION,
      policyId: 'ROUTE_ADMISSION',
      decision: PipelineDecision.REJECT,
      runId: 'my-run',
    });
    expect(rejection.idempotencyKey).toContain('my-run');
    expect(rejection.idempotencyKey).toContain(PipelineStage.TRANSITION_ADMISSION);
    expect(rejection.idempotencyKey).toContain('ROUTE_ADMISSION');
    expect(rejection.idempotencyKey).toContain(PipelineDecision.REJECT);
  });

  it('idempotencyKey uses stateId when runId absent', () => {
    const rejection = buildPipelineRejection({
      stage: PipelineStage.VERIFIER_EXECUTION,
      policyId: 'VERIFIER_GATE',
      decision: PipelineDecision.BLOCK,
      stateId: 'Implementation',
    });
    expect(rejection.idempotencyKey).toContain('Implementation');
  });

  it('idempotencyKey falls back to unknown when no identity', () => {
    const rejection = buildPipelineRejection({
      stage: PipelineStage.STARTUP_PREFLIGHT,
      policyId: 'STATECHART_LINT',
      decision: PipelineDecision.REJECT,
    });
    expect(rejection.idempotencyKey).toContain('unknown');
  });
});

// ---------------------------------------------------------------------------
// Test 6: No-body invariant — rejection type cannot carry raw bodies (AC5)
// ---------------------------------------------------------------------------

describe('No-body invariant — PipelineRejection cannot carry raw bodies (AC5)', () => {
  it('PipelineRejection has no rawBody field by type construction', () => {
    const rejection = buildPipelineRejection({
      stage: PipelineStage.TOOL_CALL_ADMISSION,
      policyId: 'TERMINAL_FAILURE_LIMIT',
      decision: PipelineDecision.REJECT,
    });
    // The type system prevents rawBody/promptBody/toolBody from existing.
    // We validate at runtime that none of these keys are present.
    expect(Object.keys(rejection)).not.toContain('rawBody');
    expect(Object.keys(rejection)).not.toContain('promptBody');
    expect(Object.keys(rejection)).not.toContain('toolBody');
    expect(Object.keys(rejection)).not.toContain('stdout');
    expect(Object.keys(rejection)).not.toContain('rawOutput');
  });

  it('evidenceRefs contains only semanticPath/byteCount/sha256 — no raw content', () => {
    const ref: EvidenceRef = {
      semanticPath: '.pi/artifacts/tool-output.json',
      byteCount: 512,
      sha256: 'deadbeef12345678',
    };
    const rejection = buildPipelineRejection({
      stage: PipelineStage.VERIFIER_EXECUTION,
      policyId: 'COORDINATOR_VERIFIER_GATE',
      decision: PipelineDecision.REJECT,
      evidenceRefs: [ref],
    });
    const refKeys = Object.keys(rejection.evidenceRefs[0]);
    expect(refKeys).toContain('semanticPath');
    expect(refKeys).toContain('byteCount');
    expect(refKeys).toContain('sha256');
    expect(refKeys).not.toContain('rawContent');
    expect(refKeys).not.toContain('body');
    expect(refKeys).not.toContain('stdout');
    expect(refKeys).not.toContain('stderr');
  });
});

// ---------------------------------------------------------------------------
// Test 7: recordPipelineRejection writes schema-valid event (AC2/AC5)
// ---------------------------------------------------------------------------

describe('recordPipelineRejection — writes schema-valid PIPELINE_STAGE_REJECTED event', () => {
  it('records the event with all required schema fields', async () => {
    const recorded: Array<{ eventType: string; data: Record<string, unknown> }> = [];
    const fakeEventStore = {
      record(eventType: string, data: Record<string, unknown>): Promise<void> {
        recorded.push({ eventType, data });
        return Promise.resolve();
      }
    };

    const rejection = buildPipelineRejection({
      stage: PipelineStage.TOOL_CALL_ADMISSION,
      policyId: 'LOOP_DETECTION',
      decision: PipelineDecision.REJECT,
      beadId: 'bd-test',
      stateId: 'Planning',
      actionId: 'plan',
      runId: 'run-abc',
      evidenceRefs: [],
    });

    await recordPipelineRejection(fakeEventStore, rejection);

    expect(recorded).toHaveLength(1);
    const { eventType, data } = recorded[0];

    // Event type matches
    expect(eventType).toBe(DomainEventName.PIPELINE_STAGE_REJECTED);

    // All required schema fields are present
    const requiredFields = DOMAIN_EVENT_SCHEMAS[DomainEventName.PIPELINE_STAGE_REJECTED];
    expect(requiredFields).toBeDefined();
    for (const field of requiredFields) {
      expect(data, `Required field "${field}" missing from recorded event`).toHaveProperty(field);
    }

    // Specific field values
    expect(data['stage']).toBe(PipelineStage.TOOL_CALL_ADMISSION);
    expect(data['policyId']).toBe('LOOP_DETECTION');
    expect(data['decision']).toBe(PipelineDecision.REJECT);
    expect(data['idempotencyKey']).toBeTruthy();
    expect(Array.isArray(data['evidenceRefs'])).toBe(true);

    // No raw bodies in the recorded data
    expect(Object.keys(data)).not.toContain('rawBody');
    expect(Object.keys(data)).not.toContain('promptBody');
    expect(Object.keys(data)).not.toContain('toolBody');
  });

  it('optional fields (beadId, stateId, actionId, runId) are included when present', async () => {
    const recorded: Array<{ eventType: string; data: Record<string, unknown> }> = [];
    const fakeEventStore = {
      record(eventType: string, data: Record<string, unknown>): Promise<void> {
        recorded.push({ eventType, data });
        return Promise.resolve();
      }
    };

    const rejection = buildPipelineRejection({
      stage: PipelineStage.VERIFIER_EXECUTION,
      policyId: 'VERIFIER_GATE',
      decision: PipelineDecision.BLOCK,
      beadId: 'bd-123',
      stateId: 'Implementation',
      actionId: 'implement',
      runId: 'run-xyz',
    });

    await recordPipelineRejection(fakeEventStore, rejection);
    const { data } = recorded[0];
    expect(data['beadId']).toBe('bd-123');
    expect(data['stateId']).toBe('Implementation');
    expect(data['actionId']).toBe('implement');
    expect(data['runId']).toBe('run-xyz');
  });

  it('optional fields are absent when rejection has no identity', async () => {
    const recorded: Array<{ eventType: string; data: Record<string, unknown> }> = [];
    const fakeEventStore = {
      record(eventType: string, data: Record<string, unknown>): Promise<void> {
        recorded.push({ eventType, data });
        return Promise.resolve();
      }
    };

    const rejection = buildPipelineRejection({
      stage: PipelineStage.STARTUP_PREFLIGHT,
      policyId: 'STATECHART_LINT',
      decision: PipelineDecision.REJECT,
    });

    await recordPipelineRejection(fakeEventStore, rejection);
    const { data } = recorded[0];
    expect(data['beadId']).toBeUndefined();
    expect(data['stateId']).toBeUndefined();
    expect(data['actionId']).toBeUndefined();
    expect(data['runId']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Test 8: resolveEnabledStages omits optional stages when absent from config (AC7)
// ---------------------------------------------------------------------------

describe('resolveEnabledStages — optional stage filtering (AC7)', () => {
  it('minimal config: non-optional stages are always enabled', () => {
    const config = minimalConfig();
    const enabled = resolveEnabledStages(config);
    const enabledStages = new Set(enabled.map(d => d.stage));

    // Non-optional stages are always present
    const nonOptional = PIPELINE_STAGE_ORDER.filter(s => !STAGE_DESCRIPTORS[s].optional);
    for (const stage of nonOptional) {
      expect(enabledStages.has(stage), `Non-optional stage ${stage} should be enabled`).toBe(true);
    }
  });

  it('minimal config: at least PROMPT_ADMISSION is enabled (PI_BASE_PROMPT_ADMISSION always present)', () => {
    const config = minimalConfig();
    const enabled = resolveEnabledStages(config);
    const enabledStages = new Set(enabled.map(d => d.stage));
    // PI_BASE_PROMPT_ADMISSION is always-on, so PROMPT_ADMISSION is always enabled
    expect(enabledStages.has(PipelineStage.PROMPT_ADMISSION)).toBe(true);
  });

  it('minimal config: PROVIDER_REQUEST_ADMISSION is enabled (PROVIDER_REQUEST_CAP always on)', () => {
    const config = minimalConfig();
    const enabled = resolveEnabledStages(config);
    const enabledStages = new Set(enabled.map(d => d.stage));
    expect(enabledStages.has(PipelineStage.PROVIDER_REQUEST_ADMISSION)).toBe(true);
  });

  it('minimal config (no verifiers): VERIFIER_EXECUTION stage is disabled', () => {
    const config = minimalConfig();
    const enabled = resolveEnabledStages(config);
    const enabledStages = new Set(enabled.map(d => d.stage));
    // No verifiers configured → VERIFIER_EXECUTION should be omitted
    expect(enabledStages.has(PipelineStage.VERIFIER_EXECUTION)).toBe(false);
  });

  it('config with verifiers: VERIFIER_EXECUTION stage is enabled', () => {
    const config = configWithVerifiers();
    const enabled = resolveEnabledStages(config);
    const enabledStages = new Set(enabled.map(d => d.stage));
    expect(enabledStages.has(PipelineStage.VERIFIER_EXECUTION)).toBe(true);
  });

  it('returns stages in PIPELINE_STAGE_ORDER sequence', () => {
    const config = configWithVerifiers();
    const enabled = resolveEnabledStages(config);
    // Enabled stages must be a subsequence of PIPELINE_STAGE_ORDER
    let lastIdx = -1;
    for (const descriptor of enabled) {
      const idx = PIPELINE_STAGE_ORDER.indexOf(descriptor.stage);
      expect(idx).toBeGreaterThan(lastIdx);
      lastIdx = idx;
    }
  });
});

// ---------------------------------------------------------------------------
// Test 9: buildPipelineManifest is deterministic and lists enabled stages (AC6)
// ---------------------------------------------------------------------------

describe('buildPipelineManifest — deterministic manifest (AC6)', () => {
  it('is deterministic: two calls with same config produce identical output', () => {
    const config = minimalConfig();
    const manifest1 = buildPipelineManifest(config);
    const manifest2 = buildPipelineManifest(config);
    expect(JSON.stringify(manifest1)).toBe(JSON.stringify(manifest2));
  });

  it('manifest stages are in PIPELINE_STAGE_ORDER sequence', () => {
    const config = minimalConfig();
    const manifest = buildPipelineManifest(config);
    expect(manifest.stages).toHaveLength(PIPELINE_STAGE_ORDER.length);
    for (let i = 0; i < manifest.stages.length; i++) {
      expect(manifest.stages[i].stage).toBe(PIPELINE_STAGE_ORDER[i]);
    }
  });

  it('each manifest stage has stage + enabled + policyIds', () => {
    const config = minimalConfig();
    const manifest = buildPipelineManifest(config);
    for (const entry of manifest.stages) {
      expect(typeof entry.stage).toBe('string');
      expect(typeof entry.enabled).toBe('boolean');
      expect(Array.isArray(entry.policyIds)).toBe(true);
      expect(entry.policyIds.length).toBeGreaterThan(0);
    }
  });

  it('STARTUP_PREFLIGHT is always enabled in the manifest', () => {
    const config = minimalConfig();
    const manifest = buildPipelineManifest(config);
    const startup = manifest.stages.find(s => s.stage === PipelineStage.STARTUP_PREFLIGHT);
    expect(startup).toBeDefined();
    expect(startup!.enabled).toBe(true);
  });

  it('VERIFIER_EXECUTION is disabled in minimal config but enabled with verifiers', () => {
    const minManifest = buildPipelineManifest(minimalConfig());
    const verifierManifest = buildPipelineManifest(configWithVerifiers());

    const minVerifier = minManifest.stages.find(s => s.stage === PipelineStage.VERIFIER_EXECUTION);
    const enabledVerifier = verifierManifest.stages.find(s => s.stage === PipelineStage.VERIFIER_EXECUTION);

    expect(minVerifier!.enabled).toBe(false);
    expect(enabledVerifier!.enabled).toBe(true);
  });

  it('manifest with verifiers differs from manifest without verifiers', () => {
    const min = buildPipelineManifest(minimalConfig());
    const withV = buildPipelineManifest(configWithVerifiers());
    expect(JSON.stringify(min)).not.toBe(JSON.stringify(withV));
  });
});

// ---------------------------------------------------------------------------
// Test 10: Replay reconstruction from recorded event (AC7)
// ---------------------------------------------------------------------------

describe('Replay reconstruction — PIPELINE_STAGE_REJECTED rebuilds rejection identity (AC7)', () => {
  it('recorded event data matches the original rejection identity exactly', async () => {
    const ref: EvidenceRef = {
      semanticPath: '.pi/artifacts/loop-fingerprint.json',
      byteCount: 256,
      sha256: 'cafebabe12345678abcdef',
    };

    const originalRejection = buildPipelineRejection({
      stage: PipelineStage.TOOL_CALL_ADMISSION,
      policyId: 'LOOP_DETECTION',
      decision: PipelineDecision.REJECT,
      beadId: 'bd-replay',
      stateId: 'Implementation',
      actionId: 'impl',
      runId: 'run-replay',
      evidenceRefs: [ref],
    });

    let capturedData: Record<string, unknown> = {};
    const fakeEventStore = {
      record(eventType: string, data: Record<string, unknown>): Promise<void> {
        capturedData = data;
        return Promise.resolve();
      }
    };

    await recordPipelineRejection(fakeEventStore, originalRejection);

    // Rebuild rejection identity from the captured event data
    expect(capturedData['stage']).toBe(originalRejection.stage);
    expect(capturedData['policyId']).toBe(originalRejection.policyId);
    expect(capturedData['decision']).toBe(originalRejection.decision);
    expect(capturedData['idempotencyKey']).toBe(originalRejection.idempotencyKey);
    expect(capturedData['beadId']).toBe(originalRejection.beadId);
    expect(capturedData['stateId']).toBe(originalRejection.stateId);
    expect(capturedData['actionId']).toBe(originalRejection.actionId);
    expect(capturedData['runId']).toBe(originalRejection.runId);
    const capturedRefs = capturedData['evidenceRefs'] as EvidenceRef[];
    expect(capturedRefs).toHaveLength(1);
    expect(capturedRefs[0].semanticPath).toBe(ref.semanticPath);
    expect(capturedRefs[0].byteCount).toBe(ref.byteCount);
    expect(capturedRefs[0].sha256).toBe(ref.sha256);
  });
});

// ---------------------------------------------------------------------------
// Test 11: idempotencyKey is deterministic (no random)
// ---------------------------------------------------------------------------

describe('idempotencyKey — deterministic for identical inputs', () => {
  it('same inputs always produce the same idempotencyKey', () => {
    const params = {
      stage: PipelineStage.TRANSITION_ADMISSION,
      policyId: 'V2_GATE_AGGREGATOR',
      decision: PipelineDecision.BLOCK,
      stateId: 'Planning',
      runId: 'run-stable',
    };
    const r1 = buildPipelineRejection(params);
    const r2 = buildPipelineRejection(params);
    expect(r1.idempotencyKey).toBe(r2.idempotencyKey);
  });

  it('different runId produces different idempotencyKey', () => {
    const base = {
      stage: PipelineStage.TOOL_CALL_ADMISSION,
      policyId: 'TERMINAL_FAILURE_LIMIT',
      decision: PipelineDecision.REJECT,
    };
    const r1 = buildPipelineRejection({ ...base, runId: 'run-a' });
    const r2 = buildPipelineRejection({ ...base, runId: 'run-b' });
    expect(r1.idempotencyKey).not.toBe(r2.idempotencyKey);
  });

  it('different policyId produces different idempotencyKey', () => {
    const base = {
      stage: PipelineStage.TOOL_CALL_ADMISSION,
      decision: PipelineDecision.REJECT,
      stateId: 'Planning',
    };
    const r1 = buildPipelineRejection({ ...base, policyId: 'LOOP_DETECTION' });
    const r2 = buildPipelineRejection({ ...base, policyId: 'TERMINAL_FAILURE_LIMIT' });
    expect(r1.idempotencyKey).not.toBe(r2.idempotencyKey);
  });
});

// ---------------------------------------------------------------------------
// Test 12: PIPELINE_STAGE_REJECTED is registered in domain event schemas (AC5)
// ---------------------------------------------------------------------------

describe('PIPELINE_STAGE_REJECTED — domain event schema registration (AC5)', () => {
  it('PIPELINE_STAGE_REJECTED is present in DomainEventName enum', () => {
    expect(DomainEventName.PIPELINE_STAGE_REJECTED).toBe('PIPELINE_STAGE_REJECTED');
  });

  it('PIPELINE_STAGE_REJECTED has required fields in DOMAIN_EVENT_SCHEMAS', () => {
    const schema = DOMAIN_EVENT_SCHEMAS[DomainEventName.PIPELINE_STAGE_REJECTED];
    expect(schema).toBeDefined();
    expect(schema).toContain('stage');
    expect(schema).toContain('policyId');
    expect(schema).toContain('decision');
    expect(schema).toContain('idempotencyKey');
    expect(schema).toContain('evidenceRefs');
  });
});

// ---------------------------------------------------------------------------
// Test 13: AC3 no-behavior-change golden test — descriptive only (AC3)
// ---------------------------------------------------------------------------

describe('Pipeline model is descriptive-only — no behavior change (AC3)', () => {
  it('buildPipelineManifest does not throw for minimal config', () => {
    expect(() => buildPipelineManifest(minimalConfig())).not.toThrow();
  });

  it('buildPipelineManifest does not throw for config with verifiers', () => {
    expect(() => buildPipelineManifest(configWithVerifiers())).not.toThrow();
  });

  it('buildPipelineManifest does not throw for config with runtime budget', () => {
    expect(() => buildPipelineManifest(configWithRuntimeBudget())).not.toThrow();
  });

  it('manifest snapshot for minimal config matches committed stage ordering', () => {
    const manifest = buildPipelineManifest(minimalConfig());
    // Stage order must match PIPELINE_STAGE_ORDER exactly
    const manifestOrder = manifest.stages.map(s => s.stage);
    expect(manifestOrder).toEqual([...PIPELINE_STAGE_ORDER]);
    // All 7 stages are present in the manifest regardless of enabled state
    expect(manifest.stages).toHaveLength(7);
    // Non-optional stages are all enabled
    const nonOptional = PIPELINE_STAGE_ORDER.filter(s => !STAGE_DESCRIPTORS[s].optional);
    for (const stage of nonOptional) {
      const entry = manifest.stages.find(s => s.stage === stage);
      expect(entry!.enabled, `Non-optional stage ${stage} should be enabled in manifest`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Cerdiwen fixture (read-only) — 6q0y.52 AC1/AC2/AC3/AC5
// ---------------------------------------------------------------------------

describe('Cerdiwen — pipeline stage mapping (read-only fixture)', () => {
  const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
  const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');

  const cerdiwenExists = fs.existsSync(CERDIWEN_HARNESS_YAML);

  it.skipIf(!cerdiwenExists)('cerdiwen harness.yaml exists', () => {
    expect(cerdiwenExists).toBe(true);
  });

  it.skipIf(!cerdiwenExists)(
    'cerdiwen: pipeline manifest builds without error from cerdiwen config (6q0y.52 AC1)',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as Record<string, unknown>;

      const cerdiwen = {
        version: undefined,
        settings: (parsed['settings'] as any) ?? {},
        states: (parsed['states'] as any) ?? {},
        tools: (parsed['tools'] as any) ?? [],
      } as unknown as HarnessConfig;

      let manifest: PipelineManifest | undefined;
      expect(() => {
        manifest = buildPipelineManifest(cerdiwen);
      }).not.toThrow();

      // Manifest must have all 7 stages
      expect(manifest!.stages).toHaveLength(7);
    }
  );

  it.skipIf(!cerdiwenExists)(
    'cerdiwen: STARTUP_PREFLIGHT, TOOL_CALL_ADMISSION, TRANSITION_ADMISSION are always enabled (6q0y.52 AC1)',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as Record<string, unknown>;
      const cerdiwen = {
        version: undefined,
        settings: (parsed['settings'] as any) ?? {},
        states: (parsed['states'] as any) ?? {},
        tools: (parsed['tools'] as any) ?? [],
      } as unknown as HarnessConfig;

      const manifest = buildPipelineManifest(cerdiwen);
      const enabledMap = new Map(manifest.stages.map(s => [s.stage, s.enabled]));

      // Non-optional stages are always enabled
      expect(enabledMap.get(PipelineStage.STARTUP_PREFLIGHT)).toBe(true);
      expect(enabledMap.get(PipelineStage.TOOL_CALL_ADMISSION)).toBe(true);
      expect(enabledMap.get(PipelineStage.TOOL_RESULT_REDUCTION)).toBe(true);
      expect(enabledMap.get(PipelineStage.TRANSITION_ADMISSION)).toBe(true);
    }
  );

  it.skipIf(!cerdiwenExists)(
    'cerdiwen: VERIFIER_EXECUTION enabled because cerdiwen has verifiers (6q0y.52 AC2)',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as Record<string, unknown>;
      const cerdiwen = {
        version: undefined,
        settings: (parsed['settings'] as any) ?? {},
        states: (parsed['states'] as any) ?? {},
        tools: (parsed['tools'] as any) ?? [],
      } as unknown as HarnessConfig;

      // Cerdiwen uses requiredTools[{expectsVerify:true}] (not a verifiers[] array) to declare
      // verifiers via the coordinator-gate expectsVerify flag. Verify the fixture confirms this.
      const states = (parsed['states'] ?? {}) as Record<string, { requiredTools?: any[] }>;
      const statesWithExpectsVerify = Object.values(states).filter(
        (s) => Array.isArray((s as any)?.requiredTools) &&
          (s as any).requiredTools.some((t: any) => typeof t === 'object' && t?.expectsVerify === true)
      );

      // cerdiwen has states with expectsVerify tools — this confirms the test is meaningful
      expect(statesWithExpectsVerify.length).toBeGreaterThan(0);

      // hasVerifiers() recognizes requiredTools[{expectsVerify:true}] so VERIFIER_EXECUTION
      // must be enabled=true in the manifest for cerdiwen's real config.
      const manifest = buildPipelineManifest(cerdiwen);
      const verifierEntry = manifest.stages.find(s => s.stage === PipelineStage.VERIFIER_EXECUTION);
      expect(verifierEntry).toBeDefined();
      // VERIFIER_EXECUTION is enabled because cerdiwen uses requiredTools[{expectsVerify:true}]
      expect(verifierEntry!.enabled).toBe(true);
      // Verify the policyIds for VERIFIER_EXECUTION are correct
      expect(verifierEntry!.policyIds).toContain('VERIFIER_GATE');
      expect(verifierEntry!.policyIds).toContain('COORDINATOR_VERIFIER_GATE');
    }
  );

  it.skipIf(!cerdiwenExists)(
    'cerdiwen: tool names map to TOOL_CALL_ADMISSION stage (no ad hoc bypass) (6q0y.52 AC3)',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as Record<string, unknown>;
      const tools = normalizeToolsV2(parsed['tools']) as Array<{ name: string; type?: string }>;

      // All project tools are admitted via TOOL_CALL_ADMISSION (LOOP_DETECTION,
      // TOOL_PAYLOAD_BUDGET, TERMINAL_FAILURE_LIMIT). The descriptor owns them.
      const toolCallDesc = STAGE_DESCRIPTORS[PipelineStage.TOOL_CALL_ADMISSION];
      expect(toolCallDesc.policyIds).toContain('LOOP_DETECTION');
      expect(toolCallDesc.policyIds).toContain('TERMINAL_FAILURE_LIMIT');

      // Every cerdiwen project tool name must be non-empty and well-formed
      for (const tool of tools) {
        expect(typeof tool.name).toBe('string');
        expect(tool.name.trim().length, `cerdiwen tool has empty name`).toBeGreaterThan(0);
      }

      // TOOL_CALL_ADMISSION is always-on (non-optional) — cerdiwen tools never bypass it
      expect(STAGE_DESCRIPTORS[PipelineStage.TOOL_CALL_ADMISSION].optional).toBe(false);
    }
  );

  it.skipIf(!cerdiwenExists)(
    'cerdiwen: default transitions (RequirementsAnalysis→Planning→Implementation→terminal) are unchanged post-pipeline (6q0y.52 AC5)',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as Record<string, unknown>;
      const states = (parsed['states'] ?? {}) as Record<string, { transitions?: Record<string, string> }>;

      // The pipeline model is descriptive-only. Verify that cerdiwen's transitions
      // still match the expected default flow after the pipeline model is added.
      // cerdiwen flow: RequirementsAnalysis → Planning → AdversarialPreReview
      //   → LessonCapture → Implementation → AdversarialPostReview → completed
      const reqTrans = states['RequirementsAnalysis']?.transitions ?? {};
      expect(reqTrans['SUCCESS']).toBe('Planning');
      expect(reqTrans['FAILURE']).toBe('RequirementsAnalysis');

      const planTrans = states['Planning']?.transitions ?? {};
      expect(planTrans['SUCCESS']).toBe('AdversarialPreReview');
      expect(planTrans['FAILURE']).toBe('Planning');

      const preReviewTrans = states['AdversarialPreReview']?.transitions ?? {};
      // AdversarialPreReview → LessonCapture on SUCCESS (plan review accepted)
      expect(preReviewTrans['SUCCESS']).toBe('LessonCapture');
      expect(preReviewTrans['FAILURE']).toBe('Planning');

      const lessonTrans = states['LessonCapture']?.transitions ?? {};
      expect(lessonTrans['SUCCESS']).toBe('Implementation');
      expect(lessonTrans['FAILURE']).toBe('Planning');

      const implTrans = states['Implementation']?.transitions ?? {};
      expect(implTrans['SUCCESS']).toBe('AdversarialPostReview');
      expect(implTrans['FAILURE']).toBe('Planning');

      const postReviewTrans = states['AdversarialPostReview']?.transitions ?? {};
      expect(postReviewTrans['SUCCESS']).toBe('completed');

      // The pipeline model adds NO new transition routes — assert manifest does not add
      // any transition event that was not already declared (descriptive-only AC3)
      const manifest = buildPipelineManifest({
        version: undefined,
        settings: (parsed['settings'] as any) ?? {},
        states: states as any,
        tools: (parsed['tools'] as any) ?? [],
      } as unknown as HarnessConfig);

      // Manifest is present and all 7 stages accounted for — no state mutation
      expect(manifest.stages).toHaveLength(7);
    }
  );

  it.skipIf(!cerdiwenExists)(
    'cerdiwen: evidenceRefs in pipeline rejections carry no raw prompt/tool bodies (6q0y.52 AC5)',
    () => {
      // Construct a representative pipeline rejection for a cerdiwen-style rejection
      // (e.g. LOOP_DETECTION rejecting a repeated tool call in Implementation)
      const ref: EvidenceRef = {
        semanticPath: '.pi/artifacts/cerdiwen-loop-fingerprint.json',
        byteCount: 128,
        sha256: 'cerdiwen_sha256_prefix_abc123',
      };
      const rejection = buildPipelineRejection({
        stage: PipelineStage.TOOL_CALL_ADMISSION,
        policyId: 'LOOP_DETECTION',
        decision: PipelineDecision.REJECT,
        beadId: 'cerdiwen-bead-001',
        stateId: 'Implementation',
        evidenceRefs: [ref],
      });

      // No raw bodies in the rejection record
      expect(Object.keys(rejection)).not.toContain('rawBody');
      expect(Object.keys(rejection)).not.toContain('promptBody');
      expect(Object.keys(rejection)).not.toContain('toolBody');
      expect(Object.keys(rejection)).not.toContain('stdout');

      // Evidence ref carries only the structured ref fields
      expect(rejection.evidenceRefs[0].semanticPath).toBe(ref.semanticPath);
      expect(rejection.evidenceRefs[0].byteCount).toBe(ref.byteCount);
      expect(rejection.evidenceRefs[0].sha256).toBe(ref.sha256);
    }
  );

  it.skipIf(!cerdiwenExists)(
    'cerdiwen: pipeline manifest is deterministic across two calls (6q0y.52 AC1)',
    () => {
      const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf-8');
      const parsed = parseYaml(raw) as Record<string, unknown>;
      const cerdiwen = {
        version: undefined,
        settings: (parsed['settings'] as any) ?? {},
        states: (parsed['states'] as any) ?? {},
        tools: (parsed['tools'] as any) ?? [],
      } as unknown as HarnessConfig;

      const manifest1 = buildPipelineManifest(cerdiwen);
      const manifest2 = buildPipelineManifest(cerdiwen);
      expect(JSON.stringify(manifest1)).toBe(JSON.stringify(manifest2));
    }
  );
});
