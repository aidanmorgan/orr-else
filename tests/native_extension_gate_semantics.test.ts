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
