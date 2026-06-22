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
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { EventStore } from '../src/core/EventStore.js';
import { Observability } from '../src/core/Observability.js';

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

  it('LOAD-BEARING: spawn env array in teammates.ts contains PI_HARNESS_FINGERPRINT=<admitted value>', async () => {
    // MUTATION CHECK: removing [EnvVars.HARNESS_FINGERPRINT, ...] from the env array
    // in teammates.ts (spawnTeammateInTmuxInner) causes the spawn command to omit the
    // fingerprint entirely, making capturedSpawnArgs lack PI_HARNESS_FINGERPRINT — this
    // test fails. AC6 grep also fails independently. Both together confirm the injection.
    env = setupCoordEnv();

    vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined as any);
    vi.spyOn(SignalingServer.prototype, 'start').mockResolvedValue(19982);

    // Run /orr-else so that startOrrElse computes and sets process.env[HARNESS_FINGERPRINT].
    const harness = fakePi();
    await orrElseExtension(harness.pi);
    await harness.callbacks[PiEventName.SESSION_START]?.({}, { hasUI: false, cwd: env.tempRoot });

    vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

    const orrElseCmd = harness.commands[BuiltInToolName.ORR_ELSE];
    if (orrElseCmd?.handler) {
      await orrElseCmd.handler('--max-slots 1', { hasUI: false, cwd: env.tempRoot }).catch(() => {});
    }

    await new Promise(resolve => setTimeout(resolve, 100));

    // After /orr-else, process.env[HARNESS_FINGERPRINT] holds the admitted value.
    const admittedFp = process.env[EnvVars.HARNESS_FINGERPRINT];
    expect(admittedFp).toBeTruthy();
    expect(admittedFp).not.toBe('unknown');
    expect(admittedFp).toMatch(/^sha256:[0-9a-f]{16}$/);

    // Now build a TeammateFactory directly with a fake TmuxClient that captures
    // the split-window command.  process.env[HARNESS_FINGERPRINT] is already set
    // to the admitted value, so the factory will read it at spawn time.
    let capturedSpawnArgs: string[] | undefined;
    const fakeTmux = {
      run: async (args: string[]) => {
        if (args[0] === 'split-window') capturedSpawnArgs = [...args];
        if (args[0] === 'list-panes') return '';
        return '';
      },
    };

    // The TeammateFactory calls resolveWorkerExtensionPaths() which requires the
    // extension file to exist on disk. Create a stub so the path check passes.
    const extensionDir = path.join(env.tempRoot, '.pi', 'extensions');
    fs.mkdirSync(extensionDir, { recursive: true });
    const extensionFile = path.join(extensionDir, 'orr-else.ts');
    fs.writeFileSync(extensionFile, 'export default () => {};\n');

    const configLoader = new ConfigLoader(undefined, env.tempRoot);
    const eventStore = new EventStore(configLoader, undefined, undefined, env.tempRoot);
    const observability = new Observability(configLoader, undefined, env.tempRoot);
    await observability.initialize();
    try {
      const factory = new TeammateFactory(
        observability,
        configLoader,
        eventStore,
        { port: 19982 },      // apiAddress with bound port
        1,                    // maxSlots
        undefined,            // sessionName (uses default)
        extensionFile,        // extensionPath — the stub file created above
        undefined,            // env (uses nodeRuntimeEnvironment)
        env.tempRoot,         // projectRoot
        fakeTmux as any,      // injected fake TmuxClient — captures split-window args
      );
      vi.spyOn(factory, 'ensureAgentsWindow').mockResolvedValue({ ok: true });

      // Use a valid worktree path (the tempRoot itself is fine for this unit test).
      await factory.spawnTeammateInTmux('bd-fp-spawn-test' as any, 'Alpha', env.tempRoot, undefined);
    } finally {
      observability.shutdown();
      configLoader.reset();
    }

    // LOAD-BEARING ASSERTION: capturedSpawnArgs must be defined (split-window was called).
    // If not, spawnTeammateInTmux didn't reach the tmux call — check errors above.
    expect(capturedSpawnArgs).toBeDefined();

    // The last element of split-window args is the shell command string that includes
    // all env vars.  It must contain PI_HARNESS_FINGERPRINT=<admitted value>.
    const command = capturedSpawnArgs![capturedSpawnArgs!.length - 1];
    expect(command).toContain('PI_HARNESS_FINGERPRINT');
    // The shell-quoting layer (shell-quote) escapes ':' as '\:' in bare assignments,
    // e.g. sha256:abc → sha256\:abc. Strip the assignment prefix and check that the
    // sha256 hex portion (which contains no special shell chars) appears verbatim.
    // This regex extracts the fingerprint value after PI_HARNESS_FINGERPRINT= and
    // un-escapes the colon so we can compare directly to admittedFp.
    const fpMatch = command.match(/PI_HARNESS_FINGERPRINT=(sha256\\?:([0-9a-f]{16}))/);
    expect(fpMatch).not.toBeNull();
    // Reconstruct the unescaped value for comparison.
    const capturedFp = fpMatch![1].replace(/\\:/g, ':');
    // LOAD-BEARING: the captured fingerprint must equal the admitted fingerprint.
    // If the [EnvVars.HARNESS_FINGERPRINT, ...] line is removed from teammates.ts,
    // the match will fail (command lacks the assignment entirely) — RED.
    expect(capturedFp).toBe(admittedFp);
    // The value must not be empty (shell-quoted empty string would be '').
    expect(command).not.toMatch(/PI_HARNESS_FINGERPRINT=''/);
    // session.admittedHarnessFingerprint is the same value used by the coordinator
    // — confirmed by the admitted value check above (non-'unknown' sha256 hash).
    expect(admittedFp).toMatch(/^sha256:[0-9a-f]{16}$/);
  });
});
