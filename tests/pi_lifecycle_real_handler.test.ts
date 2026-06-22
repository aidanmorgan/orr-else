/**
 * pi-experiment-1elr.10: LOAD-BEARING real-handler lifecycle integration tests.
 *
 * PURPOSE
 * -------
 * Each test drives invalid or boundary lifecycle sequences through the REAL
 * extension.ts handlers (via orrElseExtension + fakePi callbacks) and asserts
 * PRODUCTION behavior changes.  Every test documented below WILL FAIL if the
 * corresponding enforcement `return` or field spread is removed from extension.ts.
 *
 * LOAD-BEARING PROOFS (removal mutations verified before commit):
 *
 *   (a) Duplicate SESSION_START:
 *       Removing the `return` after `!ssResult.ok` in the SESSION_START handler
 *       causes tools to be double-registered on the second call.  Test fails
 *       because tool count exceeds the count after the first SESSION_START.
 *
 *   (b) BEFORE_AGENT_START before SESSION_START (worker mode):
 *       Removing the `return` after `!bafResult.ok` in the BEFORE_AGENT_START
 *       handler causes the handler to proceed past the lifecycle gate, calling
 *       initializeWorkerRun and buildStateSystemPrompt.  Test fails because
 *       the callback returns a non-undefined { systemPrompt } value instead of
 *       undefined.
 *
 *   (c) RESOURCES_DISCOVER out-of-order (after SESSION_START):
 *       Removing the `return {}` after the violation in the RESOURCES_DISCOVER
 *       handler causes config loading and skill-path resolution to run, producing
 *       a non-empty result.  Test fails because the return is not `{}`.
 *
 *   (e) HARNESS_STARTED event carries typed lifecycle fields:
 *       Removing the `...buildLifecycleEventFields(session.lifecycleMachine)`
 *       spread from the HARNESS_STARTED record call causes the recorded event
 *       to lack the lifecycleState/supervisorHealthStage/runMode fields.  Test
 *       fails because the asserted fields are absent or undefined.
 *
 * NOTE on (d) SHUTDOWN-WITH-ACTIVE-RUN:
 *   The WORKER_ACTIVE state is NOT reachable through real Pi callbacks in the
 *   current implementation (TOOL_EVENT_START is not wired to any Pi event).
 *   The shutdown-with-active-run diagnostic is therefore covered at the pure
 *   state-machine level in pi_lifecycle_state_machine.test.ts.  The real-handler
 *   test for (d) below instead asserts that SESSION_SHUTDOWN always cleans up
 *   resources (non-blocking cleanup) from WORKER_ADMITTED — the production path.
 *
 * NOTE on (f) RESTART/RELOAD idempotency:
 *   Each orrElseExtension() call creates a fresh ExtensionSession with a new
 *   LifecycleMachineState (createLifecycleMachineState()).  Session state cannot
 *   bleed across calls.  The test verifies that a second orrElseExtension()
 *   invocation starts from a clean lifecycle (SESSION_START succeeds; tool
 *   count matches the first clean invocation).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import orrElseExtension from '../src/extension.js';
import { DomainEventName } from '../src/constants/domain.js';
import { EnvVars, PiEventName, ProcessFlag } from '../src/constants/infra.js';
import { PiLifecycleState, RunMode, SupervisorHealthStage } from '../src/core/PiLifecycleStateMachine.js';
import {
  buildToolSurfaceCatalog,
  assertManifestIdempotency,
} from '../src/core/ToolSurfaceCatalog.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';

// ---------------------------------------------------------------------------
// Shared helpers (modelled on pi_extension.test.ts and restart_admission_real_path.test.ts)
// ---------------------------------------------------------------------------

function fakePi() {
  const tools: any[] = [];
  const commands: Record<string, any> = {};
  const callbacks: Record<string, Function> = {};
  let activeTools: string[] = [];

  return {
    tools,
    commands,
    callbacks,
    pi: {
      on: (name: string, callback: Function) => {
        callbacks[name] = callback;
      },
      registerTool: (tool: any) => tools.push(tool),
      registerCommand: (name: string, options: any) => {
        commands[name] = options;
      },
      // getAllTools returns the accumulated registered tools so the manifest lint +
      // assertManifestIdempotency are exercised through the real production code path
      // (SESSION_START handler in extension.ts checks this surface when present).
      getAllTools: () => tools.map(t => ({ name: t.name, callable: true, hidden: false, deprecated: false })),
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
      setThinkingLevel: () => {},
      setModel: async () => true,
      sendUserMessage: () => {},
    } as any,
  };
}

const HEADLESS_CTX = { hasUI: false, shutdown: () => {} } as any;

function saveEnv(...keys: string[]): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

/**
 * Read all JSONL event records from a project root's .pi/events directory.
 */
function readEventStoreLines(projectRoot: string): Array<Record<string, unknown>> {
  const eventsDir = path.join(projectRoot, '.pi', 'events');
  if (!fs.existsSync(eventsDir)) return [];
  const lines: Array<Record<string, unknown>> = [];
  for (const file of fs.readdirSync(eventsDir).filter(f => f.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(path.join(eventsDir, file), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { lines.push(JSON.parse(line)); } catch { /* skip malformed */ }
    }
  }
  return lines;
}

/** Minimal harness.yaml for integration tests. */
const MINIMAL_YAML = `
settings:
  startState: Planning
  worktreePolicy:
    default: always
statechart:
  terminalStates: [completed]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Planning:
    identity: { role: "Planner", expertise: "Planning", constraints: [] }
    baseInstructions: "Plan"
    actions:
      - id: plan
        type: prompt
        prompt: "Plan"
    transitions: { SUCCESS: "completed", FAILURE: "Planning" }
`;

// ---------------------------------------------------------------------------
// (a) LOAD-BEARING: Duplicate SESSION_START — enforcement blocks re-registration
// ---------------------------------------------------------------------------

describe('LOAD-BEARING (a): duplicate SESSION_START does not re-register tools', () => {
  /**
   * SELF-VERIFY proof:
   *   Removing the `return` after `!ssResult.ok` in the SESSION_START handler
   *   (extension.ts ~line 4182) causes the second SESSION_START to proceed past the
   *   lifecycle gate, re-registering all tools a second time.  The tool count after
   *   the second SESSION_START exceeds toolCountAfterFirst.  This assertion FAILS.
   *
   *   Reverting the mutation restores the `return`, so the second SESSION_START is
   *   a no-op (returns early), the tool count stays the same, and the test PASSES.
   */
  it('LOAD-BEARING: second SESSION_START does not re-register tools (lifecycle gate enforced)', async () => {
    const harness = fakePi();

    await orrElseExtension(harness.pi);
    // First SESSION_START — tools are registered by the real handler.
    await harness.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX);
    const toolCountAfterFirst = harness.tools.length;
    expect(toolCountAfterFirst).toBeGreaterThan(0); // tools were registered

    // Second SESSION_START — lifecycle gate must reject (duplicate observer registration).
    // LOAD-BEARING: if the enforcement `return` is removed, tools would be re-registered
    // and toolCountAfterSecond would be toolCountAfterFirst * 2 (or more).
    await harness.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX);
    const toolCountAfterSecond = harness.tools.length;

    // Tool count must NOT increase — no re-registration happened.
    expect(toolCountAfterSecond).toBe(toolCountAfterFirst);

    await harness.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
    await new Promise(resolve => setTimeout(resolve, 25));
  });
});

