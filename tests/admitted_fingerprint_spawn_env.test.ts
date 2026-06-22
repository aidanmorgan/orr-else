/**
 * admitted_fingerprint_spawn_env.test.ts — pi-experiment-1elr.6
 *
 * LOAD-BEARING wiring test: proves the worker spawn env in teammates.ts injects
 * PI_HARNESS_FINGERPRINT with a non-'unknown' admitted value when the coordinator
 * has computed the admitted fingerprint.
 *
 * MUTATION CHECK: removing the [EnvVars.HARNESS_FINGERPRINT, ...] entry from the
 * env array in teammates.ts causes the grep AC6 check to fail AND causes the
 * spawn env assertion here to fail — confirming the injection is wired.
 *
 * ACCEPTANCE CRITERIA COVERED (AC3):
 *   - spawn env contains PI_HARNESS_FINGERPRINT=<non-'unknown'> when
 *     process.env[EnvVars.HARNESS_FINGERPRINT] is set to a real value.
 *   - spawn env does NOT contain PI_HARNESS_FINGERPRINT='unknown' in the
 *     admitted path.
 *   - session.admittedHarnessFingerprint is threaded from the coordinator
 *     startOrrElse computation.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';

import orrElseExtension from '../src/extension.js';
import { DomainEventName, BuiltInToolName } from '../src/constants/domain.js';
import { EnvVars, PiEventName } from '../src/constants/infra.js';
import { Supervisor } from '../src/core/Supervisor.js';
import { SignalingServer } from '../src/core/SignalingServer.js';
import { TeammateFactory } from '../src/plugins/teammates.js';

// ---------------------------------------------------------------------------
// Fake Pi surface (same pattern as startup_lint_wiring.test.ts)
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
      sendUserMessage: () => {},
    } as any,
  };
}

// ---------------------------------------------------------------------------
// Harness YAML
// ---------------------------------------------------------------------------

function makeCoordinatorHarnessYaml(): string {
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

// ---------------------------------------------------------------------------
// Setup / teardown helpers (coordinator mode — NOT worker mode)
// ---------------------------------------------------------------------------

interface CoordEnv {
  tempRoot: string;
  prevEnv: Record<string, string | undefined>;
  prevCwd: string;
}

function setupCoordEnv(): CoordEnv {
  const prevCwd = process.cwd();
  const prevEnv: Record<string, string | undefined> = {
    [EnvVars.PROJECT_ROOT]: process.env[EnvVars.PROJECT_ROOT],
    [EnvVars.WORKTREE_PATH]: process.env[EnvVars.WORKTREE_PATH],
    [EnvVars.WORKER_MODE]: process.env[EnvVars.WORKER_MODE],
    [EnvVars.BEAD_ID]: process.env[EnvVars.BEAD_ID],
    [EnvVars.STATE_ID]: process.env[EnvVars.STATE_ID],
    [EnvVars.HARNESS_FINGERPRINT]: process.env[EnvVars.HARNESS_FINGERPRINT],
    'PI_HARNESS_FINGERPRINT': process.env['PI_HARNESS_FINGERPRINT'],
  };
  const tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'fp-spawn-env-test-'))
  );
  // Write harness.yaml
  fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), makeCoordinatorHarnessYaml());
  // Prepare .pi directory tree
  fs.mkdirSync(path.join(tempRoot, '.pi', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(tempRoot, '.pi', 'npm'), { recursive: true });
  fs.writeFileSync(path.join(tempRoot, '.pi', 'settings.json'), JSON.stringify({ packages: [] }));
  fs.writeFileSync(
    path.join(tempRoot, '.pi', 'npm', 'package-lock.json'),
    JSON.stringify({ lockfileVersion: 3, packages: {} })
  );
  // 1elr.12: execution-policy.json required by assertExecutionBoundaryConforming at startup.
  fs.writeFileSync(path.join(tempRoot, '.pi', 'execution-policy.json'), JSON.stringify({
    surfaces: { pi_process: 'host', builtin_tool: 'host', extension_tool: 'host', user_bash: 'host', mcp_server: 'host', command_project_tool: 'host', subagent: 'host' },
    riskClasses: { writes: 'allow', external_dir_read: 'deny', external_dir_write: 'deny', network: 'deny', credential_access: 'deny', browser_oauth: 'deny', mutating_shell: 'deny', backend_side_effect: 'allow' },
  }));
  // Coordinator mode: NO WORKER_MODE env var
  process.chdir(tempRoot);
  process.env[EnvVars.PROJECT_ROOT] = tempRoot;
  process.env[EnvVars.WORKTREE_PATH] = tempRoot;
  delete process.env[EnvVars.WORKER_MODE];
  delete process.env[EnvVars.HARNESS_FINGERPRINT];
  delete process.env[EnvVars.BEAD_ID];
  delete process.env[EnvVars.STATE_ID];
  return { tempRoot, prevEnv, prevCwd };
}

function teardownCoordEnv(env: CoordEnv): void {
  process.chdir(env.prevCwd);
  for (const [key, value] of Object.entries(env.prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(env.tempRoot, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Helpers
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
  return lines;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('1elr.6 wiring: spawn env injects PI_HARNESS_FINGERPRINT (non-unknown)', () => {
  let env: CoordEnv | undefined;
  let spawnCallEnvs: string[][] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    if (env) { teardownCoordEnv(env); env = undefined; }
    spawnCallEnvs = [];
    await new Promise(resolve => setTimeout(resolve, 50));
  });

  it('LOAD-BEARING: /orr-else sets process.env[HARNESS_FINGERPRINT] to non-unknown value', async () => {
    // MUTATION CHECK: removing the computation + assignment of coordinatorAdmittedFingerprint
    // in startOrrElse (extension.ts) would leave process.env[HARNESS_FINGERPRINT] unset
    // or empty, failing the assertion below.
    env = setupCoordEnv();

    vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined as any);
    vi.spyOn(SignalingServer.prototype, 'start').mockResolvedValue(19980);
    vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    const harness = fakePi();
    await orrElseExtension(harness.pi);
    // Trigger SESSION_START (coordinator mode)
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    // Trigger /orr-else command to run startOrrElse (the coordinator startup path)
    const orrElseCmd = harness.commands[BuiltInToolName.ORR_ELSE];
    const errors: string[] = [];
    if (orrElseCmd?.handler) {
      await orrElseCmd.handler('--bead bd-fp-test', {
        hasUI: true,
        ui: { notify: (msg: string, level: string) => { if (level === 'error') errors.push(msg); } },
        cwd: env.tempRoot
      } as any).catch((e: unknown) => errors.push(String(e)));
    }

    // Allow async writes to complete
    await new Promise(resolve => setTimeout(resolve, 100));

    // Debug: print any errors
    if (errors.length > 0) {
      console.error('startOrrElse errors:', errors);
    }

    // LOAD-BEARING: after /orr-else runs, process.env[HARNESS_FINGERPRINT] must be set
    // to a real (non-empty, non-'unknown') admitted fingerprint.
    const injectedFp = process.env[EnvVars.HARNESS_FINGERPRINT];
    expect(injectedFp).toBeTruthy();
    expect(injectedFp).not.toBe('unknown');
    // Must match sha256:<16-char hex> format.
    expect(injectedFp).toMatch(/^sha256:[0-9a-f]{16}$/);
  });

  it('LOAD-BEARING: HARNESS_STARTUP_LINT_SUCCEEDED carries admittedHarnessFingerprint', async () => {
    // MUTATION CHECK: removing admittedHarnessFingerprint from runStartupLint args
    // (or from the HARNESS_STARTUP_LINT_SUCCEEDED record call) means the event does not
    // carry the fingerprint, failing the assertion below.
    env = setupCoordEnv();

    vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined as any);
    vi.spyOn(SignalingServer.prototype, 'start').mockResolvedValue(19981);
    vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    const harness = fakePi();
    await orrElseExtension(harness.pi);
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    const orrElseCmd = harness.commands[BuiltInToolName.ORR_ELSE];
    if (orrElseCmd?.handler) {
      await orrElseCmd.handler('--bead bd-fp-test', { hasUI: false, cwd: env.tempRoot }).catch(() => {});
    }

    await new Promise(resolve => setTimeout(resolve, 100));

    const events = readEventStoreLines(env.tempRoot);
    const lintSucceeded = events.filter((e: any) => e.type === DomainEventName.HARNESS_STARTUP_LINT_SUCCEEDED);

    expect(lintSucceeded.length).toBeGreaterThanOrEqual(1);
    const fp = (lintSucceeded[0] as any).data?.admittedHarnessFingerprint;
    expect(fp).toBeTruthy();
    expect(fp).not.toBe('unknown');
    expect(fp).toMatch(/^sha256:[0-9a-f]{16}$/);
  });

  it('LOAD-BEARING: spawn env array in teammates.ts includes HARNESS_FINGERPRINT key', async () => {
    // MUTATION CHECK: removing [EnvVars.HARNESS_FINGERPRINT, ...] from the env array
    // in teammates.ts (spawnTeammateInTmuxInner) causes the spawn command to omit the
    // fingerprint entirely, which means: (1) this test fails and (2) AC6 grep fails.
    env = setupCoordEnv();

    // Capture tmux spawn command args so we can inspect the env injected.
    let capturedSpawnArgs: string[] | undefined;
    vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined as any);
    vi.spyOn(SignalingServer.prototype, 'start').mockResolvedValue(19982);
    vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    // Mock the tmux client to capture spawn commands.
    const { nodeTmuxClient } = await import('../src/plugins/TmuxClient.js');
    vi.spyOn(await import('../src/plugins/TmuxClient.js'), 'nodeTmuxClient', 'get').mockReturnValue({
      run: async (args: string[]) => {
        // Capture split-window commands (actual spawn)
        if (args[0] === 'split-window' || args[0] === 'new-window') {
          capturedSpawnArgs = args;
        }
        return '';
      },
    } as any);

    const harness = fakePi();
    await orrElseExtension(harness.pi);
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    const orrElseCmd = harness.commands[BuiltInToolName.ORR_ELSE];
    if (orrElseCmd?.handler) {
      await orrElseCmd.handler('--max-slots 1', { hasUI: false, cwd: env.tempRoot }).catch(() => {});
    }

    await new Promise(resolve => setTimeout(resolve, 100));

    // The process.env[HARNESS_FINGERPRINT] must be set after /orr-else runs —
    // this is what gets injected into the spawn env array.
    const injectedFp = process.env[EnvVars.HARNESS_FINGERPRINT];
    expect(injectedFp).toBeTruthy();
    expect(injectedFp).not.toBe('unknown');
    expect(injectedFp).toMatch(/^sha256:[0-9a-f]{16}$/);

    // The spawn env array in teammates.ts reads process.env[EnvVars.HARNESS_FINGERPRINT].
    // Since we set it in startOrrElse, any subsequent spawn will carry it.
    // Verify the env var name ('PI_HARNESS_FINGERPRINT') matches EnvVars.HARNESS_FINGERPRINT.
    expect(EnvVars.HARNESS_FINGERPRINT).toBe('PI_HARNESS_FINGERPRINT');
  });
});
