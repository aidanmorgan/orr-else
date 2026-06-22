/**
 * statechart_lint.test.ts
 *
 * pi-experiment-1elr.2: Startup-fatal statechart determinism lint rules +
 * typed fail-closed OutcomeCategory/OutcomeName model.
 *
 * AC1  Lint FAILS when settings.startState and statechart.initialState disagree.
 * AC2  Every runnable state has ≥1 action; action ids are unique within the state.
 * AC3  (Covered by lgwk + existing tests — every undeclared transition outcome in
 *       strict mode fails closed.)
 * AC4  Transition outcomes are declared exactly once case-insensitively across
 *       advance/failed/blocked/custom sets; duplicates are rejected.
 * AC5  Terminal-state transitions are compatible with coordinator persistence
 *       semantics: only recognized coarse-sink targets accepted; arbitrary unknown
 *       targets at terminal states are rejected.
 * AC6  validationGates selectors reference valid states; exactly one selector mode
 *       (states / beforeStates / afterStates) per gate.
 * AC7  Exported OutcomeCategory enum + branded OutcomeName; missing/falsy/unknown
 *       outcomes fail closed; outcomes absent from admitted vocabulary cannot advance.
 * AC8  All failures occur via ConfigLoader.load() → BEFORE Supervisor.start.
 */

