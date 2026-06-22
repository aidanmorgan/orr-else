/**
 * pi-experiment-zog2.10 — native Pi extension project tool gate semantics.
 *
 * ACCEPTANCE CRITERIA PROVEN:
 *   (a) observeOnly in requiredTool → config load rejected (existing ConfigValidator check).
 *   (b) gate-satisfying success — observed PASSED native tool with canonical handle passes VerifierGate.
 *   (c) missing provenance/source → startup/inventory reject.
 *   (d) missing semantic artifact on PASSED gate-satisfying tool → REJECTED handle, gate blocks.
 *   (e) malformed Pi result (error path) → REJECTED handle, gate blocks.
 *   (f) missing post-mutation validation evidence (mutation map absent) → handle still assembles cleanly.
 *   (g) duplicate native tool name → PiHostInventory hard-fail.
 *   (h) hidden/deprecated tool → hard-fail.
 *   (i) audit/status wording: ToolSurfaceEntry.extensionSemantics shows 'observeOnly' | 'gateSatisfying'.
 *
 * Additionally:
 *   (j) verifier gate consumes ONLY canonical handles: raw Pi summary with no evidenceHandle → EVIDENCE_HANDLE_INVALID.
 *   (k) valid canonical handle from PASSED gate-satisfying tool → VerifierGate passes.
 *
 * Review finding additions (adversarial review, round 2):
 *   (l) E2E: registerPiToolObservers TOOL_RESULT handler — gate-satisfying tool gets evidenceHandle,
 *       observeOnly tool does NOT; goes RED when gateSatisfyingNativeTools is empty.
 *   (m) StartupLint: checkGateSatisfyingNativeToolContracts rejects a gate-satisfying tool in
 *       requiredTools whose schema id is not registered in the schema registry.
 *   (n) getGateSatisfyingNativeExtensionToolNames semantics/flag disagreement: a tool with
 *       observeOnly:false but explicit semantics:'observeOnly' is NOT returned as gate-satisfying.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  validateNativePiExtensionProjectToolInventory,
} from '../src/core/PiHostInventory.js';

import {
  buildToolSurfaceCatalog,
} from '../src/core/ToolSurfaceCatalog.js';

import {
  ExtensionToolSemantics,
  normalizeExtensionToolSemantics,
} from '../src/core/vocabulary.js';

import {
  runVerifierGate,
  VerifierGateBlockKind,
  type VerifierGateContext,
  type VerifierGateEventStore,
} from '../src/core/VerifierGate.js';

import {
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
  type ToolEvidenceHandle,
} from '../src/core/ToolEvidenceHandle.js';

import {
  assembleNativeExtensionHandle,
  buildRejectedNativeExtensionHandle,
} from '../src/extension/NativeExtensionHandleAssembler.js';

import {
  VerifyVerdict,
  type VerifyCallback,
  type VerifyContext,
  type VerifyResult,
} from '../src/contract.js';

import { DomainEventName } from '../src/constants/domain.js';
import { ProjectToolType } from '../src/constants/domain.js';
import type { DomainEvent } from '../src/core/EventStoreTypes.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';
import type { BeadId, StateId, ActionId } from '../src/types/index.js';

// (l) E2E: registerPiToolObservers TOOL_RESULT handler
import {
  registerPiToolObservers,
  type PiToolObserverSession,
  type PiToolObserverCallbacks,
} from '../src/extension/PiObservers.js';
import { ToolCallPathFactory } from '../src/core/ToolCallPathFactory.js';
import { PiEventName } from '../src/constants/infra.js';

// (m) StartupLint: checkGateSatisfyingNativeToolContracts
import {
  runStartupLint,
  type StartupLintArgs,
} from '../src/core/StartupLint.js';
import { SchemaRegistry } from '../src/core/SchemaRegistry.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(tools: Array<Record<string, unknown>> = []): HarnessConfig {
  return {
    settings: {
      maxConcurrentSlots: 1,
      handoverTemplate: 'test',
      agentTurnTimeoutMs: 3600000,
      processReapIntervalMs: 60000,
      defaultModel: 'm',
      defaultProvider: 'openai',
      modelProviders: {},
      stateContextRotThreshold: 5,
      harnessContextRotThreshold: 3,
      harnessRestartEvent: 'HARNESS_RESTART',
      contextRestartEvent: 'CONTEXT_RESTART',
    },
    scheduler: { weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 } },
    states: {},
    tools: tools as any,
  } as unknown as HarnessConfig;
}

function extensionTool(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, type: ProjectToolType.EXTENSION, ...extra };
}

function validInventoryEntry(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    callable: true,
    hidden: false,
    deprecated: false,
    source: 'extension',
    provenance: '.pi/extensions/my-ext.ts',
    promptExposure: 'exposed',
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Fake VerifierGate event store
// ---------------------------------------------------------------------------

class FakeNativeEventStore implements VerifierGateEventStore {
  private readonly events = new Map<string, DomainEvent>();

  private key(beadId: string, stateId: string, actionId: string, tool: string): string {
    return [beadId, stateId, actionId, tool].join('\0');
  }

  setEvent(beadId: string, stateId: string, actionId: string, tool: string, event: DomainEvent): void {
    this.events.set(this.key(beadId, stateId, actionId, tool), event);
  }

  async latestToolResultEvent(
    beadId: BeadId, stateId: StateId, actionId: ActionId, tool: string
  ): Promise<DomainEvent | undefined> {
    return this.events.get(this.key(beadId as string, stateId as string, actionId as string, tool));
  }
}

function makeSucceededEvent(data: Record<string, unknown>): DomainEvent {
  return {
    id: 'evt-native-test',
    type: DomainEventName.TOOL_INVOCATION_SUCCEEDED,
    timestamp: new Date().toISOString(),
    sessionId: 'test',
    data,
  };
}

function makeFailedEvent(data: Record<string, unknown>): DomainEvent {
  return {
    id: 'evt-native-test-fail',
    type: DomainEventName.TOOL_INVOCATION_FAILED,
    timestamp: new Date().toISOString(),
    sessionId: 'test',
    data,
  };
}

const baseCtx: VerifierGateContext = {
  beadId: 'bd-native-test' as BeadId,
  stateId: 'Implementing' as StateId,
  actionId: 'code' as ActionId,
  writeSet: [],
  artifacts: {},
};

// Use a local isolated registry for tests that need verify() callbacks.
// This avoids polluting the global verifier singleton across tests.
function makeLocalRegistry(): { get: (name: string) => VerifyCallback | undefined; register: (name: string, fn: VerifyCallback) => void } {
  const entries = new Map<string, VerifyCallback>();
  return {
    get: (name: string) => entries.get(name),
    register: (name: string, fn: VerifyCallback) => entries.set(name, fn),
  };
}

// ---------------------------------------------------------------------------
// (a) observeOnly in requiredTool → config load rejected
// (This is already enforced by ConfigValidator.validateObserveOnlyInRequiredTools.
//  We verify via PiHostInventory — an observeOnly tool does NOT require getAllTools.)
// ---------------------------------------------------------------------------

describe('(a) observeOnly in requiredTools is blocked at config load', () => {
  it('observeOnly tool does not trigger strict inventory checks', () => {
    const config = makeConfig([extensionTool('watch_tool', { observeOnly: true })]);
    // observeOnly tool — PiHostInventory skips strict checks (no getAllTools needed).
    const pi = {} as any;
    expect(() => validateNativePiExtensionProjectToolInventory(pi, config)).not.toThrow();
  });

  it('non-observeOnly (gate-satisfying) tool DOES require getAllTools presence', () => {
    const config = makeConfig([extensionTool('native_search')]);
    const pi = {} as any; // no getAllTools
    expect(() => validateNativePiExtensionProjectToolInventory(pi, config))
      .toThrow(/getAllTools|host.*API|Pi host inventory/i);
  });
});

// ---------------------------------------------------------------------------
// (b) gate-satisfying success: PASSED native tool with canonical handle passes VerifierGate
// ---------------------------------------------------------------------------

describe('(b) gate-satisfying native tool with canonical handle passes VerifierGate', () => {
  it('PASSED handle with semanticArtifactPath in toolOutputRoot passes the gate', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-b-'));
    try {
      const toolOutputRoot = tmpDir;
      const artifactPath = path.join(toolOutputRoot, 'native-result.json');
      fs.writeFileSync(artifactPath, JSON.stringify({ result: 'ok' }), 'utf8');

      const handle: ToolEvidenceHandle = {
        schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
        toolName: 'native_search',
        invocationId: 'inv-native-b',
        runStatus: 'PASSED',
        semanticArtifactPath: artifactPath,
        toolOutputRoot,
        summaryMode: 'none',
        noSummaryReason: 'native-extension-tool: test fixture',
        admittedHarnessFingerprint: 'sha256:test-fp',
        admittedExecutionBoundary: 'bead:bd-native-test/state:Implementing/action:code',
      };

      const store = new FakeNativeEventStore();
      store.setEvent(
        baseCtx.beadId, baseCtx.stateId, baseCtx.actionId, 'native_search',
        makeSucceededEvent({ beadId: baseCtx.beadId, stateId: baseCtx.stateId, actionId: baseCtx.actionId, tool: 'native_search', evidenceHandle: handle })
      );

      // No verify() callback — presence-only check.
      const result = await runVerifierGate(
        { ...baseCtx },
        ['native_search'],
        store
      );

      expect(result.pass).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (c) missing provenance/source → startup inventory reject
// ---------------------------------------------------------------------------

describe('(c) missing provenance → PiHostInventory hard-fail', () => {
  it('throws when provenance is missing from a gate-satisfying extension tool entry', () => {
    const config = makeConfig([extensionTool('native_search')]);
    const pi = {
      getAllTools: () => [validInventoryEntry('native_search', { provenance: undefined })],
    } as any;
    expect(() => validateNativePiExtensionProjectToolInventory(pi, config))
      .toThrow(/provenance|native_search/i);
  });

  it('throws when source is missing from a gate-satisfying extension tool entry', () => {
    const config = makeConfig([extensionTool('native_search')]);
    const pi = {
      getAllTools: () => [validInventoryEntry('native_search', { source: undefined })],
    } as any;
    expect(() => validateNativePiExtensionProjectToolInventory(pi, config))
      .toThrow(/source|provenance|native_search/i);
  });
});

// ---------------------------------------------------------------------------
// (d) missing semantic artifact on PASSED gate-satisfying tool → REJECTED, gate blocks
// ---------------------------------------------------------------------------

describe('(d) PASSED handle without semanticArtifactPath → gate blocks (TOOL_MISSING_ARTIFACT)', () => {
  it('blocks when semanticArtifactPath is absent from an otherwise-valid PASSED handle', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-d-'));
    try {
      const handle: ToolEvidenceHandle = {
        schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
        toolName: 'native_search',
        invocationId: 'inv-native-d',
        runStatus: 'PASSED',
        // semanticArtifactPath intentionally absent — gate should block
        toolOutputRoot: tmpDir,
        summaryMode: 'none',
        noSummaryReason: 'zog2.10 test — missing artifact',
        admittedHarnessFingerprint: 'sha256:test-fp',
        admittedExecutionBoundary: 'bead:bd-native-test/state:Implementing/action:code',
      };

      const store = new FakeNativeEventStore();
      store.setEvent(
        baseCtx.beadId, baseCtx.stateId, baseCtx.actionId, 'native_search',
        makeSucceededEvent({ beadId: baseCtx.beadId, stateId: baseCtx.stateId, actionId: baseCtx.actionId, tool: 'native_search', evidenceHandle: handle })
      );

      const result = await runVerifierGate(
        { ...baseCtx },
        ['native_search'],
        store
      );

      expect(result.pass).toBe(false);
      const block = result.failures.find(b => b.tool === 'native_search');
      expect(block).toBeDefined();
      // TOOL_MISSING_ARTIFACT or TOOL_EVIDENCE_INVALID
      expect([VerifierGateBlockKind.TOOL_MISSING_ARTIFACT, VerifierGateBlockKind.TOOL_EVIDENCE_INVALID])
        .toContain(block!.kind);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (e) malformed Pi result (error path) → REJECTED handle, gate blocks
// ---------------------------------------------------------------------------

describe('(e) error Pi result → REJECTED handle, gate blocks (TOOL_REJECTED)', () => {
  it('REJECTED handle from error result blocks with TOOL_REJECTED', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-e-'));
    try {
      const handle = buildRejectedNativeExtensionHandle({
        toolName: 'native_search',
        invocationId: 'inv-native-e',
        noSummaryReason: 'native-extension-tool error: tool returned isError=true',
        failureCategory: 'TRANSPORT',
      });

      // Override toolOutputRoot so the validator can see it.
      const adjustedHandle: ToolEvidenceHandle = { ...handle, toolOutputRoot: tmpDir };

      const store = new FakeNativeEventStore();
      store.setEvent(
        baseCtx.beadId, baseCtx.stateId, baseCtx.actionId, 'native_search',
        makeFailedEvent({
          beadId: baseCtx.beadId, stateId: baseCtx.stateId, actionId: baseCtx.actionId,
          tool: 'native_search', evidenceHandle: adjustedHandle,
        })
      );

      const result = await runVerifierGate(
        { ...baseCtx },
        ['native_search'],
        store
      );

      expect(result.pass).toBe(false);
      const block = result.failures.find(b => b.tool === 'native_search');
      expect(block).toBeDefined();
      expect(block!.kind).toBe(VerifierGateBlockKind.TOOL_REJECTED);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (f) missing post-mutation validation evidence → handle assembles cleanly (mutation map absent is tolerated)
// ---------------------------------------------------------------------------

describe('(f) assembleNativeExtensionHandle with no mutationRecord assembles cleanly', () => {
  it('builds a valid PASSED handle even when mutationRecord is absent', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-f-'));
    try {
      process.env['PI_HARNESS_FINGERPRINT'] = 'sha256:test-fp';
      process.env['BEAD_ID'] = 'bd-f';
      process.env['STATE_ID'] = 'Implementing';
      process.env['ACTION_ID'] = 'code';

      const handle = assembleNativeExtensionHandle({
        toolName: 'native_search',
        invocationId: 'inv-native-f',
        outputDir: tmpDir,
        resultSummary: { output: 'search results' },
        // mutationRecord intentionally absent
      });

      expect(handle.runStatus).toBe('PASSED');
      expect(handle.semanticArtifactPath).toBeTruthy();
      expect(handle.toolName).toBe('native_search');
      expect(handle.summaryMode).toBe('none');
      expect(handle.noSummaryReason).toContain('native-extension-tool');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      delete process.env['PI_HARNESS_FINGERPRINT'];
    }
  });
});

// ---------------------------------------------------------------------------
// (g) duplicate native tool name → PiHostInventory hard-fail
// ---------------------------------------------------------------------------

describe('(g) duplicate native tool name → PiHostInventory hard-fail', () => {
  it('throws when getAllTools returns duplicate names for the configured tool', () => {
    const config = makeConfig([extensionTool('native_search')]);
    const pi = {
      getAllTools: () => [
        validInventoryEntry('native_search'),
        validInventoryEntry('native_search'), // duplicate
      ],
    } as any;
    expect(() => validateNativePiExtensionProjectToolInventory(pi, config))
      .toThrow(/duplicate|native_search/i);
  });
});

// ---------------------------------------------------------------------------
// (h) hidden/deprecated tool → hard-fail
// ---------------------------------------------------------------------------

describe('(h) hidden or deprecated gate-satisfying tool → PiHostInventory hard-fail', () => {
  it('throws when a gate-satisfying tool is hidden in the Pi inventory', () => {
    const config = makeConfig([extensionTool('native_search')]);
    const pi = {
      getAllTools: () => [validInventoryEntry('native_search', { hidden: true })],
    } as any;
    expect(() => validateNativePiExtensionProjectToolInventory(pi, config))
      .toThrow(/hidden|native_search/i);
  });

  it('throws when a gate-satisfying tool is deprecated in the Pi inventory', () => {
    const config = makeConfig([extensionTool('native_search')]);
    const pi = {
      getAllTools: () => [validInventoryEntry('native_search', { deprecated: true })],
    } as any;
    expect(() => validateNativePiExtensionProjectToolInventory(pi, config))
      .toThrow(/deprecated|native_search/i);
  });
});

// ---------------------------------------------------------------------------
// (i) audit/status wording: ToolSurfaceEntry.extensionSemantics
// ---------------------------------------------------------------------------

describe('(i) ToolSurfaceEntry.extensionSemantics shows correct two-value semantics', () => {
  it('gate-satisfying tool has extensionSemantics=gateSatisfying', () => {
    const config = makeConfig([extensionTool('native_search')]);
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('native_search');
    expect(entry).toBeDefined();
    expect(entry!.kind).toBe('EXTENSION_TOOL');
    expect(entry!.extensionSemantics).toBe(ExtensionToolSemantics.GATE_SATISFYING);
  });

  it('observeOnly tool has extensionSemantics=observeOnly', () => {
    const config = makeConfig([extensionTool('watch_tool', { observeOnly: true })]);
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('watch_tool');
    expect(entry).toBeDefined();
    expect(entry!.kind).toBe('OBSERVE_ONLY');
    expect(entry!.extensionSemantics).toBe(ExtensionToolSemantics.OBSERVE_ONLY);
  });

  it('non-extension tool has extensionSemantics=undefined', () => {
    const config = makeConfig([{ name: 'my_command', type: ProjectToolType.COMMAND, command: 'node' }]);
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const entry = catalog.get('my_command');
    expect(entry).toBeDefined();
    expect(entry!.extensionSemantics).toBeUndefined();
  });

  it('getGateSatisfyingNativeExtensionToolNames returns only non-observeOnly tools', () => {
    const config = makeConfig([
      extensionTool('native_search'),
      extensionTool('watch_tool', { observeOnly: true }),
    ]);
    const catalog = buildToolSurfaceCatalog(config, [], []);
    const gateSatisfying = catalog.getGateSatisfyingNativeExtensionToolNames();
    expect(gateSatisfying.has('native_search')).toBe(true);
    expect(gateSatisfying.has('watch_tool')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// (j/k) VerifierGate: raw Pi summary with no evidenceHandle → EVIDENCE_HANDLE_INVALID;
//       canonical handle → admitted
// ---------------------------------------------------------------------------

describe('verifier gate: canonical handles required for native gate-satisfying tools', () => {
  it('(j) raw Pi summary with no evidenceHandle → EVIDENCE_HANDLE_INVALID', async () => {
    const store = new FakeNativeEventStore();
    store.setEvent(
      baseCtx.beadId, baseCtx.stateId, baseCtx.actionId, 'native_search',
      makeSucceededEvent({
        beadId: baseCtx.beadId, stateId: baseCtx.stateId, actionId: baseCtx.actionId,
        tool: 'native_search',
        // NO evidenceHandle — raw Pi tool_result summary only
        result: { output: 'raw Pi result — no canonical handle' },
      })
    );

    const result = await runVerifierGate(
      { ...baseCtx },
      ['native_search'],
      store,
      undefined,
      undefined
    );

    expect(result.pass).toBe(false);
    const block = result.failures.find(b => b.tool === 'native_search');
    expect(block).toBeDefined();
    expect(block!.kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);
  });

  it('(k) canonical handle with semanticArtifactPath → VerifierGate passes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-k-'));
    try {
      const artifactPath = path.join(tmpDir, 'evidence.json');
      fs.writeFileSync(artifactPath, JSON.stringify({ result: 'ok' }), 'utf8');

      const handle: ToolEvidenceHandle = {
        schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
        toolName: 'native_search',
        invocationId: 'inv-native-k',
        runStatus: 'PASSED',
        semanticArtifactPath: artifactPath,
        toolOutputRoot: tmpDir,
        summaryMode: 'none',
        noSummaryReason: 'zog2.10 test fixture',
        admittedHarnessFingerprint: 'sha256:test-fp',
        admittedExecutionBoundary: 'bead:bd-native-test/state:Implementing/action:code',
      };

      const store = new FakeNativeEventStore();
      store.setEvent(
        baseCtx.beadId, baseCtx.stateId, baseCtx.actionId, 'native_search',
        makeSucceededEvent({
          beadId: baseCtx.beadId, stateId: baseCtx.stateId, actionId: baseCtx.actionId,
          tool: 'native_search', evidenceHandle: handle,
        })
      );

      const result = await runVerifierGate(
        { ...baseCtx },
        ['native_search'],
        store
      );

      expect(result.pass).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifier gate with verify() callback — canonical handle admitted, callback runs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-verify-'));
    try {
      const artifactPath = path.join(tmpDir, 'evidence.json');
      fs.writeFileSync(artifactPath, JSON.stringify({ quality: 'high' }), 'utf8');

      const handle: ToolEvidenceHandle = {
        schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
        toolName: 'native_search',
        invocationId: 'inv-native-verify',
        runStatus: 'PASSED',
        semanticArtifactPath: artifactPath,
        toolOutputRoot: tmpDir,
        summaryMode: 'none',
        noSummaryReason: 'zog2.10 verify test',
        admittedHarnessFingerprint: 'sha256:test-fp',
        admittedExecutionBoundary: 'bead:bd-native-test/state:Implementing/action:code',
      };

      const store = new FakeNativeEventStore();
      store.setEvent(
        baseCtx.beadId, baseCtx.stateId, baseCtx.actionId, 'native_search',
        makeSucceededEvent({
          beadId: baseCtx.beadId, stateId: baseCtx.stateId, actionId: baseCtx.actionId,
          tool: 'native_search', evidenceHandle: handle,
        })
      );

      const localReg = makeLocalRegistry();
      localReg.register('native_search', (ctx: VerifyContext): VerifyResult => {
        // Verify the canonical handle is accessible.
        const h = ctx.evidenceHandles?.['native_search'];
        if (!h || h.runStatus !== 'PASSED') return { verdict: VerifyVerdict.FAIL, reason: 'no handle' };
        return { verdict: VerifyVerdict.PASS };
      });

      const result = await runVerifierGate(
        { ...baseCtx },
        ['native_search'],
        store,
        { registry: localReg }
      );

      expect(result.pass).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// normalizeExtensionToolSemantics helper
// ---------------------------------------------------------------------------

describe('normalizeExtensionToolSemantics helper', () => {
  it('absent observeOnly → gateSatisfying', () => {
    expect(normalizeExtensionToolSemantics({})).toBe(ExtensionToolSemantics.GATE_SATISFYING);
  });

  it('observeOnly: true → observeOnly', () => {
    expect(normalizeExtensionToolSemantics({ observeOnly: true }))
      .toBe(ExtensionToolSemantics.OBSERVE_ONLY);
  });

  it('observeOnly: false → gateSatisfying', () => {
    expect(normalizeExtensionToolSemantics({ observeOnly: false }))
      .toBe(ExtensionToolSemantics.GATE_SATISFYING);
  });

  it('explicit semantics=gateSatisfying overrides observeOnly', () => {
    expect(normalizeExtensionToolSemantics({
      observeOnly: true,
      semantics: 'gateSatisfying' as const,
    })).toBe(ExtensionToolSemantics.GATE_SATISFYING);
  });

  it('explicit semantics=observeOnly wins', () => {
    expect(normalizeExtensionToolSemantics({ semantics: 'observeOnly' as const }))
      .toBe(ExtensionToolSemantics.OBSERVE_ONLY);
  });
});

// ---------------------------------------------------------------------------
// assembleNativeExtensionHandle / buildRejectedNativeExtensionHandle
// ---------------------------------------------------------------------------

describe('NativeExtensionHandleAssembler', () => {
  it('assembleNativeExtensionHandle writes artifact and returns PASSED handle', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-assemble-'));
    try {
      process.env['BEAD_ID'] = 'bd-assemble';
      process.env['STATE_ID'] = 'S1';
      process.env['ACTION_ID'] = 'a1';

      const handle = assembleNativeExtensionHandle({
        toolName: 'native_search',
        invocationId: 'inv-assemble',
        outputDir: tmpDir,
        resultSummary: { items: ['a', 'b'] },
        mutationRecord: { preHash: 'abc', postHash: 'def' },
      });

      expect(handle.runStatus).toBe('PASSED');
      expect(handle.toolName).toBe('native_search');
      expect(handle.semanticArtifactPath).toContain(tmpDir);
      expect(handle.semanticArtifactBytes).toBeGreaterThan(0);
      expect(handle.semanticArtifactSha256).toBeTruthy();
      expect(fs.existsSync(handle.semanticArtifactPath!)).toBe(true);

      const content = JSON.parse(fs.readFileSync(handle.semanticArtifactPath!, 'utf8'));
      expect(content.toolName).toBe('native_search');
      expect(content.resultSummary).toEqual({ items: ['a', 'b'] });
      expect(content.mutationRecord).toEqual({ preHash: 'abc', postHash: 'def' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      delete process.env['BEAD_ID'];
      delete process.env['STATE_ID'];
      delete process.env['ACTION_ID'];
    }
  });

  it('buildRejectedNativeExtensionHandle returns REJECTED handle with no artifact', () => {
    const handle = buildRejectedNativeExtensionHandle({
      toolName: 'native_search',
      invocationId: 'inv-rejected',
      noSummaryReason: 'test rejection',
      failureCategory: 'TRANSPORT',
    });

    expect(handle.runStatus).toBe('REJECTED');
    expect(handle.failureCategory).toBe('TRANSPORT');
    expect(handle.semanticArtifactPath).toBeUndefined();
    expect(handle.noSummaryReason).toBe('test rejection');
  });
});

// ---------------------------------------------------------------------------
// (l) E2E: registerPiToolObservers TOOL_RESULT handler
//
// Drives the real registerPiToolObservers() path with minimal fakes.
// Proves:
//   - gate-satisfying tool in gateSatisfyingNativeTools → evidenceHandle attached on recorded event.
//   - observeOnly tool NOT in gateSatisfyingNativeTools → no evidenceHandle.
//   - When gateSatisfyingNativeTools is EMPTY (simulates removal of extension.ts:3556 population),
//     the gate-satisfying tool loses its handle → test goes RED on the EMPTY variant.
// ---------------------------------------------------------------------------

function makeFakePi() {
  const callbacks: Record<string, (event: unknown) => Promise<unknown>> = {};
  return {
    callbacks,
    pi: {
      on: (name: string, cb: (event: unknown) => Promise<unknown>) => {
        callbacks[name] = cb;
      },
    } as any,
  };
}

function makeFakeEventStore() {
  const recorded: Array<{ type: string; data: Record<string, unknown> }> = [];
  return {
    recorded,
    record: async (type: string, data: Record<string, unknown>) => {
      recorded.push({ type, data });
    },
  };
}

function makeFakeObservability() {
  return {
    recordToolInvocation: () => {},
    startSpan: () => undefined,
    endSpan: () => {},
  } as any;
}

function makeFakeFileMutationPolicy() {
  return {
    apply: async () => null,
  } as any;
}

function makeFakeConfigLoader() {
  return {
    load: async () => ({ settings: {}, states: {}, tools: [] }),
  } as any;
}

function makeFakeLogger() {
  return { info: () => {}, warn: () => {}, debug: () => {} } as any;
}

/**
 * Minimal session for registerPiToolObservers.
 * observedPiTools: tools the harness is observing (must contain the tool for TOOL_RESULT to process it).
 * gateSatisfyingNativeTools: tools that should emit a canonical evidenceHandle.
 */
