/**
 * v2_gate_live_wiring.test.ts
 *
 * pi-experiment-9nzs: Wire evaluateV2Gate (V2GateAggregator allOf/anyOf) into the live
 * v2 coordinator path applyV2EvidenceDrivenTransition in src/extension.ts.
 *
 * LOAD-BEARING end-to-end tests: each test boots a REAL coordinator, POSTs an
 * ACTION_EVIDENCE_SUBMITTED signal, and asserts that evaluateV2Gate (aggregator) was
 * called instead of the single emitActionRouteEvent path.
 *
 * ADVERSARIAL assertion: when a v2 gate is declared for the state, ROUTE_EVENT_EMITTED
 * must carry emitterId = gate.id ('quality-gate'), NOT 'evaluateCoordinatorGate' (which
 * is what the single-gate path sets). Reverting the wiring in applyV2EvidenceDrivenTransition
 * causes these assertions to FAIL.
 *
 * Modelled on: tests/v2_route_authority_stripping.test.ts (bootRealCoordinator pattern).
 */

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { Supervisor } from '../src/core/Supervisor.js';
import { TeammateFactory } from '../src/plugins/teammates.js';
import {
  createTeammateEventIdempotencyKey,
  type TeammateEvent
} from '../src/core/TeammateEvents.js';
import { DomainEventName, TeammateEventType } from '../src/constants/domain.js';
import { EnvVars, PiEventName } from '../src/constants/infra.js';
import orrElseExtension from '../src/extension.js';
import { setSubstrateProbesForTest, resetSubstrateProbes } from '../src/core/V2SubstratePreflight.js';

// ---------------------------------------------------------------------------
// v2 YAML fixtures with allOf/anyOf gates — NO requiredTools on action
// (avoids CALLABILITY startup lint; gate exists for state, no per-tool required)
// ---------------------------------------------------------------------------

/**
 * v2 config with an allOf gate on the Working state.
 *
 * The action has NO requiredTools, so evaluateCoordinatorGate returns ran:false,pass:true.
 * buildV2CheckResults produces all-pass check results (no per-tool failures).
 * The allOf gate emits GATE_PASSED.
 *
 * ADVERSARIAL: on the single-gate path (before this bead), ROUTE_EVENT_EMITTED would
 * have emitterId='evaluateCoordinatorGate'. With the aggregator wired in, emitterId is
 * the gate id 'quality-gate'. The test asserts emitterId='quality-gate', which FAILS
 * if the wiring is reverted.
 *
 * GATE_PASSED self-loops back to Working (no merge/worktree needed).
 */
const V2_ALLOF_GATE_YAML = `
version: 2
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "handover"
  harnessRestartEvent: HARNESS_RESTART
  contextRestartEvent: CONTEXT_RESTART
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
statechart:
  initial: Working
  terminal: [completed]
events:
  advance: [GATE_PASSED, PLAN_ACCEPTED]
  failure: [GATE_FAILED, QUALITY_FAILED, TESTS_FAILED]
  blocked: [GATE_BLOCKED, QUALITY_BLOCKED, TESTS_BLOCKED]
  neutral: []
states:
  Working:
    identity: { role: "Worker", expertise: "Coding", constraints: [] }
    baseInstructions: "Do the work."
    actions:
      work_action:
        type: prompt
        prompt: "Do the task."
        emits:
          pass: GATE_PASSED
          fail: GATE_FAILED
    transitions:
      GATE_PASSED: Working
      GATE_FAILED: Working
      PLAN_ACCEPTED: completed
      QUALITY_FAILED: Working
      TESTS_FAILED: Working
      QUALITY_BLOCKED: Working
      TESTS_BLOCKED: Working
      GATE_BLOCKED: Working
validationGates:
  quality-gate:
    operator: allOf
    states: [Working]
    checks:
      - checkId: check_a
        passEvent: GATE_PASSED
        failEvent: QUALITY_FAILED
        blockedEvent: QUALITY_BLOCKED
      - checkId: check_b
        passEvent: GATE_PASSED
        failEvent: TESTS_FAILED
        blockedEvent: TESTS_BLOCKED
    passEvent: GATE_PASSED
    failPrecedence: [QUALITY_FAILED, TESTS_FAILED]
    blockPrecedence: [QUALITY_BLOCKED, TESTS_BLOCKED]
`;

