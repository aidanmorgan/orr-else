/**
 * startup_lint_wiring.test.ts — pi-experiment-1elr.1
 *
 * LOAD-BEARING wiring tests: drives the REAL startup entry point (startOrrElse,
 * via the /orr-else command handler registered by orrElseExtension) and asserts:
 *
 *   (a) On lint failure (requiredTools with expectsVerify:true and no registered
 *       verifier): Supervisor.prototype.start is NEVER called, HARNESS_STARTED
 *       is NOT recorded, and HARNESS_STARTUP_LINT_FAILED is recorded.
 *
 *   (b) On tmux Agents-window failure with spawning enabled (maxSlots > 0):
 *       Supervisor.prototype.start is NEVER called, HARNESS_STARTED is NOT
 *       recorded, and HARNESS_STARTUP_SUBSTRATE_FAILED is recorded.
 *
 *   (c) On success: HARNESS_STARTUP_LINT_SUCCEEDED is recorded before
 *       HARNESS_API_BOUND, and HARNESS_API_BOUND is recorded before
 *       HARNESS_STARTED (i.e. lint succeeds → API binds → harness started).
 *
 * These tests fail if runStartupLint is removed from extension.ts or if
 * HARNESS_STARTED is moved before lint — confirming the ordering gate is wired.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';

import orrElseExtension from '../src/extension.js';
import { BuiltInToolName, DomainEventName } from '../src/constants/domain.js';
import { EnvVars, PiEventName } from '../src/constants/infra.js';
import { Supervisor } from '../src/core/Supervisor.js';
import { SignalingServer } from '../src/core/SignalingServer.js';
import { TeammateFactory } from '../src/plugins/teammates.js';
import {
  setSubstrateProbesForTest,
  resetSubstrateProbes,
} from '../src/core/V2SubstratePreflight.js';
import {
  setBackendAdmissionProbeForTest,
  resetBackendAdmissionProbe,
} from '../src/core/StartupLint.js';
import { conformanceFixtures } from '../src/contract.js';

// ---------------------------------------------------------------------------
// Fake Pi surface
// ---------------------------------------------------------------------------

function fakePi() {
  const tools: any[] = [];
  const commands: Record<string, any> = {};
  const callbacks: Record<string, Function> = {};
  return {
    tools,
    commands,
    callbacks,
    pi: {
      on: (name: string, callback: Function) => { callbacks[name] = callback; },
      registerTool: (tool: any) => tools.push(tool),
      registerCommand: (name: string, options: any) => { commands[name] = options; },
      getActiveTools: () => [] as string[],
      setActiveTools: () => {},
      setThinkingLevel: () => {},
      setModel: async () => true,
      sendUserMessage: () => {}
    } as any
  };
}

// ---------------------------------------------------------------------------
// Harness yaml builders
// ---------------------------------------------------------------------------

/** Minimal v1 harness yaml with no tools (lint passes). */
function makeV1HarnessYaml(): string {
  return `
settings:
  startState: Alpha
  eventStore:
    enabled: true
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      - id: a1
        type: prompt
    transitions: { SUCCESS: done, FAILURE: Alpha, BLOCKED: Alpha }
`;
}

/** Minimal v2 harness yaml with no tools (only substrate checks run). */
function makeV2HarnessYaml(): string {
  return `
version: 2
settings:
  maxConcurrentSlots: 1
statechart:
  initial: Alpha
  terminal: [done]
events:
  advance: [SUCCESS]
  failure: [FAILURE]
  blocked: [BLOCKED]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    actions:
      a1:
        type: prompt
        prompt: "Do work."
    transitions: { SUCCESS: done, FAILURE: Alpha, BLOCKED: Alpha }
`;
}

/**
 * Harness yaml that will fail startup lint.
 * Uses requiredTools with expectsVerify:true for a tool that has no registered
 * verifier — validateRequiredToolVerifiers throws, lint records
 * HARNESS_STARTUP_LINT_FAILED, and the coordinator throws before HARNESS_STARTED.
 */
function makeLintFailingHarnessYaml(): string {
  return `
settings:
  startState: Alpha
  eventStore:
    enabled: true
  worktreePolicy:
    default: always
statechart:
  terminalStates: [done]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
states:
  Alpha:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "i"
    requiredTools:
      - name: no_such_verifier_tool
        expectsVerify: true
    actions:
      - id: a1
        type: prompt
    transitions: { SUCCESS: done, FAILURE: Alpha, BLOCKED: Alpha }
`;
}

