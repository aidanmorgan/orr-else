/**
 * pi-experiment-6q0y.10 — Cerdiwen per-state skill profile and activeTools golden test.
 *
 * GOAL
 * ----
 * Verify that cerdiwen's harness.yaml correctly configures per-state skill profiles
 * and activeTools sets, satisfying the bead's acceptance criteria:
 *
 *   AC1: RequirementsClarification has <=5 skills and zero project tools in activeTools.
 *   AC2: At least 5 of 7 cerdiwen states reduce resolved skill bytes by >=30% vs
 *        the prior global skill set (baseline: 122,047 bytes).
 *   AC3: Every state's requiredTools that are config.tools project tools have a
 *        corresponding .pi/skills/<dashName>/SKILL.md in that state's skills list.
 *   AC4: computeContextPolicyFingerprint / buildContextInstanceRecord produce stable
 *        skillProfile+activeTools tuples (identical across two calls).
 *   AC5: cerdiwen.ts extension is still registered in workerExtensions (verifier,
 *        skeleton, and projection registrations remain global and untouched).
 *
 * Paths use the fail-loud existsSync pattern from statechart_lint.test.ts.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { resolvePiSkillPathsForState } from '../src/core/WorkerResourceResolver.js';
import { resolveActiveToolSet } from '../src/core/ActiveToolSetResolver.js';
import {
  computeContextPolicyFingerprint,
  buildContextInstanceRecord,
} from '../src/extension/CoordinatorController.js';

// ---------------------------------------------------------------------------
// Cerdiwen root resolution (mirrors statechart_lint.test.ts pattern)
// ---------------------------------------------------------------------------

function findCerdiwenRoot(): string {
  const testsDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(testsDir, '..');
  let devRoot = repoRoot;
  while (devRoot !== path.parse(devRoot).root) {
    if (fs.existsSync(path.join(devRoot, 'bankwest'))) break;
    devRoot = path.resolve(devRoot, '..');
  }
  return path.join(devRoot, 'bankwest', 'cerdiwen');
}

const CERDIWEN_ROOT = findCerdiwenRoot();
const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');
const CERDIWEN_EXTENSION_TS = path.join(CERDIWEN_ROOT, '.pi', 'extensions', 'cerdiwen.ts');

// ---------------------------------------------------------------------------
// Baseline: the prior global skill set byte total (before 6q0y.10).
// 25 entries: 11 .claude/skills + 14 .pi/skills.
// This constant is load-bearing: if it changes, the reduction assertion regresses.
// ---------------------------------------------------------------------------

const PRIOR_GLOBAL_BYTE_TOTAL = 122_047;
const THIRTY_PCT_REDUCTION_TARGET = PRIOR_GLOBAL_BYTE_TOTAL * 0.70; // <=70% of prior

// All 7 cerdiwen workflow states.
const ALL_CERDIWEN_STATES = [
  'RequirementsAnalysis',
  'RequirementsClarification',
  'Planning',
  'AdversarialPreReview',
  'Implementation',
  'AdversarialPostReview',
  'LessonCapture',
] as const;

// ---------------------------------------------------------------------------
// Fail-loud guards
// ---------------------------------------------------------------------------

describe('cerdiwen source path guards', () => {
  it('cerdiwen harness.yaml exists', () => {
    expect(
      fs.existsSync(CERDIWEN_HARNESS_YAML),
      `cerdiwen harness.yaml not found at ${CERDIWEN_HARNESS_YAML} — consumer must be present`
    ).toBe(true);
  });

  it('cerdiwen.ts extension exists', () => {
    expect(
      fs.existsSync(CERDIWEN_EXTENSION_TS),
      `cerdiwen.ts extension not found at ${CERDIWEN_EXTENSION_TS} — consumer must be present`
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Load config once for the remaining tests
// ---------------------------------------------------------------------------

function loadCerdiwenConfig() {
  const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
  return loader.load(CERDIWEN_HARNESS_YAML);
}

// ---------------------------------------------------------------------------
// AC1: RequirementsClarification has <=5 skills and zero project tools in activeTools
// ---------------------------------------------------------------------------

describe('AC1: RequirementsClarification skills <=5 and zero project tools in activeTools', () => {
  it('RequirementsClarification.skills has at most 5 entries', () => {
    const config = loadCerdiwenConfig();
    const state = config.states['RequirementsClarification'];
    expect(state, 'RequirementsClarification state must exist').toBeDefined();
    const skills = state!.skills ?? [];
    expect(
      skills.length,
      `RequirementsClarification.skills must have <=5 entries; got ${skills.length}: ${JSON.stringify(skills)}`
    ).toBeLessThanOrEqual(5);
  });

  it('RequirementsClarification activeTools resolves to zero project tool names', () => {
    const config = loadCerdiwenConfig();
    // Get all project tool names from config.tools
    const projectToolNames = new Set((config.tools ?? []).map((t: { name: string }) => t.name));
    // Resolve the active tool set for RequirementsClarification (no action)
    const resolved = resolveActiveToolSet('RequirementsClarification', undefined, config);
    // None of the resolved tools should be project tools
    const projectToolsInActive = resolved.toolNames.filter(n => projectToolNames.has(n));
    expect(
      projectToolsInActive,
      `RequirementsClarification activeTools must expose zero project tools; got: ${JSON.stringify(projectToolsInActive)}`
    ).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// AC2: >=5 of 7 states reduce resolved skill bytes by >=30% vs prior global
// ---------------------------------------------------------------------------

describe('AC2: >=5 of 7 states reduce resolved skill bytes by >=30% vs prior global', () => {
  it(`at least 5 of 7 states have resolved skill byte total <= ${THIRTY_PCT_REDUCTION_TARGET} (<=70% of ${PRIOR_GLOBAL_BYTE_TOTAL})`, () => {
    const config = loadCerdiwenConfig();

    const stateResults: { stateId: string; bytes: number; passes: boolean }[] = [];
    for (const stateId of ALL_CERDIWEN_STATES) {
      const resolvedSkills = resolvePiSkillPathsForState(config, CERDIWEN_ROOT, stateId);
      const totalBytes = resolvedSkills.reduce((sum, skill) => {
        try {
          const stat = fs.statSync(skill.path);
          return sum + stat.size;
        } catch {
          return sum;
        }
      }, 0);
      const passes = totalBytes <= THIRTY_PCT_REDUCTION_TARGET;
      stateResults.push({ stateId, bytes: totalBytes, passes });
    }

    const passingStates = stateResults.filter(r => r.passes);
    const failingStates = stateResults.filter(r => !r.passes);

    expect(
      passingStates.length,
      `AC2: Expected >=5 states to achieve >=30% skill byte reduction; ` +
      `got ${passingStates.length}/7. ` +
      `Failing states: ${failingStates.map(r => `${r.stateId}(${r.bytes})`).join(', ')}. ` +
      `Passing states: ${passingStates.map(r => `${r.stateId}(${r.bytes})`).join(', ')}.`
    ).toBeGreaterThanOrEqual(5);
  });

  it('all 7 states achieve >=30% reduction (stronger assertion)', () => {
    const config = loadCerdiwenConfig();

    for (const stateId of ALL_CERDIWEN_STATES) {
      const resolvedSkills = resolvePiSkillPathsForState(config, CERDIWEN_ROOT, stateId);
      const totalBytes = resolvedSkills.reduce((sum, skill) => {
        try {
          return sum + fs.statSync(skill.path).size;
        } catch {
          return sum;
        }
      }, 0);
      expect(
        totalBytes,
        `${stateId}: resolved skill bytes ${totalBytes} exceeds 70% of prior global ${PRIOR_GLOBAL_BYTE_TOTAL} (target: <=${THIRTY_PCT_REDUCTION_TARGET})`
      ).toBeLessThanOrEqual(THIRTY_PCT_REDUCTION_TARGET);
    }
  });
});

// ---------------------------------------------------------------------------
// AC3: Every state's requiredTools (that are config.tools project tools)
//      have a corresponding .pi/skills/<dashName>/SKILL.md in the state's skills list
// ---------------------------------------------------------------------------

describe('AC3: every required project tool has a corresponding .pi/skills/<dashName>/SKILL.md', () => {
  // underscored tool names map to dash-separated skill directory names
  function toolNameToSkillName(toolName: string): string {
    return toolName.replace(/_/g, '-');
  }

  for (const stateId of ALL_CERDIWEN_STATES) {
    it(`${stateId}: required project tools all have a .pi/skills entry`, () => {
      const config = loadCerdiwenConfig();
      const state = config.states[stateId];
      expect(state, `${stateId} state must exist`).toBeDefined();

      const projectToolNames = new Set((config.tools ?? []).map((t: { name: string }) => t.name));
      const stateSkills = new Set(state!.skills ?? []);

      // Get required tools for this state
      const requiredTools: Array<string | { name: string }> = state!.requiredTools ?? [];

      for (const rt of requiredTools) {
        const toolName = typeof rt === 'string' ? rt : rt.name;
        // Only check tools that are in config.tools (project tools)
        if (!projectToolNames.has(toolName)) continue;

        const expectedSkillName = toolNameToSkillName(toolName);
        const expectedSkillPath = path.join(CERDIWEN_ROOT, '.pi', 'skills', expectedSkillName, 'SKILL.md');

        // The skill dir must exist on disk
        expect(
          fs.existsSync(expectedSkillPath),
          `${stateId}: required tool "${toolName}" has no .pi/skills/${expectedSkillName}/SKILL.md`
        ).toBe(true);

        // The skill name must appear in the state's declared skills
        expect(
          stateSkills.has(expectedSkillName),
          `${stateId}: required tool "${toolName}" maps to skill "${expectedSkillName}" ` +
          `but it is not in state.skills: ${JSON.stringify([...stateSkills])}`
        ).toBe(true);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// AC4: computeContextPolicyFingerprint and buildContextInstanceRecord produce
//      stable (deterministic) skillProfile + activeTools tuples across two calls
// ---------------------------------------------------------------------------

describe('AC4: digest identity is deterministic — same skillProfile + activeTools on repeated calls', () => {
  it('computeContextPolicyFingerprint digest is identical across two calls', () => {
    const config = loadCerdiwenConfig();
    const result1 = computeContextPolicyFingerprint(config);
    const result2 = computeContextPolicyFingerprint(config);
    expect(result1.digest).toBe(result2.digest);
  });

  for (const stateId of ALL_CERDIWEN_STATES) {
    it(`buildContextInstanceRecord for ${stateId} produces identical skillProfile + activeTools on two calls`, () => {
      const config = loadCerdiwenConfig();
      const params = {
        contextInstanceId: 'test-instance-id',
        beadId: 'test-bead',
        stateId,
        config,
        isResumption: false,
      };
      const record1 = buildContextInstanceRecord(params);
      const record2 = buildContextInstanceRecord(params);

      expect(record1.skillProfile).toEqual(record2.skillProfile);
      expect(record1.activeTools).toEqual(record2.activeTools);
      // Both must be sorted (deterministic order)
      expect(record1.skillProfile).toEqual([...record1.skillProfile].sort());
      expect(record1.activeTools).toEqual([...record1.activeTools].sort());
    });
  }

  it('the fingerprint table has one row per cerdiwen state', () => {
    const config = loadCerdiwenConfig();
    const { table } = computeContextPolicyFingerprint(config);
    const tableStateIds = new Set(table.map(r => r.stateId));
    for (const stateId of ALL_CERDIWEN_STATES) {
      expect(tableStateIds.has(stateId), `fingerprint table must include ${stateId}`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// AC5: cerdiwen.ts extension is referenced in workerExtensions (global registrations
//      remain intact after 6q0y.10 edits)
// ---------------------------------------------------------------------------

describe('AC5: cerdiwen.ts extension remains in workerExtensions (registrations still global)', () => {
  it('harness.yaml workerExtensions includes .pi/extensions/cerdiwen.ts', () => {
    const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf8');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed = parseYaml(raw) as any;
    const workerExtensions: string[] = parsed?.settings?.pi?.workerExtensions ?? [];
    const hasCerdiwenExtension = workerExtensions.some(
      ext => ext.includes('cerdiwen.ts') || ext.includes('extensions/cerdiwen')
    );
    expect(
      hasCerdiwenExtension,
      `workerExtensions must include cerdiwen.ts; got: ${JSON.stringify(workerExtensions)}`
    ).toBe(true);
  });

  it('cerdiwen.ts still contains verifier.register calls (global registrations intact)', () => {
    const src = fs.readFileSync(CERDIWEN_EXTENSION_TS, 'utf8');
    const registerPattern = /verifier\.register\(\s*["']([^"']+)["']/g;
    const registered: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = registerPattern.exec(src)) !== null) {
      registered.push(m[1]);
    }
    expect(
      registered.length,
      'cerdiwen.ts must still contain verifier.register() calls (global registrations)'
    ).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// AC precondition: global skillPaths is empty (no global dilution)
// ---------------------------------------------------------------------------

describe('AC5 precondition: global settings.pi.skillPaths is absent (pi-experiment-l3sw)', () => {
  it('settings.pi.skillPaths is absent (undefined) — the dead global key was removed from harness.yaml', () => {
    const config = loadCerdiwenConfig();
    // pi-experiment-l3sw: skillPaths: [] line removed from cerdiwen harness.yaml;
    // settings.pi.skillPaths must be absent (undefined), not merely empty.
    expect(
      config.settings.pi?.skillPaths,
      `settings.pi.skillPaths must be absent (undefined) after pi-experiment-l3sw; got ${JSON.stringify(config.settings.pi?.skillPaths)}`
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Structural: all 7 states declare both skills and activeTools
// ---------------------------------------------------------------------------

describe('structural: all 7 cerdiwen states declare skills and activeTools', () => {
  it('every state has a non-empty skills array', () => {
    const config = loadCerdiwenConfig();
    for (const stateId of ALL_CERDIWEN_STATES) {
      const state = config.states[stateId];
      expect(state, `${stateId} state must exist`).toBeDefined();
      expect(
        state!.skills,
        `${stateId} must declare a skills array`
      ).toBeDefined();
      expect(
        (state!.skills ?? []).length,
        `${stateId}.skills must be non-empty`
      ).toBeGreaterThan(0);
    }
  });

  it('every state has an activeTools array (may be empty for Clarification)', () => {
    const config = loadCerdiwenConfig();
    for (const stateId of ALL_CERDIWEN_STATES) {
      const state = config.states[stateId];
      expect(state, `${stateId} state must exist`).toBeDefined();
      expect(
        state!.activeTools,
        `${stateId} must declare an activeTools array`
      ).toBeDefined();
    }
  });

  it('RequirementsClarification activeTools is empty (zero project tools)', () => {
    const config = loadCerdiwenConfig();
    const state = config.states['RequirementsClarification'];
    expect(state!.activeTools).toEqual([]);
  });
});