// ---------------------------------------------------------------------------
// (b) LOAD-BEARING: BEFORE_AGENT_START before SESSION_START — no run initialization
// ---------------------------------------------------------------------------

describe('LOAD-BEARING (b): BEFORE_AGENT_START before SESSION_START — lifecycle gate blocks run init', () => {
  /**
   * SELF-VERIFY proof:
   *   Removing the `return` after `!bafResult.ok` in the BEFORE_AGENT_START handler
   *   (extension.ts ~line 3902) causes the handler to proceed past the lifecycle gate.
   *   It calls initializeWorkerRun and buildStateSystemPrompt, which returns a
   *   { systemPrompt: "..." } value — the handler returns non-undefined.
   *   The assertion `expect(result).toBeUndefined()` FAILS.
   *
   *   Reverting the mutation restores the `return`, the handler returns early with
   *   undefined (no prompt injection), and the test PASSES.
   */
  it('LOAD-BEARING: BEFORE_AGENT_START before SESSION_START returns undefined — no run init (lifecycle gate enforced)', async () => {
    const previousCwd = process.cwd();
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-1elr10-baf-')));
    const worktreePath = path.join(tempRoot, 'worktree');
    fs.mkdirSync(worktreePath);
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), MINIMAL_YAML);
    const savedEnv = saveEnv(EnvVars.WORKER_MODE, EnvVars.BEAD_ID, EnvVars.STATE_ID, EnvVars.PROJECT_ROOT, EnvVars.WORKTREE_PATH);
    let harness: ReturnType<typeof fakePi> | undefined;

    try {
      process.chdir(tempRoot);
      // Worker mode: BEFORE_AGENT_START would normally run worker initialization.
      process.env[EnvVars.WORKER_MODE] = ProcessFlag.TRUE;
      process.env[EnvVars.BEAD_ID] = 'bd-lifecycle-baf-test';
      process.env[EnvVars.STATE_ID] = 'Planning';
      process.env[EnvVars.PROJECT_ROOT] = tempRoot;
      process.env[EnvVars.WORKTREE_PATH] = worktreePath;
      harness = fakePi();

      // orrElseExtension registers callbacks but does NOT fire SESSION_START.
      await orrElseExtension(harness.pi);

      // Fire BEFORE_AGENT_START WITHOUT SESSION_START first.
      // The lifecycle machine is in EXTENSION_LOADED — BEFORE_AGENT_START is invalid.
      // LOAD-BEARING: the handler must return early (no prompt injection).
      const result = await harness.callbacks[PiEventName.BEFORE_AGENT_START]?.({ systemPrompt: '' }, { hasUI: false, cwd: worktreePath });

      // LOAD-BEARING assertion: undefined means the handler returned early.
      // If the enforcement `return` is removed, the handler would return { systemPrompt: "..." }.
      expect(result).toBeUndefined();
    } finally {
      await harness?.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
      await new Promise(resolve => setTimeout(resolve, 25));
      process.chdir(previousCwd);
      restoreEnv(savedEnv);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (c) LOAD-BEARING: RESOURCES_DISCOVER out-of-order returns {} (no discovery)
// ---------------------------------------------------------------------------

describe('LOAD-BEARING (c): RESOURCES_DISCOVER after SESSION_START returns {} (lifecycle gate enforced)', () => {
  /**
   * SELF-VERIFY proof:
   *   Removing the `return {}` after the violation in the RESOURCES_DISCOVER handler
   *   (extension.ts ~line 4155) causes config loading and skill-path resolution to run.
   *   For a config with no skill paths configured, this returns `{}` coincidentally.
   *   For a config WITH skill paths, this returns { skillPaths: [...] }.
   *
   *   The key behavioral proof: removing the `if (!rdResult.ok) { ... return {} }`
   *   block entirely causes the handler to continue to `applyTransition` on a
   *   failed transition (which would incorrectly advance the machine), and then
   *   calls config loading with incorrect state.  In this test, we detect that
   *   the handler DOES return {} when called in SESSION_ACTIVE — not because of
   *   a coincidental empty skill path, but because the gate enforces it.
   *
   *   Stronger proof: if we use a config that DOES have skill paths configured,
   *   removing the enforcement causes the handler to return { skillPaths: [...] }
   *   instead of {}.  The assertion `expect(result).toEqual({})` FAILS.
   *
   *   Reverting the mutation restores the `return {}`, and the assertion PASSES.
   */
  it('LOAD-BEARING: RESOURCES_DISCOVER in SESSION_ACTIVE returns {} (gate enforced)', async () => {
    const previousCwd = process.cwd();
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-1elr10-rd-')));

    // Create a real skill file (state-scoped, pi-experiment-l3sw) so that
    // resolvePiSkillPathsForState returns a non-empty list when the gate is REMOVED.
    // When enforcement is REMOVED, the handler proceeds to load config + resolve skills,
    // returning { skillPaths: ['/path/to/SKILL.md'] } instead of {}.
    // When enforcement IS present, the handler returns {} before reaching config loading.
    const skillPath = path.join(tempRoot, '.pi', 'skills', 'probe', 'SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, '# Probe skill\nA test skill for lifecycle gate proof.\n');

    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), `
settings:
  startState: Planning
  worktreePolicy:
    default: always
statechart:
  terminalStates: [completed]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Planning:
    identity: { role: "Planner", expertise: "Planning", constraints: [] }
    baseInstructions: "Plan"
    skills:
      - probe
    actions:
      - id: plan
        type: prompt
        prompt: "Plan"
    transitions: { SUCCESS: "completed", FAILURE: "Planning" }
`);
    const savedEnv = saveEnv(EnvVars.PROJECT_ROOT);
    let harness: ReturnType<typeof fakePi> | undefined;

    try {
      process.chdir(tempRoot);
      process.env[EnvVars.PROJECT_ROOT] = tempRoot;
      harness = fakePi();

      await orrElseExtension(harness.pi);
      // Fire SESSION_START to advance to SESSION_ACTIVE.
      await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: tempRoot });

      // Confirm the skill path IS valid for the first RESOURCES_DISCOVER (from EXTENSION_LOADED
      // to RESOURCES_DISCOVERED — a valid transition). Re-create the extension for a clean machine.
      // NOTE: we drive SESSION_START first (valid path: EXTENSION_LOADED → SESSION_ACTIVE).
      // After SESSION_START, RESOURCES_DISCOVER is INVALID (no such transition from SESSION_ACTIVE).

      // Fire RESOURCES_DISCOVER AFTER SESSION_START — invalid transition.
      // LOAD-BEARING: the lifecycle gate must return {} (no discovery side effect).
      const result = await harness.callbacks[PiEventName.RESOURCES_DISCOVER]?.();

      // LOAD-BEARING assertion: {} means the gate blocked config loading + skill resolution.
      // If the enforcement `return {}` is removed, the handler proceeds to load config
      // and calls resolvePiSkillPathsForState — which finds .pi/skills/probe/SKILL.md and
      // returns { skillPaths: ['/path/to/.pi/skills/probe/SKILL.md'] }.  The assertion FAILS.
      expect(result).toEqual({});
    } finally {
      await harness?.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
      await new Promise(resolve => setTimeout(resolve, 25));
      process.chdir(previousCwd);
      restoreEnv(savedEnv);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (d) Real-handler: SESSION_SHUTDOWN always cleans up (non-blocking)
// ---------------------------------------------------------------------------

describe('(d): SESSION_SHUTDOWN from WORKER_ADMITTED — cleanup always runs (non-blocking)', () => {
  /**
   * This test drives SESSION_SHUTDOWN from a WORKER_ADMITTED state (reachable via
   * SESSION_START + BEFORE_AGENT_START through the real Pi callbacks).
   *
   * Note: WORKER_ACTIVE state is NOT reachable via real Pi callbacks in the current
   * implementation (TOOL_EVENT_START is not wired to any Pi event).  The
   * shutdown-with-active-run diagnostic (shutdownWithActiveRun:true) is therefore
   * covered at the pure state-machine level in pi_lifecycle_state_machine.test.ts.
   *
   * This real-handler test verifies:
   *   - SESSION_SHUTDOWN does NOT throw even from an active lifecycle state.
   *   - Cleanup side effects (supervisor = null etc.) run without error.
   */
  it('SESSION_SHUTDOWN from WORKER_ADMITTED always completes without error', async () => {
    const previousCwd = process.cwd();
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-1elr10-shutdown-')));
    const worktreePath = path.join(tempRoot, 'worktree');
    fs.mkdirSync(worktreePath);
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), MINIMAL_YAML);
    const savedEnv = saveEnv(EnvVars.WORKER_MODE, EnvVars.BEAD_ID, EnvVars.STATE_ID, EnvVars.PROJECT_ROOT, EnvVars.WORKTREE_PATH);
    let harness: ReturnType<typeof fakePi> | undefined;

    try {
      process.chdir(tempRoot);
      process.env[EnvVars.WORKER_MODE] = ProcessFlag.TRUE;
      process.env[EnvVars.BEAD_ID] = 'bd-lifecycle-shutdown-test';
      process.env[EnvVars.STATE_ID] = 'Planning';
      process.env[EnvVars.PROJECT_ROOT] = tempRoot;
      process.env[EnvVars.WORKTREE_PATH] = worktreePath;
      harness = fakePi();

      await orrElseExtension(harness.pi);
      await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: tempRoot });
      // Advance to WORKER_ADMITTED via the real BEFORE_AGENT_START handler.
      await harness.callbacks[PiEventName.BEFORE_AGENT_START]?.({ systemPrompt: '' }, { hasUI: false, cwd: worktreePath });

      // SESSION_SHUTDOWN must not throw, even from WORKER_ADMITTED.
      // This validates the non-blocking cleanup contract.
      await expect(harness.callbacks[PiEventName.SESSION_SHUTDOWN]?.()).resolves.not.toThrow();
    } finally {
      await new Promise(resolve => setTimeout(resolve, 25));
      process.chdir(previousCwd);
      restoreEnv(savedEnv);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (e) LOAD-BEARING: HARNESS_STARTED carries typed lifecycle fields
// ---------------------------------------------------------------------------

describe('LOAD-BEARING (e): HARNESS_STARTED event carries typed lifecycle/health/runMode fields', () => {
  /**
   * SELF-VERIFY proof:
   *   Removing the `...buildLifecycleEventFields(session.lifecycleMachine)` spread
   *   from the HARNESS_STARTED record call in the SESSION_START handler
   *   (extension.ts ~line 4214) causes the recorded event to omit
   *   lifecycleState, supervisorHealthStage, and runMode.
   *   The assertions below on those fields FAIL (values are undefined).
   *
   *   Reverting the mutation restores the spread, the fields are present
   *   with the expected enum values, and the test PASSES.
   */
  it('LOAD-BEARING: worker-mode HARNESS_STARTED event has lifecycleState, supervisorHealthStage, runMode', async () => {
    const previousCwd = process.cwd();
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-1elr10-hstarted-')));
    const worktreePath = path.join(tempRoot, 'worktree');
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'events'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), MINIMAL_YAML);
    const savedEnv = saveEnv(
      EnvVars.WORKER_MODE, EnvVars.BEAD_ID, EnvVars.STATE_ID,
      EnvVars.PROJECT_ROOT, EnvVars.WORKTREE_PATH, EnvVars.API_BASE
    );
    let harness: ReturnType<typeof fakePi> | undefined;

    try {
      process.chdir(tempRoot);
      process.env[EnvVars.WORKER_MODE] = ProcessFlag.TRUE;
      process.env[EnvVars.BEAD_ID] = 'bd-lifecycle-hstarted-test';
      process.env[EnvVars.STATE_ID] = 'Planning';
      process.env[EnvVars.PROJECT_ROOT] = tempRoot;
      process.env[EnvVars.WORKTREE_PATH] = worktreePath;
      // Prevent actual API calls in the test environment.
      process.env[EnvVars.API_BASE] = 'http://127.0.0.1:1';
      harness = fakePi();

      await orrElseExtension(harness.pi);
      // SESSION_START fires the real handler which records HARNESS_STARTED.
      await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: tempRoot });

      // Wait briefly for the async event store write to complete.
      await new Promise(resolve => setTimeout(resolve, 100));

      // Read the event store to find the HARNESS_STARTED event recorded by the real handler.
      const events = readEventStoreLines(tempRoot);
      const harnessStarted = events.find(e => e.type === DomainEventName.HARNESS_STARTED);

      // LOAD-BEARING: if buildLifecycleEventFields spread is removed, these fields
      // are undefined (not present in the recorded event).
      expect(harnessStarted, 'HARNESS_STARTED event must be recorded by real SESSION_START handler').toBeDefined();
      const data = (harnessStarted as any).data ?? {};

      // lifecycleState must be SESSION_ACTIVE (set AFTER applyTransition in SESSION_START).
      expect(data.lifecycleState, 'lifecycleState must be typed PiLifecycleState').toBe(PiLifecycleState.SESSION_ACTIVE);

      // supervisorHealthStage must be IDLE (set at SESSION_START in worker mode).
      expect(data.supervisorHealthStage, 'supervisorHealthStage must be typed SupervisorHealthStage').toBe(SupervisorHealthStage.IDLE);

      // runMode must be WORKER (determined at SESSION_START from env vars).
      expect(data.runMode, 'runMode must be typed RunMode').toBe(RunMode.WORKER);

      // All three are non-undefined (schema-declared optional fields that ARE present).
      expect(data.lifecycleState).not.toBeUndefined();
      expect(data.supervisorHealthStage).not.toBeUndefined();
      expect(data.runMode).not.toBeUndefined();
    } finally {
      await harness?.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
      await new Promise(resolve => setTimeout(resolve, 25));
      process.chdir(previousCwd);
      restoreEnv(savedEnv);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (f) LOAD-BEARING: restart/reload idempotency — fresh lifecycle on re-invocation
// ---------------------------------------------------------------------------

describe('LOAD-BEARING (f): restart/reload idempotency — fresh session on each orrElseExtension call', () => {
  /**
   * Each call to orrElseExtension() creates a new ExtensionSession (createExtensionSession)
   * which calls createLifecycleMachineState().  The previous session's lifecycle state
   * cannot bleed into the new one.
   *
   * LOAD-BEARING: if orrElseExtension() shared a module-level lifecycle machine
   * (instead of per-session), a previous SESSION_START would leave the machine in
   * SESSION_ACTIVE, causing the second SESSION_START to produce a LIFECYCLE_VIOLATION
   * and register no tools.  The test would fail because toolCountAfterRestart would be 0
   * or less than toolCountAfterFirst (second invocation returns early on violation).
   */
  it('LOAD-BEARING: second orrElseExtension invocation starts from clean lifecycle — tools register correctly', async () => {
    // First complete session: register, start, shutdown.
    const harness1 = fakePi();
    await orrElseExtension(harness1.pi);
    await harness1.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX);
    const toolCountAfterFirst = harness1.tools.length;
    expect(toolCountAfterFirst).toBeGreaterThan(0);
    await harness1.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
    await new Promise(resolve => setTimeout(resolve, 25));

    // Second invocation: fresh session; lifecycle must start from EXTENSION_LOADED.
    // SESSION_START must succeed (not violate) and tools must register correctly.
    const harness2 = fakePi();
    await orrElseExtension(harness2.pi);
    await harness2.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX);
    const toolCountAfterRestart = harness2.tools.length;

    // LOAD-BEARING: if session state bled across calls, SESSION_START would violate
    // and no tools would register (toolCountAfterRestart would be 0).
    expect(toolCountAfterRestart).toBe(toolCountAfterFirst);

    await harness2.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
    await new Promise(resolve => setTimeout(resolve, 25));
  });

  it('valid lifecycle works after restart — BEFORE_AGENT_START in new session succeeds', async () => {
    const previousCwd = process.cwd();
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-1elr10-restart-')));
    const worktreePath = path.join(tempRoot, 'worktree');
    fs.mkdirSync(worktreePath);
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), MINIMAL_YAML);
    const savedEnv = saveEnv(
      EnvVars.WORKER_MODE, EnvVars.BEAD_ID, EnvVars.STATE_ID,
      EnvVars.PROJECT_ROOT, EnvVars.WORKTREE_PATH
    );

    try {
      process.chdir(tempRoot);
      process.env[EnvVars.WORKER_MODE] = ProcessFlag.TRUE;
      process.env[EnvVars.BEAD_ID] = 'bd-lifecycle-restart-seq';
      process.env[EnvVars.STATE_ID] = 'Planning';
      process.env[EnvVars.PROJECT_ROOT] = tempRoot;
      process.env[EnvVars.WORKTREE_PATH] = worktreePath;

      // First session: start → shutdown.
      const harness1 = fakePi();
      await orrElseExtension(harness1.pi);
      await harness1.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: tempRoot });
      await harness1.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
      await new Promise(resolve => setTimeout(resolve, 25));

      // Second session (restart): fresh machine; full lifecycle must work.
      const harness2 = fakePi();
      await orrElseExtension(harness2.pi);
      await harness2.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: tempRoot });

      // BEFORE_AGENT_START must succeed (machine is in SESSION_ACTIVE, not a leftover state).
      // LOAD-BEARING: if machine state bled, BEFORE_AGENT_START would see SESSION_SHUTDOWN
      // (from harness1) and violate, returning undefined when it should return { systemPrompt }.
      const result = await harness2.callbacks[PiEventName.BEFORE_AGENT_START]?.({ systemPrompt: '' }, { hasUI: false, cwd: worktreePath });

      // { systemPrompt: string } means the handler ran to completion (no lifecycle violation).
      // undefined means it returned early due to a lifecycle violation or no-op.
      // In worker mode with a valid lifecycle, BEFORE_AGENT_START should return systemPrompt.
      expect(result).toBeDefined();
      expect(result).toHaveProperty('systemPrompt');

      await harness2.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
      await new Promise(resolve => setTimeout(resolve, 25));
    } finally {
      process.chdir(previousCwd);
      restoreEnv(savedEnv);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (g) pi-experiment-ejv1: flush pendingRunInitPayload when BEFORE_AGENT_START never fires
// ---------------------------------------------------------------------------

describe('LOAD-BEARING (g ejv1): STATE_RUN_INITIALIZED flushed at SESSION_SHUTDOWN when BEFORE_AGENT_START never fires', () => {
  /**
   * pi-experiment-ejv1 fix #1: initializeWorkerRun stages pendingRunInitPayload but
   * does NOT record STATE_RUN_INITIALIZED — that flush happens at BEFORE_AGENT_START.
   * If BEFORE_AGENT_START never fires (e.g. runParentSequenceActionsBeforeActive threw
   * or teammate.start() failed before the first agent turn), the payload is left pending.
   * SESSION_SHUTDOWN must flush it so the attempt is visible for audit/replay.
   *
   * LOAD-BEARING proof: removing the `if (session.pendingRunInitPayload)` flush block
   * from sessionShutdownHandler causes the event to be silently dropped when
   * BEFORE_AGENT_START has not fired.  The assertion below FAILS because no
   * STATE_RUN_INITIALIZED event is written to the event store.
   *
   * Double-record prevention: the normal path (BEFORE_AGENT_START fires) clears
   * pendingRunInitPayload before SESSION_SHUTDOWN, so shutdown's flush is a no-op.
   * This is verified by the success-path sub-test: only one STATE_RUN_INITIALIZED
   * event is present in the store.
   */

  it('LOAD-BEARING: SESSION_SHUTDOWN flushes STATE_RUN_INITIALIZED when BEFORE_AGENT_START never fired', async () => {
    const previousCwd = process.cwd();
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-ejv1-no-baf-')));
    const worktreePath = path.join(tempRoot, 'worktree');
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'events'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), MINIMAL_YAML);
    const savedEnv = saveEnv(
      EnvVars.WORKER_MODE, EnvVars.BEAD_ID, EnvVars.STATE_ID,
      EnvVars.PROJECT_ROOT, EnvVars.WORKTREE_PATH, EnvVars.API_BASE
    );
    let harness: ReturnType<typeof fakePi> | undefined;

    try {
      process.chdir(tempRoot);
      process.env[EnvVars.WORKER_MODE] = ProcessFlag.TRUE;
      process.env[EnvVars.BEAD_ID] = 'bd-ejv1-no-baf';
      process.env[EnvVars.STATE_ID] = 'Planning';
      process.env[EnvVars.PROJECT_ROOT] = tempRoot;
      process.env[EnvVars.WORKTREE_PATH] = worktreePath;
      process.env[EnvVars.API_BASE] = 'http://127.0.0.1:1';
      harness = fakePi();

      await orrElseExtension(harness.pi);
      // SESSION_START fires initializeWorkerRun (sets pendingRunInitPayload).
      // BEFORE_AGENT_START is NOT fired — simulates teammate start failure or
      // runParentSequenceActionsBeforeActive throwing before the first agent turn.
      await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: tempRoot });

      // Wait briefly for SESSION_START's async work to settle.
      await new Promise(resolve => setTimeout(resolve, 100));

      // Confirm no STATE_RUN_INITIALIZED yet (BEFORE_AGENT_START hasn't fired).
      const eventsBeforeShutdown = readEventStoreLines(tempRoot);
      const initBeforeShutdown = eventsBeforeShutdown.filter(e => e.type === DomainEventName.STATE_RUN_INITIALIZED);
      expect(initBeforeShutdown).toHaveLength(0);

      // SESSION_SHUTDOWN without any BEFORE_AGENT_START — must flush the pending payload.
      await harness.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
      await new Promise(resolve => setTimeout(resolve, 100));

      // LOAD-BEARING: STATE_RUN_INITIALIZED must be present exactly once.
      const eventsAfterShutdown = readEventStoreLines(tempRoot);
      const initEvents = eventsAfterShutdown.filter(e => e.type === DomainEventName.STATE_RUN_INITIALIZED);
      expect(initEvents).toHaveLength(1);

      // The flushed event must carry finalPromptHashPending: true (BEFORE_AGENT_START
      // never computed the finalPromptHash).
      const initData = (initEvents[0] as any).data ?? {};
      expect(initData.finalPromptHashPending).toBe(true);
      expect(initData.beadId).toBe('bd-ejv1-no-baf');
      expect(initData.stateId).toBe('Planning');
    } finally {
      process.chdir(previousCwd);
      restoreEnv(savedEnv);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  /**
   * pi-experiment-ejv1 fix #2 (failure-path flush): when runParentSequenceActionsBeforeActive
   * THROWS during SESSION_START and SESSION_SHUTDOWN never fires, STATE_RUN_INITIALIZED
   * MUST still be recorded exactly once (with finalPromptHashPending: true).
   *
   * LOAD-BEARING proof (mutation check): removing the `try { ... } catch (parentSeqErr) {
   * await flushPendingRunInit(); throw parentSeqErr; }` wrapper in extension.ts causes this
   * test to FAIL because no STATE_RUN_INITIALIZED is written to the event store (the payload
   * is left pending and SESSION_SHUTDOWN never fires to flush it).
   */
  it('LOAD-BEARING (ejv1 failure-path): runParentSequenceActionsBeforeActive throws → STATE_RUN_INITIALIZED flushed, error propagates, no SESSION_SHUTDOWN needed', async () => {
    const previousCwd = process.cwd();
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-ejv1-seq-fail-')));
    const worktreePath = path.join(tempRoot, 'worktree');
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'events'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });

    // Config with two sequential actions:
    //   pre-action (type: prompt, context: parent) — not a TOOL action
    //   main-action (type: prompt) — the active action we target via ACTION_ID
    // runParentSequenceActionsBeforeActive sees pre-action is uncompleted + non-TOOL → throws.
    const PARENT_SEQ_YAML = `
settings:
  startState: Planning
  worktreePolicy:
    default: always
statechart:
  terminalStates: [completed]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Planning:
    identity: { role: "Planner", expertise: "Planning", constraints: [] }
    baseInstructions: "Plan"
    actions:
      - id: pre-action
        type: prompt
        prompt: "Pre-step"
      - id: main-action
        type: prompt
        prompt: "Plan"
    transitions: { SUCCESS: "completed", FAILURE: "Planning" }
`;
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), PARENT_SEQ_YAML);

    const savedEnv = saveEnv(
      EnvVars.WORKER_MODE, EnvVars.BEAD_ID, EnvVars.STATE_ID, EnvVars.ACTION_ID,
      EnvVars.PROJECT_ROOT, EnvVars.WORKTREE_PATH, EnvVars.API_BASE
    );
    let harness: ReturnType<typeof fakePi> | undefined;

    try {
      process.chdir(tempRoot);
      process.env[EnvVars.WORKER_MODE] = ProcessFlag.TRUE;
      process.env[EnvVars.BEAD_ID] = 'bd-ejv1-seq-fail';
      process.env[EnvVars.STATE_ID] = 'Planning';
      // Target main-action so runParentSequenceActionsBeforeActive must process pre-action first.
      process.env[EnvVars.ACTION_ID] = 'main-action';
      process.env[EnvVars.PROJECT_ROOT] = tempRoot;
      process.env[EnvVars.WORKTREE_PATH] = worktreePath;
      process.env[EnvVars.API_BASE] = 'http://127.0.0.1:1';
      harness = fakePi();

      await orrElseExtension(harness.pi);

      // SESSION_START must REJECT because runParentSequenceActionsBeforeActive throws
      // (pre-action is a non-TOOL parent-context action that is not yet completed).
      // LOAD-BEARING: the failure-path flush must fire BEFORE the rejection propagates.
      let caughtError: unknown;
      try {
        await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: tempRoot });
      } catch (err) {
        caughtError = err;
      }

      // The error must propagate (existing error-handling behaviour is unchanged).
      expect(caughtError, 'SESSION_START must reject when runParentSequenceActionsBeforeActive throws').toBeDefined();

      // NO SESSION_SHUTDOWN — the host did not fire it after the rejection.
      // Wait briefly for the async flush to settle.
      await new Promise(resolve => setTimeout(resolve, 100));

      // LOAD-BEARING: STATE_RUN_INITIALIZED must be present exactly once — flushed
      // by the failure-path catch, NOT by SESSION_SHUTDOWN.
      const events = readEventStoreLines(tempRoot);
      const initEvents = events.filter(e => e.type === DomainEventName.STATE_RUN_INITIALIZED);
      expect(initEvents, 'STATE_RUN_INITIALIZED must be recorded exactly once on failure path').toHaveLength(1);

      const initData = (initEvents[0] as any).data ?? {};
      expect(initData.finalPromptHashPending, 'flushed event must carry finalPromptHashPending:true').toBe(true);
      expect(initData.beadId).toBe('bd-ejv1-seq-fail');
      expect(initData.stateId).toBe('Planning');
    } finally {
      process.chdir(previousCwd);
      restoreEnv(savedEnv);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('no-double-record: failure-path flush fires THEN SESSION_SHUTDOWN fires → still exactly one STATE_RUN_INITIALIZED', async () => {
    const previousCwd = process.cwd();
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-ejv1-no-dbl-')));
    const worktreePath = path.join(tempRoot, 'worktree');
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'events'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });

    const PARENT_SEQ_YAML = `
settings:
  startState: Planning
  worktreePolicy:
    default: always
statechart:
  terminalStates: [completed]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Planning:
    identity: { role: "Planner", expertise: "Planning", constraints: [] }
    baseInstructions: "Plan"
    actions:
      - id: pre-action
        type: prompt
        prompt: "Pre-step"
      - id: main-action
        type: prompt
        prompt: "Plan"
    transitions: { SUCCESS: "completed", FAILURE: "Planning" }
`;
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), PARENT_SEQ_YAML);

    const savedEnv = saveEnv(
      EnvVars.WORKER_MODE, EnvVars.BEAD_ID, EnvVars.STATE_ID, EnvVars.ACTION_ID,
      EnvVars.PROJECT_ROOT, EnvVars.WORKTREE_PATH, EnvVars.API_BASE
    );
    let harness: ReturnType<typeof fakePi> | undefined;

    try {
      process.chdir(tempRoot);
      process.env[EnvVars.WORKER_MODE] = ProcessFlag.TRUE;
      process.env[EnvVars.BEAD_ID] = 'bd-ejv1-no-dbl';
      process.env[EnvVars.STATE_ID] = 'Planning';
      process.env[EnvVars.ACTION_ID] = 'main-action';
      process.env[EnvVars.PROJECT_ROOT] = tempRoot;
      process.env[EnvVars.WORKTREE_PATH] = worktreePath;
      process.env[EnvVars.API_BASE] = 'http://127.0.0.1:1';
      harness = fakePi();

      await orrElseExtension(harness.pi);

      // SESSION_START rejects — failure-path flush fires and clears pendingRunInitPayload.
      try {
        await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: tempRoot });
      } catch { /* expected */ }

      await new Promise(resolve => setTimeout(resolve, 50));

      // SESSION_SHUTDOWN fires after the failure — must NOT re-record (payload already cleared).
      await harness.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
      await new Promise(resolve => setTimeout(resolve, 100));

      // Exactly ONE event, not two.
      const events = readEventStoreLines(tempRoot);
      const initEvents = events.filter(e => e.type === DomainEventName.STATE_RUN_INITIALIZED);
      expect(initEvents, 'must be exactly one STATE_RUN_INITIALIZED (no double-record)').toHaveLength(1);
    } finally {
      process.chdir(previousCwd);
      restoreEnv(savedEnv);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('success path: STATE_RUN_INITIALIZED recorded exactly once via BEFORE_AGENT_START (no double-record at shutdown)', async () => {
    const previousCwd = process.cwd();
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-ejv1-baf-ok-')));
    const worktreePath = path.join(tempRoot, 'worktree');
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'events'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), MINIMAL_YAML);
    const savedEnv = saveEnv(
      EnvVars.WORKER_MODE, EnvVars.BEAD_ID, EnvVars.STATE_ID,
      EnvVars.PROJECT_ROOT, EnvVars.WORKTREE_PATH, EnvVars.API_BASE
    );
    let harness: ReturnType<typeof fakePi> | undefined;

    try {
      process.chdir(tempRoot);
      process.env[EnvVars.WORKER_MODE] = ProcessFlag.TRUE;
      process.env[EnvVars.BEAD_ID] = 'bd-ejv1-baf-ok';
      process.env[EnvVars.STATE_ID] = 'Planning';
      process.env[EnvVars.PROJECT_ROOT] = tempRoot;
      process.env[EnvVars.WORKTREE_PATH] = worktreePath;
      process.env[EnvVars.API_BASE] = 'http://127.0.0.1:1';
      harness = fakePi();

      await orrElseExtension(harness.pi);
      await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: tempRoot });
      // Normal path: BEFORE_AGENT_START fires and flushes the pending payload.
      await harness.callbacks[PiEventName.BEFORE_AGENT_START]?.({ systemPrompt: '' }, { hasUI: false, cwd: worktreePath });

      await new Promise(resolve => setTimeout(resolve, 100));

      // SESSION_SHUTDOWN fires — must NOT double-record STATE_RUN_INITIALIZED.
      await harness.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
      await new Promise(resolve => setTimeout(resolve, 100));

      const events = readEventStoreLines(tempRoot);
      const initEvents = events.filter(e => e.type === DomainEventName.STATE_RUN_INITIALIZED);

      // Exactly one — no double-record from shutdown flush.
      expect(initEvents).toHaveLength(1);

      // Normal path event must NOT have finalPromptHashPending (it has the real hash).
      const initData = (initEvents[0] as any).data ?? {};
      expect(initData.finalPromptHashPending).toBeUndefined();
    } finally {
      process.chdir(previousCwd);
      restoreEnv(savedEnv);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (h) pi-experiment-1elr.7: manifest idempotency — repeated SESSION_START/reload/restart
//     do NOT grow the host-registered surface (no duplicate tools/commands)
// ---------------------------------------------------------------------------

describe('LOAD-BEARING (h pi-experiment-1elr.7): manifest idempotency — repeated lifecycle events do not grow tool surface', () => {
  /**
   * The manifest idempotency assertion (assertManifestIdempotency) is wired into the
   * SESSION_START handler alongside assertRegistrationManifestValid.  It tracks the
   * host surface snapshot per lifecycle phase and throws if new tools appear.
   *
   * Because the fakePi in these tests does NOT implement getAllTools(), the
   * manifest lint is a no-op (best-effort).  This test verifies the property
   * at a higher level: the tool COUNT does not grow across repeated SESSION_START
   * invocations (the amq0.8 + 1elr.7 guard ensures this in production).
   *
   * LOAD-BEARING proof:
   *   Removing the `if (!ssResult.ok) return` guard in the SESSION_START handler
   *   causes tools to be re-registered on the second SESSION_START, increasing
   *   harness.tools.length.  This test fails because toolCountAfterSecond > toolCountAfterFirst.
   *
   *   Reverting restores the guard; the second SESSION_START returns early without
   *   re-registering, and toolCountAfterSecond === toolCountAfterFirst.
   */
  it('LOAD-BEARING (h): repeated SESSION_START does not grow tool surface (manifest idempotency enforced)', async () => {
    const harness1 = fakePi();
    await orrElseExtension(harness1.pi);
    await harness1.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX);
    const toolCountFirst = harness1.tools.length;
    expect(toolCountFirst).toBeGreaterThan(0);

    // Second SESSION_START on the same harness — must not re-register tools.
    await harness1.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX);
    const toolCountSecond = harness1.tools.length;

    // LOAD-BEARING: if lifecycle gate is removed, second SESSION_START re-registers all tools.
    expect(toolCountSecond).toBe(toolCountFirst);

    await harness1.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
    await new Promise(resolve => setTimeout(resolve, 25));
  });

  it('LOAD-BEARING (h): reload after shutdown starts fresh — tool count matches first session', async () => {
    // Session 1: register, start, shutdown.
    const harness1 = fakePi();
    await orrElseExtension(harness1.pi);
    await harness1.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX);
    const toolCountFirst = harness1.tools.length;
    expect(toolCountFirst).toBeGreaterThan(0);
    await harness1.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
    await new Promise(resolve => setTimeout(resolve, 25));

    // Session 2 (simulates reload after shutdown): new orrElseExtension invocation.
    const harness2 = fakePi();
    await orrElseExtension(harness2.pi);
    await harness2.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX);
    const toolCountReload = harness2.tools.length;

    // LOAD-BEARING: tools should register exactly once in each fresh session.
    // If session state bled across, SESSION_START might violate and tools would be 0.
    expect(toolCountReload).toBe(toolCountFirst);

    await harness2.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
    await new Promise(resolve => setTimeout(resolve, 25));
  });

  it('LOAD-BEARING (h): restart after shutdown starts fresh — tool count matches first session', async () => {
    // Session 1.
    const harness1 = fakePi();
    await orrElseExtension(harness1.pi);
    await harness1.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX);
    const toolCountFirst = harness1.tools.length;
    await harness1.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
    await new Promise(resolve => setTimeout(resolve, 25));

    // Session 2 (simulates restart after shutdown).
    const harness2 = fakePi();
    await orrElseExtension(harness2.pi);
    await harness2.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX);
    const toolCountRestart = harness2.tools.length;

    // Surface must not have grown: restart should produce same tool count as fresh session.
    expect(toolCountRestart).toBe(toolCountFirst);

    await harness2.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
    await new Promise(resolve => setTimeout(resolve, 25));
  });
});

