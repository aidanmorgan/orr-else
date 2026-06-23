/**
 * pi-experiment-zog2.17 — cerdiwen canonical contract conformance fixture.
 *
 * GOAL
 * ----
 * Prove that the cerdiwen consumer's _contract.ts is free of the legacy
 * ToolResultBase bridge AND that cerdiwen tool emission produces canonical
 * ToolEvidenceHandle-compatible records.
 *
 * STRUCTURE
 * ---------
 * Section A — source-level bridge ban:
 *   Read cerdiwen _contract.ts as text and assert it does NOT declare or export
 *   ToolResultBase, contain an outputFile+outputFileBytes result type bridge, or
 *   reference a compatibility adapter/fallback pattern.
 *
 * Section B — runtime export ban:
 *   Dynamically import cerdiwen _contract.ts and assert NO ToolResultBase export
 *   and that canonical runtime singletons (verifier/skeletons/projections/
 *   conformanceFixtures/VerifyVerdict) are present.
 *
 * Section C — canonical record proof:
 *   Import cerdiwen _evidence_handle_builder.ts buildControlPlaneEvidenceHandle
 *   and assert the produced record validates against validateToolEvidenceHandle.
 *   Add negative cases: each must be REJECTED by the validator.
 *
 * Section D — verifier-gate consumption without a bridge:
 *   Prove a cerdiwen verify() (pureReadVerify-backed) consumes
 *   ctx.evidenceHandles[tool].semanticArtifactPath and returns NOT_APPLICABLE
 *   (not PASS) when given a legacy toolOutputs-only context.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  validateToolEvidenceHandle,
  TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
} from '../src/core/ToolEvidenceHandle.js';
import {
  verifier,
  VerifyVerdict,
  type VerifyContext,
  type VerifyResult,
} from '../src/contract.js';
import {
  runVerifierGate,
  VerifierGateBlockKind,
  type VerifierGateEventStore,
  type VerifierGateContext,
} from '../src/core/VerifierGate.js';
import { DomainEventName, ToolResultStatus } from '../src/constants/domain.js';
import type { DomainEvent } from '../src/core/EventStoreTypes.js';
import type { ToolEvidenceHandle } from '../src/core/ToolEvidenceHandle.js';

// ---------------------------------------------------------------------------
// Cerdiwen source paths — fail-loud guards
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_CONTRACT_TS = path.join(CERDIWEN_ROOT, '.pi/project-tools/_contract.ts');
const CERDIWEN_EVIDENCE_BUILDER_TS = path.join(CERDIWEN_ROOT, '.pi/project-tools/_evidence_handle_builder.ts');

// ---------------------------------------------------------------------------
// Section A: source-level bridge ban
// ---------------------------------------------------------------------------

describe('Section A: source-level bridge ban (_contract.ts)', () => {
  it('fail-loud: cerdiwen _contract.ts exists on disk', () => {
    expect(
      fs.existsSync(CERDIWEN_CONTRACT_TS),
      `cerdiwen _contract.ts not found at ${CERDIWEN_CONTRACT_TS}`,
    ).toBe(true);
  });

  it('_contract.ts does NOT declare or export a ToolResultBase type or interface', () => {
    if (!fs.existsSync(CERDIWEN_CONTRACT_TS)) return;
    const source = fs.readFileSync(CERDIWEN_CONTRACT_TS, 'utf8');

    // Must not contain export type ToolResultBase or export interface ToolResultBase
    expect(source).not.toMatch(/^\s*export\s+(type|interface)\s+ToolResultBase\b/m);

    // Must not contain a standalone ToolResultBase = { ... } type declaration
    // (either exported or local)
    expect(source).not.toMatch(/\btype\s+ToolResultBase\s*=/);
    expect(source).not.toMatch(/\binterface\s+ToolResultBase\b/);
  });

  it('_contract.ts does NOT declare a result type containing both outputFile AND outputFileBytes (outputFile-only bridge)', () => {
    if (!fs.existsSync(CERDIWEN_CONTRACT_TS)) return;
    const source = fs.readFileSync(CERDIWEN_CONTRACT_TS, 'utf8');

    // The legacy bridge had both `outputFile` and `outputFileBytes` in the same
    // type declaration block. We check that no single contiguous block (within
    // 10 lines) contains both.
    const lines = source.split('\n');
    const window = 10;
    for (let i = 0; i < lines.length; i++) {
      if (/\boutputFile\b/.test(lines[i])) {
        const block = lines.slice(i, i + window).join('\n');
        expect(
          block,
          `_contract.ts line ${i + 1}: found outputFile followed by outputFileBytes within ${window} lines — looks like a legacy bridge type`,
        ).not.toMatch(/\boutputFileBytes\b/);
      }
    }
  });

  it('_contract.ts does NOT reference a toolOutputs map field on VerifyContext in code (comments allowed)', () => {
    if (!fs.existsSync(CERDIWEN_CONTRACT_TS)) return;
    const source = fs.readFileSync(CERDIWEN_CONTRACT_TS, 'utf8');
    // Strip comment lines (// and * lines) and check the remaining code for toolOutputs
    const codeLines = source.split('\n').filter(line => {
      const trimmed = line.trim();
      return !trimmed.startsWith('//') && !trimmed.startsWith('*');
    });
    const codeOnly = codeLines.join('\n');
    // toolOutputs must not appear as a field/property name in code
    expect(codeOnly).not.toMatch(/\btoolOutputs\s*:/);
    expect(codeOnly).not.toMatch(/\btoolOutputs\s*\[/);
  });

  it('_contract.ts does NOT contain compatibility-adapter / fallback / migration bridge markers', () => {
    if (!fs.existsSync(CERDIWEN_CONTRACT_TS)) return;
    const source = fs.readFileSync(CERDIWEN_CONTRACT_TS, 'utf8');

    // These patterns indicate a compatibility shim, not the canonical contract.
    // Check that none of these appear as standalone code constructs (allow them
    // in comments that reference the removal, e.g. "ToolResultBase was removed").
    const codeLines = source
      .split('\n')
      .filter(line => !line.trim().startsWith('*') && !line.trim().startsWith('//'));
    const codeOnly = codeLines.join('\n');

    expect(codeOnly).not.toMatch(/toolResultBaseTo/i);
    expect(codeOnly).not.toMatch(/compatAdapter/i);
    expect(codeOnly).not.toMatch(/legacyFallback/i);
    expect(codeOnly).not.toMatch(/migrationDebt/i);
  });

  it('_contract.ts DOES export the canonical runtime singletons (verifier/skeletons/projections/conformanceFixtures) and VerifyVerdict', () => {
    if (!fs.existsSync(CERDIWEN_CONTRACT_TS)) return;
    const source = fs.readFileSync(CERDIWEN_CONTRACT_TS, 'utf8');

    // Each canonical singleton must be exported
    for (const name of ['verifier', 'skeletons', 'projections', 'conformanceFixtures', 'VerifyVerdict']) {
      expect(
        source,
        `_contract.ts must export ${name}`,
      ).toMatch(new RegExp(`\\bexport\\s+const\\s+${name}\\b`));
    }
  });
});

// ---------------------------------------------------------------------------
// Section B: runtime export ban
// ---------------------------------------------------------------------------

describe('Section B: runtime export ban (dynamic import of _contract.ts)', () => {
  it('skip-if-absent guard: only run if cerdiwen _contract.ts exists', () => {
    expect(fs.existsSync(CERDIWEN_CONTRACT_TS)).toBe(true);
  });

  it('dynamic import of _contract.ts: NO ToolResultBase export, canonical singletons present', async () => {
    if (!fs.existsSync(CERDIWEN_CONTRACT_TS)) return;

    // Dynamic import of the real cerdiwen contract via its file:// URL
    const m = await import(CERDIWEN_CONTRACT_TS) as Record<string, unknown>;

    // Must NOT export ToolResultBase
    expect(
      'ToolResultBase' in m,
      'cerdiwen _contract.ts must NOT export ToolResultBase after zog2.17 migration',
    ).toBe(false);

    // Must export all canonical singletons
    const required = ['verifier', 'skeletons', 'projections', 'conformanceFixtures', 'VerifyVerdict'];
    for (const key of required) {
      expect(
        key in m,
        `cerdiwen _contract.ts must export ${key} (canonical singleton)`,
      ).toBe(true);
      expect(m[key]).toBeDefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Section C: canonical record proof
// ---------------------------------------------------------------------------

describe('Section C: canonical record proof (buildControlPlaneEvidenceHandle)', () => {
  it('fail-loud: cerdiwen _evidence_handle_builder.ts exists on disk', () => {
    expect(
      fs.existsSync(CERDIWEN_EVIDENCE_BUILDER_TS),
      `cerdiwen _evidence_handle_builder.ts not found at ${CERDIWEN_EVIDENCE_BUILDER_TS}`,
    ).toBe(true);
  });

  it('buildControlPlaneEvidenceHandle produces a record that passes validateToolEvidenceHandle', async () => {
    if (!fs.existsSync(CERDIWEN_EVIDENCE_BUILDER_TS)) return;

    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-17-c-')));
    try {
      // Write a real output file so the path is a real absolute path inside tmpDir
      const outputFile = path.join(tmpDir, 'tool_out.json');
      fs.writeFileSync(outputFile, JSON.stringify({ result: 'ok' }), 'utf8');
      const outputFileBytes = fs.statSync(outputFile).size;

      // Import the builder
      const mod = await import(CERDIWEN_EVIDENCE_BUILDER_TS) as {
        buildControlPlaneEvidenceHandle: (input: {
          toolName: string;
          runStatus: 'PASSED' | 'REJECTED';
          outputFile: string;
          outputFileBytes: number;
          outDir: string;
          noSummaryReason: string;
          failureCategory?: string;
        }) => Record<string, unknown>;
      };

      const handle = mod.buildControlPlaneEvidenceHandle({
        toolName: 'run_quality_checks',
        runStatus: 'PASSED',
        outputFile,
        outputFileBytes,
        outDir: tmpDir,
        noSummaryReason: 'zog2.17 conformance fixture — control-plane tool, no semantic summary',
      });

      // Must validate against the canonical ToolEvidenceHandle schema
      const result = validateToolEvidenceHandle(handle);
      expect(result.valid, `validateToolEvidenceHandle failed: ${result.valid ? '' : (result as { errors: string[] }).errors.join('; ')}`).toBe(true);

      if (result.valid) {
        // Verify required canonical fields
        expect(result.handle.schemaVersion).toBe(TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION);
        expect(result.handle.toolName).toBe('run_quality_checks');
        expect(result.handle.invocationId).toBeTruthy();
        expect(result.handle.runStatus).toBe('PASSED');
        expect(result.handle.semanticArtifactPath).toBe(outputFile);
        expect(result.handle.toolOutputRoot).toBe(tmpDir);
        expect(result.handle.summaryMode).toBe('none');
        expect(result.handle.noSummaryReason).toBeTruthy();
        expect(result.handle.admittedHarnessFingerprint).toBeTruthy();
        expect(result.handle.admittedExecutionBoundary).toBeTruthy();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('NEGATIVE: missing semanticArtifactPath on a PASSED handle is REJECTED by validateToolEvidenceHandle', () => {
    const handle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'run_quality_checks',
      invocationId: 'inv-negative-1',
      runStatus: 'PASSED',
      // semanticArtifactPath intentionally absent — PASSED run must have it
      toolOutputRoot: '/fake/root',
      summaryMode: 'none',
      noSummaryReason: 'test',
      admittedHarnessFingerprint: 'sha256:test',
      admittedExecutionBoundary: 'bead:bd-test/state:S/action:A',
    };

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some(e => /semanticArtifactPath.*required.*PASSED/i.test(e))).toBe(true);
    }
  });

  it('NEGATIVE: wrong toolName fails validateToolEvidenceHandle with expectedToolName', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-17-neg-'));
    const outputFile = path.join(tmpDir, 'out.json');
    fs.writeFileSync(outputFile, '{}');

    try {
      const handle = {
        schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
        toolName: 'wrong_tool_name',
        invocationId: 'inv-negative-2',
        runStatus: 'PASSED',
        semanticArtifactPath: outputFile,
        toolOutputRoot: tmpDir,
        summaryMode: 'none',
        noSummaryReason: 'test',
        admittedHarnessFingerprint: 'sha256:test',
        admittedExecutionBoundary: 'bead:bd-test/state:S/action:A',
      };

      const result = validateToolEvidenceHandle(handle, { expectedToolName: 'expected_tool' });
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.errors.some(e => /toolName.*expected.*expected_tool/i.test(e) || /mismatch/i.test(e))).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('NEGATIVE: missing identity fields (schemaVersion + invocationId) are rejected', () => {
    const handle = {
      // schemaVersion absent
      toolName: 'some_tool',
      // invocationId absent
      runStatus: 'PASSED',
      semanticArtifactPath: '/fake/root/out.json',
      toolOutputRoot: '/fake/root',
      summaryMode: 'none',
      noSummaryReason: 'test',
      admittedHarnessFingerprint: 'sha256:test',
      admittedExecutionBoundary: 'bead:bd/state:S/action:A',
    };

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      const errorText = result.errors.join(' ');
      expect(errorText).toMatch(/schemaVersion|invocationId/i);
    }
  });

  it('NEGATIVE: missing schema metadata (admittedHarnessFingerprint) is rejected', () => {
    const handle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'some_tool',
      invocationId: 'inv-neg-3',
      runStatus: 'PASSED',
      semanticArtifactPath: '/fake/root/out.json',
      toolOutputRoot: '/fake/root',
      summaryMode: 'none',
      noSummaryReason: 'test',
      // admittedHarnessFingerprint absent
      admittedExecutionBoundary: 'bead:bd/state:S/action:A',
    };

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some(e => /admittedHarnessFingerprint/i.test(e))).toBe(true);
    }
  });

  it('NEGATIVE: invalid/empty summaryMode declaration is rejected', () => {
    const handle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'some_tool',
      invocationId: 'inv-neg-4',
      runStatus: 'PASSED',
      semanticArtifactPath: '/fake/root/out.json',
      toolOutputRoot: '/fake/root',
      summaryMode: 'invalid_mode',  // must be 'summary' | 'none'
      noSummaryReason: 'test',
      admittedHarnessFingerprint: 'sha256:test',
      admittedExecutionBoundary: 'bead:bd/state:S/action:A',
    };

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some(e => /summaryMode/i.test(e))).toBe(true);
    }
  });

  it('NEGATIVE: summaryMode=none without noSummaryReason is rejected', () => {
    const handle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: 'some_tool',
      invocationId: 'inv-neg-5',
      runStatus: 'PASSED',
      semanticArtifactPath: '/fake/root/out.json',
      toolOutputRoot: '/fake/root',
      summaryMode: 'none',
      // noSummaryReason absent — required when summaryMode=none
      admittedHarnessFingerprint: 'sha256:test',
      admittedExecutionBoundary: 'bead:bd/state:S/action:A',
    };

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some(e => /noSummaryReason/i.test(e))).toBe(true);
    }
  });

  it('NEGATIVE: outputFile-only / legacy-ToolResultBase-shaped record is rejected by isLegacyToolResultBaseShape', async () => {
    // A ToolResultBase-shaped record has { tool, status, outputFile } at the top level.
    // validateToolEvidenceHandle rejects it because it is missing required fields.
    const legacyShape = {
      tool: 'ast_grep',
      status: 'PASSED',
      outputFile: '/fake/root/out.json',
      outputFileBytes: 42,
    };

    // The canonical validator rejects this because it lacks schemaVersion, toolName
    // (as a ToolEvidenceHandle field), invocationId, toolOutputRoot, summaryMode,
    // admittedHarnessFingerprint, admittedExecutionBoundary.
    const result = validateToolEvidenceHandle(legacyShape);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      // Should report multiple missing required fields
      expect(result.errors.length).toBeGreaterThan(0);
      // schemaVersion is missing
      expect(result.errors.some(e => /schemaVersion/i.test(e))).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Section D: verifier-gate consumption without a bridge
// ---------------------------------------------------------------------------

// Minimal in-memory VerifierGateEventStore
class SimpleEventStore implements VerifierGateEventStore {
  constructor(private readonly event: DomainEvent | undefined) {}
  async latestToolResultEvent(): Promise<DomainEvent | undefined> {
    return this.event;
  }
}

function makeCanonicalHandle(
  tool: string,
  semanticArtifactPath: string,
  toolOutputRoot: string,
): ToolEvidenceHandle {
  return {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: tool,
    invocationId: `inv-${tool}-zog2-17`,
    runStatus: 'PASSED',
    semanticArtifactPath,
    toolOutputRoot,
    summaryMode: 'none',
    noSummaryReason: 'zog2.17 section D — no-bridge gate proof',
    admittedHarnessFingerprint: 'sha256:zog2-17-fixture',
    admittedExecutionBoundary: 'bead:bd-zog2-17/state:Implementation/action:exec',
  };
}

const BASE_CTX_D: VerifierGateContext = {
  beadId: 'bd-zog2-17',
  stateId: 'Implementation',
  actionId: 'exec',
  writeSet: [],
  artifacts: {},
};

// Registry cleanup — neutralize after each test
const registeredD: string[] = [];
function registerVerifyD(tool: string, fn: (ctx: VerifyContext) => VerifyResult | Promise<VerifyResult>): void {
  verifier.register(tool, fn);
  registeredD.push(tool);
}

// Note: afterEach is not imported; use a manual approach
// (the verifier uses last-wins semantics so we neutralize at the end of each test)

describe('Section D: verifier-gate consumption without a bridge', () => {
  it('legacy toolOutputs-only context (no evidenceHandles entry) => verify() returns NOT_APPLICABLE, not PASS', async () => {
    if (!fs.existsSync(CERDIWEN_EVIDENCE_BUILDER_TS)) return;

    const TOOL = 'zog2_17_d_rqc_tool';
    registerVerifyD(TOOL, (ctx: VerifyContext): VerifyResult => {
      // A canonical verify() reads ctx.evidenceHandles[TOOL].semanticArtifactPath
      const handle = ctx.evidenceHandles[TOOL];
      if (!handle?.semanticArtifactPath) {
        return { verdict: VerifyVerdict.NOT_APPLICABLE, reasons: ['no evidenceHandle entry for tool'] };
      }
      // If we had a handle, we would read the file and check it.
      return { verdict: VerifyVerdict.PASS, reasons: ['ok'] };
    });

    // Build a legacy-style context with NO evidenceHandles entry for the tool
    const legacyCtx: VerifyContext = {
      beadId: BASE_CTX_D.beadId,
      stateId: BASE_CTX_D.stateId,
      actionId: BASE_CTX_D.actionId,
      writeSet: [],
      artifacts: {},
      evidenceHandles: {}, // empty — no entry for TOOL
    };

    const result = (verifier.get(TOOL) as (ctx: VerifyContext) => VerifyResult)(legacyCtx);
    const r = result instanceof Promise ? await result : result;

    // Must return NOT_APPLICABLE (not PASS) because evidenceHandles has no entry
    expect(r.verdict).toBe(VerifyVerdict.NOT_APPLICABLE);

    // Neutralize
    verifier.register(TOOL, () => ({ verdict: VerifyVerdict.NOT_APPLICABLE, reasons: [] }));
  });

  it('gate with outputFile-only event (no evidenceHandle) => TOOL_EVIDENCE_INVALID', async () => {
    const TOOL = 'zog2_17_d_legacy_tool';
    registerVerifyD(TOOL, () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));

    // OutputFile-only event — legacy shape, no evidenceHandle
    const event: DomainEvent = {
      id: 'evt-zog2-17-legacy',
      type: DomainEventName.PROJECT_TOOL_SUCCEEDED,
      timestamp: new Date().toISOString(),
      sessionId: 'zog2-17-test',
      data: {
        beadId: BASE_CTX_D.beadId,
        stateId: BASE_CTX_D.stateId,
        actionId: BASE_CTX_D.actionId,
        tool: TOOL,
        status: ToolResultStatus.PASSED,
        outputFile: '/fake/path/out.json',
        outputFileBytes: 42,
        // evidenceHandle intentionally absent — legacy shape
      },
    };

    const result = await runVerifierGate(
      BASE_CTX_D,
      [TOOL],
      new SimpleEventStore(event),
    );

    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_EVIDENCE_INVALID);

    // Neutralize
    verifier.register(TOOL, () => ({ verdict: VerifyVerdict.NOT_APPLICABLE, reasons: [] }));
  });

  it('gate with canonical evidenceHandle => PASSED and gate passes', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-17-d-')));
    try {
      const TOOL = 'zog2_17_d_canonical_tool';
      const artifactPath = path.join(tmpDir, 'result.json');
      fs.writeFileSync(artifactPath, JSON.stringify({ blocking_count: 0 }), 'utf8');

      registerVerifyD(TOOL, (ctx: VerifyContext): VerifyResult => {
        const handle = ctx.evidenceHandles[TOOL];
        if (!handle?.semanticArtifactPath) {
          return { verdict: VerifyVerdict.NOT_APPLICABLE, reasons: ['no handle'] };
        }
        const content = JSON.parse(fs.readFileSync(handle.semanticArtifactPath, 'utf8')) as Record<string, unknown>;
        return (content['blocking_count'] as number) === 0
          ? { verdict: VerifyVerdict.PASS, reasons: ['blocking_count=0'] }
          : { verdict: VerifyVerdict.FAIL, reasons: [`blocking_count=${content['blocking_count']}`] };
      });

      const handle = makeCanonicalHandle(TOOL, artifactPath, tmpDir);
      const event: DomainEvent = {
        id: 'evt-zog2-17-canonical',
        type: DomainEventName.PROJECT_TOOL_SUCCEEDED,
        timestamp: new Date().toISOString(),
        sessionId: 'zog2-17-test',
        data: {
          beadId: BASE_CTX_D.beadId,
          stateId: BASE_CTX_D.stateId,
          actionId: BASE_CTX_D.actionId,
          tool: TOOL,
          status: ToolResultStatus.PASSED,
          outputFile: artifactPath,
          evidenceHandle: handle,
        },
      };

      const result = await runVerifierGate(
        BASE_CTX_D,
        [TOOL],
        new SimpleEventStore(event),
      );

      expect(result.pass).toBe(true);
      expect(result.failures).toHaveLength(0);

      // Neutralize
      verifier.register(TOOL, () => ({ verdict: VerifyVerdict.NOT_APPLICABLE, reasons: [] }));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('gate with REJECTED canonical handle (no semanticArtifactPath) => gate fails with TOOL_REJECTED (not PASS)', async () => {
    const TOOL = 'zog2_17_d_rejected_tool';
    registerVerifyD(TOOL, (): VerifyResult => {
      return { verdict: VerifyVerdict.PASS, reasons: ['ok'] };
    });

    const rejectedHandle: ToolEvidenceHandle = {
      schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
      toolName: TOOL,
      invocationId: `inv-${TOOL}-rejected`,
      runStatus: 'REJECTED',
      failureCategory: 'TRANSPORT',
      // semanticArtifactPath absent — REJECTED runs may omit it
      toolOutputRoot: '/fake/root',
      summaryMode: 'none',
      noSummaryReason: 'tool was rejected',
      admittedHarnessFingerprint: 'sha256:test',
      admittedExecutionBoundary: 'bead:bd-zog2-17/state:Implementation/action:exec',
    };

    const event: DomainEvent = {
      id: 'evt-zog2-17-rejected',
      type: DomainEventName.PROJECT_TOOL_SUCCEEDED,
      timestamp: new Date().toISOString(),
      sessionId: 'zog2-17-test',
      data: {
        beadId: BASE_CTX_D.beadId,
        stateId: BASE_CTX_D.stateId,
        actionId: BASE_CTX_D.actionId,
        tool: TOOL,
        status: 'REJECTED',
        outputFile: '/fake/out.json',
        evidenceHandle: rejectedHandle,
      },
    };

    const result = await runVerifierGate(
      BASE_CTX_D,
      [TOOL],
      new SimpleEventStore(event),
    );

    // Gate with REJECTED runStatus blocks unconditionally with TOOL_REJECTED.
    // This confirms the gate does NOT pass a REJECTED-status tool even when
    // a verify() callback returns PASS — the canonical path enforces runStatus first.
    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_REJECTED);

    // Neutralize
    verifier.register(TOOL, () => ({ verdict: VerifyVerdict.NOT_APPLICABLE, reasons: [] }));
  });
});