/**
 * v2 config with an anyOf gate on the Working state.
 *
 * Same adversarial pattern: emitterId must be 'quality-gate' (not 'evaluateCoordinatorGate').
 */
const V2_ANYOF_GATE_YAML = `
version: 2
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "handover"
  harnessRestartEvent: HARNESS_RESTART
  contextRestartEvent: CONTEXT_RESTART
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
statechart:
  initial: Working
  terminal: [completed]
events:
  advance: [GATE_PASSED, PLAN_ACCEPTED]
  failure: [GATE_FAILED, QUALITY_FAILED, TESTS_FAILED]
  blocked: [GATE_BLOCKED, QUALITY_BLOCKED, TESTS_BLOCKED]
  neutral: []
states:
  Working:
    identity: { role: "Worker", expertise: "Coding", constraints: [] }
    baseInstructions: "Do the work."
    actions:
      work_action:
        type: prompt
        prompt: "Do the task."
        emits:
          pass: GATE_PASSED
          fail: GATE_FAILED
    transitions:
      GATE_PASSED: Working
      GATE_FAILED: Working
      PLAN_ACCEPTED: completed
      QUALITY_FAILED: Working
      TESTS_FAILED: Working
      QUALITY_BLOCKED: Working
      TESTS_BLOCKED: Working
      GATE_BLOCKED: Working
validationGates:
  quality-gate:
    operator: anyOf
    states: [Working]
    checks:
      - checkId: check_a
        passEvent: GATE_PASSED
        failEvent: QUALITY_FAILED
        blockedEvent: QUALITY_BLOCKED
      - checkId: check_b
        passEvent: GATE_PASSED
        failEvent: TESTS_FAILED
        blockedEvent: TESTS_BLOCKED
    passEvent: GATE_PASSED
    failPrecedence: [QUALITY_FAILED, TESTS_FAILED]
    blockPrecedence: [QUALITY_BLOCKED, TESTS_BLOCKED]
`;

// ---------------------------------------------------------------------------
// Helpers (mirrored from v2_route_authority_stripping.test.ts)
// ---------------------------------------------------------------------------

function readEventStoreLines(projectRoot: string): Array<Record<string, unknown>> {
  const eventsDir = path.join(projectRoot, '.pi', 'events');
  if (!fs.existsSync(eventsDir)) return [];
  const files = fs.readdirSync(eventsDir).filter(f => f.endsWith('.jsonl'));
  const lines: Array<Record<string, unknown>> = [];
  for (const file of files) {
    const raw = fs.readFileSync(path.join(eventsDir, file), 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { lines.push(JSON.parse(line)); } catch { /* skip malformed */ }
    }
  }
  return lines;
}

function saveEnvKeys(...keys: string[]): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) saved[k] = process.env[k];
  return saved;
}

