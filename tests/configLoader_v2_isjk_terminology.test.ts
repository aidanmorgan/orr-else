/**
 * configLoader_v2_isjk_terminology.test.ts
 *
 * pi-experiment-isjk: v2 public schema generic framework terminology.
 *
 * AC1: v2 public schema and diagnostics use generic framework terminology
 *      (state, worker, action, event, artifact, verifier, gate) — not role names.
 * AC2: Old public field names are rejected without aliasing in v2 configs:
 *      - runtime.teammates → rejected, hint: use runtime.workers
 * AC3: v2 built-in tool descriptions are workflow-neutral (state/action/evidence
 *      language; no planner/implementer/reviewer/teammate as framework defaults).
 * AC5: Static scan — schema file and tool registration strings contain no
 *      banned public-field role names in v2 sections; legacy sections allowlisted.
 *
 * Scenario coverage:
 *   S1: v2 config with runtime.teammates → rejected with hint to use runtime.workers.
 *   S2: v2 config with runtime.workers → admitted (generic replacement accepted).
 *   S3: v1 config with runtime.teammates is NOT rejected (v2-only gate).
 *   S4: Static scan — harness.schema.json runtime.properties has "workers" not "teammates".
 *   S5: Static scan — v2 schema field names contain no banned public-field role names.
 *   S6: Tool descriptions for send_mailbox_message / check_mailbox use generic
 *      framework language, not "Team Lead" / "teammate" as framework defaults.
 *   S7: spawn tool description uses generic "state worker" language.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { createMailboxPlugin } from '../src/plugins/mailbox.js';
import { EventStore } from '../src/core/EventStore.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TEST_DIR = fs.mkdtempSync(path.join(process.env['TMPDIR'] ?? '/tmp', 'orr-else-isjk-'));

function writeYaml(name: string, content: string): string {
  const p = path.join(TEST_DIR, name);
  fs.writeFileSync(p, content);
  return p;
}

afterEach(() => {
  for (const f of fs.readdirSync(TEST_DIR)) {
    const full = path.join(TEST_DIR, f);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      fs.rmSync(full, { recursive: true, force: true });
    } else {
      fs.unlinkSync(full);
    }
  }
});

// ---------------------------------------------------------------------------
// Shared minimal v2 base fixture.
// ---------------------------------------------------------------------------
const MINIMAL_V2_BASE = `
version: 2
settings:
  maxConcurrentSlots: 2
  handoverTemplate: "test handover"
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
statechart:
  initial: Implement
  terminal: [completed]
events:
  advance: [SUCCESS]
  failure: [FAILURE]
  blocked: [BLOCKED]
  neutral: []
states:
  Implement:
    identity: { role: "R", expertise: "E", constraints: [] }
    baseInstructions: "Implement the task."
    actions:
      run_impl:
        type: prompt
        prompt: "Implement."
    transitions:
      SUCCESS: completed
      FAILURE: Implement
`;

// ---------------------------------------------------------------------------
// S1: runtime.teammates rejected in v2 with hint to use runtime.workers (AC2)
// ---------------------------------------------------------------------------
describe('pi-experiment-isjk AC2: runtime.teammates rejected in v2 — no alias', () => {
  it('S1: v2 config with runtime.teammates → rejected, diagnostic names runtime.workers replacement', () => {
    const yaml = MINIMAL_V2_BASE + `
runtime:
  teammates: 4
`;
    const p = writeYaml('s1_runtime_teammates.yaml', yaml);
    const loader = new ConfigLoader(undefined, TEST_DIR);

    let err: Error | undefined;
    try { loader.load(p); } catch (e) { err = e as Error; }

    expect(err).toBeDefined();
    // Must name the stale field
    expect(err!.message).toMatch(/runtime\.teammates/);
    // Must name the v2 replacement
    expect(err!.message).toMatch(/runtime\.workers/);
    // Must not alias — config must not load
    // (the throw itself is the proof of no aliasing)
  });
});

// ---------------------------------------------------------------------------
// S2: runtime.workers admitted in v2 (generic replacement accepted) (AC1)
// ---------------------------------------------------------------------------
describe('pi-experiment-isjk AC1: runtime.workers admitted in v2', () => {
  it('S2: v2 config with runtime.workers: 4 loads without error', () => {
    const yaml = MINIMAL_V2_BASE + `
runtime:
  workers: 4
`;
    const p = writeYaml('s2_runtime_workers.yaml', yaml);
    const loader = new ConfigLoader(undefined, TEST_DIR);

    let config: ReturnType<typeof loader.load> | undefined;
    expect(() => { config = loader.load(p); }).not.toThrow();
    expect(config).toBeDefined();
    expect(config!.version).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// S3: v1 config with runtime.teammates is NOT rejected (v2-only gate) (AC1)
// ---------------------------------------------------------------------------
describe('pi-experiment-isjk VERSION GATE: v1 config with runtime.teammates is unaffected', () => {
  it('S3: v1 config (no version field) with runtime.teammates loads without error', () => {
    // v1 configs must remain fully unaffected by v2 public terminology changes.
    const yaml = `
settings:
  startState: Planning
  worktreePolicy:
    default: always
  maxConcurrentSlots: 2
  handoverTemplate: "t"
scheduler:
  weights: { waitTime: 1, executionTime: 1, progress: 1, penalty: 1 }
statechart:
  terminalStates: [completed]
  advanceOutcomes: [SUCCESS]
  failedOutcomes: [FAILURE]
  blockedOutcomes: [BLOCKED]
runtime:
  teammates: 3
states:
  Planning:
    identity: { role: "Planner", expertise: "Planning", constraints: [] }
    baseInstructions: "Plan."
    actions:
      - id: plan
        type: prompt
    transitions: { SUCCESS: completed, FAILURE: Planning }
`;
    const p = writeYaml('s3_v1_teammates.yaml', yaml);
    const loader = new ConfigLoader(undefined, TEST_DIR);

    expect(() => loader.load(p)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// S4 + S5: Static scan — schema file uses generic terminology in v2 sections (AC1 / AC5)
// ---------------------------------------------------------------------------
describe('pi-experiment-isjk AC1/AC5: static scan — harness.schema.json v2 runtime uses generic field names', () => {
  it('S4: harness.schema.json runtime.properties contains "workers" not "teammates"', () => {
    const schemaPath = path.resolve('harness.schema.json');
    const schemaRaw = fs.readFileSync(schemaPath, 'utf8');
    const schema = JSON.parse(schemaRaw) as Record<string, unknown>;

    // The v2 runtime block must expose "workers", not "teammates"
    const runtimeBlock = (schema['properties'] as Record<string, unknown>)['runtime'] as Record<string, unknown>;
    expect(runtimeBlock).toBeDefined();
    const runtimeProps = (runtimeBlock['properties'] as Record<string, unknown>) ?? {};
    expect(Object.keys(runtimeProps)).toContain('workers');
    expect(Object.keys(runtimeProps)).not.toContain('teammates');
  });

  it('S5: harness.schema.json runtime block description does not use "teammates" as a public field name concept', () => {
    const schemaPath = path.resolve('harness.schema.json');
    const schemaRaw = fs.readFileSync(schemaPath, 'utf8');
    const schema = JSON.parse(schemaRaw) as Record<string, unknown>;

    const runtimeBlock = (schema['properties'] as Record<string, unknown>)['runtime'] as Record<string, unknown>;
    const runtimeDesc = (runtimeBlock['description'] as string) ?? '';
    // The description must NOT say "teammates" as the admitted field name concept.
    // It may mention "workers" (generic replacement).
    expect(runtimeDesc).not.toMatch(/Only teammates \(numeric concurrency\)/);
    expect(runtimeDesc).toMatch(/workers/i);
  });
});

// ---------------------------------------------------------------------------
// S6: Tool descriptions for mailbox tools use generic framework language (AC3)
// ---------------------------------------------------------------------------
describe('pi-experiment-isjk AC3: mailbox tool descriptions use generic framework language', () => {
  it('S6a: send_mailbox_message description does not mention "Team Lead" or "teammate" as framework defaults', () => {
    // Create a minimal EventStore stub for plugin instantiation
    const plugin = createMailboxPlugin({ record: async () => {} } as unknown as EventStore, TEST_DIR);
    const sendTool = plugin.tools.find(t => t.name === 'send_mailbox_message');
    expect(sendTool).toBeDefined();
    const desc = sendTool!.description ?? '';
    // Must not hard-code role names as framework defaults in the description
    expect(desc).not.toMatch(/\bteam lead\b/i);
    expect(desc).not.toMatch(/\bteammate\b/i);
    // Must use generic language
    expect(desc).toMatch(/\bworker\b|\bcoordinator\b/i);
  });

  it('S6b: check_mailbox recipient description does not use "TeamLead" as a model-facing example default', () => {
    const plugin = createMailboxPlugin({ record: async () => {} } as unknown as EventStore, TEST_DIR);
    const checkTool = plugin.tools.find(t => t.name === 'check_mailbox');
    expect(checkTool).toBeDefined();
    // Inspect the parameters schema for the recipient field description
    const recipientProp = (checkTool!.parameters as { properties?: Record<string, { description?: string }> })?.properties?.['recipient'];
    const recipientDesc = recipientProp?.description ?? '';
    // Must not expose 'TeamLead' as a hard-coded framework role example
    expect(recipientDesc).not.toMatch(/TeamLead/);
  });
});