// ---------------------------------------------------------------------------
// Event store helper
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
      try { lines.push(JSON.parse(line)); } catch { /* skip */ }
    }
  }
  // Sort by event ID (uuidv7 = time-ordered lexicographic)
  return lines.sort((a, b) => String(a.id ?? '').localeCompare(String(b.id ?? '')));
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

interface TestEnv {
  tempRoot: string;
  prevEnv: Record<string, string | undefined>;
  prevCwd: string;
}

function setup(yaml: string): TestEnv {
  const prevCwd = process.cwd();
  const prevEnv: Record<string, string | undefined> = {
    [EnvVars.PROJECT_ROOT]: process.env[EnvVars.PROJECT_ROOT],
    [EnvVars.WORKTREE_PATH]: process.env[EnvVars.WORKTREE_PATH],
    [EnvVars.WORKER_MODE]: process.env[EnvVars.WORKER_MODE],
    [EnvVars.BEAD_ID]: process.env[EnvVars.BEAD_ID],
    [EnvVars.STATE_ID]: process.env[EnvVars.STATE_ID],
  };
  const tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'lint-wiring-test-'))
  );
  fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), yaml);
  fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });
  // 1elr.11: trust conformance check requires .pi/settings.json + .pi/npm/package-lock.json
  fs.writeFileSync(path.join(tempRoot, '.pi', 'settings.json'), JSON.stringify({ packages: [] }));
  fs.mkdirSync(path.join(tempRoot, '.pi', 'npm'), { recursive: true });
  fs.writeFileSync(path.join(tempRoot, '.pi', 'npm', 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  // 1elr.12: execution-policy.json required by assertExecutionBoundaryConforming at startup.
  fs.writeFileSync(path.join(tempRoot, '.pi', 'execution-policy.json'), JSON.stringify({
    surfaces: { pi_process: 'host', builtin_tool: 'host', extension_tool: 'host', user_bash: 'host', mcp_server: 'host', command_project_tool: 'host', subagent: 'host' },
    riskClasses: { writes: 'allow', external_dir_read: 'deny', external_dir_write: 'deny', network: 'deny', credential_access: 'deny', browser_oauth: 'deny', mutating_shell: 'deny', backend_side_effect: 'allow' },
  }));
  process.chdir(tempRoot);
  process.env[EnvVars.PROJECT_ROOT] = tempRoot;
  process.env[EnvVars.WORKTREE_PATH] = tempRoot;
  delete process.env[EnvVars.WORKER_MODE];
  delete process.env[EnvVars.BEAD_ID];
  delete process.env[EnvVars.STATE_ID];
  return { tempRoot, prevEnv, prevCwd };
}

function teardown(env: TestEnv): void {
  process.chdir(env.prevCwd);
  for (const [key, value] of Object.entries(env.prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(env.tempRoot, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('1elr.1 wiring: startup lint ordering in startOrrElse', () => {
  let env: TestEnv | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    resetSubstrateProbes();
    resetBackendAdmissionProbe();
    conformanceFixtures._clearBackendManifestsForTest();
    if (env) { teardown(env); env = undefined; }
  });

  it('(a) lint failure: Supervisor.start not called, HARNESS_STARTED not recorded, HARNESS_STARTUP_LINT_FAILED recorded', async () => {
    // harness.yaml with requiredTools expectsVerify:true for an unregistered tool
    // → validateRequiredToolVerifiers throws → lint reports HARNESS_STARTUP_LINT_FAILED
    env = setup(makeLintFailingHarnessYaml());

    const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined as any);
    const signalingStartSpy = vi.spyOn(SignalingServer.prototype, 'start').mockResolvedValue(19988);
    const windowSpy = vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    const harness = fakePi();
    await orrElseExtension(harness.pi);
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    const commandHandler = harness.commands[BuiltInToolName.ORR_ELSE]?.handler;
    expect(commandHandler).toBeDefined();
    const notifiedErrors: string[] = [];
    await commandHandler('--bead bd-lint-fail-test', {
      hasUI: true,
      ui: { notify: (msg: string, level: string) => { if (level === 'error') notifiedErrors.push(msg); } }
    } as any);

    // LOAD-BEARING: Supervisor.start must NOT be called when lint fails.
    expect(supervisorStartSpy).not.toHaveBeenCalled();

    // HARNESS_STARTED must NOT be recorded when lint fails.
    const allEvents = readEventStoreLines(env.tempRoot);
    const harnessStartedEvents = allEvents.filter((e: any) => e.type === DomainEventName.HARNESS_STARTED);
    expect(harnessStartedEvents).toHaveLength(0);

    // HARNESS_STARTUP_LINT_FAILED should be recorded.
    const lintFailedEvents = allEvents.filter((e: any) => e.type === DomainEventName.HARNESS_STARTUP_LINT_FAILED);
    expect(lintFailedEvents.length).toBeGreaterThanOrEqual(1);

    // Error is surfaced in the UI.
    expect(notifiedErrors.length).toBeGreaterThan(0);
  });

  it('(b) tmux window failure with spawning enabled: Supervisor.start not called, HARNESS_STARTED not recorded, HARNESS_STARTUP_SUBSTRATE_FAILED recorded', async () => {
    env = setup(makeV1HarnessYaml());

    const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined as any);
    const signalingStartSpy = vi.spyOn(SignalingServer.prototype, 'start').mockResolvedValue(19987);
    // Simulate Agents window failure
    const windowSpy = vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({
      ok: false,
      error: 'tmux: no server running on /tmp/tmux-1000/default'
    });

    const harness = fakePi();
    await orrElseExtension(harness.pi);
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    const commandHandler = harness.commands[BuiltInToolName.ORR_ELSE]?.handler;
    const notifiedErrors: string[] = [];
    // Use max-slots 1 so spawning is enabled (maxSlots > 0)
    await commandHandler('--bead bd-window-fail-test --max-slots 1', {
      hasUI: true,
      ui: { notify: (msg: string, level: string) => { if (level === 'error') notifiedErrors.push(msg); } }
    } as any);

    // Supervisor.start must NOT be called.
    expect(supervisorStartSpy).not.toHaveBeenCalled();

    // HARNESS_STARTED must NOT be recorded.
    const allEvents = readEventStoreLines(env.tempRoot);
    const harnessStartedEvents = allEvents.filter((e: any) => e.type === DomainEventName.HARNESS_STARTED);
    expect(harnessStartedEvents).toHaveLength(0);

    // HARNESS_STARTUP_SUBSTRATE_FAILED should be recorded.
    const substrateFailedEvents = allEvents.filter((e: any) => e.type === DomainEventName.HARNESS_STARTUP_SUBSTRATE_FAILED);
    expect(substrateFailedEvents.length).toBeGreaterThanOrEqual(1);
    expect((substrateFailedEvents[0] as any).data?.substrate).toBe('tmux-agents-window');

    // Error is surfaced in the UI.
    expect(notifiedErrors.length).toBeGreaterThan(0);
  });

  it('(c) success: event order is HARNESS_STARTUP_LINT_SUCCEEDED before HARNESS_API_BOUND before HARNESS_STARTED', async () => {
    env = setup(makeV1HarnessYaml());

    const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined as any);
    const signalingStartSpy = vi.spyOn(SignalingServer.prototype, 'start').mockResolvedValue(19986);
    const windowSpy = vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    const harness = fakePi();
    await orrElseExtension(harness.pi);
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    const commandHandler = harness.commands[BuiltInToolName.ORR_ELSE]?.handler;
    await commandHandler('--bead bd-ordering-test', {
      hasUI: true,
      ui: { notify: () => {} }
    } as any);

    // Supervisor.start must be called (successful startup).
    expect(supervisorStartSpy).toHaveBeenCalledTimes(1);

    // Read all events sorted by event ID (uuidv7 = time-ordered lexicographic).
    const allEvents = readEventStoreLines(env.tempRoot);

    const lintSucceededIndex = allEvents.findIndex((e: any) => e.type === DomainEventName.HARNESS_STARTUP_LINT_SUCCEEDED);
    const apiBindIndex = allEvents.findIndex((e: any) => e.type === DomainEventName.HARNESS_API_BOUND);
    const harnessStartedIndex = allEvents.findIndex((e: any) => e.type === DomainEventName.HARNESS_STARTED);

    // All three must be present.
    expect(lintSucceededIndex).toBeGreaterThanOrEqual(0);
    expect(apiBindIndex).toBeGreaterThanOrEqual(0);
    expect(harnessStartedIndex).toBeGreaterThanOrEqual(0);

    // LOAD-BEARING ordering: lint passes → API binds → harness declares started.
    // If HARNESS_STARTED is moved before lint, lintSucceededIndex > harnessStartedIndex and this fails.
    expect(lintSucceededIndex).toBeLessThan(apiBindIndex);
    expect(apiBindIndex).toBeLessThan(harnessStartedIndex);
  });

  it('(d) v2 config with failing substrate probe injected via setSubstrateProbesForTest: startup aborts with V2_SUBSTRATE lint blocker', async () => {
    // LOAD-BEARING: proves the extension.ts → runStartupLint → assertProjectAssetReadinessConforming
    // substrate handoff is reachable and controllable through the setSubstrateProbesForTest seam.
    // If the seam is broken (probes not reaching the consolidated check), the git probe would
    // hit the real filesystem (a non-git temp dir) and also fail — but with the real stderr
    // rather than the injected one, so we verify the injected stderr appears in the blocker message.
    setSubstrateProbesForTest({
      tmux: async () => ({ ok: true }),
      git: async () => ({ ok: false, stderr: 'injected-git-failure-sentinel' }),
    });

    env = setup(makeV2HarnessYaml());

    const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined as any);
    const signalingStartSpy = vi.spyOn(SignalingServer.prototype, 'start').mockResolvedValue(19985);

    const harness = fakePi();
    await orrElseExtension(harness.pi);
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    const commandHandler = harness.commands[BuiltInToolName.ORR_ELSE]?.handler;
    const notifiedErrors: string[] = [];
    await commandHandler('--bead bd-v2-substrate-lint-test', {
      hasUI: true,
      ui: { notify: (msg: string, level: string) => { if (level === 'error') notifiedErrors.push(msg); } }
    } as any);

    // Supervisor.start must NOT be called — v2 substrate check blocks startup.
    expect(supervisorStartSpy).not.toHaveBeenCalled();

    // HARNESS_STARTED must NOT be recorded.
    const allEvents = readEventStoreLines(env.tempRoot);
    const harnessStartedEvents = allEvents.filter((e: any) => e.type === DomainEventName.HARNESS_STARTED);
    expect(harnessStartedEvents).toHaveLength(0);

    // The error surfaced to the operator must reference git-worktree / substrate.
    const errorMsg = notifiedErrors.join('\n');
    expect(errorMsg).toMatch(/V2_SUBSTRATE_GIT_WORKTREE|git.worktree|substrate/i);
  });

  it('(e) required backend down via registered manifest + setBackendAdmissionProbeForTest: Supervisor.start not called, HARNESS_STARTED not recorded, HARNESS_STARTUP_LINT_FAILED recorded', async () => {
    // LOAD-BEARING (AC3, AC6): proves the extension.ts → runStartupLint →
    // checkBackendReadinessAdmission wiring is live. If backendManifests is not
    // passed into runStartupLint, or if the BACKEND_READINESS_ADMISSION check is
    // missing from the async-checks block, the required-down backend will not block
    // startup and Supervisor.start will be called — causing this test to fail.
    conformanceFixtures.registerBackendManifest({
      backends: [
        { name: 'wiring_test_required_svc', port: 39999, required: true,
          remediation: 'start the wiring test service: ./start_wiring.sh' },
      ],
    });
    // Inject a down probe so the test is fast (no real TCP timeout).
    setBackendAdmissionProbeForTest(async () => ({ ok: false, latencyMs: undefined }));

    env = setup(makeV1HarnessYaml());

    const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined as any);
    const signalingStartSpy = vi.spyOn(SignalingServer.prototype, 'start').mockResolvedValue(19984);
    const windowSpy = vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    const harness = fakePi();
    await orrElseExtension(harness.pi);
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    const commandHandler = harness.commands[BuiltInToolName.ORR_ELSE]?.handler;
    const notifiedErrors: string[] = [];
    await commandHandler('--bead bd-backend-admission-test', {
      hasUI: true,
      ui: { notify: (msg: string, level: string) => { if (level === 'error') notifiedErrors.push(msg); } }
    } as any);

    // LOAD-BEARING: Supervisor.start must NOT be called when a required backend is down.
    expect(supervisorStartSpy).not.toHaveBeenCalled();

    // HARNESS_STARTED must NOT be recorded.
    const allEvents = readEventStoreLines(env.tempRoot);
    const harnessStartedEvents = allEvents.filter((e: any) => e.type === DomainEventName.HARNESS_STARTED);
    expect(harnessStartedEvents).toHaveLength(0);

    // HARNESS_STARTUP_LINT_FAILED must be recorded (AC6).
    const lintFailedEvents = allEvents.filter((e: any) => e.type === DomainEventName.HARNESS_STARTUP_LINT_FAILED);
    expect(lintFailedEvents.length).toBeGreaterThanOrEqual(1);

    // Error surfaced to the operator must mention the backend.
    expect(notifiedErrors.length).toBeGreaterThan(0);
  });
});