function restoreEnvKeys(saved: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function bootRealCoordinator(yaml: string): Promise<{
  projectRoot: string;
  apiPort: number;
  sessionShutdown: () => unknown;
}> {
  setSubstrateProbesForTest({
    tmux: async () => ({ ok: true }),
    git: async () => ({ ok: true })
  });

  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-9nzs-integ-')));
  fs.mkdirSync(path.join(projectRoot, '.pi', 'events'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, '.pi', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, '.pi', 'npm'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.pi', 'settings.json'), JSON.stringify({ packages: [] }));
  fs.writeFileSync(path.join(projectRoot, '.pi', 'npm', 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  fs.writeFileSync(path.join(projectRoot, '.pi', 'execution-policy.json'), JSON.stringify({
    surfaces: { pi_process: 'host', builtin_tool: 'host', extension_tool: 'host', user_bash: 'host', mcp_server: 'host', command_project_tool: 'host', subagent: 'host' },
    riskClasses: { writes: 'allow', external_dir_read: 'deny', external_dir_write: 'deny', network: 'deny', credential_access: 'deny', browser_oauth: 'deny', mutating_shell: 'deny', backend_side_effect: 'allow' },
  }));
  fs.writeFileSync(path.join(projectRoot, 'harness.yaml'), yaml);

  process.env[EnvVars.PROJECT_ROOT] = projectRoot;
  process.env[EnvVars.API_PORT] = '0';
  process.env[EnvVars.API_BASE] = 'http://127.0.0.1:1';

  const allCallbacks: Record<string, (...args: any[]) => any> = {};
  const commands: Record<string, { handler: (args: string, ctx: any) => Promise<void> }> = {};
  const fakePiCoordinator = {
    on: (name: string, cb: (...args: any[]) => any) => { allCallbacks[name] = cb; },
    registerTool: () => {},
    registerCommand: (name: string, opts: any) => { commands[name] = opts; },
    getActiveTools: () => [] as string[],
    setActiveTools: () => {},
    setThinkingLevel: () => {},
    setModel: async () => true,
    sendUserMessage: () => {},
  } as any;

  await orrElseExtension(fakePiCoordinator);
  await allCallbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: projectRoot });

  const commandHandler = commands['orr-else']?.handler;
  if (!commandHandler) throw new Error('/orr-else command not registered');
  await commandHandler('', { hasUI: false, ui: { notify: () => {}, setStatus: () => {} } } as any);
  resetSubstrateProbes();

  const allEvents = readEventStoreLines(projectRoot);
  const boundEvent = allEvents.find((e: any) => e.type === DomainEventName.HARNESS_API_BOUND);
  if (!boundEvent) throw new Error('HARNESS_API_BOUND not found after /orr-else');
  const apiPort = (boundEvent as any).data?.apiPort as number;
  if (!apiPort || apiPort <= 0) throw new Error(`Invalid apiPort: ${apiPort}`);

  const sessionShutdown = allCallbacks[PiEventName.SESSION_SHUTDOWN] ?? (() => {});
  return { projectRoot, apiPort, sessionShutdown };
}

function buildEvidenceSignal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = {
    type: TeammateEventType.ACTION_EVIDENCE_SUBMITTED,
    beadId: 'bead-9nzs-001',
    workerId: 'worker-9nzs-001',
    stateId: 'Working',
    actionId: 'work_action',
    summary: 'implementation complete',
    timestamp: Date.now(),
    ...overrides,
  };
  return { ...base, idempotencyKey: createTeammateEventIdempotencyKey(base as TeammateEvent) };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('pi-experiment-9nzs LOAD-BEARING: allOf gate drives real coordinator dispatch', () => {
  it('LOAD-BEARING: allOf gate with no required tools → GATE_PASSED emitted with emitterId=quality-gate (aggregator), not evaluateCoordinatorGate (single-gate)', async () => {
    // ADVERSARIAL: the single-gate path sets emitterId='evaluateCoordinatorGate'.
    // With evaluateV2Gate wired in, emitterId must be gate.id='quality-gate'.
    // Reverting the wiring causes this assertion to FAIL.
    const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined);
    const ensureWindowSpy = vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    const savedEnv = saveEnvKeys(EnvVars.PROJECT_ROOT, EnvVars.API_PORT, EnvVars.API_BASE);
    let projectRoot = '';
    let sessionShutdown: () => unknown = () => {};
    let apiPort = 0;
    try {
      ({ projectRoot, sessionShutdown, apiPort } = await bootRealCoordinator(V2_ALLOF_GATE_YAML));

      // POST ACTION_EVIDENCE_SUBMITTED — no required tools → gate passes, all checks pass.
      const signal = buildEvidenceSignal();
      const response = await fetch(`http://127.0.0.1:${apiPort}/signals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signal)
      });
      expect(response.status).toBe(200);
      const json = await response.json() as Record<string, unknown>;

      // Gate passed (no required tools → evaluateCoordinatorGate ran:false, pass:true).
      expect(json.ok).toBe(true);
      expect((json.gate as any)?.pass).toBe(true);

      const finalEvents = readEventStoreLines(projectRoot);

      // LOAD-BEARING: ROUTE_EVENT_EMITTED must be written by evaluateV2Gate.
      const routeEvents = finalEvents.filter((e: any) => e.type === DomainEventName.ROUTE_EVENT_EMITTED);
      expect(routeEvents.length).toBeGreaterThan(0);

      // ADVERSARIAL: single-gate path → emitterId='evaluateCoordinatorGate'.
      // Aggregator path → emitterId='quality-gate' (the gate id).
      expect(routeEvents[0].data['emitterId']).toBe('quality-gate');
      expect(routeEvents[0].data['emitterType']).toBe('gate');

      // Gate passed → event is GATE_PASSED (the passEvent of the allOf gate).
      expect(routeEvents[0].data['eventName']).toBe('GATE_PASSED');

      // LOAD-BEARING: STATE_TRANSITION_APPLIED with v2Driven:true referencing routeEventId.
      const transitionEvents = finalEvents.filter((e: any) => e.type === DomainEventName.STATE_TRANSITION_APPLIED);
      expect(transitionEvents.length).toBeGreaterThan(0);
      expect(transitionEvents[0].data['v2Driven']).toBe(true);
      expect(transitionEvents[0].data['routeEventId']).toBe(routeEvents[0].data['routeEventId']);
      expect(transitionEvents[0].data['transitionEvent']).toBe('GATE_PASSED');

      // Exactly ONE ROUTE_EVENT_EMITTED (aggregator AC2: single event).
      expect(routeEvents).toHaveLength(1);
    } finally {
      await sessionShutdown();
      restoreEnvKeys(savedEnv);
      supervisorStartSpy.mockRestore();
      ensureWindowSpy.mockRestore();
      if (projectRoot) fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  }, 30000);

  it('LOAD-BEARING: allOf gate → STATE_TRANSITION_APPLIED nextState follows gate-aggregated event transition', async () => {
    // The GATE_PASSED event transitions Working→Working (self-loop in fixture).
    // Proof that the transition uses the aggregated event, not action.emits.pass.
    const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined);
    const ensureWindowSpy = vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    const savedEnv = saveEnvKeys(EnvVars.PROJECT_ROOT, EnvVars.API_PORT, EnvVars.API_BASE);
    let projectRoot = '';
    let sessionShutdown: () => unknown = () => {};
    let apiPort = 0;
    try {
      ({ projectRoot, sessionShutdown, apiPort } = await bootRealCoordinator(V2_ALLOF_GATE_YAML));

      const signal = buildEvidenceSignal({ beadId: 'bead-9nzs-002' });
      const response = await fetch(`http://127.0.0.1:${apiPort}/signals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signal)
      });
      expect(response.status).toBe(200);

      const finalEvents = readEventStoreLines(projectRoot);
      const transitionEvents = finalEvents.filter((e: any) => e.type === DomainEventName.STATE_TRANSITION_APPLIED);
      expect(transitionEvents.length).toBeGreaterThan(0);

      const transition = transitionEvents[0];
      // GATE_PASSED transitions Working→Working (self-loop).
      expect(transition.data['transitionEvent']).toBe('GATE_PASSED');
      expect(transition.data['nextState']).toBe('Working');
      expect(transition.data['fromState']).toBe('Working');
      expect(transition.data['v2Driven']).toBe(true);
    } finally {
      await sessionShutdown();
      restoreEnvKeys(savedEnv);
      supervisorStartSpy.mockRestore();
      ensureWindowSpy.mockRestore();
      if (projectRoot) fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  }, 30000);
});

describe('pi-experiment-9nzs LOAD-BEARING: anyOf gate drives real coordinator dispatch', () => {
  it('LOAD-BEARING: anyOf gate → GATE_PASSED emitted with emitterId=quality-gate (aggregator)', async () => {
    // ADVERSARIAL: same as allOf test. emitterId must be 'quality-gate'.
    const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined);
    const ensureWindowSpy = vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    const savedEnv = saveEnvKeys(EnvVars.PROJECT_ROOT, EnvVars.API_PORT, EnvVars.API_BASE);
    let projectRoot = '';
    let sessionShutdown: () => unknown = () => {};
    let apiPort = 0;
    try {
      ({ projectRoot, sessionShutdown, apiPort } = await bootRealCoordinator(V2_ANYOF_GATE_YAML));

      const signal = buildEvidenceSignal({ beadId: 'bead-9nzs-003' });
      const response = await fetch(`http://127.0.0.1:${apiPort}/signals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signal)
      });
      expect(response.status).toBe(200);
      const json = await response.json() as Record<string, unknown>;
      expect((json.gate as any)?.pass).toBe(true);

      const finalEvents = readEventStoreLines(projectRoot);
      const routeEvents = finalEvents.filter((e: any) => e.type === DomainEventName.ROUTE_EVENT_EMITTED);
      expect(routeEvents.length).toBeGreaterThan(0);

      // ADVERSARIAL: single-gate path → emitterId='evaluateCoordinatorGate'.
      expect(routeEvents[0].data['emitterId']).toBe('quality-gate');
      expect(routeEvents[0].data['emitterType']).toBe('gate');
      expect(routeEvents[0].data['eventName']).toBe('GATE_PASSED');

      const transitionEvents = finalEvents.filter((e: any) => e.type === DomainEventName.STATE_TRANSITION_APPLIED);
      expect(transitionEvents.length).toBeGreaterThan(0);
      expect(transitionEvents[0].data['v2Driven']).toBe(true);
      expect(transitionEvents[0].data['routeEventId']).toBe(routeEvents[0].data['routeEventId']);
      expect(transitionEvents[0].data['transitionEvent']).toBe('GATE_PASSED');
    } finally {
      await sessionShutdown();
      restoreEnvKeys(savedEnv);
      supervisorStartSpy.mockRestore();
      ensureWindowSpy.mockRestore();
      if (projectRoot) fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  }, 30000);
});

describe('pi-experiment-9nzs LOAD-BEARING: no v2 gate fallthrough preserves single-gate path', () => {
  it('LOAD-BEARING: v2 config WITHOUT a validationGates entry for the state → single-gate path still works (emitterId=evaluateCoordinatorGate)', async () => {
    // This tests that the no-gate fallthrough is preserved:
    // When NO v2 gate is declared for the state, the existing emitActionRouteEvent
    // path runs unchanged and emitterId='evaluateCoordinatorGate'.
    const V2_NO_GATE_YAML = `
version: 2
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "handover"
  harnessRestartEvent: HARNESS_RESTART
  contextRestartEvent: CONTEXT_RESTART
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
statechart:
  initial: Working
  terminal: [completed]
events:
  advance: [PLAN_ACCEPTED, SUCCESS]
  failure: [FAILURE]
  blocked: [BLOCKED]
  neutral: []
states:
  Working:
    identity: { role: "Worker", expertise: "Coding", constraints: [] }
    baseInstructions: "Do the work."
    actions:
      work_action:
        type: prompt
        prompt: "Do the task."
        emits:
          pass: PLAN_ACCEPTED
          fail: FAILURE
    transitions:
      PLAN_ACCEPTED: Working
      SUCCESS: completed
      FAILURE: Working
      BLOCKED: Working
`;
    const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined);
    const ensureWindowSpy = vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    const savedEnv = saveEnvKeys(EnvVars.PROJECT_ROOT, EnvVars.API_PORT, EnvVars.API_BASE);
    let projectRoot = '';
    let sessionShutdown: () => unknown = () => {};
    let apiPort = 0;
    try {
      ({ projectRoot, sessionShutdown, apiPort } = await bootRealCoordinator(V2_NO_GATE_YAML));

      const signal = buildEvidenceSignal({ beadId: 'bead-9nzs-004' });
      const response = await fetch(`http://127.0.0.1:${apiPort}/signals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signal)
      });
      expect(response.status).toBe(200);
      const json = await response.json() as Record<string, unknown>;
      expect((json.gate as any)?.pass).toBe(true);

      const finalEvents = readEventStoreLines(projectRoot);
      const routeEvents = finalEvents.filter((e: any) => e.type === DomainEventName.ROUTE_EVENT_EMITTED);
      expect(routeEvents.length).toBeGreaterThan(0);

      // No gate → single-gate path: emitterId='evaluateCoordinatorGate'.
      expect(routeEvents[0].data['emitterId']).toBe('evaluateCoordinatorGate');
      expect(routeEvents[0].data['eventName']).toBe('PLAN_ACCEPTED');

      // Transition applied correctly.
      const transitionEvents = finalEvents.filter((e: any) => e.type === DomainEventName.STATE_TRANSITION_APPLIED);
      expect(transitionEvents.length).toBeGreaterThan(0);
      expect(transitionEvents[0].data['v2Driven']).toBe(true);
      expect(transitionEvents[0].data['transitionEvent']).toBe('PLAN_ACCEPTED');
    } finally {
      await sessionShutdown();
      restoreEnvKeys(savedEnv);
      supervisorStartSpy.mockRestore();
      ensureWindowSpy.mockRestore();
      if (projectRoot) fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  }, 30000);
});