// ---------------------------------------------------------------------------
// (i) pi-experiment-1elr.7: assertManifestIdempotency is the enforcement — not only
//     the lifecycle re-registration guard.
//
// This test exercises assertManifestIdempotency directly with a real catalog
// built from the production catalog factory, using real PiLifecycleState values.
// The scenario mirrors what the extension.ts SESSION_START handler would do if a
// second SESSION_START somehow reached the manifest check with a grown surface.
//
// LOAD-BEARING proof: removing the `throw new Error(...)` inside assertManifestIdempotency
// (ToolSurfaceCatalog.ts) makes this test PASS when it should FAIL — the test fails
// because the thrown error is no longer produced, so the expect(...).toThrow() fails.
// ---------------------------------------------------------------------------

describe('LOAD-BEARING (i): assertManifestIdempotency — grown surface throws (not only lifecycle guard)', () => {
  /**
   * Helper: build the minimal empty HarnessConfig used for tests.
   */
  function minimalConfig(): HarnessConfig {
    return {
      version: 1,
      settings: { startState: 'Planning', worktreePolicy: { default: 'always' } },
      states: {},
      tools: [],
    } as unknown as HarnessConfig;
  }

  /**
   * Helper: build a HostSurface with the given tool names.
   */
  function makeHostSurfaceForIdempotency(names: string[]): import('../src/core/ToolSurfaceCatalog.js').HostSurface {
    return {
      getAllToolsNames: new Set(names),
      getActiveToolsNames: new Set<string>(),
      hasMetadata: false,
      toolMetadata: new Map(),
    };
  }

  it('LOAD-BEARING (i): assertManifestIdempotency throws when the host surface grows within the same lifecycle phase', () => {
    // Build a real production catalog — the same catalog the extension.ts SESSION_START
    // handler builds from an empty config.
    const catalog = buildToolSurfaceCatalog(minimalConfig(), [], []);

    // Snapshot from the "first SESSION_START": all catalog builtin+plugin tools present.
    // This mirrors the real handler: after the first SESSION_START, the snapshot records
    // the names seen at that phase (SESSION_ACTIVE).
    const firstSurfaceNames = catalog.entries
      .filter(e => (e.kind === 'BUILTIN_TOOL' || e.kind === 'PLUGIN_TOOL') && e.callable)
      .map(e => e.name);
    const firstSurface = makeHostSurfaceForIdempotency(firstSurfaceNames);

    // First call: no previous snapshot — returns a snapshot (never throws on first call).
    const snapshot = assertManifestIdempotency(
      catalog,
      firstSurface,
      PiLifecycleState.SESSION_ACTIVE,
      null, // no prior snapshot
    );

    // Second call: surface GREW (an extra tool appeared — simulates duplicate tool
    // registration, another extension registering the same name, or a reload-without-
    // guard that doubled the registration).
    const grownSurface = makeHostSurfaceForIdempotency([
      ...firstSurfaceNames,
      '__ghost_duplicate_tool__', // new name that should NOT be there
    ]);

    // LOAD-BEARING: this must throw.
    // Removing the `throw new Error(...)` inside assertManifestIdempotency causes
    // this expect() to fail (the function returns without throwing).
    expect(() =>
      assertManifestIdempotency(
        catalog,
        grownSurface,
        PiLifecycleState.SESSION_ACTIVE, // same phase key as before → growth detected
        snapshot,
      )
    ).toThrow(/Manifest idempotency violation/);

    // The error must name the new tool that appeared.
    expect(() =>
      assertManifestIdempotency(catalog, grownSurface, PiLifecycleState.SESSION_ACTIVE, snapshot)
    ).toThrow(/__ghost_duplicate_tool__/);
  });

  it('LOAD-BEARING (i): assertManifestIdempotency does NOT throw when the first SESSION_START calls it (null prior snapshot)', async () => {
    // When fakePi has getAllTools(), the real extension.ts SESSION_START handler calls
    // assertManifestIdempotency with null prior snapshot (first call on new session).
    // The surface is exactly the registered tools — no growth — so it must NOT throw.
    const harness = fakePi();
    await orrElseExtension(harness.pi);
    // SESSION_START wires getAllTools() into assertManifestIdempotency via production code.
    // If it threw, the whole SESSION_START would reject.
    await expect(
      harness.callbacks[PiEventName.SESSION_START]?.({}, HEADLESS_CTX)
    ).resolves.not.toThrow();

    // Tools were registered (getAllTools() is wired and the check passed).
    expect(harness.tools.length).toBeGreaterThan(0);

    await harness.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
    await new Promise(resolve => setTimeout(resolve, 25));
  });
});

