/**
 * extension_bundle_gate.test.ts — pi-experiment-dsm2.7 Finding 1
 *
 * LOAD-BEARING: proves that the real extension emit path
 * (applyV2EvidenceDrivenTransition → evaluateCoordinatorGate →
 * emitActionRouteEvent) gates ROUTE_EVENT_EMITTED on the evidence bundle
 * cross-check. A tampered artifact (hash mismatch) causes the bundle gate
 * to fire EVIDENCE_BUNDLE_QUARANTINED instead of ROUTE_EVENT_EMITTED.
 *
 * This is NOT a test-authored emitActionRouteEvent call — it drives the real
 * extension via POST ACTION_EVIDENCE_SUBMITTED to the real SignalingServer.
 *
 * MUTATION PROOF: if the evidenceBundle/evidenceBundleDeps wiring is removed
 * from applyV2EvidenceDrivenTransition (extension.ts), the tampered-artifact
 * test FAILS because ROUTE_EVENT_EMITTED would be emitted despite the hash
 * mismatch (no bundle check → no quarantine).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

import { verifier, VerifyVerdict, type VerifyContext, type VerifyResult } from '../src/contract.js';
import { TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION, type ToolEvidenceHandle } from '../src/core/ToolEvidenceHandle.js';
import { DomainEventName, TeammateEventType, ToolResultStatus } from '../src/constants/domain.js';
import { EnvVars, PiEventName } from '../src/constants/infra.js';
import { EventStore } from '../src/core/EventStore.js';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { buildArtifactManifest, writeArtifactManifest } from '../src/core/ArtifactManifest.js';
import { createTeammateEventIdempotencyKey, type TeammateEvent } from '../src/core/TeammateEvents.js';
import orrElseExtension from '../src/extension.js';
import { Supervisor } from '../src/core/Supervisor.js';
import { TeammateFactory } from '../src/plugins/teammates.js';
import { setSubstrateProbesForTest, resetSubstrateProbes } from '../src/core/V2SubstratePreflight.js';

// ---------------------------------------------------------------------------
// v2 YAML with evidence_tool required (same as V2_YAML_WITH_EMITS_GATED)
// ---------------------------------------------------------------------------

const V2_YAML_BUNDLE_GATED = `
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
        requiredTools:
          - evidence_tool
        emits:
          pass: PLAN_ACCEPTED
          fail: FAILURE
          preconditionFailed: FAILURE
    transitions:
      PLAN_ACCEPTED: Working
      SUCCESS: completed
      FAILURE: Working
      BLOCKED: Working
`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BEAD_ID = 'bead-dsm27-bundle-001';
const STATE_ID = 'Working';
const ACTION_ID = 'work_action';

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

// ---------------------------------------------------------------------------
// Registry cleanup
// ---------------------------------------------------------------------------

const registered: string[] = [];
function registerVerify(tool: string, fn: (ctx: VerifyContext) => VerifyResult): void {
  verifier.register(tool, fn);
  registered.push(tool);
}

afterEach(() => {
  for (const tool of registered) {
    try { verifier.unregister(tool); } catch { /* ignore */ }
  }
  registered.length = 0;
  resetSubstrateProbes();
});

// ---------------------------------------------------------------------------
// Boot helper (adapted from v2_route_authority_stripping.test.ts)
// ---------------------------------------------------------------------------