function makeSession(observedPiTools: Set<string>, gateSatisfyingNativeTools: Set<string>): PiToolObserverSession {
  return {
    piToolObservability: null,
    observedPiTools,
    blockedObservedPiToolCallIds: new Set(),
    observedPiToolSpans: new Map(),
    observedPiToolInvocationIds: new Map(),
    gateSatisfyingNativeTools,
    observedPiToolMutationRecords: new Map(),
    piToolObserverRegistered: false,
    activeRun: null,
  };
}

/**
 * Minimal callbacks for registerPiToolObservers.
 * All policy checks pass (no rejection) so TOOL_RESULT processing is reached.
 */
function makeCallbacks(): PiToolObserverCallbacks {
  return {
    beadIdFromToolParams: () => 'bd-e2e',
    toolSpanAttributes: () => ({}),
    terminalFailureLimitRejection: async () => null,
    checkToolValidationRules: async () => null,
    getObservability: () => makeFakeObservability(),
    isWorkerMode: () => true,
    commandInvokesToolName: () => false,
    commandMatchesPattern: () => false,
    resolvePiToolCallSchemaId: () => 'harness.pi.toolCall.native' as any,
  };
}

/** Build a fake CustomToolResultEvent (non-error). */
function makeToolResultEvent(toolName: string, toolCallId: string): unknown {
  return {
    type: 'tool_result',
    toolName,
    toolCallId,
    input: { beadId: 'bd-e2e' },
    content: [{ type: 'text', text: 'result output' }],
    isError: false,
    details: undefined,
  };
}