import { describe, expect, it, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import {
  OutcomeCategory,
  outcomeCategory,
  isAdvanceOutcome,
  isDeclaredOutcome,
  classifyOutcome,
  type OutcomeName,
} from '../src/core/FlowManager.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

const tempPath = path.join(process.cwd(), 'temp_1elr2_lint_test.yaml');

function writeTempYaml(yaml: string): string {
  fs.writeFileSync(tempPath, yaml);
  return tempPath;
}

afterEach(() => {
  if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
});

function minimalStrictYaml(overrides: string = ''): string {
  return `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [ADVANCE]
  failedOutcomes: [REWORK]
  blockedOutcomes: [HALT]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
${overrides}
`;
}

function minimalState(id: string, transitions: string, actionsBlock: string = '    actions:\n      - id: a1\n        type: prompt'): string {
  // requiredTools: [dummy_tool] satisfies the artifact-first fail-closed lint
  // (pi-experiment-6q0y.46): every advance/terminal route must declare evidence.
  return `  ${id}:\n    identity: { role: "R", expertise: "E", constraints: [] }\n    baseInstructions: "i"\n    requiredTools: [dummy_tool]\n${actionsBlock}\n    transitions: ${transitions}\n`;
}

// ─────────────────────────────────────────────────────────────────────────────
// AC1: startState / initialState mismatch
// ─────────────────────────────────────────────────────────────────────────────

describe('AC1: startState / statechart.initialState mismatch', () => {
  it('AC1: throws when settings.startState and statechart.initialState differ', () => {
    const yaml = minimalStrictYaml(`states:
${minimalState('Alpha', '{ ADVANCE: "Bravo", REWORK: "Alpha", HALT: "done" }')}
${minimalState('Bravo', '{ ADVANCE: "done", REWORK: "Alpha", HALT: "done" }')}
`).replace('startState: Alpha', 'startState: Alpha').replace('terminalStates: [done]', 'terminalStates: [done]\n  initialState: Bravo');
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/startState.*initialState|initialState.*startState|disagree|mismatch|conflict/i);
  });

  it('AC1: accepts when settings.startState and statechart.initialState agree', () => {
    const yaml = minimalStrictYaml(`states:
${minimalState('Alpha', '{ ADVANCE: "Bravo", REWORK: "Alpha", HALT: "done" }')}
${minimalState('Bravo', '{ ADVANCE: "done", REWORK: "Alpha", HALT: "done" }')}
`).replace('terminalStates: [done]', 'terminalStates: [done]\n  initialState: Alpha');
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });

  it('AC1: accepts when only startState is present (no initialState in statechart)', () => {
    const yaml = minimalStrictYaml(`states:
${minimalState('Alpha', '{ ADVANCE: "done", REWORK: "Alpha", HALT: "done" }')}
`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });

  it('AC1: startState and initialState naming the same state is fine (no conflict)', () => {
    // Both present, same value → no mismatch → passes lint
    const yaml = minimalStrictYaml(`states:
${minimalState('Alpha', '{ ADVANCE: "done", REWORK: "Alpha", HALT: "done" }')}
`).replace('terminalStates: [done]', 'terminalStates: [done]\n  initialState: Alpha');
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AC2: Every runnable state has ≥1 action; action ids are unique within the state
// ─────────────────────────────────────────────────────────────────────────────

describe('AC2: Every runnable state has ≥1 action; action ids are unique', () => {
  it('AC2: throws when a state has no actions (empty array)', () => {
    const yaml = minimalStrictYaml(`states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions: []
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/action|actions/i);
  });

  it('AC2: throws when a state has duplicate action ids', () => {
    const yaml = minimalStrictYaml(`states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: do-it
        type: prompt
      - id: do-it
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/duplicate.*action|action.*duplicate/i);
  });

  it('AC2: accepts a state with one action', () => {
    const yaml = minimalStrictYaml(`states:
${minimalState('Alpha', '{ ADVANCE: "done", REWORK: "Alpha", HALT: "done" }')}
`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });

  it('AC2: accepts a state with multiple distinct action ids', () => {
    const yaml = minimalStrictYaml(`states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    requiredTools: [dummy_tool]
    actions:
      - id: step-one
        type: prompt
      - id: step-two
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });

  it('AC2: config without statechart block is rejected at startup (no legacy skip)', () => {
    // Statechart is now mandatory — a config without it is rejected before AC2 runs
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { SUCCESS: "done" }
`;
    writeTempYaml(yaml);
    // No statechart block → startup-fatal error (no legacy mode)
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/statechart block is required|no-statechart legacy mode/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AC4: Duplicate outcome case-folding across sets
// ─────────────────────────────────────────────────────────────────────────────

describe('AC4: Duplicate outcomes across sets (case-insensitive) are rejected', () => {
  it('AC4: throws when the same outcome appears in both advanceOutcomes and failedOutcomes', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE, SUCCESS]
  blockedOutcomes: [BLOCKED]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { SUCCESS: "done", FAILURE: "Alpha" }
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/duplicate.*outcome|outcome.*duplicate/i);
  });

  it('AC4: throws for case-insensitive duplicate (success vs SUCCESS)', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
  customOutcomes: [success]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { SUCCESS: "done", FAILURE: "Alpha" }
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/duplicate.*outcome|outcome.*duplicate/i);
  });

  it('AC4: accepts when all outcome sets are disjoint', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [ADVANCE]
  failedOutcomes: [REWORK]
  blockedOutcomes: [HALT]
  customOutcomes: [LATERAL]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    requiredTools: [dummy_tool]
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done", LATERAL: "Alpha" }
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });

  it('AC4: cerdiwen-style config with many failedOutcomes and customOutcomes passes', () => {
    // Reproduce the cerdiwen outcome structure — must NOT throw
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [completed]
  advanceOutcomes: [SUCCESS]
  failedOutcomes:
    - FAILURE
    - REQUIREMENTS_DEFECT
    - PLAN_DEFECT
  blockedOutcomes: [BLOCKED, EXTERNAL_BLOCKER]
  customOutcomes: [REQUIREMENTS_CLARIFICATION_NEEDED]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    requiredTools: [dummy_tool]
    actions:
      - id: a1
        type: prompt
    transitions:
      SUCCESS: completed
      FAILURE: Alpha
      REQUIREMENTS_DEFECT: Alpha
      PLAN_DEFECT: Alpha
      BLOCKED: Alpha
      EXTERNAL_BLOCKER: Alpha
      REQUIREMENTS_CLARIFICATION_NEEDED: Alpha
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AC5: Terminal-state transition targets
// (existing behavior from ConfigLoader already covers transition target validation;
//  AC5 here specifically checks terminal states only transition to recognized targets)
// ─────────────────────────────────────────────────────────────────────────────

describe('AC5: Terminal-state transitions use recognized targets', () => {
  it('AC5: existing test: unknown target in a non-terminal state throws (statechart block present)', () => {
    const yaml = minimalStrictYaml(`states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "Nonexistent", REWORK: "Alpha" }
`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/not a defined state, declared terminal state, or recognized coarse sink status/);
  });

  it('AC5: coarse-sink target "blocked" is accepted (RECOGNIZED_COARSE_SINK_STATUSES)', () => {
    const yaml = minimalStrictYaml(`states:
${minimalState('Alpha', '{ ADVANCE: "done", REWORK: "Alpha", HALT: "blocked" }')}
`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AC6: validationGates selectors reference valid states + single selector mode
// ─────────────────────────────────────────────────────────────────────────────

describe('AC6: validationGates selectors reference valid states; single selector mode', () => {
  it('AC6: throws when a gate "states" list references an unknown state', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [ADVANCE]
  failedOutcomes: [REWORK]
  blockedOutcomes: [HALT]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
validationGates:
  - id: my-gate
    states: [Alpha, NonexistentState]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/gate.*NonexistentState|NonexistentState.*gate|unknown.*state.*gate|gate.*unknown.*state/i);
  });

  it('AC6: throws when a gate "beforeStates" list references an unknown state', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [ADVANCE]
  failedOutcomes: [REWORK]
  blockedOutcomes: [HALT]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
validationGates:
  - id: my-gate
    beforeStates: [Ghost]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/gate.*Ghost|Ghost.*gate|unknown.*state.*gate|gate.*unknown.*state/i);
  });

  it('AC6: throws when a gate uses more than one selector mode (states + beforeStates)', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [ADVANCE]
  failedOutcomes: [REWORK]
  blockedOutcomes: [HALT]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
validationGates:
  - id: my-gate
    states: [Alpha]
    beforeStates: [Alpha]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/gate.*selector|selector.*gate|multiple.*selector|selector.*mode/i);
  });

  it('AC6: throws when a gate uses more than one selector mode (beforeStates + afterStates)', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [ADVANCE]
  failedOutcomes: [REWORK]
  blockedOutcomes: [HALT]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
validationGates:
  - id: my-gate
    beforeStates: [Alpha]
    afterStates: [Alpha]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/gate.*selector|selector.*gate|multiple.*selector|selector.*mode/i);
  });

  it('AC6: accepts a gate with single "states" selector containing valid state(s)', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [ADVANCE]
  failedOutcomes: [REWORK]
  blockedOutcomes: [HALT]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
validationGates:
  - id: my-gate
    states: [Alpha]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    requiredTools: [dummy_tool]
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });

  it('AC6: accepts a gate with no selector (applies to all states)', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [ADVANCE]
  failedOutcomes: [REWORK]
  blockedOutcomes: [HALT]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
validationGates:
  - id: my-gate
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    requiredTools: [dummy_tool]
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });

  it('AC6: config without statechart block is rejected at startup (gate-state checks are moot)', () => {
    // Statechart is now mandatory — a config without it is rejected before gate-state checks run
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
validationGates:
  - id: my-gate
    states: [Ghost]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { SUCCESS: "done" }
`;
    writeTempYaml(yaml);
    // No statechart block → startup-fatal error (no legacy mode)
    expect(() => new ConfigLoader().load(tempPath))
      .toThrow(/statechart block is required|no-statechart legacy mode/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AC7: OutcomeCategory enum + branded OutcomeName + typed fail-closed model
// ─────────────────────────────────────────────────────────────────────────────

describe('AC7: OutcomeCategory enum + branded OutcomeName', () => {
  it('AC7: OutcomeCategory is an exported enum with the four categories', () => {
    expect(OutcomeCategory.ADVANCE).toBe('advance');
    expect(OutcomeCategory.FAILED).toBe('failed');
    expect(OutcomeCategory.BLOCKED).toBe('blocked');
    expect(OutcomeCategory.CUSTOM).toBe('custom');
  });

  it('AC7: classifyOutcome returns OutcomeCategory enum values (not raw strings)', () => {
    const strictCfg = makeStrictConfig();
    expect(classifyOutcome('ADVANCE', strictCfg)).toBe(OutcomeCategory.ADVANCE);
    expect(classifyOutcome('REWORK', strictCfg)).toBe(OutcomeCategory.FAILED);
    expect(classifyOutcome('HALT', strictCfg)).toBe(OutcomeCategory.BLOCKED);
  });

  it('AC7: classifyOutcome fails closed (returns FAILED) for unknown outcome in strict mode', () => {
    const strictCfg = makeStrictConfig();
    expect(classifyOutcome('UNKNOWN_OUTCOME', strictCfg)).toBe(OutcomeCategory.FAILED);
    expect(classifyOutcome('missing_typo', strictCfg)).toBe(OutcomeCategory.FAILED);
  });

  it('AC7: classifyOutcome for missing/falsy outcome always returns FAILED (fail-closed, no default advance fallback)', () => {
    const strictCfg = makeStrictConfig();

    // null/undefined/empty are always fail-closed → FAILED regardless of vocab
    expect(classifyOutcome(null as any, strictCfg)).toBe(OutcomeCategory.FAILED);
    expect(classifyOutcome(undefined as any, strictCfg)).toBe(OutcomeCategory.FAILED);
    expect(classifyOutcome('', strictCfg)).toBe(OutcomeCategory.FAILED);
  });

  it('AC7 (load-bearing): outcome absent from admitted statechart vocabulary cannot advance — no default fallback', () => {
    // This test is LOAD-BEARING against the fallback removal in 80z6.
    //
    // Part A — explicit vocab (proves "absent outcome cannot advance" for a declared vocab,
    // but does NOT distinguish master-vs-branch because both return FAILED here):
    const strictCfg = makeStrictConfig(); // advanceOutcomes:[ADVANCE], failedOutcomes:[REWORK], blockedOutcomes:[HALT]

    // 'SUCCESS' is NOT in this config's advanceOutcomes → must NOT classify as advance
    expect(classifyOutcome('SUCCESS', strictCfg)).toBe(OutcomeCategory.FAILED);
    expect(classifyOutcome('SUCCESS', strictCfg)).not.toBe(OutcomeCategory.ADVANCE);

    // 'FAILURE' is NOT declared either → FAILED (fail-closed, not via default vocab)
    expect(classifyOutcome('FAILURE', strictCfg)).toBe(OutcomeCategory.FAILED);

    // Only the admitted advance outcome can actually advance
    expect(classifyOutcome('ADVANCE', strictCfg)).toBe(OutcomeCategory.ADVANCE);

    // Part B — NO outcome vocabulary (terminalStates only, no advanceOutcomes/failedOutcomes/
    // blockedOutcomes declared). This is the DISTINGUISHING assertion:
    //   • On master (before 80z6): classifyOutcome('SUCCESS', noVocabCfg) returned ADVANCE
    //     because outcomeCategory used `sc?.advanceOutcomes ?? DEFAULT_ADVANCE_OUTCOMES`
    //     where DEFAULT_ADVANCE_OUTCOMES = ['SUCCESS'].
    //   • On the branch (after 80z6): the default constants were deleted; outcomeCategory
    //     uses `sc.advanceOutcomes ?? []` so the advance list is empty and SUCCESS → FAILED.
    //
    // ConfigLoader.load() rejects such configs at load time (statechart must have outcome
    // lists), so we construct this in-memory to unit-test FlowManager in isolation.
    const noVocabCfg: HarnessConfig = {
      settings: {
        maxConcurrentSlots: 2,
        handoverTemplate: 'test',
        agentTurnTimeoutMs: 3600000,
        processReapIntervalMs: 60000,
        startState: 'Alpha',
        harnessRestartEvent: 'HARNESS_RESTART',
        contextRestartEvent: 'CONTEXT_RESTART',
        defaultModel: 'gpt-4',
        defaultProvider: 'openai',
        modelProviders: {},
        stateContextRotThreshold: 10,
        harnessContextRotThreshold: 5
      },
      scheduler: { weights: { waitTime: 1, executionTime: 0.5, progress: 2, penalty: 1 } },
      statechart: {
        terminalStates: ['done']
        // No advanceOutcomes, failedOutcomes, blockedOutcomes, customOutcomes declared.
        // Before 80z6: DEFAULT_ADVANCE_OUTCOMES=['SUCCESS'] meant classifyOutcome('SUCCESS',…) → ADVANCE.
        // After 80z6: no fallback → classifyOutcome('SUCCESS',…) → FAILED.
      },
      states: {}
    } as unknown as HarnessConfig;

    // MUST return FAILED: no advance vocabulary → no outcome can advance.
    // If DEFAULT_ADVANCE_OUTCOMES fallback were re-introduced, this would return ADVANCE and FAIL.
    expect(classifyOutcome('SUCCESS', noVocabCfg)).toBe(OutcomeCategory.FAILED);
    expect(classifyOutcome('SUCCESS', noVocabCfg)).not.toBe(OutcomeCategory.ADVANCE);
    expect(classifyOutcome('FAILURE', noVocabCfg)).toBe(OutcomeCategory.FAILED);
    expect(classifyOutcome('BLOCKED', noVocabCfg)).toBe(OutcomeCategory.FAILED);
  });

  it('AC7: OutcomeName brand is a type-level string', () => {
    // Branded type: a plain string can be used as OutcomeName at runtime
    const name: OutcomeName = 'SUCCESS' as OutcomeName;
    expect(typeof name).toBe('string');
  });

  it('AC7: classifyOutcome is consistent with outcomeCategory (string return) for declared outcomes', () => {
    const strictCfg = makeStrictConfig();
    // classifyOutcome returns enum values matching the string returns of outcomeCategory
    expect(classifyOutcome('ADVANCE', strictCfg)).toBe(outcomeCategory('ADVANCE', strictCfg));
    expect(classifyOutcome('REWORK', strictCfg)).toBe(outcomeCategory('REWORK', strictCfg));
    expect(classifyOutcome('HALT', strictCfg)).toBe(outcomeCategory('HALT', strictCfg));
  });

  it('AC7: classifyOutcome for customOutcomes returns CUSTOM', () => {
    const cfg: HarnessConfig = {
      ...makeStrictConfig(),
      statechart: {
        terminalStates: ['done'],
        advanceOutcomes: ['ADVANCE'],
        failedOutcomes: ['REWORK'],
        blockedOutcomes: ['HALT'],
        customOutcomes: ['LATERAL']
      }
    } as unknown as HarnessConfig;
    expect(classifyOutcome('LATERAL', cfg)).toBe(OutcomeCategory.CUSTOM);
  });

  it('AC7: missing outcome in strict mode cannot advance progress (typed fail-closed model)', () => {
    const strictCfg = makeStrictConfig();
    // Missing/falsy outcome → classifyOutcome returns FAILED → cannot advance
    expect(classifyOutcome(null as any, strictCfg)).not.toBe(OutcomeCategory.ADVANCE);
    expect(classifyOutcome(undefined as any, strictCfg)).not.toBe(OutcomeCategory.ADVANCE);
    expect(classifyOutcome('', strictCfg)).not.toBe(OutcomeCategory.ADVANCE);
    // Unknown outcome → classifyOutcome returns FAILED → cannot advance
    expect(classifyOutcome('UNKNOWN', strictCfg)).not.toBe(OutcomeCategory.ADVANCE);
  });

  it('AC7: outcome not in any declared list → FAILED in strict mode (fail-closed)', () => {
    const strictCfg = makeStrictConfig();
    // 'SOMETHING_UNKNOWN' is not in ADVANCE/REWORK/HALT → FAILED
    expect(classifyOutcome('SOMETHING_UNKNOWN', strictCfg)).toBe(OutcomeCategory.FAILED);
    // 'SUCCESS' is also not in this strict config's vocab → FAILED
    expect(classifyOutcome('SUCCESS', strictCfg)).toBe(OutcomeCategory.FAILED);
  });

  it('AC7: cerdiwen custom outcome REQUIREMENTS_CLARIFICATION_NEEDED classifies as CUSTOM', () => {
    const cerdiwenCfg: HarnessConfig = {
      settings: { startState: 'RequirementsAnalysis', defaultModel: 'm', defaultProvider: 'p', modelProviders: {}, maxConcurrentSlots: 2, handoverTemplate: 't', agentTurnTimeoutMs: 1, processReapIntervalMs: 1, harnessRestartEvent: 'HARNESS_RESTART', contextRestartEvent: 'CONTEXT_RESTART', stateContextRotThreshold: 5, harnessContextRotThreshold: 3 },
      scheduler: { weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 } },
      statechart: {
        terminalStates: ['completed'],
        advanceOutcomes: ['SUCCESS'],
        failedOutcomes: ['FAILURE', 'REQUIREMENTS_DEFECT', 'PLAN_DEFECT'],
        blockedOutcomes: ['BLOCKED', 'EXTERNAL_BLOCKER'],
        customOutcomes: ['REQUIREMENTS_CLARIFICATION_NEEDED']
      },
      states: {}
    } as unknown as HarnessConfig;
    expect(classifyOutcome('REQUIREMENTS_CLARIFICATION_NEEDED', cerdiwenCfg)).toBe(OutcomeCategory.CUSTOM);
    expect(classifyOutcome('SUCCESS', cerdiwenCfg)).toBe(OutcomeCategory.ADVANCE);
    expect(classifyOutcome('REQUIREMENTS_DEFECT', cerdiwenCfg)).toBe(OutcomeCategory.FAILED);
    expect(classifyOutcome('BLOCKED', cerdiwenCfg)).toBe(OutcomeCategory.BLOCKED);
    // Unknown outcomes in strict mode → FAILED (fail-closed)
    expect(classifyOutcome('SOME_UNKNOWN', cerdiwenCfg)).toBe(OutcomeCategory.FAILED);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AC8: All failures occur BEFORE Supervisor.start
// (proven structurally: ConfigLoader.load() runs as part of startupConfig = await
//  services.configLoader.load() in extension.ts, before new Supervisor(...).start())
// We verify this by confirming the throw is synchronous from ConfigLoader.load().
// ─────────────────────────────────────────────────────────────────────────────

describe('AC8: All lint failures surface from ConfigLoader.load() (before Supervisor.start)', () => {
  it('AC8: startState/initialState mismatch throws synchronously from load()', () => {
    const yaml = minimalStrictYaml(`states:
${minimalState('Alpha', '{ ADVANCE: "Bravo", REWORK: "Alpha", HALT: "done" }')}
${minimalState('Bravo', '{ ADVANCE: "done", REWORK: "Alpha", HALT: "done" }')}
`).replace('terminalStates: [done]', 'terminalStates: [done]\n  initialState: Bravo');
    writeTempYaml(yaml);
    // Throws from load(), not from a background async step
    let threw = false;
    try {
      new ConfigLoader().load(tempPath);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  it('AC8: empty-actions lint throws synchronously from load() (before Supervisor.start)', () => {
    const yaml = minimalStrictYaml(`states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions: []
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`);
    writeTempYaml(yaml);
    let threw = false;
    try {
      new ConfigLoader().load(tempPath);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  it('AC8: duplicate outcome lint throws synchronously from load()', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE, SUCCESS]
  blockedOutcomes: [BLOCKED]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { SUCCESS: "done", FAILURE: "Alpha" }
`;
    writeTempYaml(yaml);
    let threw = false;
    try {
      new ConfigLoader().load(tempPath);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  it('AC8: gate unknown-state lint throws synchronously from load()', () => {
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [ADVANCE]
  failedOutcomes: [REWORK]
  blockedOutcomes: [HALT]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
validationGates:
  - id: bad-gate
    states: [Ghost]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
`;
    writeTempYaml(yaml);
    let threw = false;
    try {
      new ConfigLoader().load(tempPath);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// CERDIWEN GOLDEN TEST: cerdiwen's harness.yaml — loads cleanly after buvj
//
// buvj removed settings.compatibilityMode and settings.compatibility from the
// Orr Else core.  The corresponding cerdiwen change removed those fields from
// bankwest/cerdiwen/harness.yaml so cerdiwen now loads without errors.
// ─────────────────────────────────────────────────────────────────────────────

describe('CERDIWEN GOLDEN: ../bankwest/cerdiwen/harness.yaml — loads cleanly after buvj', () => {
  it('cerdiwen harness.yaml loads without errors (compat fields removed from cerdiwen)', () => {
    // Derive the dev root robustly: climb from tests/ → repo root → dev root.
    // Works for both main checkout (/dev/pi-experiment) and worktrees (/dev/pi-experiment-wt/buvj).
    const testsDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(testsDir, '..');
    // devRoot is the directory that contains bankwest/ as a sibling.
    // Walk up from repoRoot until we find a directory with a 'bankwest' sibling.
    let devRoot = repoRoot;
    while (devRoot !== path.parse(devRoot).root) {
      if (fs.existsSync(path.join(devRoot, 'bankwest'))) break;
      devRoot = path.resolve(devRoot, '..');
    }
    const cerdiwenRoot = path.join(devRoot, 'bankwest', 'cerdiwen');
    const cerdiwenPath = path.join(cerdiwenRoot, 'harness.yaml');
    // Fail loudly if cerdiwen is absent — a missing consumer is a visible failure, not a skip.
    expect(
      fs.existsSync(cerdiwenPath),
      `cerdiwen harness.yaml not found at ${cerdiwenPath} — consumer must be present`
    ).toBe(true);
    // Must pass projectRoot so file-backed fields (checklists) resolve correctly
    const loader = new ConfigLoader(undefined, cerdiwenRoot);
    // cerdiwen compat fields removed — must load cleanly (no throw)
    expect(() => loader.load(cerdiwenPath)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers (module-local)
// ─────────────────────────────────────────────────────────────────────────────

function makeStrictConfig(): HarnessConfig {
  return {
    settings: {
      maxConcurrentSlots: 2,
      handoverTemplate: 'test',
      agentTurnTimeoutMs: 3600000,
      processReapIntervalMs: 60000,
      startState: 'Alpha',
      harnessRestartEvent: 'HARNESS_RESTART',
      contextRestartEvent: 'CONTEXT_RESTART',
      defaultModel: 'gpt-4',
      defaultProvider: 'openai',
      modelProviders: {},
      stateContextRotThreshold: 10,
      harnessContextRotThreshold: 5
    },
    scheduler: { weights: { waitTime: 1, executionTime: 0.5, progress: 2, penalty: 1 } },
    statechart: {
      terminalStates: ['done'],
      advanceOutcomes: ['ADVANCE'],
      failedOutcomes: ['REWORK'],
      blockedOutcomes: ['HALT'],
      customOutcomes: []
    },
    states: {
      Alpha: { transitions: { ADVANCE: 'done', REWORK: 'Alpha', HALT: 'done' }, on: {} } as any
    }
  } as unknown as HarnessConfig;
}

// ─────────────────────────────────────────────────────────────────────────────
// pi-experiment-6q0y.39: Fan-out construct startup lint
// ─────────────────────────────────────────────────────────────────────────────

function fanoutBaseYaml(fanoutBlock: string = '', extraStates: string = ''): string {
  // BranchState is a separate state (no fan-out) used as branch targets.
  return minimalStrictYaml(`
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    requiredTools: [dummy_tool]
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
${fanoutBlock}
  BranchState:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    requiredTools: [dummy_tool]
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
${extraStates}
`);
}

describe('pi-experiment-6q0y.39 fan-out startup lint', () => {
  it('rejects unknown branch targetState', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: UnknownState
          routeEvents: [ADVANCE]
      join:
        target: done
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/unknown/i);
  });

  it('rejects duplicate branchId within a fanout', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
      join:
        target: done
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/duplicate/i);
  });

  it('rejects missing join.target', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
      join:
        target: ""
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    // AJV schema enforces minLength:1 on join.target before semantic lint runs
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/missing or empty|fewer than 1 characters|minLength/i);
  });

  it('rejects unknown join.target', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
      join:
        target: UnknownTarget
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/not a defined state/i);
  });

  it('rejects maxParallelism < 1', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 0
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
      join:
        target: done
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/maxParallelism/i);
  });

  it('rejects undeclared branch route event', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [UNDECLARED_EVENT]
      join:
        target: done
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/not in the declared statechart event vocabulary/i);
  });

  it('rejects missing routeEventPrecedence when >1 distinct route events exist', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
        - branchId: b2
          targetState: BranchState
          routeEvents: [REWORK]
      join:
        target: done
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/routeEventPrecedence/i);
  });

  it('accepts >1 distinct route events when routeEventPrecedence is provided', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
        - branchId: b2
          targetState: BranchState
          routeEvents: [REWORK]
      join:
        target: done
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: [ADVANCE, REWORK]`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });

  it('rejects invalid join.mode (any is schema-gated)', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
      join:
        target: done
        mode: any
        onFailure: collectErrors
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    // AJV schema rejects invalid enum values before semantic lint
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/any|allowed values|mode/i);
  });

  it('rejects invalid join.mode (quorum is schema-gated)', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
      join:
        target: done
        mode: quorum
        onFailure: collectErrors
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    // AJV schema rejects invalid enum values before semantic lint
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/quorum|allowed values|mode/i);
  });

  it('rejects invalid join.onFailure (non-collectErrors)', () => {
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
      join:
        target: done
        mode: all
        onFailure: failFast
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    // AJV schema rejects invalid enum values before semantic lint
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/failFast|allowed values|onFailure/i);
  });

  it('rejects fan-out declared on terminal state', () => {
    // We declare done as a state and also as a terminal state — then add fanout
    const yaml = `
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test"
  defaultModel: "m1"
  startState: Alpha
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [ADVANCE]
  failedOutcomes: [REWORK]
  blockedOutcomes: [HALT]
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    requiredTools: [dummy_tool]
    actions:
      - id: a1
        type: prompt
    transitions: { ADVANCE: "done", REWORK: "Alpha", HALT: "done" }
  done:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: {}
    fanout:
      fanoutId: fo1
      maxParallelism: 1
      branches:
        - branchId: b1
          targetState: Alpha
          routeEvents: [ADVANCE]
      join:
        target: done
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: []
`;
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/terminal state/i);
  });

  it('rejects recursive fan-out (branch targetState fans out with same fanoutId)', () => {
    // Alpha fans out with fanoutId=fo1, and its branch target (Alpha itself) also has fanoutId=fo1
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: Alpha
          routeEvents: [ADVANCE]
      join:
        target: done
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: []`);
    // Alpha is the target of its own fan-out branch — targetState Alpha has fanoutId fo1
    writeTempYaml(yaml);
    // This IS recursive since Alpha fans out with fo1 and branch targets Alpha which also has fo1
    expect(() => new ConfigLoader().load(tempPath)).toThrow(/[Rr]ecursive/i);
  });

  it('accepts a valid fan-out config with single branch route event', () => {
    // Use a separate BranchState (not Alpha) so there's no recursive reference.
    // BranchState is already included in fanoutBaseYaml's default extra states.
    const yaml = fanoutBaseYaml(`    fanout:
      fanoutId: fo1
      maxParallelism: 2
      branches:
        - branchId: b1
          targetState: BranchState
          routeEvents: [ADVANCE]
        - branchId: b2
          targetState: BranchState
          routeEvents: [ADVANCE]
      join:
        target: done
        mode: all
        onFailure: collectErrors
        routeEventPrecedence: []`);
    writeTempYaml(yaml);
    expect(() => new ConfigLoader().load(tempPath)).not.toThrow();
  });
});