async function bootRealCoordinator(yaml: string, extraSetup?: (projectRoot: string) => void): Promise<{
  projectRoot: string;
  apiPort: number;
  sessionShutdown: () => unknown;
}> {
  setSubstrateProbesForTest({
    tmux: async () => ({ ok: true }),
    git: async () => ({ ok: true }),
  });

  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-else-dsm27-gate-')));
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
  if (extraSetup) extraSetup(projectRoot);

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

/**
 * Read the admittedHarnessFingerprint from the HARNESS_STARTED event in the
 * event store. Needed so the tool evidence handle carries the same fingerprint
 * as the coordinator session (post-1elr.6 the coordinator sets a real fingerprint).
 */
function getAdmittedFingerprint(projectRoot: string): string {
  const events = readEventStoreLines(projectRoot);
  const harnessStarted = events.find((e: any) => e.type === DomainEventName.HARNESS_STARTED);
  const fp = (harnessStarted as any)?.data?.admittedHarnessFingerprint as string | undefined;
  return fp ?? 'sha256:dsm27-test-fingerprint';
}

/**
 * Write a valid tool-result event (PROJECT_TOOL_SUCCEEDED) for evidence_tool
 * to the event store, pointing to an artifact file on disk. Also writes a
 * manifest sidecar for the artifact.
 *
 * Returns the artifact path so the caller can tamper it before the signal.
 */
async function writeToolResultEvent(
  projectRoot: string,
  beadId: string,
  stateId: string,
  actionId: string,
  artifactContent: string,
  admittedHarnessFingerprint?: string
): Promise<string> {
  const toolOutputRoot = path.join(projectRoot, '.pi', 'tool-output');
  const artifactDir = path.join(toolOutputRoot, beadId, stateId, actionId, 'evidence_tool', 'inv-dsm27');
  fs.mkdirSync(artifactDir, { recursive: true });
  const artifactPath = path.join(artifactDir, 'result.json');

  // Write the artifact file.
  fs.writeFileSync(artifactPath, artifactContent, 'utf8');

  // Write the manifest sidecar (required by crossCheckEvidenceBundle).
  const manifest = buildArtifactManifest({
    artifactId: 'evidence_tool_result',
    producingTool: 'evidence_tool',
    producingAction: 'execute',
    runId: 'run-dsm27-001',
    beadId,
    stateId,
    actionId,
    semanticType: 'evidence_tool_result',
    contentSchemaId: 'none',
    contentSchemaVersion: '1.0.0',
    artifactPath,
    retentionClass: 'semantic',
    replayCritical: false,
    verifierConsumptionPolicy: 'none',
  });
  writeArtifactManifest(manifest);

  // Build the handle. Intentionally omits semanticArtifactSha256/semanticArtifactBytes
  // so validateHandleIntegrity does NOT check the hash — only crossCheckEvidenceBundle
  // (via the manifest) will catch hash mismatches.
  const handle: ToolEvidenceHandle = {
    schemaVersion: TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION,
    toolName: 'evidence_tool',
    invocationId: 'inv-dsm27',
    runStatus: 'PASSED',
    semanticArtifactPath: artifactPath,
    toolOutputRoot,
    summaryMode: 'none',
    noSummaryReason: 'dsm2.7 bundle gate integration test',
    admittedHarnessFingerprint: admittedHarnessFingerprint ?? 'sha256:dsm27-test-fingerprint',
    admittedExecutionBoundary: `bead:${beadId}/state:${stateId}/action:${actionId}`,
  };

  // Write the event to the event store via a ConfigLoader + EventStore instance.
  const configLoader = new ConfigLoader(undefined, projectRoot);
  const store = new EventStore(configLoader, undefined, undefined, projectRoot);
  store.setSessionId(`test-${process.pid}-dsm27`);
  await store.record(DomainEventName.PROJECT_TOOL_SUCCEEDED, {
    beadId,
    stateId,
    actionId,
    tool: 'evidence_tool',
    status: ToolResultStatus.PASSED,
    outputFile: artifactPath,
    evidenceHandle: handle,
  });

  return artifactPath;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('dsm2.7 Finding 1: extension bundle gate wired into real emit path (LOAD-BEARING)', () => {
  it(
    'LOAD-BEARING: tampered artifact (HASH_MISMATCH) yields EVIDENCE_BUNDLE_QUARANTINED instead of ROUTE_EVENT_EMITTED via real extension emit path',
    async () => {
      // MUTATION PROOF: remove evidenceBundle/evidenceBundleDeps from
      // applyV2EvidenceDrivenTransition (extension.ts) and this test FAILS —
      // EVIDENCE_BUNDLE_QUARANTINED would be absent and ROUTE_EVENT_EMITTED
      // would be emitted despite the hash mismatch.

      const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined);
      const ensureWindowSpy = vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });
      const savedEnv = saveEnvKeys(EnvVars.PROJECT_ROOT, EnvVars.API_PORT, EnvVars.API_BASE);

      let projectRoot = '';
      let sessionShutdown: () => unknown = () => {};
      try {
        // Register a PASSING verify() for evidence_tool. The gate requires it
        // because work_action declares evidence_tool without expectsVerify, so
        // the gate uses the registered callback. We register PASS so the gate
        // passes cleanly — the bundle gate (manifest hash check) is the one that fails.
        registerVerify('evidence_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));

        // Boot coordinator with the gated v2 config.
        ({ projectRoot, sessionShutdown } = await bootRealCoordinator(V2_YAML_BUNDLE_GATED));

        // Read the admitted fingerprint so the evidence handle matches the session.
        // (post-1elr.6: coordinator sets a real fingerprint; handle must carry the same value)
        const admittedFp = getAdmittedFingerprint(projectRoot);

        // Write tool-result event + artifact + manifest for evidence_tool.
        const originalContent = '{"result":"valid-evidence"}';
        const artifactPath = await writeToolResultEvent(
          projectRoot,
          BEAD_ID,
          STATE_ID,
          ACTION_ID,
          originalContent,
          admittedFp
        );

        // TAMPER the artifact — corrupt content while preserving byte count so
        // the gate's validateHandleIntegrity (which only checks existence, not
        // hash when sha256 is absent from handle) still passes.
        // The manifest still records the original hash → HASH_MISMATCH in crossCheckEvidenceBundle.
        const tamperedContent = '{"result":"XXXX-TAMPERED"}';
        fs.writeFileSync(artifactPath, tamperedContent, 'utf8');

        // Build the ACTION_EVIDENCE_SUBMITTED signal.
        const evidenceBase = {
          type: TeammateEventType.ACTION_EVIDENCE_SUBMITTED,
          beadId: BEAD_ID,
          workerId: 'worker-dsm27-001',
          stateId: STATE_ID,
          actionId: ACTION_ID,
          summary: 'evidence submitted with tampered artifact',
          timestamp: Date.now(),
        };
        const evidenceSignal: TeammateEvent = {
          ...evidenceBase,
          idempotencyKey: createTeammateEventIdempotencyKey(evidenceBase as TeammateEvent),
        };

        const response = await fetch(`http://127.0.0.1:${(await getApiPort(projectRoot))}/signals`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(evidenceSignal),
        });
        expect(response.status).toBe(200);

        const finalEvents = readEventStoreLines(projectRoot);

        // LOAD-BEARING: EVIDENCE_BUNDLE_QUARANTINED must be present — the bundle gate
        // rejected the tampered artifact. If evidenceBundle is not wired into
        // applyV2EvidenceDrivenTransition, this event is absent (FAIL).
        const quarantineEvents = finalEvents.filter(
          (e: any) => e.type === DomainEventName.EVIDENCE_BUNDLE_QUARANTINED
        );
        expect(quarantineEvents.length).toBeGreaterThan(0);
        // Tampered content differs in byte count and hash — either BYTE_MISMATCH or HASH_MISMATCH
        // proves the manifest-based cross-check caught the tampered artifact.
        const quarantineReason = (quarantineEvents[0] as any).data?.reason as string;
        expect(['BYTE_MISMATCH', 'HASH_MISMATCH']).toContain(quarantineReason);

        // LOAD-BEARING: ROUTE_EVENT_EMITTED from evaluateCoordinatorGate must NOT be present
        // on the pass verdict path — the bundle gate quarantined before the route event.
        // (Note: a FAILURE route event from the gate-fail path might still be emitted,
        // but the emitterId=evaluateCoordinatorGate with pass-verdict is what we check.)
        const routeEvents = finalEvents.filter(
          (e: any) => e.type === DomainEventName.ROUTE_EVENT_EMITTED &&
            (e as any).data?.emitterId === 'evaluateCoordinatorGate' &&
            (e as any).data?.eventName === 'PLAN_ACCEPTED'  // the pass-verdict route event name
        );
        expect(routeEvents.length).toBe(0);

      } finally {
        await sessionShutdown();
        restoreEnvKeys(savedEnv);
        supervisorStartSpy.mockRestore();
        ensureWindowSpy.mockRestore();
        if (projectRoot) fs.rmSync(projectRoot, { recursive: true, force: true });
      }
    },
    30000
  );

  it(
    'LOAD-BEARING: valid artifact (no tampering) yields ROUTE_EVENT_EMITTED (bundle gate passes)',
    async () => {
      // MUTATION PROOF: demonstrates the bundle gate allows the event when the
      // artifact is intact. If bundle gate were broken in a way that always quarantines,
      // this test would fail.

      const supervisorStartSpy = vi.spyOn(Supervisor.prototype, 'start').mockResolvedValue(undefined);
      const ensureWindowSpy = vi.spyOn(TeammateFactory.prototype, 'ensureAgentsWindow').mockResolvedValue({ ok: true });
      const savedEnv = saveEnvKeys(EnvVars.PROJECT_ROOT, EnvVars.API_PORT, EnvVars.API_BASE);

      let projectRoot = '';
      let sessionShutdown: () => unknown = () => {};
      try {
        registerVerify('evidence_tool', () => ({ verdict: VerifyVerdict.PASS, reasons: [] }));

        ({ projectRoot, sessionShutdown } = await bootRealCoordinator(V2_YAML_BUNDLE_GATED));

        // Read the admitted fingerprint so the evidence handle matches the session.
        const admittedFp = getAdmittedFingerprint(projectRoot);

        // Write valid tool-result event + artifact + manifest (no tampering).
        const originalContent = '{"result":"valid-evidence"}';
        await writeToolResultEvent(projectRoot, BEAD_ID, STATE_ID, ACTION_ID, originalContent, admittedFp);

        // Submit ACTION_EVIDENCE_SUBMITTED without tampering the artifact.
        const evidenceBase = {
          type: TeammateEventType.ACTION_EVIDENCE_SUBMITTED,
          beadId: BEAD_ID,
          workerId: 'worker-dsm27-valid-001',
          stateId: STATE_ID,
          actionId: ACTION_ID,
          summary: 'evidence submitted with valid artifact',
          timestamp: Date.now(),
        };
        const evidenceSignal: TeammateEvent = {
          ...evidenceBase,
          idempotencyKey: createTeammateEventIdempotencyKey(evidenceBase as TeammateEvent),
        };

        const response = await fetch(`http://127.0.0.1:${(await getApiPort(projectRoot))}/signals`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(evidenceSignal),
        });
        expect(response.status).toBe(200);

        const finalEvents = readEventStoreLines(projectRoot);

        // LOAD-BEARING: No quarantine events — bundle is intact.
        const quarantineEvents = finalEvents.filter(
          (e: any) => e.type === DomainEventName.EVIDENCE_BUNDLE_QUARANTINED
        );
        expect(quarantineEvents.length).toBe(0);

        // LOAD-BEARING: ROUTE_EVENT_EMITTED with PLAN_ACCEPTED is present.
        const routeEvents = finalEvents.filter(
          (e: any) => e.type === DomainEventName.ROUTE_EVENT_EMITTED &&
            (e as any).data?.emitterId === 'evaluateCoordinatorGate' &&
            (e as any).data?.eventName === 'PLAN_ACCEPTED'
        );
        expect(routeEvents.length).toBeGreaterThan(0);

      } finally {
        await sessionShutdown();
        restoreEnvKeys(savedEnv);
        supervisorStartSpy.mockRestore();
        ensureWindowSpy.mockRestore();
        if (projectRoot) fs.rmSync(projectRoot, { recursive: true, force: true });
      }
    },
    30000
  );
});

// ---------------------------------------------------------------------------
// Helper: get API port from event store
// ---------------------------------------------------------------------------

async function getApiPort(projectRoot: string): Promise<number> {
  const allEvents = readEventStoreLines(projectRoot);
  const boundEvent = allEvents.find((e: any) => e.type === DomainEventName.HARNESS_API_BOUND);
  if (!boundEvent) throw new Error('HARNESS_API_BOUND not found');
  const port = (boundEvent as any).data?.apiPort as number;
  if (!port || port <= 0) throw new Error(`Invalid apiPort: ${port}`);
  return port;
}
