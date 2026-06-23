/**
 * pi-experiment-amq0.20 — Cerdiwen extension fixture + idempotency test.
 *
 * GOAL
 * ----
 * Prove that the harness-side cerdiwen extension fixture accurately mirrors the
 * REAL cerdiwen consumer extension at
 *   /Users/aidan/dev/bankwest/cerdiwen/.pi/extensions/cerdiwen.ts
 * and that the fixture integrates correctly with ContractRegistrySet and
 * ArtifactQuery end-to-end.
 *
 * BLOCKS
 * ------
 * Block 1 — Idempotency:
 *   Activate the fixture once, snapshot registry names, activate again. Assert
 *   names() length is unchanged (no duplicate entries) and membership is identical.
 *   The second activation triggers last-wins override warns (a logger spy confirms).
 *
 * Block 2 — Presence exactly once + only-through-extension:
 *   Every CERDIWEN_PROJECTION_KEY / SKELETON_EXT / VERIFIER_TOOL is present in
 *   the activated set. A separate FRESH un-activated set has NONE of them.
 *
 * Block 3 — ArtifactQuery resolves projections + summary schema-aware metadata:
 *   Write planContract + requirementsAnalysis artifact JSON under a tmp project.
 *   Inject the activated registrySet.projections into ArtifactQuery. Assert
 *   projection queries resolve; assert summary schemaAware===true and
 *   projections[].name lists the projection short-names.
 *
 * Block 4 — Negative / core-only rejection + gapFlags dead-alias guard:
 *   Construct a SECOND ArtifactQuery with an EMPTY (un-activated) registry.
 *   Assert projection=planSteps is 'rejected' with "not registered".
 *   After activation the same query resolves. Prove gapFlags is rejected even
 *   after activation (it is gone from the harness and cerdiwen does not register it).
 *
 * Block 5 — Derivation guard (keeps fixture honest about the REAL cerdiwen consumer):
 *   Read /Users/aidan/dev/bankwest/cerdiwen/.pi/extensions/cerdiwen.ts as text
 *   (fail-loud existsSync guard). Regex-extract projections.register("<key>") and
 *   verifier.register("<tool>") names. Assert:
 *     - extracted projection key set === CERDIWEN_PROJECTION_KEYS (set equality)
 *     - extracted verifier tool set  === CERDIWEN_VERIFIER_TOOLS  (set equality)
 *
 * ISOLATION
 * ---------
 * All registrations use FRESH ContractRegistrySets (createFreshRegistrySet()) and
 * the injectable projectionsRegistry param on ArtifactQuery. No global singleton
 * is touched, so this test file is safe to run alongside any other test file.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ArtifactQuery } from '../src/core/ArtifactQuery.js';
import { ArtifactPaths } from '../src/core/ArtifactPaths.js';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { EnvVars } from '../src/constants/infra.js';
import {
  createFreshRegistrySet,
} from '../src/core/ContractRegistrySet.js';
import {
  activateCerdiwenExtension,
  CERDIWEN_PROJECTION_KEYS,
  CERDIWEN_SKELETON_EXTS,
  CERDIWEN_VERIFIER_TOOLS,
} from './fixtures/cerdiwen-extension/cerdiwenExtensionFixture.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Real cerdiwen extension path (derivation guard)
// ---------------------------------------------------------------------------

const CERDIWEN_EXTENSION_TS =
  '/Users/aidan/dev/bankwest/cerdiwen/.pi/extensions/cerdiwen.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const root = path.join(os.tmpdir(), 'orr-else-cerdiwen-ext-fixture-test');

function writeFile(relativePath: string, content: string): void {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

const MINIMAL_HARNESS_YAML = `
settings:
  maxConcurrentSlots: 1
  handoverTemplate: ''
  defaultModel: gpt-5.5
  startState: RequirementsAnalysis
  artifacts:
    baseDir: .pi/artifacts
    templates:
      planContract: .pi/artifacts/{{beadId}}/planContract.json
      requirementsAnalysis: .pi/artifacts/{{beadId}}/requirementsAnalysis.json
  worktreePolicy:
    default: always
scheduler:
  weights:
    waitTime: 1
    executionTime: 1
    progress: 1
    penalty: 1
statechart:
  terminalStates: [completed]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  RequirementsAnalysis:
    identity:
      role: Requirements
      expertise: Analysis
      constraints: []
    baseInstructions: Analyze.
    actions:
      - id: a1
        type: prompt
    transitions:
      SUCCESS: completed
      FAILURE: RequirementsAnalysis
`;

const PLAN_CONTRACT_ARTIFACT = {
  planSteps: [
    { id: 1, description: 'Step one', files: ['src/foo.ts'] },
    { id: 2, description: 'Step two', files: ['src/bar.ts'] },
  ],
  writeSet: ['src/foo.ts', 'src/bar.ts'],
};

const REQUIREMENTS_ANALYSIS_ARTIFACT = {
  requirementsInventory: [
    { id: 'REQ-1', description: 'Requirement one' },
    { id: 'REQ-2', description: 'Requirement two' },
  ],
  completenessGaps: [{ area: 'coverage', severity: 'low', gapDescription: 'gap1' }],
  clarificationQuestions: ['Is X optional?', 'What is Y?'],
  traceability: { 'REQ-1': ['src/foo.ts'], 'REQ-2': ['src/bar.ts'] },
};

// ---------------------------------------------------------------------------
// Block 1 — Idempotency: double-activation produces no duplicate entries
// ---------------------------------------------------------------------------

describe('Block 1 — activation idempotency (no duplicate registry entries)', () => {
  it('names() arrays are unchanged after a second activation', () => {
    const set = createFreshRegistrySet();

    activateCerdiwenExtension(set);
    const projNamesAfterFirst = [...set.projections.names()].sort();
    const skelNamesAfterFirst = [...set.skeletons.names()].sort();
    const verNamesAfterFirst = [...set.verifier.names()].sort();

    activateCerdiwenExtension(set); // second call — last-wins override, no new entries
    const projNamesAfterSecond = [...set.projections.names()].sort();
    const skelNamesAfterSecond = [...set.skeletons.names()].sort();
    const verNamesAfterSecond = [...set.verifier.names()].sort();

    // Lengths unchanged
    expect(projNamesAfterSecond).toHaveLength(projNamesAfterFirst.length);
    expect(skelNamesAfterSecond).toHaveLength(skelNamesAfterFirst.length);
    expect(verNamesAfterSecond).toHaveLength(verNamesAfterFirst.length);

    // Identical membership
    expect(projNamesAfterSecond).toEqual(projNamesAfterFirst);
    expect(skelNamesAfterSecond).toEqual(skelNamesAfterFirst);
    expect(verNamesAfterSecond).toEqual(verNamesAfterFirst);
  });

  it('second activation triggers last-wins override warnings for all keys', () => {
    const set = createFreshRegistrySet();
    const warnings: string[] = [];
    const spyLogger = { warn: (msg: string) => { warnings.push(msg); } };

    // Inject the spy logger so we capture override warnings on second activation
    set.projections.withLogger(spyLogger);
    set.skeletons.withLogger(spyLogger);
    set.verifier.withLogger(spyLogger);

    activateCerdiwenExtension(set); // first activation — no warnings
    expect(warnings).toHaveLength(0);

    activateCerdiwenExtension(set); // second activation — last-wins warns for all keys
    // Each key should produce exactly one warning
    const totalKeys =
      CERDIWEN_PROJECTION_KEYS.length +
      CERDIWEN_SKELETON_EXTS.length +
      CERDIWEN_VERIFIER_TOOLS.length;
    expect(warnings).toHaveLength(totalKeys);
    // All warnings mention "last-wins" or "replacing"
    for (const w of warnings) {
      expect(w).toMatch(/last-wins|replacing/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Block 2 — Presence exactly once + only-through-extension
// ---------------------------------------------------------------------------

describe('Block 2 — presence exactly once + only-through-extension', () => {
  it('every CERDIWEN_PROJECTION_KEY is present in the activated set', () => {
    const set = createFreshRegistrySet();
    activateCerdiwenExtension(set);

    for (const key of CERDIWEN_PROJECTION_KEYS) {
      expect(
        set.projections.has(key),
        `projection key "${key}" must be present after activation`
      ).toBe(true);
    }
  });

  it('every CERDIWEN_SKELETON_EXT is present in the activated set', () => {
    const set = createFreshRegistrySet();
    activateCerdiwenExtension(set);

    for (const ext of CERDIWEN_SKELETON_EXTS) {
      expect(
        set.skeletons.has(ext),
        `skeleton extractor for "${ext}" must be present after activation`
      ).toBe(true);
    }
  });

  it('every CERDIWEN_VERIFIER_TOOL is present in the activated set', () => {
    const set = createFreshRegistrySet();
    activateCerdiwenExtension(set);

    for (const tool of CERDIWEN_VERIFIER_TOOLS) {
      expect(
        set.verifier.has(tool),
        `verifier for "${tool}" must be present after activation`
      ).toBe(true);
    }
  });

  it('a FRESH un-activated set has NONE of the cerdiwen projection keys', () => {
    const emptySet = createFreshRegistrySet(); // no activation
    for (const key of CERDIWEN_PROJECTION_KEYS) {
      expect(
        emptySet.projections.has(key),
        `projection key "${key}" must NOT be present in a fresh (un-activated) set`
      ).toBe(false);
    }
  });

  it('a FRESH un-activated set has NONE of the cerdiwen skeleton extts', () => {
    const emptySet = createFreshRegistrySet();
    for (const ext of CERDIWEN_SKELETON_EXTS) {
      expect(
        emptySet.skeletons.has(ext),
        `skeleton extractor for "${ext}" must NOT be present in a fresh (un-activated) set`
      ).toBe(false);
    }
  });

  it('a FRESH un-activated set has NONE of the cerdiwen verifier tools', () => {
    const emptySet = createFreshRegistrySet();
    for (const tool of CERDIWEN_VERIFIER_TOOLS) {
      expect(
        emptySet.verifier.has(tool),
        `verifier for "${tool}" must NOT be present in a fresh (un-activated) set`
      ).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Block 3 — ArtifactQuery resolves projections + summary schema-aware metadata
// ---------------------------------------------------------------------------

describe('Block 3 — ArtifactQuery resolves projections via activated registry', () => {
  let configLoader: ConfigLoader;
  let artifactPaths: ArtifactPaths;
  let savedProjectRoot: string | undefined;

  beforeEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    savedProjectRoot = process.env[EnvVars.PROJECT_ROOT];
    process.env[EnvVars.PROJECT_ROOT] = root;
    configLoader = new ConfigLoader(undefined, root);
    artifactPaths = new ArtifactPaths(configLoader, undefined, root);

    writeFile('harness.yaml', MINIMAL_HARNESS_YAML);
    writeFile(
      '.pi/artifacts/bd-1/planContract.json',
      JSON.stringify(PLAN_CONTRACT_ARTIFACT)
    );
    writeFile(
      '.pi/artifacts/bd-1/requirementsAnalysis.json',
      JSON.stringify(REQUIREMENTS_ANALYSIS_ARTIFACT)
    );
  });

  afterEach(() => {
    if (savedProjectRoot === undefined) delete process.env[EnvVars.PROJECT_ROOT];
    else process.env[EnvVars.PROJECT_ROOT] = savedProjectRoot;
    configLoader.reset();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('projection=planSteps resolves against planContract via the activated registry', async () => {
    const set = createFreshRegistrySet();
    activateCerdiwenExtension(set);
    const query = new ArtifactQuery(
      artifactPaths,
      undefined,
      undefined,
      undefined,
      set.projections
    );

    const result = await query.query({
      beadId: 'bd-1',
      artifactId: 'planContract',
      projection: 'planSteps',
    });

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unexpected status');
    expect(result.selector).toBe('planSteps');
    expect(result.result).toEqual(PLAN_CONTRACT_ARTIFACT.planSteps);
  });

  it('projection=completenessGaps resolves against requirementsAnalysis', async () => {
    const set = createFreshRegistrySet();
    activateCerdiwenExtension(set);
    const query = new ArtifactQuery(
      artifactPaths,
      undefined,
      undefined,
      undefined,
      set.projections
    );

    const result = await query.query({
      beadId: 'bd-1',
      artifactId: 'requirementsAnalysis',
      projection: 'completenessGaps',
    });

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unexpected status');
    expect(result.selector).toBe('completenessGaps');
    expect(result.result).toEqual(REQUIREMENTS_ANALYSIS_ARTIFACT.completenessGaps);
  });

  it('projection=requirementsInventory resolves against requirementsAnalysis', async () => {
    const set = createFreshRegistrySet();
    activateCerdiwenExtension(set);
    const query = new ArtifactQuery(
      artifactPaths,
      undefined,
      undefined,
      undefined,
      set.projections
    );

    const result = await query.query({
      beadId: 'bd-1',
      artifactId: 'requirementsAnalysis',
      projection: 'requirementsInventory',
    });

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unexpected status');
    expect(result.result).toEqual(REQUIREMENTS_ANALYSIS_ARTIFACT.requirementsInventory);
  });

  it('summary mode: planContract is schema-aware and lists planSteps as a projection', async () => {
    const set = createFreshRegistrySet();
    activateCerdiwenExtension(set);
    const query = new ArtifactQuery(
      artifactPaths,
      undefined,
      undefined,
      undefined,
      set.projections
    );

    const result = await query.query({
      beadId: 'bd-1',
      artifactId: 'planContract',
      summary: true,
    });

    expect(result.status).toBe('summary');
    if (result.status !== 'summary') throw new Error('unexpected status');
    expect(result.schemaAware).toBe(true);
    const projectionNames = result.projections.map((p) => p.name);
    expect(projectionNames).toContain('planSteps');
  });

  it('summary mode: requirementsAnalysis is schema-aware and lists completenessGaps', async () => {
    const set = createFreshRegistrySet();
    activateCerdiwenExtension(set);
    const query = new ArtifactQuery(
      artifactPaths,
      undefined,
      undefined,
      undefined,
      set.projections
    );

    const result = await query.query({
      beadId: 'bd-1',
      artifactId: 'requirementsAnalysis',
      summary: true,
    });

    expect(result.status).toBe('summary');
    if (result.status !== 'summary') throw new Error('unexpected status');
    expect(result.schemaAware).toBe(true);
    const projectionNames = result.projections.map((p) => p.name);
    expect(projectionNames).toContain('completenessGaps');
    expect(projectionNames).toContain('requirementsInventory');
    expect(projectionNames).toContain('clarificationQuestions');
    expect(projectionNames).toContain('traceability');
  });
});

// ---------------------------------------------------------------------------
// Block 4 — Negative / core-only rejection + gapFlags dead-alias guard
// ---------------------------------------------------------------------------

describe('Block 4 — core-only rejection and gapFlags dead-alias guard', () => {
  let configLoader: ConfigLoader;
  let artifactPaths: ArtifactPaths;
  let savedProjectRoot: string | undefined;

  beforeEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    savedProjectRoot = process.env[EnvVars.PROJECT_ROOT];
    process.env[EnvVars.PROJECT_ROOT] = root;
    configLoader = new ConfigLoader(undefined, root);
    artifactPaths = new ArtifactPaths(configLoader, undefined, root);

    writeFile('harness.yaml', MINIMAL_HARNESS_YAML);
    writeFile(
      '.pi/artifacts/bd-1/planContract.json',
      JSON.stringify(PLAN_CONTRACT_ARTIFACT)
    );
    writeFile(
      '.pi/artifacts/bd-1/requirementsAnalysis.json',
      JSON.stringify(REQUIREMENTS_ANALYSIS_ARTIFACT)
    );
  });

  afterEach(() => {
    if (savedProjectRoot === undefined) delete process.env[EnvVars.PROJECT_ROOT];
    else process.env[EnvVars.PROJECT_ROOT] = savedProjectRoot;
    configLoader.reset();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('(core-only) projection=planSteps is rejected with "not registered" in un-activated registry', async () => {
    const emptySet = createFreshRegistrySet(); // no activation
    const query = new ArtifactQuery(
      artifactPaths,
      undefined,
      undefined,
      undefined,
      emptySet.projections
    );

    const result = await query.query({
      beadId: 'bd-1',
      artifactId: 'planContract',
      projection: 'planSteps',
    });

    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') throw new Error('unexpected status');
    expect(result.reason).toContain('not registered');
    expect(result.exists).toBe(true);
  });

  it('(core-only→activated) same projection=planSteps resolves after extension is admitted', async () => {
    const set = createFreshRegistrySet();
    // Un-activated: reject
    const queryEmpty = new ArtifactQuery(
      artifactPaths,
      undefined,
      undefined,
      undefined,
      set.projections
    );
    const emptyResult = await queryEmpty.query({
      beadId: 'bd-1',
      artifactId: 'planContract',
      projection: 'planSteps',
    });
    expect(emptyResult.status).toBe('rejected');

    // Activate: same registry, now resolves
    activateCerdiwenExtension(set);
    const queryActivated = new ArtifactQuery(
      artifactPaths,
      undefined,
      undefined,
      undefined,
      set.projections
    );
    const activeResult = await queryActivated.query({
      beadId: 'bd-1',
      artifactId: 'planContract',
      projection: 'planSteps',
    });
    expect(activeResult.status).toBe('ok');
  });

  it('(dead-alias) gapFlags is rejected even after activation — it is gone from the harness', async () => {
    // gapFlags was the old alias for completenessGaps. The harness removed it
    // and cerdiwen does NOT register it either. Even with the extension fully
    // activated, querying gapFlags must be rejected.
    const set = createFreshRegistrySet();
    activateCerdiwenExtension(set);
    const query = new ArtifactQuery(
      artifactPaths,
      undefined,
      undefined,
      undefined,
      set.projections
    );

    const result = await query.query({
      beadId: 'bd-1',
      artifactId: 'requirementsAnalysis',
      projection: 'gapFlags',
    });

    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') throw new Error('unexpected status');
    // Must NOT silently return completenessGaps data values (the actual gap objects).
    // Note: the rejection response may list "completenessGaps" in validProjections
    // as a hint — that is fine. What must NOT appear is the actual artifact data.
    // The artifact has completenessGaps: [{area: 'coverage', ...}] so we check for
    // the data value key that would only appear if the data leaked through.
    expect(JSON.stringify(result)).not.toContain('"coverage"');
    expect(JSON.stringify(result)).not.toContain('"gapDescription"');
    // The result field must be absent (not an ok response)
    expect('result' in result).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Block 5 — Derivation guard: keeps fixture honest about the REAL cerdiwen.ts
// ---------------------------------------------------------------------------

describe('Block 5 — derivation guard (fixture faithfully represents real cerdiwen.ts)', () => {
  it('cerdiwen.ts extension exists at the expected path (fail-loud guard)', () => {
    expect(
      fs.existsSync(CERDIWEN_EXTENSION_TS),
      `cerdiwen.ts not found at ${CERDIWEN_EXTENSION_TS} — consumer must be present for the derivation guard to pass`
    ).toBe(true);
  });

  it('fixture CERDIWEN_PROJECTION_KEYS matches projections.register() calls in real cerdiwen.ts', () => {
    const src = fs.readFileSync(CERDIWEN_EXTENSION_TS, 'utf8');

    // Extract all projections.register("<key>") calls — the first capture group is the key.
    const registerPattern = /projections\.register\(\s*["']([^"']+)["']/g;
    const extractedKeys = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = registerPattern.exec(src)) !== null) {
      extractedKeys.add(m[1]);
    }

    const fixtureKeys = new Set(CERDIWEN_PROJECTION_KEYS);

    const inRealNotFixture = [...extractedKeys].filter((k) => !fixtureKeys.has(k)).sort();
    const inFixtureNotReal = [...fixtureKeys].filter((k) => !extractedKeys.has(k)).sort();

    expect(
      inRealNotFixture,
      `Real cerdiwen.ts registers projections not in CERDIWEN_PROJECTION_KEYS: ${inRealNotFixture.join(', ')}\nUpdate the fixture to add these keys.`
    ).toEqual([]);
    expect(
      inFixtureNotReal,
      `CERDIWEN_PROJECTION_KEYS lists projection keys not in real cerdiwen.ts: ${inFixtureNotReal.join(', ')}\nUpdate the fixture to remove these keys.`
    ).toEqual([]);
  });

  it('fixture CERDIWEN_VERIFIER_TOOLS matches verifier.register() calls in real cerdiwen.ts', () => {
    const src = fs.readFileSync(CERDIWEN_EXTENSION_TS, 'utf8');

    // Extract all verifier.register("tool") calls from non-comment lines.
    // Real registrations use double-quoted strings; the docstring comment uses
    // single-quoted '<tool>' placeholder — we match only double-quoted names to
    // avoid false positives from comment lines.
    const registerPattern = /verifier\.register\(\s*"([^"]+)"/g;
    const extractedTools = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = registerPattern.exec(src)) !== null) {
      extractedTools.add(m[1]);
    }

    const fixtureTools = new Set(CERDIWEN_VERIFIER_TOOLS);

    const inRealNotFixture = [...extractedTools].filter((t) => !fixtureTools.has(t)).sort();
    const inFixtureNotReal = [...fixtureTools].filter((t) => !extractedTools.has(t)).sort();

    expect(
      inRealNotFixture,
      `Real cerdiwen.ts registers verifiers not in CERDIWEN_VERIFIER_TOOLS: ${inRealNotFixture.join(', ')}\nUpdate the fixture to add these tools.`
    ).toEqual([]);
    expect(
      inFixtureNotReal,
      `CERDIWEN_VERIFIER_TOOLS lists tools not in real cerdiwen.ts verifier.register() calls: ${inFixtureNotReal.join(', ')}\nUpdate the fixture to remove these tools.`
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Block 6 — AC5 (pi-experiment-6q0y.38): compaction projection keys are
// EXACTLY the two advertised contextCompactionSummary projections.
// Derives from the real CERDIWEN:.pi/extensions/cerdiwen.ts to keep honest.
// ---------------------------------------------------------------------------

describe('Block 6 — AC5 (6q0y.38): cerdiwen registers ONLY the advertised compaction projections', () => {
  it('cerdiwen.ts extension exists (fail-loud guard)', () => {
    expect(
      fs.existsSync(CERDIWEN_EXTENSION_TS),
      `cerdiwen.ts not found at ${CERDIWEN_EXTENSION_TS}`
    ).toBe(true);
  });

  it('real cerdiwen.ts registers EXACTLY contextCompactionSummary:nextAction and contextCompactionSummary:evidenceRefs as compaction projections', () => {
    const src = fs.readFileSync(CERDIWEN_EXTENSION_TS, 'utf8');

    // Extract all projections.register("<key>") calls.
    const registerPattern = /projections\.register\(\s*["']([^"']+)["']/g;
    const allProjectionKeys = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = registerPattern.exec(src)) !== null) {
      allProjectionKeys.add(m[1]);
    }

    // Filter to compaction projections only (keys starting with contextCompactionSummary:).
    const compactionKeys = [...allProjectionKeys]
      .filter((k) => k.startsWith('contextCompactionSummary:'))
      .sort();

    const EXPECTED_COMPACTION_KEYS = [
      'contextCompactionSummary:evidenceRefs',
      'contextCompactionSummary:nextAction',
    ].sort();

    expect(
      compactionKeys,
      `cerdiwen.ts must register EXACTLY these compaction projection keys: ${EXPECTED_COMPACTION_KEYS.join(', ')}. ` +
      `Got: ${compactionKeys.join(', ')}.`
    ).toEqual(EXPECTED_COMPACTION_KEYS);
  });

  it('CERDIWEN_PROJECTION_KEYS fixture includes both compaction projection keys', () => {
    const compactionKeysInFixture = CERDIWEN_PROJECTION_KEYS
      .filter((k) => k.startsWith('contextCompactionSummary:'))
      .sort();

    expect(compactionKeysInFixture).toContain('contextCompactionSummary:nextAction');
    expect(compactionKeysInFixture).toContain('contextCompactionSummary:evidenceRefs');
    expect(compactionKeysInFixture).toHaveLength(2);
  });
});