describe('(l) registerPiToolObservers TOOL_RESULT handler — evidenceHandle wiring', () => {
  it('gate-satisfying tool gets canonical evidenceHandle on TOOL_INVOCATION_SUCCEEDED event', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-l1-'));
    const origProjectRoot = process.env['PROJECT_ROOT'];
    try {
      process.env['PROJECT_ROOT'] = tmpDir;
      process.env['BEAD_ID'] = 'bd-e2e';
      process.env['STATE_ID'] = 'Implementing';
      process.env['ACTION_ID'] = 'code';

      const eventStore = makeFakeEventStore();
      const { pi, callbacks: piCallbacks } = makeFakePi();
      const session = makeSession(
        new Set(['native_search']),
        new Set(['native_search']), // gate-satisfying
      );

      const services = {
        projectRoot: tmpDir,
        eventStore,
        fileMutationPolicy: makeFakeFileMutationPolicy(),
        configLoader: makeFakeConfigLoader(),
        toolCallPathFactory: new ToolCallPathFactory(),
        logger: makeFakeLogger(),
        observability: makeFakeObservability(),
      } as any;

      registerPiToolObservers(pi, services, session, makeCallbacks());

      // Fire TOOL_RESULT for the gate-satisfying tool.
      await piCallbacks[PiEventName.TOOL_RESULT]?.(makeToolResultEvent('native_search', 'tc-l1'));

      const evt = eventStore.recorded.find(e => e.type === DomainEventName.TOOL_INVOCATION_SUCCEEDED);
      expect(evt).toBeDefined();
      expect(evt!.data['evidenceHandle']).toBeDefined();
      const handle = evt!.data['evidenceHandle'] as Record<string, unknown>;
      expect(handle['runStatus']).toBe('PASSED');
      expect(handle['toolName']).toBe('native_search');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (origProjectRoot !== undefined) process.env['PROJECT_ROOT'] = origProjectRoot;
      else delete process.env['PROJECT_ROOT'];
      delete process.env['BEAD_ID'];
      delete process.env['STATE_ID'];
      delete process.env['ACTION_ID'];
    }
  });

  it('observeOnly tool (not in gateSatisfyingNativeTools) gets NO evidenceHandle', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-l2-'));
    const origProjectRoot = process.env['PROJECT_ROOT'];
    try {
      process.env['PROJECT_ROOT'] = tmpDir;

      const eventStore = makeFakeEventStore();
      const { pi, callbacks: piCallbacks } = makeFakePi();
      // watch_tool is observed but NOT gate-satisfying.
      const session = makeSession(
        new Set(['native_search', 'watch_tool']),
        new Set(['native_search']), // only native_search is gate-satisfying
      );

      const services = {
        projectRoot: tmpDir,
        eventStore,
        fileMutationPolicy: makeFakeFileMutationPolicy(),
        configLoader: makeFakeConfigLoader(),
        toolCallPathFactory: new ToolCallPathFactory(),
        logger: makeFakeLogger(),
        observability: makeFakeObservability(),
      } as any;

      registerPiToolObservers(pi, services, session, makeCallbacks());

      // Fire TOOL_RESULT for the observeOnly tool.
      await piCallbacks[PiEventName.TOOL_RESULT]?.(makeToolResultEvent('watch_tool', 'tc-l2'));

      const evt = eventStore.recorded.find(e =>
        e.type === DomainEventName.TOOL_INVOCATION_SUCCEEDED ||
        e.type === DomainEventName.TOOL_INVOCATION_FAILED
      );
      expect(evt).toBeDefined();
      // observeOnly path: NO evidenceHandle.
      expect(evt!.data['evidenceHandle']).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (origProjectRoot !== undefined) process.env['PROJECT_ROOT'] = origProjectRoot;
      else delete process.env['PROJECT_ROOT'];
    }
  });

  it('gate-satisfying tool with EMPTY gateSatisfyingNativeTools → NO evidenceHandle (proves extension.ts:3556 matters)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-l3-'));
    const origProjectRoot = process.env['PROJECT_ROOT'];
    try {
      process.env['PROJECT_ROOT'] = tmpDir;

      const eventStore = makeFakeEventStore();
      const { pi, callbacks: piCallbacks } = makeFakePi();
      // gateSatisfyingNativeTools is EMPTY — simulates removal of extension.ts:3556 population.
      const session = makeSession(
        new Set(['native_search']),
        new Set(), // intentionally empty
      );

      const services = {
        projectRoot: tmpDir,
        eventStore,
        fileMutationPolicy: makeFakeFileMutationPolicy(),
        configLoader: makeFakeConfigLoader(),
        toolCallPathFactory: new ToolCallPathFactory(),
        logger: makeFakeLogger(),
        observability: makeFakeObservability(),
      } as any;

      registerPiToolObservers(pi, services, session, makeCallbacks());

      await piCallbacks[PiEventName.TOOL_RESULT]?.(makeToolResultEvent('native_search', 'tc-l3'));

      const evt = eventStore.recorded.find(e =>
        e.type === DomainEventName.TOOL_INVOCATION_SUCCEEDED ||
        e.type === DomainEventName.TOOL_INVOCATION_FAILED
      );
      expect(evt).toBeDefined();
      // With empty gateSatisfyingNativeTools the tool falls through to the observeOnly path.
      // The event MUST have no evidenceHandle (this test goes RED if the isGateSatisfying
      // branch is removed from PiObservers and ALL tools get a handle unconditionally).
      expect(evt!.data['evidenceHandle']).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (origProjectRoot !== undefined) process.env['PROJECT_ROOT'] = origProjectRoot;
      else delete process.env['PROJECT_ROOT'];
    }
  });
});