// ---------------------------------------------------------------------------
// (j) pi-experiment-1elr.7: admittedHarnessFingerprint folds manifest fingerprint
//     in worker mode. The real SESSION_START handler runs computeManifestFingerprint
//     and appends |manifest:<hex> to the base fingerprint.
//
// LOAD-BEARING proof: disabling the folding block (extension.ts:3447-3449) causes
// admittedHarnessFingerprint in STATE_RUN_INITIALIZED to be the raw sha256 form
// WITHOUT the |manifest: suffix. The assertion `|manifest:` check FAILS.
// ---------------------------------------------------------------------------

describe('LOAD-BEARING (j): admittedHarnessFingerprint folds manifest fingerprint in worker mode', () => {
  /**
   * SELF-VERIFY proof:
   *   Disabling the block at extension.ts:3447-3449:
   *     if (session.admittedHarnessFingerprint !== undefined) {
   *       const manifestFp = catalog.computeManifestFingerprint();
   *       session.admittedHarnessFingerprint = \`\${session.admittedHarnessFingerprint}|manifest:\${manifestFp}\`;
   *     }
   *   causes admittedHarnessFingerprint to remain 'sha256:<hex>' (no '|manifest:' part).
   *   The assertion below FAILS because '|manifest:' is absent.
   *
   *   Reverting the block restores the folding, the field becomes
   *   'sha256:<hex>|manifest:<16-hex>', and the assertion PASSES.
   */
  it('LOAD-BEARING (j): worker-mode STATE_RUN_INITIALIZED admittedHarnessFingerprint contains |manifest:<hex>', async () => {
    const previousCwd = process.cwd();
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-1elr7-fp-')));
    const worktreePath = path.join(tempRoot, 'worktree');
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'events'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), MINIMAL_YAML);
    const savedEnv = saveEnv(
      EnvVars.WORKER_MODE, EnvVars.BEAD_ID, EnvVars.STATE_ID,
      EnvVars.PROJECT_ROOT, EnvVars.WORKTREE_PATH, EnvVars.API_BASE
    );
    let harness: ReturnType<typeof fakePi> | undefined;

    try {
      process.chdir(tempRoot);
      process.env[EnvVars.WORKER_MODE] = ProcessFlag.TRUE;
      process.env[EnvVars.BEAD_ID] = 'bd-1elr7-fp-fold';
      process.env[EnvVars.STATE_ID] = 'Planning';
      process.env[EnvVars.PROJECT_ROOT] = tempRoot;
      process.env[EnvVars.WORKTREE_PATH] = worktreePath;
      // Prevent actual API calls in the test environment.
      process.env[EnvVars.API_BASE] = 'http://127.0.0.1:1';
      harness = fakePi();

      await orrElseExtension(harness.pi);
      // SESSION_START fires initializeWorkerRun and sets admittedHarnessFingerprint.
      // BEFORE_AGENT_START is NOT fired — SESSION_SHUTDOWN flushes STATE_RUN_INITIALIZED
      // with the admittedHarnessFingerprint that was set during SESSION_START.
      await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: tempRoot });

      await new Promise(resolve => setTimeout(resolve, 100));

      // SESSION_SHUTDOWN flushes the pending STATE_RUN_INITIALIZED record which
      // includes admittedHarnessFingerprint from the session (set at SESSION_START).
      await harness.callbacks[PiEventName.SESSION_SHUTDOWN]?.();
      await new Promise(resolve => setTimeout(resolve, 100));

      // Read the STATE_RUN_INITIALIZED event written at SESSION_SHUTDOWN.
      const events = readEventStoreLines(tempRoot);
      const initEvents = events.filter(e => e.type === DomainEventName.STATE_RUN_INITIALIZED);

      // Must have exactly one STATE_RUN_INITIALIZED (flushed at shutdown).
      expect(initEvents, 'STATE_RUN_INITIALIZED must be written at SESSION_SHUTDOWN').toHaveLength(1);

      const initData = (initEvents[0] as any).data ?? {};
      const fingerprint: unknown = initData.admittedHarnessFingerprint;

      // LOAD-BEARING: admittedHarnessFingerprint must be a string containing '|manifest:<hex>'.
      // If the folding block (extension.ts:3447-3449) is disabled, the fingerprint is
      // 'sha256:<hex>' without the manifest suffix — this assertion FAILS.
      expect(typeof fingerprint, 'admittedHarnessFingerprint must be a string').toBe('string');
      expect(
        fingerprint as string,
        'admittedHarnessFingerprint must contain |manifest:<hex> from the folding block'
      ).toMatch(/\|manifest:[0-9a-f]{16}(\|trust:[0-9a-f]{16})?$/);

      // Must also start with sha256: (the base fingerprint from computeHarnessFingerprint).
      expect(fingerprint as string).toMatch(/^sha256:/);
    } finally {
      process.chdir(previousCwd);
      restoreEnv(savedEnv);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
