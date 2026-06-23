/**
 * pi-experiment-ixtf — project-tool operations canonicalization tests.
 *
 * Covers:
 *  1. Config admission: object alias-table operations form is rejected at load time.
 *  2. Runtime: raw get_file_context name rejected when not in canonical array.
 *  3. Runtime: python_lsp raw-name rejection.
 *  4. Runtime: git_history raw-name rejection.
 *  5. Runtime: canonical happy path — exact array member is accepted.
 *  6. Cerdiwen end-to-end: real harness.yaml admits cleanly through alias-rejecting ConfigLoader.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { ConfigValidator } from '../src/core/ConfigValidator.js';
import { executeConfiguredProjectTool } from '../src/plugins/projectTools.js';
import { EventStore } from '../src/core/EventStore.js';
import { ToolCallPathFactory } from '../src/core/ToolCallPathFactory.js';
import { ProjectToolType, ToolResultStatus } from '../src/constants/domain.js';
import type { ProjectMcpToolConfig } from '../src/core/domain/StateModels.js';
import type { ProjectToolBackpressure } from '../src/core/RuntimeServices.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function writeMcpConfig(projectRoot: string): void {
  const mcpDir = path.join(projectRoot, '.pi', 'mcp');
  fs.mkdirSync(mcpDir, { recursive: true });
  fs.writeFileSync(path.join(mcpDir, 'config.json'), JSON.stringify({ mcpServers: {} }));
}

function writeMinimalHarnessConfig(projectRoot: string): void {
  fs.writeFileSync(path.join(projectRoot, 'harness.yaml'), `
settings:
  startState: Planning
  eventStore:
    enabled: true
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
      - id: a1
        type: prompt
    transitions: { SUCCESS: "completed", FAILURE: "Planning" }
`);
}

/**
 * Minimal execution context for executeConfiguredProjectTool runtime tests.
 * No actual server — operation rejection happens before any server connection.
 */
function makeRuntimeContext(tempRoot: string): {
  eventStore: EventStore;
  pathFactory: ToolCallPathFactory;
  ctx: any;
  backpressure: ProjectToolBackpressure;
  tempWorktree: string;
} {
  writeMinimalHarnessConfig(tempRoot);
  writeMcpConfig(tempRoot);
  const tempWorktree = path.join(tempRoot, 'worktrees', 'bd-1');
  fs.mkdirSync(tempWorktree, { recursive: true });
  const configLoader = new ConfigLoader(undefined, tempRoot);
  const eventStore = new EventStore(configLoader, undefined, undefined, tempRoot);
  eventStore.setSessionId(`test-ixtf-${process.pid}`);
  const pathFactory = new ToolCallPathFactory();
  const ctx: any = {
    config: configLoader.load(),
    extensionContext: { projectRoot: tempRoot, worktreePath: tempWorktree },
    toolSchemas: [],
    templateContext: { projectRoot: tempRoot, worktreePath: tempWorktree, beadId: 'bd-1', stateId: 'Planning', actionId: 'a1', toolName: 'test_tool' }
  };
  const backpressure: ProjectToolBackpressure = new Map();
  return { eventStore, pathFactory, ctx, backpressure, tempWorktree };
}

// ---------------------------------------------------------------------------
// 1. Config admission: object alias-table form is rejected
// ---------------------------------------------------------------------------

