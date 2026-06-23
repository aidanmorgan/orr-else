/**
 * pi-experiment-cim5 — git_history built-in admission regression suite.
 *
 * Pins each cim5 acceptance criterion by name:
 *
 * AC1: git_history is admitted in the tool inventory as a callable BUILTIN_TOOL
 *      with EVIDENCE_HANDLE schema, read_only side-effect contract, and required-tool
 *      admissibility.
 * AC2: getAdmissibleRequiredToolNames() contains 'git_history'.
 * AC3: POSITIVE admission — a config whose state.requiredTools lists 'git_history'
 *      passes validateRequiredToolContract without throwing.
 * AC4: NEGATIVE admission (hard-fail proof) — catalog with git_history removed while
 *      config requires it throws CALLABILITY violation naming 'git_history'.
 * AC5: RTK/evidence-contract: a canonical PASSED run produces a ToolEvidenceHandle
 *      that gitHistoryVerify validates to PASS.
 * AC6: pre_signal_audit / WorkerRunController distinction:
 *      - registered-but-not-run git_history → VerifierGateBlockKind.TOOL_NOT_INVOKED
 *        (runtime NEVER_INVOKED path via WorkerRunController.ts:439)
 *      - unregistered git_history in a config requiring it → validateRequiredToolContract
 *        throws at startup admission (CALLABILITY), before any worker token spend.
 * AC7: unknown non-callable requiredTool names fail validation; valid built-ins including
 *      git_history do not.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  buildToolSurfaceCatalog,
  ToolSurfaceCatalog,
  type ToolSurfaceEntry,
} from '../src/core/ToolSurfaceCatalog.js';
import { validateRequiredToolContract } from '../src/core/RequiredToolContractLint.js';
import { ToolSchemaId } from '../src/core/SchemaRegistry.js';
import { BuiltInToolName } from '../src/constants/domain.js';
import type { HarnessConfig } from '../src/core/ConfigLoader.js';
import {
  runVerifierGate,
  VerifierGateBlockKind,
} from '../src/core/VerifierGate.js';
import type { VerifierGateEventStore } from '../src/core/VerifierGate.js';
import { DomainEventName, ToolResultStatus } from '../src/constants/domain.js';
import type { DomainEvent } from '../src/core/EventStoreTypes.js';
import { TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION } from '../src/core/ToolEvidenceHandle.js';
import {
  GIT_HISTORY_TOOL_NAME,
  gitHistoryVerify,
  runGitHistory,
} from '../src/tools/git_history.js';
import { VerifyVerdict } from '../src/contract.js';
import type { VerifyEvidenceHandle } from '../src/contract.js';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Helpers shared across AC tests
// ---------------------------------------------------------------------------

/** Build a minimal HarnessConfig with no states or tools. */
function emptyConfig(): HarnessConfig {
  return {
    version: 1,
    settings: {
      startState: 'Planning',
      worktreePolicy: { default: 'always' },
    },
    states: {},
    tools: [],
  } as unknown as HarnessConfig;
}

/** Build a catalog from an empty config (no project tools). */
function emptyCatalog(): ToolSurfaceCatalog {
  return buildToolSurfaceCatalog(emptyConfig(), [], []);
}

/** Build a minimal config whose Planning state requires git_history. */
function configRequiringGitHistory(): HarnessConfig {
  return {
    version: 1,
    settings: {
      startState: 'Planning',
      worktreePolicy: { default: 'always' },
    },
    states: {
      Planning: {
        identity: { role: 'Planner', expertise: 'planning', constraints: [] },
        baseInstructions: 'Plan the work.',
        requiredTools: ['git_history'],
        actions: [],
        transitions: {},
      },
    },
    tools: [],
  } as unknown as HarnessConfig;
}

/** A registry that has all named tools. */
function registryWith(names: string[]): { has: (name: string) => boolean } {
  const set = new Set(names);
  return { has: (name: string) => set.has(name) };
}

/** A registry with no tools registered. */
const emptyRegistry = { has: (_name: string) => false };

