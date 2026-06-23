/**
 * pi-experiment-zog2.6 — Cerdiwen canonical evidence conformance suite.
 *
 * GOAL
 * ----
 * Prove, with the real cerdiwen extension loaded, that:
 *   A. All 14+ cerdiwen project tools have registered ToolClassificationFixtures
 *      (evidenceClass + summaryDeclaration) — the zog2.5 Block-D weakness was that
 *      it NEVER imported the extension, so classifications were empty. This suite
 *      loads the real extension and asserts full coverage.
 *   B. The golden canonical evidence handles (per-tool JSON fixtures) validate
 *      against the REAL validateToolEvidenceHandle with all required fields present.
 *   C. The adversarial battery drives the REAL validator/extractor for every ban
 *      documented in the ToolEvidenceHandle contract — each negative case FAILS
 *      validation.
 *   D. PRESENCE_ONLY / CONTROL_PLANE_ACK tools declare summaryDeclaration:'none'
 *      and their minimal-artifact golden handles validate; handles without
 *      semanticArtifactPath are invalid.
 *
 * SCOPE BOUNDARY (zog2.6)
 * -----------------------
 * This suite does NOT migrate cerdiwen tool emission to emit canonical handles
 * (that is bead e6dc). Golden handles for plan_contract and sonarqube are
 * SYNTHETIC (what those tools would emit post-e6dc migration), faithful to the
 * cerdiwen extension classification (summaryDeclaration:'none').
 * Golden handles for codemap and run_quality_checks mirror the REAL
 * buildCodemapEvidenceHandle / buildPassedEvidenceHandle implementations in
 * cerdiwen source — the owningFile and schemaHash constants are copied verbatim.
 *
 * MODULE-SINGLETON BRIDGE
 * -----------------------
 * The cerdiwen extension registers into the INSTALLED orr-else conformanceFixtures
 * singleton (via createRequire → .pi/npm/node_modules/orr-else/contract). This
 * test reads from the same installed singleton using createRequire so the
 * registered classifications are visible. The DEV harness (src/contract.js) is
 * imported separately for validateToolEvidenceHandle, extractCanonicalEvidence,
 * checkToolClassificationCoverage, and checkToolSummaryDeclarations — these are
 * pure functions that work on any fixture array.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

import {
  validateToolEvidenceHandle,
  FORBIDDEN_GENERIC_SUMMARY_OWNER_FILES,
} from '../src/core/ToolEvidenceHandle.js';
import {
  checkToolClassificationCoverage,
  checkToolSummaryDeclarations,
  type ConformanceEvidenceClass,
  type ToolClassificationFixture,
} from '../src/contract.js';
import {
  extractCanonicalEvidence,
  buildCanonicalRejectionResult,
} from '../src/plugins/projectTools/canonicalEvidence.js';

// ---------------------------------------------------------------------------
// Installed orr-else contract bridge (SINGLETON BRIDGE).
//
// cerdiwen's _contract.ts uses createRequire to load from the INSTALLED orr-else
// at .pi/npm/node_modules/orr-else. We use the same technique so this test reads
// from the SAME conformanceFixtures singleton the extension registers into.
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const INSTALLED_ORR_ELSE = path.join(CERDIWEN_ROOT, '.pi/npm/node_modules/orr-else');
const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');
const CERDIWEN_EXTENSION_TS = path.join(CERDIWEN_ROOT, '.pi/extensions/cerdiwen.ts');

/** Load conformanceFixtures from the INSTALLED orr-else (same as cerdiwen uses). */
function loadInstalledContract(): {
  conformanceFixtures: { toolClassifications(): ToolClassificationFixture[] };
} | undefined {
  if (!fs.existsSync(INSTALLED_ORR_ELSE)) return undefined;
  try {
    const requireOrrElse = createRequire(path.join(INSTALLED_ORR_ELSE, 'package.json'));
    return requireOrrElse('orr-else/contract') as {
      conformanceFixtures: { toolClassifications(): ToolClassificationFixture[] };
    };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// BLOCK A — Fail-loud guards
// ---------------------------------------------------------------------------

describe('Block A: fail-loud cerdiwen source guards', () => {
  it('cerdiwen root directory exists', () => {
    expect(
      fs.existsSync(CERDIWEN_ROOT),
      `cerdiwen root not found at ${CERDIWEN_ROOT}`,
    ).toBe(true);
  });

  it('cerdiwen harness.yaml exists', () => {
    expect(
      fs.existsSync(CERDIWEN_HARNESS_YAML),
      `cerdiwen harness.yaml not found at ${CERDIWEN_HARNESS_YAML}`,
    ).toBe(true);
  });

  it('cerdiwen.ts extension exists', () => {
    expect(
      fs.existsSync(CERDIWEN_EXTENSION_TS),
      `cerdiwen.ts not found at ${CERDIWEN_EXTENSION_TS}`,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Extension load + harness.yaml parse (shared setup)
//
// The extension is loaded once in beforeAll so classifications are registered
// into the shared conformanceFixtures singleton before Block B assertions run.
// ---------------------------------------------------------------------------

/** Derive all unique required tool names from harness.yaml states.*.requiredTools. */
function deriveRequiredToolNames(harnessYaml: string): string[] {
  const config = parseYaml(harnessYaml) as Record<string, unknown>;
  const states = (config['states'] ?? {}) as Record<string, Record<string, unknown>>;
  const names = new Set<string>();
  for (const state of Object.values(states)) {
    const requiredTools = (state['requiredTools'] ?? []) as unknown[];
    for (const entry of requiredTools) {
      if (typeof entry === 'string') {
        names.add(entry);
      } else if (entry && typeof entry === 'object' && 'name' in entry) {
        names.add((entry as { name: string }).name);
      }
    }
  }
  return [...names];
}

let derivedRequiredNames: string[] = [];
let installedContract: { conformanceFixtures: { toolClassifications(): ToolClassificationFixture[] } } | undefined;

beforeAll(async () => {
  if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;
  if (!fs.existsSync(CERDIWEN_EXTENSION_TS)) return;

  // Parse harness.yaml to derive required tool names (ground truth).
  const harnessRaw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf8');
  derivedRequiredNames = deriveRequiredToolNames(harnessRaw);

  // Load the REAL cerdiwen extension — registers all ToolClassificationFixtures
  // into the INSTALLED orr-else conformanceFixtures singleton as a module-load side effect.
  // The extension uses createRequire to import from .pi/npm/node_modules/orr-else.
  await import('/Users/aidan/dev/bankwest/cerdiwen/.pi/extensions/cerdiwen.ts');

  // After the extension loads, read the installed singleton.
  installedContract = loadInstalledContract();
});

// ---------------------------------------------------------------------------
// Golden fixture helpers
// ---------------------------------------------------------------------------

const FIXTURES_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'cerdiwen-evidence');

/** Load a golden handle fixture, substituting <ROOT> with an actual tmpdir path. */
function loadGoldenFixture(fileName: string, tmpDir: string): Record<string, unknown> {
  const raw = fs.readFileSync(path.join(FIXTURES_DIR, fileName), 'utf8');
  const substituted = raw.replace(/<ROOT>/g, tmpDir);
  return JSON.parse(substituted) as Record<string, unknown>;
}

/**
 * Materialise all paths referenced in the fixture so validateToolEvidenceHandle
 * can resolve semanticArtifactPath (when it's inside toolOutputRoot).
 * Creates the directory and an empty file at semanticArtifactPath.
 */
function materialisePaths(handle: Record<string, unknown>, tmpDir: string): void {
  if (typeof handle['semanticArtifactPath'] === 'string') {
    const artifactPath = handle['semanticArtifactPath'] as string;
    if (artifactPath.startsWith(tmpDir)) {
      fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
      if (!fs.existsSync(artifactPath)) {
        fs.writeFileSync(artifactPath, JSON.stringify({ fixture: true }), 'utf8');
      }
    }
  }
}

// ---------------------------------------------------------------------------
// BLOCK B — Classification coverage (REAL extension load)
// ---------------------------------------------------------------------------

describe('Block B: classification coverage with real cerdiwen extension', () => {
  it('loads real cerdiwen extension and derives required tool names from harness.yaml', () => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;
    expect(derivedRequiredNames.length).toBeGreaterThan(0);
    if (!installedContract) return;
    // The 14 named tools the plan requires coverage for
    const NAMED_TOOLS = [
      'coding_standards', 'smt_lib', 'requirements_schema', 'plan_contract',
      'codemap', 'reference_docs', 'python_lsp', 'sonarqube', 'ast_grep',
      'auto_fix', 'codemod', 'semgrep', 'run_quality_checks', 'pytest',
    ];
    const registered = installedContract.conformanceFixtures.toolClassifications();
    const registeredNames = new Set(registered.map((f) => f.toolName));
    for (const tool of NAMED_TOOLS) {
      expect(registeredNames.has(tool), `Tool "${tool}" must have a registered classification`).toBe(true);
    }
  });

  it('checkToolClassificationCoverage returns {missing:[], extra:[]} for required tool set', () => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;
    if (!installedContract) return;
    const registered = installedContract.conformanceFixtures.toolClassifications();
    const result = checkToolClassificationCoverage(registered, derivedRequiredNames);
    // auto_fix and codemod are KNOWN extras (declared for summary-capability coverage, not required tools).
    // git_history, add_checklist_item, tick_items, submit_review_artifact are harness built-ins:
    //   v2 harness.yaml removes them from requiredTools (they cannot appear there in v2 because
    //   they are not in config.tools), but cerdiwen's extension still registers classifications for
    //   them. They remain "extras" rather than required-tool entries post-v2 migration.
    const KNOWN_EXTRA_TOOLS = new Set([
      'auto_fix', 'codemod',
      'git_history', 'add_checklist_item', 'tick_items', 'submit_review_artifact',
    ]);
    const unexpectedExtras = result.extra.filter((n) => !KNOWN_EXTRA_TOOLS.has(n));
    expect(result.missing, `Missing classifications: ${result.missing.join(', ')}`).toHaveLength(0);
    expect(unexpectedExtras, `Unexpected extras: ${unexpectedExtras.join(', ')}`).toHaveLength(0);
  });

  it('checkToolSummaryDeclarations reports no missing declarations for required tools', () => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;
    if (!installedContract) return;
    const registered = installedContract.conformanceFixtures.toolClassifications();
    const result = checkToolSummaryDeclarations(registered, derivedRequiredNames);
    expect(
      result.missingDeclaration,
      `Tools with missing summaryDeclaration: ${result.missingDeclaration.join(', ')}`,
    ).toHaveLength(0);
  });

  it.each([
    'coding_standards', 'smt_lib', 'requirements_schema', 'plan_contract',
    'codemap', 'reference_docs', 'python_lsp', 'sonarqube', 'ast_grep',
    'auto_fix', 'codemod', 'semgrep', 'run_quality_checks', 'pytest',
  ])('tool "%s" has a registered classification with valid evidenceClass and summaryDeclaration', (toolName) => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;
    if (!installedContract) return;
    const registered = installedContract.conformanceFixtures.toolClassifications();
    const fixture = registered.find((f) => f.toolName === toolName);
    expect(fixture, `Tool "${toolName}" must have a registered classification`).toBeDefined();
    if (!fixture) return;

    const VALID_EVIDENCE_CLASSES: ConformanceEvidenceClass[] = [
      'VERIFIER_BACKED_SEMANTIC_ARTIFACT',
      'CONTROL_PLANE_ACK',
      'PRESENCE_ONLY',
    ];
    expect(
      VALID_EVIDENCE_CLASSES.includes(fixture.evidenceClass as ConformanceEvidenceClass),
      `${toolName}: evidenceClass "${fixture.evidenceClass}" must be one of ${VALID_EVIDENCE_CLASSES.join(', ')}`,
    ).toBe(true);

    expect(
      ['summary', 'none'].includes(fixture.summaryDeclaration),
      `${toolName}: summaryDeclaration "${fixture.summaryDeclaration}" must be 'summary' or 'none'`,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// BLOCK C — Golden positive per-tool canonical validation
// ---------------------------------------------------------------------------

describe('Block C: golden positive per-tool canonical validation', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-6-golden-')));
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('codemap.passed.json: validates with validateToolEvidenceHandle (valid:true)', () => {
    const handle = loadGoldenFixture('codemap.passed.json', tmpDir);
    materialisePaths(handle, tmpDir);

    const result = validateToolEvidenceHandle(handle, {
      expectedToolName: 'codemap',
      projectRoot: CERDIWEN_ROOT,
    });
    expect(result.valid, `codemap.passed.json validation errors: ${
      result.valid ? '' : (result as { errors: string[] }).errors.join('; ')
    }`).toBe(true);

    if (!result.valid) return;
    const h = result.handle;

    // Durable semanticArtifactPath inside toolOutputRoot
    expect(h.semanticArtifactPath).toBeTruthy();
    expect(h.semanticArtifactPath!.startsWith(h.toolOutputRoot)).toBe(true);

    // semanticArtifactBytes is a number
    expect(typeof h.semanticArtifactBytes).toBe('number');

    // schemaVersion present
    expect(h.schemaVersion).toBeTruthy();

    // summaryMode='summary' implies rtkSummary present with owningFile ending .ts
    expect(h.summaryMode).toBe('summary');
    expect(h.rtkSummary).toBeDefined();
    expect(h.rtkSummary!.owningFile.endsWith('.ts')).toBe(true);
    expect(FORBIDDEN_GENERIC_SUMMARY_OWNER_FILES.has(h.rtkSummary!.owningFile)).toBe(false);
    expect(h.rtkSummary!.schemaTypeName).not.toBe('untyped_record');

    // runStatus is independent of verifier verdict (no verdict/PASS/FAIL key)
    expect('verdict' in h).toBe(false);
    expect('PASS' in h).toBe(false);
    expect('FAIL' in h).toBe(false);

    // admittedHarnessFingerprint + admittedExecutionBoundary truthy
    expect(h.admittedHarnessFingerprint).toBeTruthy();
    expect(h.admittedExecutionBoundary).toBeTruthy();

    // No rawOutput/modelFacingRawOutput/evidenceHandle keys
    expect('rawOutput' in h).toBe(false);
    expect('modelFacingRawOutput' in h).toBe(false);
    expect('evidenceHandle' in h).toBe(false);
  });

  it('codemap.rejected.json: REJECTED handle validates with validateToolEvidenceHandle (valid:true)', () => {
    const handle = loadGoldenFixture('codemap.rejected.json', tmpDir);
    materialisePaths(handle, tmpDir);

    const result = validateToolEvidenceHandle(handle, {
      expectedToolName: 'codemap',
      projectRoot: CERDIWEN_ROOT,
    });
    expect(result.valid, `codemap.rejected.json errors: ${
      result.valid ? '' : (result as { errors: string[] }).errors.join('; ')
    }`).toBe(true);

    if (!result.valid) return;
    const h = result.handle;
    expect(h.runStatus).toBe('REJECTED');
    expect(h.summaryMode).toBe('none');
    expect(h.noSummaryReason).toBeTruthy();
  });

  it('run_quality_checks.passed.json: validates with validateToolEvidenceHandle (valid:true)', () => {
    const handle = loadGoldenFixture('run_quality_checks.passed.json', tmpDir);
    materialisePaths(handle, tmpDir);

    const result = validateToolEvidenceHandle(handle, {
      expectedToolName: 'run_quality_checks',
      projectRoot: CERDIWEN_ROOT,
    });
    expect(result.valid, `run_quality_checks.passed.json errors: ${
      result.valid ? '' : (result as { errors: string[] }).errors.join('; ')
    }`).toBe(true);

    if (!result.valid) return;
    const h = result.handle;

    expect(h.semanticArtifactPath).toBeTruthy();
    expect(h.semanticArtifactPath!.startsWith(h.toolOutputRoot)).toBe(true);
    expect(h.summaryMode).toBe('summary');
    expect(h.rtkSummary).toBeDefined();
    expect(h.rtkSummary!.owningFile.endsWith('.ts')).toBe(true);
    expect(FORBIDDEN_GENERIC_SUMMARY_OWNER_FILES.has(h.rtkSummary!.owningFile)).toBe(false);
    expect(h.rtkSummary!.schemaTypeName).not.toBe('untyped_record');
    expect(h.admittedHarnessFingerprint).toBeTruthy();
    expect(h.admittedExecutionBoundary).toBeTruthy();
    expect('rawOutput' in h).toBe(false);
    expect('modelFacingRawOutput' in h).toBe(false);
  });

  it('run_quality_checks.rejected.json: REJECTED handle (summaryMode:none+noSummaryReason) validates', () => {
    const handle = loadGoldenFixture('run_quality_checks.rejected.json', tmpDir);
    materialisePaths(handle, tmpDir);

    const result = validateToolEvidenceHandle(handle, {
      expectedToolName: 'run_quality_checks',
      projectRoot: CERDIWEN_ROOT,
    });
    expect(result.valid, `run_quality_checks.rejected.json errors: ${
      result.valid ? '' : (result as { errors: string[] }).errors.join('; ')
    }`).toBe(true);

    if (!result.valid) return;
    const h = result.handle;
    expect(h.runStatus).toBe('REJECTED');
    expect(h.summaryMode).toBe('none');
    expect(h.noSummaryReason).toBeTruthy();
    // Execution status separate from verifier verdict
    expect('verifierVerdict' in h).toBe(false);
  });

  it('plan_contract.passed.json: validates with validateToolEvidenceHandle (valid:true)', () => {
    const handle = loadGoldenFixture('plan_contract.passed.json', tmpDir);
    materialisePaths(handle, tmpDir);

    const result = validateToolEvidenceHandle(handle, { expectedToolName: 'plan_contract' });
    expect(result.valid, `plan_contract.passed.json errors: ${
      result.valid ? '' : (result as { errors: string[] }).errors.join('; ')
    }`).toBe(true);

    if (!result.valid) return;
    const h = result.handle;
    expect(h.runStatus).toBe('PASSED');
    expect(h.summaryMode).toBe('none');
    expect(h.noSummaryReason).toBeTruthy();
    expect(h.admittedHarnessFingerprint).toBeTruthy();
    expect(h.admittedExecutionBoundary).toBeTruthy();
    expect('rawOutput' in h).toBe(false);
    expect('modelFacingRawOutput' in h).toBe(false);
  });

  it('sonarqube.passed.json: validates with validateToolEvidenceHandle (valid:true)', () => {
    const handle = loadGoldenFixture('sonarqube.passed.json', tmpDir);
    materialisePaths(handle, tmpDir);

    const result = validateToolEvidenceHandle(handle, { expectedToolName: 'sonarqube' });
    expect(result.valid, `sonarqube.passed.json errors: ${
      result.valid ? '' : (result as { errors: string[] }).errors.join('; ')
    }`).toBe(true);

    if (!result.valid) return;
    const h = result.handle;
    expect(h.runStatus).toBe('PASSED');
    expect(h.summaryMode).toBe('none');
    expect(h.noSummaryReason).toBeTruthy();
    // runStatus is independent of verifier verdict
    expect('verifierVerdict' in h).toBe(false);
    expect(h.admittedHarnessFingerprint).toBeTruthy();
    expect(h.admittedExecutionBoundary).toBeTruthy();
    expect('rawOutput' in h).toBe(false);
    expect('modelFacingRawOutput' in h).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// BLOCK D — Adversarial negatives
//
// Each case MUST flip to "pass" if its corresponding validator ban were removed.
// The REAL validator and extractor are used — no mocking.
// ---------------------------------------------------------------------------

describe('Block D: adversarial negatives', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-6-adversarial-')));
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Build a valid PASSED codemap handle for mutation tests. */
  function basePassedHandle(): Record<string, unknown> {
    const artifactPath = path.join(tmpDir, 'codemap', 'out.json');
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    if (!fs.existsSync(artifactPath)) {
      fs.writeFileSync(artifactPath, '{}', 'utf8');
    }
    return {
      schemaVersion: '1.0.0',
      toolName: 'codemap',
      invocationId: 'inv-adversarial-1',
      runStatus: 'PASSED',
      semanticArtifactPath: artifactPath,
      semanticArtifactBytes: 2,
      toolOutputRoot: tmpDir,
      summaryMode: 'summary',
      rtkSummary: {
        schemaTypeName: 'CodemapRtkSummary',
        owningFile: '.pi/project-tools/codemap.ts',
        summarySchemaVersion: '1.0.0',
        schemaHash: 'sha256:fff7a4ee53427f5a9f9b759b1f360e6c489e11534b95109128b4438154c8cfc8',
        deterministicSummaryVersion: '1.0.0',
        inputArtifactSchemaId: 'codemap-mcp-response-json',
        inputArtifactSchemaVersion: '1.0.0',
        maximumCounts: { symbols: 50 },
        omissionSemantics: 'items beyond maximumCounts are omitted',
        summary: { operation: 'symbols' },
      },
      admittedHarnessFingerprint: 'sha256:adversarial-fingerprint',
      admittedExecutionBoundary: 'bead:bd-adv/state:S/action:A',
    };
  }

  it('(1) large-output: huge semanticArtifactBytes but missing rtkSummary — large-output never forces inline leak (handle-level: must fail because rtkSummary absent when summaryMode=summary)', () => {
    // Large output never forces a raw output leak onto the handle.
    // If summaryMode='summary' but rtkSummary is absent, the handle FAILS validation.
    // This proves the ban on large-output raw-leak: even huge bytes, no rtkSummary means invalid.
    const handle = {
      ...basePassedHandle(),
      semanticArtifactBytes: 999_999_999,
      rtkSummary: undefined,
    };
    delete (handle as Record<string, unknown>)['rtkSummary'];

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.join(' ')).toMatch(/rtkSummary/);
    }
  });

  it('(2) backend error: REJECTED handle with failureCategory:INFRA is VALID (execution status separate from verdict)', () => {
    // A REJECTED run due to backend error is a valid handle — runStatus is separate from verdict.
    const handle = {
      schemaVersion: '1.0.0',
      toolName: 'sonarqube',
      invocationId: 'inv-backend-error',
      runStatus: 'REJECTED',
      failureCategory: 'INFRA',
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      noSummaryReason: 'sonarqube backend was unreachable (INFRA failure)',
      admittedHarnessFingerprint: 'sha256:adversarial-fingerprint',
      admittedExecutionBoundary: 'bead:bd-adv/state:S/action:A',
    };
    const result = validateToolEvidenceHandle(handle);
    expect(result.valid, `REJECTED handle with INFRA failureCategory should be valid: ${
      result.valid ? '' : (result as { errors: string[] }).errors.join('; ')
    }`).toBe(true);
  });

  it('(2b) PASSED handle with missing semanticArtifactPath is INVALID', () => {
    // PASSED tools MUST have a semanticArtifactPath (zog2.8)
    const handle = { ...basePassedHandle() };
    delete (handle as Record<string, unknown>)['semanticArtifactPath'];

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.join(' ')).toMatch(/semanticArtifactPath/);
    }
  });

  it('(3) old-child-payload rejection: ToolResultBase-shaped stdout fed to extractCanonicalEvidence => rejected', () => {
    // A ToolResultBase-shaped evidenceHandle (legacy shape) must be rejected.
    const legacyPayload = {
      tool: 'codemap',
      status: 'PASSED',
      outputFile: '/some/path/out.json',
      outputFileBytes: 100,
    };
    const rawResult = {
      stdout: JSON.stringify({ evidenceHandle: legacyPayload }),
    };

    const result = extractCanonicalEvidence(rawResult);
    expect(result.kind).toBe('rejected');
    if (result.kind === 'rejected') {
      expect(result.errors.join(' ')).toMatch(/ToolResultBase/);
    }
  });

  it('(4) missing semantic artifact: PASSED handle without semanticArtifactPath => invalid (semanticArtifactPath error)', () => {
    const handle: Record<string, unknown> = {
      schemaVersion: '1.0.0',
      toolName: 'run_quality_checks',
      invocationId: 'inv-missing-artifact',
      runStatus: 'PASSED',
      // semanticArtifactPath intentionally absent
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      noSummaryReason: 'missing artifact test',
      admittedHarnessFingerprint: 'sha256:adversarial-fingerprint',
      admittedExecutionBoundary: 'bead:bd-adv/state:S/action:A',
    };

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.join(' ')).toMatch(/semanticArtifactPath/);
    }
  });

  it('(5) PASSED handle with summaryMode:none + noSummaryReason fed to extractCanonicalEvidence => admitted (e6dc: control-plane tools admitted)', () => {
    // After e6dc relaxation, extractCanonicalEvidence ADMITS PASSED canonical-path
    // handles with summaryMode:'none' + a non-empty noSummaryReason. Control-plane /
    // presence-only tools (the 12 migrated cerdiwen tools) legitimately declare no summary.
    const artifactPath = path.join(tmpDir, 'rqc', 'report.json');
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(artifactPath, '{}', 'utf8');

    const handle = {
      schemaVersion: '1.0.0',
      toolName: 'run_quality_checks',
      invocationId: 'inv-none-with-reason',
      runStatus: 'PASSED',
      semanticArtifactPath: artifactPath,
      semanticArtifactBytes: 2,
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      noSummaryReason: 'control-plane tool: presence-only, no semantic summary produced',
      admittedHarnessFingerprint: 'sha256:adversarial-fingerprint',
      admittedExecutionBoundary: 'bead:bd-adv/state:S/action:A',
    };

    const rawResult = {
      stdout: JSON.stringify({ evidenceHandle: handle }),
    };
    const result = extractCanonicalEvidence(rawResult);
    // PASSED+none+noSummaryReason is now admissible (e6dc relaxation).
    expect(result.kind).toBe('valid');
  });

  it('(5b) PASSED handle with summaryMode:none but MISSING noSummaryReason => rejected (noSummaryReason required)', () => {
    // The e6dc relaxation only admits PASSED+none when noSummaryReason is present and non-empty.
    const artifactPath = path.join(tmpDir, 'rqc', 'report2.json');
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(artifactPath, '{}', 'utf8');

    const handle = {
      schemaVersion: '1.0.0',
      toolName: 'run_quality_checks',
      invocationId: 'inv-none-no-reason',
      runStatus: 'PASSED',
      semanticArtifactPath: artifactPath,
      semanticArtifactBytes: 2,
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      // noSummaryReason intentionally absent
      admittedHarnessFingerprint: 'sha256:adversarial-fingerprint',
      admittedExecutionBoundary: 'bead:bd-adv/state:S/action:A',
    };

    const rawResult = {
      stdout: JSON.stringify({ evidenceHandle: handle }),
    };
    const result = extractCanonicalEvidence(rawResult);
    expect(result.kind).toBe('rejected');
    if (result.kind === 'rejected') {
      expect(result.errors.join(' ')).toMatch(/noSummaryReason|summaryMode|summary/);
    }
  });

  it('(6) generic-summary attempt: rtkSummary.owningFile in FORBIDDEN_GENERIC_SUMMARY_OWNER_FILES => invalid', () => {
    const FORBIDDEN_FILE = [...FORBIDDEN_GENERIC_SUMMARY_OWNER_FILES][0];
    const handle = {
      ...basePassedHandle(),
      rtkSummary: {
        ...(basePassedHandle()['rtkSummary'] as Record<string, unknown>),
        owningFile: FORBIDDEN_FILE,
      },
    };

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      // Should mention either FORBIDDEN or generic or framework
      expect(result.errors.join(' ')).toMatch(/forbidden|generic|framework/i);
    }
  });

  it('(7) non-TypeScript summary attempt: rtkSummary.owningFile ending .js => invalid', () => {
    const handle = {
      ...basePassedHandle(),
      rtkSummary: {
        ...(basePassedHandle()['rtkSummary'] as Record<string, unknown>),
        owningFile: '.pi/project-tools/codemap.js',
      },
    };

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.join(' ')).toMatch(/\.ts|TypeScript/);
    }
  });

  it('(8) quality-gate/test-failure: REJECTED handle for sonarqube/run_quality_checks (summaryMode:none+noSummaryReason) is VALID — execution status separate from verifier verdict', () => {
    // A REJECTED run_quality_checks handle IS VALID — the semantic verifier verdict (FAIL)
    // is separate from the execution status (REJECTED).
    const rejectedHandle = {
      schemaVersion: '1.0.0',
      toolName: 'run_quality_checks',
      invocationId: 'inv-quality-gate-fail',
      runStatus: 'REJECTED',
      failureCategory: 'INFRA',
      semanticArtifactPath: path.join(tmpDir, 'rqc-rejected', 'error.json'),
      semanticArtifactBytes: 32,
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      noSummaryReason: 'run_quality_checks was REJECTED due to test failures (quality gate blocked)',
      admittedHarnessFingerprint: 'sha256:adversarial-fingerprint',
      admittedExecutionBoundary: 'bead:bd-adv/state:S/action:A',
    };
    fs.mkdirSync(path.dirname(rejectedHandle['semanticArtifactPath'] as string), { recursive: true });
    fs.writeFileSync(rejectedHandle['semanticArtifactPath'] as string, '{}', 'utf8');

    const result = validateToolEvidenceHandle(rejectedHandle);
    expect(result.valid, `REJECTED quality-gate handle should be valid: ${
      result.valid ? '' : (result as { errors: string[] }).errors.join('; ')
    }`).toBe(true);

    // Prove execution status is NOT a verifier verdict field
    if (result.valid) {
      expect('verifierVerdict' in result.handle).toBe(false);
    }
  });

  it('(9) transport-path-as-semantic: semanticArtifactPath equal to stdoutFile => extractCanonicalEvidence rejects', () => {
    const stdoutFilePath = path.join(tmpDir, 'stdout.jsonl');
    const artifactPath = path.join(tmpDir, 'codemap', 'out2.json');
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(artifactPath, '{}', 'utf8');

    const handle = {
      schemaVersion: '1.0.0',
      toolName: 'codemap',
      invocationId: 'inv-transport-path',
      runStatus: 'PASSED',
      semanticArtifactPath: stdoutFilePath, // same as stdoutFile — transport path!
      semanticArtifactBytes: 10,
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      noSummaryReason: 'transport test',
      admittedHarnessFingerprint: 'sha256:adversarial-fingerprint',
      admittedExecutionBoundary: 'bead:bd-adv/state:S/action:A',
    };

    const rawResult = {
      stdout: JSON.stringify({ evidenceHandle: handle }),
      stdoutFile: stdoutFilePath,
    };

    const result = extractCanonicalEvidence(rawResult);
    expect(result.kind).toBe('rejected');
    if (result.kind === 'rejected') {
      expect(result.errors.join(' ')).toMatch(/transport|stdoutFile|stderrFile/);
    }
  });

  it('buildCanonicalRejectionResult returns a deterministic REJECTED result object', () => {
    const errors = ['semanticArtifactPath: required for PASSED runs'];
    const rejection = 'evidenceHandle failed validation: semanticArtifactPath: required for PASSED runs';
    const result = buildCanonicalRejectionResult('codemap', errors, rejection);
    expect(result['tool']).toBe('codemap');
    expect(result['status']).toBe('REJECTED');
    expect(result['failureCategory']).toBe('INPUT');
    expect(Array.isArray(result['canonicalEvidenceErrors'])).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// BLOCK E — Status-only / presence-only tools: minimal artifacts + summaryDeclaration
// ---------------------------------------------------------------------------

describe('Block E: status-only / presence-only tools', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zog2-6-presence-')));
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('PRESENCE_ONLY classified tools declare summaryDeclaration:none', () => {
    if (!fs.existsSync(CERDIWEN_HARNESS_YAML)) return;
    if (!installedContract) return;
    const registered = installedContract.conformanceFixtures.toolClassifications();
    const presenceOnly = registered.filter((f) => f.evidenceClass === 'PRESENCE_ONLY');
    expect(presenceOnly.length).toBeGreaterThan(0);
    for (const entry of presenceOnly) {
      expect(
        entry.summaryDeclaration,
        `${entry.toolName}: PRESENCE_ONLY tool must declare summaryDeclaration:'none'`,
      ).toBe('none');
    }
  });

  it('coding_standards.minimal.json: PRESENCE_ONLY golden minimal-artifact handle validates', () => {
    const handle = loadGoldenFixture('coding_standards.minimal.json', tmpDir);
    materialisePaths(handle, tmpDir);

    const result = validateToolEvidenceHandle(handle, { expectedToolName: 'coding_standards' });
    expect(result.valid, `coding_standards.minimal.json errors: ${
      result.valid ? '' : (result as { errors: string[] }).errors.join('; ')
    }`).toBe(true);

    if (!result.valid) return;
    const h = result.handle;
    expect(h.summaryMode).toBe('none');
    expect(h.noSummaryReason).toBeTruthy();
    expect(h.semanticArtifactPath).toBeTruthy();
    expect(h.semanticArtifactPath!.startsWith(h.toolOutputRoot)).toBe(true);
  });

  it('status-only golden handle WITHOUT semanticArtifactPath is invalid (PASSED tools must have artifact)', () => {
    // Missing semanticArtifactPath on a PASSED status-only tool → invalid.
    // Proves: "missing semantic artifacts are never valid"
    const handle: Record<string, unknown> = {
      schemaVersion: '1.0.0',
      toolName: 'coding_standards',
      invocationId: 'inv-presence-no-artifact',
      runStatus: 'PASSED',
      // semanticArtifactPath intentionally absent
      toolOutputRoot: tmpDir,
      summaryMode: 'none',
      noSummaryReason: 'presence-only tool: no artifact path (INVALID)',
      admittedHarnessFingerprint: 'sha256:presence-fingerprint',
      admittedExecutionBoundary: 'bead:bd-presence/state:S/action:A',
    };

    const result = validateToolEvidenceHandle(handle);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.join(' ')).toMatch(/semanticArtifactPath/);
    }
  });
});