describe('config admission — object alias-table operations form is rejected', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ixtf-admission-')));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('ConfigValidator.validateProjectToolOperationsAreCanonical throws on object-form operations', () => {
    const validator = new ConfigValidator('/tmp');
    const configWithObjectOps = {
      tools: [
        {
          name: 'my_mcp_tool',
          type: ProjectToolType.MCP,
          server: 'my_server',
          operations: { search: 'chroma_search', list: 'chroma_list' }
        }
      ]
    };
    expect(() => validator.validateProjectToolOperationsAreCanonical(configWithObjectOps))
      .toThrow(/object alias-table form is no longer accepted/);
  });

  it('diagnostic names the alias keys and canonical values', () => {
    const validator = new ConfigValidator('/tmp');
    const configWithObjectOps = {
      tools: [
        {
          name: 'get_context',
          type: ProjectToolType.MCP,
          server: 'context_server',
          operations: { context: 'get_file_context' }
        }
      ]
    };
    let message = '';
    try {
      validator.validateProjectToolOperationsAreCanonical(configWithObjectOps);
    } catch (e) {
      message = String(e);
    }
    expect(message).toContain('"context"'); // alias key
    expect(message).toContain('"get_file_context"'); // canonical value
    expect(message).toContain('string array');
  });

  it('ConfigLoader.load() throws on harness.yaml with object-form operations', () => {
    fs.writeFileSync(path.join(tempRoot, 'harness.yaml'), `
settings:
  startState: Planning
  eventStore:
    enabled: true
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
      - id: a1
        type: prompt
    transitions: { SUCCESS: "completed", FAILURE: "Planning" }
tools:
  - name: my_mcp_tool
    type: mcp
    server: my_server
    exposureMode: hidden
    operations:
      search: chroma_search
      list: chroma_list
`);
    const loader = new ConfigLoader(undefined, tempRoot);
    expect(() => loader.load()).toThrow(/object alias-table form is no longer accepted/);
  });

  it('array-form operations are admitted cleanly', () => {
    const validator = new ConfigValidator('/tmp');
    const configWithArrayOps = {
      tools: [
        {
          name: 'my_mcp_tool',
          type: ProjectToolType.MCP,
          server: 'my_server',
          operations: ['chroma_search', 'chroma_list']
        }
      ]
    };
    expect(() => validator.validateProjectToolOperationsAreCanonical(configWithArrayOps)).not.toThrow();
  });

  it('tools without operations are admitted cleanly', () => {
    const validator = new ConfigValidator('/tmp');
    const configNoOps = {
      tools: [
        {
          name: 'my_mcp_tool',
          type: ProjectToolType.MCP,
          server: 'my_server'
        }
      ]
    };
    expect(() => validator.validateProjectToolOperationsAreCanonical(configNoOps)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2–4. Runtime: unknown/raw operation names are rejected before backend execution
// ---------------------------------------------------------------------------

describe('runtime operation rejection — unknown op names rejected before backend execution', () => {
  let tempRoot: string;
  let tempWorktree: string;
  let eventStore: EventStore;
  let pathFactory: ToolCallPathFactory;
  let ctx: any;
  let backpressure: ProjectToolBackpressure;

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ixtf-runtime-')));
    const rctx = makeRuntimeContext(tempRoot);
    tempWorktree = rctx.tempWorktree;
    eventStore = rctx.eventStore;
    pathFactory = rctx.pathFactory;
    ctx = rctx.ctx;
    backpressure = rctx.backpressure;
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('raw get_file_context rejected when operations: [canonical_op] and wrong name supplied', async () => {
    const tool: ProjectMcpToolConfig = {
      name: 'get_context_tool',
      type: ProjectToolType.MCP,
      server: 'context_server',
      operations: ['canonical_get_context']  // 'get_file_context' is NOT in the array
    };

    const result = await executeConfiguredProjectTool(
      eventStore, pathFactory, tool,
      { beadId: 'bd-1', stateId: 'Planning', actionId: 'a1', operation: 'get_file_context' },
      ctx, undefined, backpressure, tempRoot
    ) as Record<string, unknown>;

    expect(result.status).toBe(ToolResultStatus.REJECTED);
    expect(String(result.message)).toContain('unknown operation');
    expect(String(result.message)).toContain('"get_file_context"');
    expect(String(result.message)).toContain('"canonical_get_context"');
  });

  it('python_lsp raw backend name rejected when not in canonical array', async () => {
    const tool: ProjectMcpToolConfig = {
      name: 'python_lsp',
      type: ProjectToolType.MCP,
      server: 'python_lsp_server',
      operations: ['diagnostics', 'hover', 'completions']
    };

    const result = await executeConfiguredProjectTool(
      eventStore, pathFactory, tool,
      { beadId: 'bd-1', stateId: 'Planning', actionId: 'a1', operation: 'textDocument/hover' },
      ctx, undefined, backpressure, tempRoot
    ) as Record<string, unknown>;

    expect(result.status).toBe(ToolResultStatus.REJECTED);
    expect(String(result.message)).toContain('unknown operation');
    expect(String(result.message)).toContain('"textDocument/hover"');
  });

  it('git_history-style tool: raw git op name rejected when not in canonical array', async () => {
    const tool: ProjectMcpToolConfig = {
      name: 'git_history_mcp',
      type: ProjectToolType.MCP,
      server: 'git_server',
      operations: ['log', 'status', 'diff']
    };

    // 'git log' (space) is not a canonical member; 'LOG' (uppercase) is also not
    const result = await executeConfiguredProjectTool(
      eventStore, pathFactory, tool,
      { beadId: 'bd-1', stateId: 'Planning', actionId: 'a1', operation: 'LOG' },
      ctx, undefined, backpressure, tempRoot
    ) as Record<string, unknown>;

    expect(result.status).toBe(ToolResultStatus.REJECTED);
    expect(String(result.message)).toContain('unknown operation');
    expect(String(result.message)).toContain('"LOG"');
    // canonical ops are listed in the error
    expect(String(result.message)).toContain('"log"');
  });

  it('no first-op fallback: missing operation with configured ops → REJECTED (not first op)', async () => {
    const tool: ProjectMcpToolConfig = {
      name: 'bounded_tool',
      type: ProjectToolType.MCP,
      server: 'bounded_server',
      operations: ['search', 'list']
    };

    // No operation supplied — should be REJECTED (not fall through to 'search')
    const result = await executeConfiguredProjectTool(
      eventStore, pathFactory, tool,
      { beadId: 'bd-1', stateId: 'Planning', actionId: 'a1' },
      ctx, undefined, backpressure, tempRoot
    ) as Record<string, unknown>;

    expect(result.status).toBe(ToolResultStatus.REJECTED);
    expect(String(result.message)).toContain('unknown operation');
  });
});

// ---------------------------------------------------------------------------
// 5. Canonical happy path: exact array member is accepted (reaches server step)
// ---------------------------------------------------------------------------

describe('canonical happy path — exact array member passes operation resolution', () => {
  let tempRoot: string;
  let eventStore: EventStore;
  let pathFactory: ToolCallPathFactory;
  let ctx: any;
  let backpressure: ProjectToolBackpressure;

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ixtf-happy-')));
    const rctx = makeRuntimeContext(tempRoot);
    eventStore = rctx.eventStore;
    pathFactory = rctx.pathFactory;
    ctx = rctx.ctx;
    backpressure = rctx.backpressure;
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('canonical op passes operation resolution and fails only at server-not-found (not op rejection)', async () => {
    const tool: ProjectMcpToolConfig = {
      name: 'canonical_tool',
      type: ProjectToolType.MCP,
      server: 'nonexistent-server',
      operations: ['search']
    };

    const result = await executeConfiguredProjectTool(
      eventStore, pathFactory, tool,
      { beadId: 'bd-1', stateId: 'Planning', actionId: 'a1', operation: 'search' },
      ctx, undefined, backpressure, tempRoot
    ) as Record<string, unknown>;

    // REJECTED because server not found — not because of operation rejection.
    // The message must mention the server, not "unknown operation".
    expect(result.status).toBe(ToolResultStatus.REJECTED);
    expect(String(result.message || '')).toContain('nonexistent-server');
    expect(String(result.message || '')).not.toContain('unknown operation');
  });
});

// ---------------------------------------------------------------------------
// 6. Cerdiwen end-to-end: real harness.yaml admits cleanly
// ---------------------------------------------------------------------------

describe('cerdiwen harness.yaml admits cleanly through alias-rejecting ConfigLoader', () => {
  function findCerdiwenRoot(): string {
    const repoRoot = path.resolve(__dirname, '..');
    let devRoot = repoRoot;
    while (devRoot !== path.parse(devRoot).root) {
      if (fs.existsSync(path.join(devRoot, 'bankwest'))) break;
      devRoot = path.resolve(devRoot, '..');
    }
    return path.join(devRoot, 'bankwest', 'cerdiwen');
  }

  const CERDIWEN_ROOT = findCerdiwenRoot();
  const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');
  const cerdiwenExists = fs.existsSync(CERDIWEN_HARNESS_YAML);

  it.skipIf(!cerdiwenExists)('cerdiwen harness.yaml loads without alias-table rejection', () => {
    const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
    // If this throws, cerdiwen has object-form operations — which must be fixed.
    expect(() => loader.load()).not.toThrow();
  });

  it.skipIf(!cerdiwenExists)('cerdiwen has zero type:mcp tools (no operations to validate)', () => {
    const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
    const config = loader.load();
    const mcpTools = (config.tools || []).filter((t: any) => t.type === ProjectToolType.MCP);
    expect(mcpTools).toHaveLength(0);
  });
});