/** Save/restore env vars around an async test. */
async function withEnvVars(
  vars: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cim5-git-history-'));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Minimal FakeToolResultStore for runVerifierGate (mirrors pattern in
// cerdiwen_verifier_gate_regression.test.ts).
// ---------------------------------------------------------------------------

class FakeToolResultStore implements VerifierGateEventStore {
  private readonly events = new Map<string, DomainEvent>();

  private key(beadId: string, stateId: string, actionId: string, tool: string): string {
    return [beadId, stateId, actionId, tool].join('\0');
  }

  async latestToolResultEvent(
    beadId: string,
    stateId: string,
    actionId: string,
    tool: string,
  ): Promise<DomainEvent | undefined> {
    return this.events.get(this.key(beadId, stateId, actionId, tool));
  }
}

// ---------------------------------------------------------------------------
// AC1: Catalog-entry assertions for git_history
// ---------------------------------------------------------------------------

describe('AC1 (cim5): git_history is a callable BUILTIN_TOOL with EVIDENCE_HANDLE + read_only in the catalog', () => {
  it('catalog.get("git_history") is defined', () => {
    const catalog = emptyCatalog();
    const entry = catalog.get(GIT_HISTORY_TOOL_NAME);
    expect(entry, 'git_history must be present in the built-in catalog').toBeDefined();
  });

  it('kind === BUILTIN_TOOL', () => {
    const entry = emptyCatalog().get(GIT_HISTORY_TOOL_NAME)!;
    expect(entry.kind).toBe('BUILTIN_TOOL');
  });

  it('callable === true', () => {
    const entry = emptyCatalog().get(GIT_HISTORY_TOOL_NAME)!;
    expect(entry.callable).toBe(true);
  });

  it('admissibleForRequiredTools === true', () => {
    const entry = emptyCatalog().get(GIT_HISTORY_TOOL_NAME)!;
    expect(entry.admissibleForRequiredTools).toBe(true);
  });

  it('sideEffectContract === read_only', () => {
    const entry = emptyCatalog().get(GIT_HISTORY_TOOL_NAME)!;
    expect(entry.sideEffectContract).toBe('read_only');
  });

  it('resultSchemaId === ToolSchemaId.EVIDENCE_HANDLE', () => {
    const entry = emptyCatalog().get(GIT_HISTORY_TOOL_NAME)!;
    expect(entry.resultSchemaId).toBe(ToolSchemaId.EVIDENCE_HANDLE);
  });

  it('summarySchemaId === ToolSchemaId.EVIDENCE_HANDLE', () => {
    const entry = emptyCatalog().get(GIT_HISTORY_TOOL_NAME)!;
    expect(entry.summarySchemaId).toBe(ToolSchemaId.EVIDENCE_HANDLE);
  });

  it('artifactSchemaId === ToolSchemaId.EVIDENCE_HANDLE', () => {
    const entry = emptyCatalog().get(GIT_HISTORY_TOOL_NAME)!;
    expect(entry.artifactSchemaId).toBe(ToolSchemaId.EVIDENCE_HANDLE);
  });

  it('BuiltInToolName.GIT_HISTORY === "git_history" (domain enum wired correctly)', () => {
    expect(BuiltInToolName.GIT_HISTORY).toBe('git_history');
    expect(GIT_HISTORY_TOOL_NAME).toBe('git_history');
  });
});

// ---------------------------------------------------------------------------
// AC2: getAdmissibleRequiredToolNames() contains 'git_history'
// ---------------------------------------------------------------------------

describe('AC2 (cim5): getAdmissibleRequiredToolNames() contains git_history', () => {
  it('the admissible-required-tool set includes git_history', () => {
    const catalog = emptyCatalog();
    const admissible = catalog.getAdmissibleRequiredToolNames();
    expect(admissible.has(GIT_HISTORY_TOOL_NAME)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AC3: POSITIVE admission — config requiring git_history passes contract lint
// ---------------------------------------------------------------------------

describe('AC3 (cim5): POSITIVE admission — config requiring git_history passes validateRequiredToolContract', () => {
  it('Planning state with requiredTools: [git_history] does NOT throw', () => {
    const config = configRequiringGitHistory();
    const catalog = emptyCatalog();
    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).not.toThrow();
  });

  it('AdversarialPreReview-style state with git_history also passes', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: {
        startState: 'Planning',
        worktreePolicy: { default: 'always' },
      },
      states: {
        AdversarialPreReview: {
          identity: { role: 'Reviewer', expertise: 'review', constraints: [] },
          baseInstructions: 'Review the work.',
          requiredTools: ['git_history'],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();
    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// AC4: NEGATIVE admission (hard-fail proof) — catalog missing git_history + config
//       requiring it → CALLABILITY violation naming git_history at startup
// ---------------------------------------------------------------------------

describe('AC4 (cim5): NEGATIVE admission — missing git_history catalog entry throws CALLABILITY violation', () => {
  it('throws naming git_history when the BUILTIN_TOOL entry is absent from catalog', () => {
    // Build a catalog that deliberately excludes git_history by filtering it out.
    const fullCatalog = emptyCatalog();
    const entriesWithoutGitHistory = fullCatalog.entries.filter(
      (e) => e.name !== GIT_HISTORY_TOOL_NAME,
    );
    const reducedCatalog = new ToolSurfaceCatalog(entriesWithoutGitHistory);

    const config = configRequiringGitHistory();

    let threw = false;
    let msg = '';
    try {
      validateRequiredToolContract(config, reducedCatalog, emptyRegistry);
    } catch (err) {
      threw = true;
      msg = err instanceof Error ? err.message : String(err);
    }

    expect(threw, 'validateRequiredToolContract must throw when git_history is absent').toBe(true);
    expect(msg).toContain('git_history');
    // The violation must be CALLABILITY (not a verifier or schema violation).
    expect(msg).toMatch(/CALLABILITY|admissible|not.*admissible|callable/i);
  });
});

// ---------------------------------------------------------------------------
// AC5: RTK/evidence-contract — PASSED run produces a canonical ToolEvidenceHandle
//       that gitHistoryVerify validates to PASS.
// ---------------------------------------------------------------------------

describe('AC5 (cim5): RTK/evidence-contract — canonical PASSED handle validates to PASS through gitHistoryVerify', () => {
  it('a real PASSED run produces a handle that gitHistoryVerify accepts (end-to-end)', async () => {
    await withTempDir(async (dir) => {
      // Set up a minimal git repo so git_history runs successfully.
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(repo);
      const env = { cwd: repo };
      await execFileAsync('git', ['init', '-q'], env);
      await execFileAsync('git', ['config', 'user.email', 't@t.dev'], env);
      await execFileAsync('git', ['config', 'user.name', 'Tester'], env);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
      await execFileAsync('git', ['add', 'a.txt'], env);
      await execFileAsync('git', ['commit', '-q', '-m', 'init'], env);

      const outDir = path.join(dir, 'out');

      await withEnvVars({
        PI_WORKTREE_PATH: repo,
        PI_TOOL_OUTPUT_DIR: outDir,
        PI_TOOL_OUTPUT_FILE: undefined,
        PI_BEAD_ID: 'cim5-bead',
        PI_STATE_ID: 'Planning',
        PI_ACTION_ID: 'review',
        PI_TOOL_INVOCATION_ID: 'cim5-inv-001',
      }, async () => {
        const result = await runGitHistory(['log']);

        // The run must succeed.
        expect(result.status).toBe('PASSED');
        expect(result.evidenceHandle).toBeDefined();

        const handle = result.evidenceHandle!;

        // The handle carries the full canonical contract.
        expect(handle.runStatus).toBe('PASSED');
        expect(handle.toolName).toBe(GIT_HISTORY_TOOL_NAME);
        expect(typeof handle.invocationId).toBe('string');
        expect(handle.invocationId.length).toBeGreaterThan(0);
        expect(typeof handle.semanticArtifactPath).toBe('string');
        expect(fs.existsSync(handle.semanticArtifactPath!)).toBe(true);
        expect(handle.semanticArtifactPath!.startsWith(handle.toolOutputRoot)).toBe(true);

        // Build a VerifyContext from the real evidenceHandle and assert PASS.
        const ctx = {
          beadId: 'cim5-bead',
          stateId: 'Planning',
          actionId: 'review',
          writeSet: [],
          artifacts: {},
          evidenceHandles: { [GIT_HISTORY_TOOL_NAME]: handle as VerifyEvidenceHandle },
        };
        const verifyResult = gitHistoryVerify(ctx);
        expect(verifyResult.verdict).toBe(VerifyVerdict.PASS);
        expect(
          verifyResult.reasons.some((r) => r.includes('canonical handle validated')),
        ).toBe(true);
      });
    });
  });

  it('a REJECTED handle (no output dir) does NOT verify to PASS', async () => {
    await withTempDir(async (dir) => {
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(repo);
      const env = { cwd: repo };
      await execFileAsync('git', ['init', '-q'], env);
      await execFileAsync('git', ['config', 'user.email', 't@t.dev'], env);
      await execFileAsync('git', ['config', 'user.name', 'Tester'], env);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'hi\n');
      await execFileAsync('git', ['add', 'a.txt'], env);
      await execFileAsync('git', ['commit', '-q', '-m', 'init'], env);

      await withEnvVars({
        PI_WORKTREE_PATH: repo,
        PI_TOOL_OUTPUT_DIR: undefined,
        PI_TOOL_OUTPUT_FILE: undefined,
        PI_TOOL_TMP_DIR: undefined,
      }, async () => {
        const result = await runGitHistory(['log']);
        expect(result.status).toBe('REJECTED');
        expect(result.evidenceHandle).toBeDefined();

        const handle = result.evidenceHandle!;
        const ctx = {
          beadId: 'cim5-bead',
          stateId: 'Planning',
          actionId: 'review',
          writeSet: [],
          artifacts: {},
          evidenceHandles: { [GIT_HISTORY_TOOL_NAME]: handle as VerifyEvidenceHandle },
        };
        const verifyResult = gitHistoryVerify(ctx);
        expect(verifyResult.verdict).not.toBe(VerifyVerdict.PASS);
        expect(verifyResult.verdict).toBe(VerifyVerdict.FAIL);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// AC6: pre_signal_audit / WorkerRunController distinction
//
// Two distinct failure paths:
//   PATH A (runtime): tool registered in catalog + no event in store →
//     runVerifierGate returns VerifierGateBlockKind.TOOL_NOT_INVOKED
//     (WorkerRunController.ts:436-439 maps to RequiredToolAuditState.NEVER_INVOKED)
//
//   PATH B (startup admission): tool absent from catalog + config requires it →
//     validateRequiredToolContract throws CALLABILITY before any worker token spend
//
// The test documents that these are SEPARATE, DISTINCT outcomes.
// ---------------------------------------------------------------------------

describe('AC6 (cim5): pre_signal_audit vs startup-admission distinction for git_history', () => {
  it('PATH A (runtime): registered-but-not-run git_history → VerifierGateBlockKind.TOOL_NOT_INVOKED', async () => {
    // git_history IS in the built-in catalog (callable), but we do NOT record any
    // tool-result event in the store → runVerifierGate returns TOOL_NOT_INVOKED.
    const store = new FakeToolResultStore();
    // No event added — tool was never invoked.

    const ctx = {
      beadId: 'cim5-bead',
      stateId: 'Planning',
      actionId: 'review',
      writeSet: [],
      artifacts: {},
    };
    const result = await runVerifierGate(ctx, [GIT_HISTORY_TOOL_NAME], store);

    expect(result.pass).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].tool).toBe(GIT_HISTORY_TOOL_NAME);
    // This is the RUNTIME path (tool didn't run this attempt).
    expect(result.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_NOT_INVOKED);
  });

  it('PATH B (startup): catalog missing git_history + config requires it → admission throws (CALLABILITY)', () => {
    // Remove git_history from the catalog to simulate "not registered".
    const fullCatalog = emptyCatalog();
    const reducedCatalog = new ToolSurfaceCatalog(
      fullCatalog.entries.filter((e) => e.name !== GIT_HISTORY_TOOL_NAME),
    );
    const config = configRequiringGitHistory();

    // This is the STARTUP ADMISSION path — throws before any worker token spend.
    expect(() => {
      validateRequiredToolContract(config, reducedCatalog, emptyRegistry);
    }).toThrow(/git_history/);
  });

  it('PATH A and PATH B are distinct: TOOL_NOT_INVOKED ≠ admission-time CALLABILITY throw', async () => {
    // Path A: catalog has git_history (runtime gate fires with TOOL_NOT_INVOKED).
    const store = new FakeToolResultStore();
    const gateResult = await runVerifierGate(
      { beadId: 'cim5-bead', stateId: 'Planning', actionId: 'review', writeSet: [], artifacts: {} },
      [GIT_HISTORY_TOOL_NAME],
      store,
    );
    expect(gateResult.failures[0].kind).toBe(VerifierGateBlockKind.TOOL_NOT_INVOKED);

    // Path B: catalog missing git_history (startup admission throws, never reaches runtime).
    const reducedCatalog = new ToolSurfaceCatalog(
      emptyCatalog().entries.filter((e) => e.name !== GIT_HISTORY_TOOL_NAME),
    );
    let admissionThrew = false;
    try {
      validateRequiredToolContract(configRequiringGitHistory(), reducedCatalog, emptyRegistry);
    } catch {
      admissionThrew = true;
    }
    expect(admissionThrew).toBe(true);

    // The two outcomes are structurally different:
    // Path A: pass===false, failures[0].kind===TOOL_NOT_INVOKED (runtime struct)
    // Path B: Error thrown at startup (no VerifierGateResult object exists)
    expect(gateResult.pass).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// AC7: unknown non-callable requiredTool names fail validation;
//       valid built-ins including git_history do not.
// ---------------------------------------------------------------------------

describe('AC7 (cim5): unknown/non-callable tool names fail; git_history and valid built-ins pass', () => {
  it('throws for a config requiring an unknown tool name', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'Planning', worktreePolicy: { default: 'always' } },
      states: {
        Planning: {
          identity: { role: 'Planner', expertise: 'x', constraints: [] },
          baseInstructions: 'Plan.',
          requiredTools: ['definitely_not_a_tool'],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).toThrow(/definitely_not_a_tool/);
  });

  it('does NOT throw when only git_history is in requiredTools', () => {
    const config = configRequiringGitHistory();
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).not.toThrow();
  });

  it('does NOT throw for a config with multiple valid built-ins including git_history', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'Planning', worktreePolicy: { default: 'always' } },
      states: {
        Planning: {
          identity: { role: 'Planner', expertise: 'x', constraints: [] },
          baseInstructions: 'Plan.',
          // git_history + tick_items are both valid callable built-ins.
          requiredTools: ['git_history', 'tick_items'],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();

    expect(() => {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    }).not.toThrow();
  });

  it('throws for a mixed config (valid git_history + invalid unknown tool)', () => {
    const config: HarnessConfig = {
      version: 1,
      settings: { startState: 'Planning', worktreePolicy: { default: 'always' } },
      states: {
        Planning: {
          identity: { role: 'Planner', expertise: 'x', constraints: [] },
          baseInstructions: 'Plan.',
          requiredTools: ['git_history', 'completely_nonexistent_tool'],
          actions: [],
          transitions: {},
        },
      },
      tools: [],
    } as unknown as HarnessConfig;
    const catalog = emptyCatalog();

    let threw = false;
    let msg = '';
    try {
      validateRequiredToolContract(config, catalog, emptyRegistry);
    } catch (err) {
      threw = true;
      msg = err instanceof Error ? err.message : String(err);
    }

    expect(threw).toBe(true);
    expect(msg).toContain('completely_nonexistent_tool');
    // git_history is valid, so it must NOT appear in the error message.
    expect(msg).not.toContain('git_history');
  });
});