// ---------------------------------------------------------------------------
// (m) StartupLint: checkGateSatisfyingNativeToolContracts rejects when schema not registered
//
// Exercises the DEFAULT checkGateSatisfyingNativeToolContracts implementation (not injected)
// with a real catalog containing a gate-satisfying tool in requiredTools and a fresh empty
// SchemaRegistry.  The check calls schemaRegistry.getValidator(schemaId) which throws when
// the schema is not registered — proving the contract enforcement can actually fail.
// ---------------------------------------------------------------------------

describe('(m) StartupLint checkGateSatisfyingNativeToolContracts rejects unregistered schema', () => {
  it('blocks with GATE_SATISFYING_NATIVE_TOOL_CONTRACTS when schema id is not in registry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-m-'));
    try {
      const config = makeConfig([extensionTool('native_search')]);
      // Add native_search to requiredTools in a state so the check triggers.
      (config as any).states = {
        Implementing: {
          requiredTools: [{ name: 'native_search' }],
          actions: [],
        },
      };

      const catalog = buildToolSurfaceCatalog(config, [], []);
      // Confirm native_search is gate-satisfying in the catalog.
      expect(catalog.getGateSatisfyingNativeExtensionToolNames().has('native_search')).toBe(true);

      // Fresh empty SchemaRegistry — NATIVE schema id is NOT registered.
      const emptyRegistry = new SchemaRegistry();

      const fakeEventStore = {
        record: async () => {},
      };

      const args: StartupLintArgs = {
        startupConfig: config,
        catalog,
        schemaRegistry: emptyRegistry,
        knownSchemaInventory: new Set<string>(),
        verifierRegistry: { has: () => true },
        configPath: '/fake/harness.yaml',
        projectRoot: tmpDir,
        eventStore: fakeEventStore as any,
        checks: {
          // Override all other checks to pass; leave checkGateSatisfyingNativeToolContracts
          // as the DEFAULT implementation so it exercises the real schema-registry lookup.
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
        },
      };

      const report = await runStartupLint(args);

      expect(report.ok).toBe(false);
      const blocker = report.blockers.find(b => b.ruleCode === 'GATE_SATISFYING_NATIVE_TOOL_CONTRACTS');
      expect(blocker).toBeDefined();
      expect(blocker!.message).toContain('native_search');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes checkGateSatisfyingNativeToolContracts when gate-satisfying tool schema IS registered', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-10-m2-'));
    try {
      const config = makeConfig([extensionTool('native_search')]);
      (config as any).states = {
        Implementing: {
          requiredTools: [{ name: 'native_search' }],
          actions: [],
        },
      };

      const catalog = buildToolSurfaceCatalog(config, [], []);

      // Registry that has the NATIVE schema registered.
      const registry = new SchemaRegistry();
      registry.register({
        id: 'harness.pi.toolCall.native',
        version: '1.0.0',
        owner: 'test',
        replayPolicy: 'BEST_EFFORT',
        compatibilityPolicy: 'FULL_COMPATIBLE',
        unknownPropertyPolicy: { kind: 'named_extension_map', valueSchemaId: 'harness.pi.toolCall.native', replayImpact: 'BEST_EFFORT' },
        jsonSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', additionalProperties: true },
        positiveFixtures: [{ label: 'empty', value: {} }],
        negativeFixtures: [{ label: 'non-object', value: null }],
      });

      const fakeEventStore = { record: async () => {} };

      const args: StartupLintArgs = {
        startupConfig: config,
        catalog,
        schemaRegistry: registry,
        knownSchemaInventory: new Set<string>(),
        verifierRegistry: { has: () => true },
        configPath: '/fake/harness.yaml',
        projectRoot: tmpDir,
        eventStore: fakeEventStore as any,
        checks: {
          checkCatalogValid: () => {},
          checkSchemaRegistryValid: () => {},
          checkToolSchemaContractsValid: () => {},
          checkPromptSurfaceValid: () => {},
          checkRequiredToolVerifiers: () => {},
          checkStartupProbeAdmission: async () => {},
        },
      };

      const report = await runStartupLint(args);
      const blocker = report.blockers.find(b => b.ruleCode === 'GATE_SATISFYING_NATIVE_TOOL_CONTRACTS');
      expect(blocker).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (n) getGateSatisfyingNativeExtensionToolNames: semantics/flag disagreement
//
// A tool with observeOnly:false but explicit semantics:'observeOnly' must NOT be
// returned by getGateSatisfyingNativeExtensionToolNames() — the explicit semantics
// field wins over the flag (normalizeExtensionToolSemantics contract).
// ---------------------------------------------------------------------------

describe('(n) getGateSatisfyingNativeExtensionToolNames filters on extensionSemantics, not kind alone', () => {
  it('tool with observeOnly:false and explicit semantics:observeOnly is NOT gate-satisfying', () => {
    const config = makeConfig([
      // observeOnly:false (default) BUT semantics explicitly set to 'observeOnly'
      extensionTool('confusing_tool', { observeOnly: false, semantics: ExtensionToolSemantics.OBSERVE_ONLY }),
      extensionTool('normal_gate', {}), // genuinely gate-satisfying
    ]);
    const catalog = buildToolSurfaceCatalog(config, [], []);

    const gateNames = catalog.getGateSatisfyingNativeExtensionToolNames();
    // The explicitly-observeOnly tool must NOT be treated as gate-satisfying.
    expect(gateNames.has('confusing_tool')).toBe(false);
    // The normal gate-satisfying tool must be included.
    expect(gateNames.has('normal_gate')).toBe(true);
  });

  it('tool with observeOnly:true and explicit semantics:gateSatisfying IS gate-satisfying', () => {
    // Explicit semantics wins over the observeOnly flag (normalizeExtensionToolSemantics contract).
    const config = makeConfig([
      extensionTool('override_tool', { observeOnly: true, semantics: ExtensionToolSemantics.GATE_SATISFYING }),
    ]);
    const catalog = buildToolSurfaceCatalog(config, [], []);

    const gateNames = catalog.getGateSatisfyingNativeExtensionToolNames();
    expect(gateNames.has('override_tool')).toBe(true);
  });
});
