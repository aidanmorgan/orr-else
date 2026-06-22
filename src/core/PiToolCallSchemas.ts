/**
 * PiToolCallSchemas — admitted Pi-tool-call-input schemas (dsm2.8).
 *
 * PURPOSE
 * -------
 * Registers a dedicated admitted schema set for Pi-tool-call inputs at the
 * TOOL_CALL observer boundary in PiObservers.ts.
 *
 * DESIGN NUANCE
 * -------------
 * The catalog binds callSchemaId=TS_PROJECT_TOOL_CALL_ARGS to NATIVE_PI_TOOL
 * entries (ToolSurfaceCatalog.ts). That schema is CLOSED to
 * {arguments,cwd,bead_id,state_id,action_id} and does NOT model native Pi inputs
 * ({path},{command},{filePath,content}). Reusing it at the observer boundary would
 * reject every native call and break the live delete-conversion flow.
 *
 * This module introduces a dedicated admitted schema set per native tool name plus
 * a generic observed-extension envelope registered in SchemaRegistry and resolved
 * per tool at the observer — NOT TS_PROJECT_TOOL_CALL_ARGS.
 *
 * SCHEMAS
 * -------
 * harness.pi.toolCall.read   — READ {path|file_path, limit?, offset?}
 * harness.pi.toolCall.write  — WRITE {path|file_path|filePath, content?, ...}
 * harness.pi.toolCall.edit   — EDIT {path|file_path|filePath, old_string?, new_string?, ...}
 * harness.pi.toolCall.bash   — BASH {command, __orrElseDeleteConverted?}
 * harness.pi.toolCall.find   — FIND {path?}
 * harness.pi.toolCall.grep   — GREP {pattern?, path?}
 * harness.pi.toolCall.ls     — LS {path?}
 * harness.pi.toolCall.mcp    — MCP (open envelope)
 * harness.pi.toolCall.native — generic NATIVE_PI_TOOL / EXTENSION_TOOL envelope
 *
 * All schemas declare unknownPropertyPolicy per dsm2.2 policy. The BASH schema
 * is the critical one: it must admit the post-mutation rewritten command +
 * __orrElseDeleteConverted boolean while rejecting stale/missing required fields.
 *
 * REGISTERED AT IMPORT TIME — side-effect import triggers registration.
 */

import { schemaRegistry, TOOL_SCHEMA_BOUNDARY_IDS, type SchemaRegistryEntry } from './SchemaRegistry.js';
import { NativePiToolName } from '../constants/infra.js';

// ---------------------------------------------------------------------------
// Schema IDs
// ---------------------------------------------------------------------------

/**
 * Canonical schema ids for the admitted Pi-tool-call-input boundary (dsm2.8).
 *
 * Registered by this module at import time.
 * Resolved per tool name via resolvePiToolCallSchemaId().
 */
export const PiToolCallSchemaId = {
  READ:    'harness.pi.toolCall.read',
  WRITE:   'harness.pi.toolCall.write',
  EDIT:    'harness.pi.toolCall.edit',
  BASH:    'harness.pi.toolCall.bash',
  FIND:    'harness.pi.toolCall.find',
  GREP:    'harness.pi.toolCall.grep',
  LS:      'harness.pi.toolCall.ls',
  MCP:     'harness.pi.toolCall.mcp',
  /** Generic envelope for EXTENSION_TOOL / unknown observed tool inputs. */
  NATIVE:  'harness.pi.toolCall.native',
} as const;

export type PiToolCallSchemaId = typeof PiToolCallSchemaId[keyof typeof PiToolCallSchemaId];

/**
 * Resolve the admitted Pi-tool-call-input schema id for an observed tool name.
 *
 * Native Pi tools resolve to their per-tool schema. EXTENSION_TOOL / unknown
 * observed tools resolve to the generic native envelope (open) schema.
 */
export function resolvePiToolCallSchemaId(toolName: string): PiToolCallSchemaId {
  switch (toolName) {
    case NativePiToolName.READ:  return PiToolCallSchemaId.READ;
    case NativePiToolName.WRITE: return PiToolCallSchemaId.WRITE;
    case NativePiToolName.EDIT:  return PiToolCallSchemaId.EDIT;
    case NativePiToolName.BASH:  return PiToolCallSchemaId.BASH;
    case NativePiToolName.FIND:  return PiToolCallSchemaId.FIND;
    case NativePiToolName.GREP:  return PiToolCallSchemaId.GREP;
    case NativePiToolName.LS:    return PiToolCallSchemaId.LS;
    case NativePiToolName.MCP:   return PiToolCallSchemaId.MCP;
    default:                     return PiToolCallSchemaId.NATIVE;
  }
}

// ---------------------------------------------------------------------------
// Schema definitions
// ---------------------------------------------------------------------------

/**
 * READ schema.
 *
 * Real Pi read shape (from @earendil-works/pi-coding-agent dist/core/tools/read.d.ts):
 *   { path: string, offset?: number, limit?: number }
 *
 * Pi emits only the `path` key (not `file_path` or `filePath`).
 */
const readSchema: SchemaRegistryEntry = {
  id: PiToolCallSchemaId.READ,
  version: '1.0.0',
  owner: 'src/core/PiToolCallSchemas.ts',
  replayPolicy: 'BEST_EFFORT',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  unknownPropertyPolicy: 'closed',
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      path:    { type: 'string', minLength: 1 },
      limit:   { type: 'number', minimum: 1 },
      offset:  { type: 'number', minimum: 0 },
      // harness bead context optionally present
      bead_id: { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'path only', value: { path: '/workspace/foo.ts' } },
    { label: 'path with limit', value: { path: '/workspace/foo.ts', limit: 100 } },
    { label: 'path with offset and limit', value: { path: '/workspace/foo.ts', offset: 50, limit: 100 } },
  ],
  negativeFixtures: [
    { label: 'unknown field rejected', value: { path: '/workspace/foo.ts', rawContent: 'should not be here' } },
    { label: 'empty path rejected', value: { path: '' } },
    { label: 'numeric path rejected', value: { path: 42 } },
    { label: 'file_path alias not admitted (Pi uses path only)', value: { file_path: '/workspace/foo.ts' } },
  ],
};

/**
 * WRITE schema.
 *
 * Real Pi write shape (from @earendil-works/pi-coding-agent dist/core/tools/write.d.ts):
 *   { path: string, content: string }
 *
 * Pi emits only `path` + `content` (not `file_path` or `filePath`).
 */
const writeSchema: SchemaRegistryEntry = {
  id: PiToolCallSchemaId.WRITE,
  version: '1.0.0',
  owner: 'src/core/PiToolCallSchemas.ts',
  replayPolicy: 'BEST_EFFORT',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  unknownPropertyPolicy: 'closed',
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      path:    { type: 'string', minLength: 1 },
      content: { type: 'string' },
      bead_id: { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'path + content', value: { path: '/workspace/foo.ts', content: 'const x = 1;' } },
    { label: 'path + empty content', value: { path: '/workspace/foo.ts', content: '' } },
  ],
  negativeFixtures: [
    { label: 'unknown field rawPayload rejected', value: { path: '/workspace/foo.ts', content: 'ok', rawPayload: 'banned' } },
    { label: 'numeric path rejected', value: { path: 123, content: 'x' } },
    { label: 'file_path alias not admitted (Pi uses path only)', value: { file_path: '/workspace/foo.ts', content: 'x' } },
  ],
};

/**
 * EDIT schema.
 *
 * Real Pi edit shape (from @earendil-works/pi-coding-agent dist/core/tools/edit.d.ts):
 *   { path: string, edits: Array<{ oldText: string, newText: string }> }
 *
 * Pi emits `path` + `edits` array (not `old_string`/`new_string`/`oldString`/`newString`).
 */
const editSchema: SchemaRegistryEntry = {
  id: PiToolCallSchemaId.EDIT,
  version: '1.0.0',
  owner: 'src/core/PiToolCallSchemas.ts',
  replayPolicy: 'BEST_EFFORT',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  unknownPropertyPolicy: 'closed',
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      path:    { type: 'string', minLength: 1 },
      edits: {
        type: 'array',
        items: {
          type: 'object',
          required: ['oldText', 'newText'],
          additionalProperties: false,
          properties: {
            oldText: { type: 'string' },
            newText: { type: 'string' },
          },
        },
      },
      bead_id: { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'path + edits array', value: { path: '/workspace/foo.ts', edits: [{ oldText: 'a', newText: 'b' }] } },
    { label: 'path + multiple edits', value: { path: '/workspace/foo.ts', edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }] } },
    { label: 'path + empty edits', value: { path: '/workspace/foo.ts', edits: [] } },
  ],
  negativeFixtures: [
    { label: 'unknown field staleKey rejected', value: { path: '/workspace/foo.ts', edits: [], staleKey: 'removed' } },
    { label: 'old_string alias not admitted (Pi uses edits array)', value: { path: '/workspace/foo.ts', old_string: 'a', new_string: 'b' } },
    { label: 'numeric path rejected', value: { path: 99, edits: [] } },
  ],
};

/**
 * BASH schema — the critical one for delete-conversion.
 *
 * Real Pi bash shape (from @earendil-works/pi-coding-agent dist/core/tools/bash.d.ts):
 *   { command: string, timeout?: number }
 *
 * Post-mutation: command is rewritten (trash_cli.js) and __orrElseDeleteConverted=true.
 * The schema MUST admit this shape so the revalidation gate passes for delete conversions.
 * It must also admit the original command (pre-mutation) since that's the pre-hash.
 * The `timeout` field is admitted because Pi emits it on legitimate bash calls.
 */
const bashSchema: SchemaRegistryEntry = {
  id: PiToolCallSchemaId.BASH,
  version: '1.0.0',
  owner: 'src/core/PiToolCallSchemas.ts',
  replayPolicy: 'BEST_EFFORT',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  unknownPropertyPolicy: 'closed',
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['command'],
    additionalProperties: false,
    properties: {
      command: { type: 'string', minLength: 1 },
      // Pi bash schema optional field: timeout in milliseconds
      timeout: { type: 'number', minimum: 0 },
      // Injected by FileAccessPolicy.convertDeletion — must be admitted
      __orrElseDeleteConverted: { type: 'boolean' },
      bead_id: { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'plain command', value: { command: 'npm run build' } },
    { label: 'command with timeout', value: { command: 'echo hi', timeout: 10000 } },
    { label: 'command with zero timeout', value: { command: 'echo hi', timeout: 0 } },
    { label: 'delete-converted command', value: { command: 'node /path/to/trash_cli.js -- file.txt', __orrElseDeleteConverted: true } },
  ],
  negativeFixtures: [
    { label: 'missing required command field', value: { __orrElseDeleteConverted: true } },
    { label: 'unknown field rawBackendName rejected', value: { command: 'ls', rawBackendName: 'bash_internal' } },
    { label: 'numeric command rejected', value: { command: 42 } },
    { label: 'negative timeout rejected', value: { command: 'ls', timeout: -1 } },
  ],
};

/**
 * FIND schema.
 *
 * Real Pi find shape (from @earendil-works/pi-coding-agent dist/core/tools/find.d.ts):
 *   { pattern: string, path?: string, limit?: number }
 *
 * `pattern` is required by Pi; `path` and `limit` are optional.
 */
const findSchema: SchemaRegistryEntry = {
  id: PiToolCallSchemaId.FIND,
  version: '1.0.0',
  owner: 'src/core/PiToolCallSchemas.ts',
  replayPolicy: 'BEST_EFFORT',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  unknownPropertyPolicy: 'closed',
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      pattern: { type: 'string' },
      path:    { type: 'string' },
      limit:   { type: 'number', minimum: 1 },
      bead_id: { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'pattern only', value: { pattern: '*.ts' } },
    { label: 'pattern with path', value: { pattern: '*.ts', path: '/workspace' } },
    { label: 'pattern with path and limit', value: { pattern: '*.ts', path: '/workspace', limit: 50 } },
  ],
  negativeFixtures: [
    { label: 'unknown field rejected', value: { pattern: '*.ts', staleBackendArg: 'oops' } },
  ],
};

/**
 * GREP schema.
 *
 * Real Pi grep shape (from @earendil-works/pi-coding-agent dist/core/tools/grep.d.ts):
 *   { pattern: string, path?: string, glob?: string, ignoreCase?: boolean,
 *     literal?: boolean, context?: number, limit?: number }
 *
 * `pattern` is required; all other fields are optional.
 */
const grepSchema: SchemaRegistryEntry = {
  id: PiToolCallSchemaId.GREP,
  version: '1.0.0',
  owner: 'src/core/PiToolCallSchemas.ts',
  replayPolicy: 'BEST_EFFORT',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  unknownPropertyPolicy: 'closed',
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      pattern:    { type: 'string' },
      path:       { type: 'string' },
      glob:       { type: 'string' },
      ignoreCase: { type: 'boolean' },
      literal:    { type: 'boolean' },
      context:    { type: 'number', minimum: 0 },
      limit:      { type: 'number', minimum: 1 },
      bead_id:    { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'pattern + path', value: { pattern: 'TODO', path: '/workspace/src' } },
    { label: 'pattern with glob and ignoreCase', value: { pattern: 'foo', glob: '*.ts', ignoreCase: true } },
    { label: 'pattern with context and limit', value: { pattern: 'bar', context: 3, limit: 50 } },
    { label: 'pattern with literal flag', value: { pattern: 'foo.bar', literal: true } },
  ],
  negativeFixtures: [
    { label: 'unknown field rejected', value: { pattern: 'foo', internalBackendKey: 'ripgrep' } },
    { label: 'include alias not admitted (Pi uses glob)', value: { pattern: 'foo', include: '*.ts' } },
  ],
};

/**
 * LS schema.
 *
 * Real Pi ls shape (from @earendil-works/pi-coding-agent dist/core/tools/ls.d.ts):
 *   { path?: string, limit?: number }
 *
 * Both fields are optional.
 */
const lsSchema: SchemaRegistryEntry = {
  id: PiToolCallSchemaId.LS,
  version: '1.0.0',
  owner: 'src/core/PiToolCallSchemas.ts',
  replayPolicy: 'BEST_EFFORT',
  compatibilityPolicy: 'ADDITIVE_ONLY',
  unknownPropertyPolicy: 'closed',
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      path:    { type: 'string' },
      limit:   { type: 'number', minimum: 1 },
      bead_id: { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'empty ls args', value: {} },
    { label: 'with path', value: { path: '/workspace/src' } },
    { label: 'with path and limit', value: { path: '/workspace/src', limit: 100 } },
  ],
  negativeFixtures: [
    { label: 'unknown field rejected', value: { path: '/workspace', staleFlag: '--all' } },
  ],
};

/**
 * MCP schema — open extension envelope.
 *
 * MCP tool inputs are provider-defined; we cannot enumerate them. This schema
 * admits any object and is explicitly declared as named_extension_map to pass
 * the dsm2.2 conformance lint.
 */
const mcpSchema: SchemaRegistryEntry = {
  id: PiToolCallSchemaId.MCP,
  version: '1.0.0',
  owner: 'src/core/PiToolCallSchemas.ts',
  replayPolicy: 'BEST_EFFORT',
  compatibilityPolicy: 'FULL_COMPATIBLE',
  // Open by design: MCP inputs are provider-defined extension maps.
  unknownPropertyPolicy: {
    kind: 'named_extension_map',
    valueSchemaId: PiToolCallSchemaId.MCP,
    replayImpact: 'BEST_EFFORT',
  },
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: true, // unknownPropertyPolicy: named_extension_map — MCP inputs are open by design
  },
  positiveFixtures: [
    { label: 'empty MCP args', value: {} },
    { label: 'MCP with arbitrary provider fields', value: { server: 'my-mcp', tool: 'search', query: 'foo' } },
  ],
  negativeFixtures: [
    { label: 'non-object rejected', value: 'not-an-object' },
  ],
};

/**
 * Generic native / extension-tool envelope.
 *
 * EXTENSION_TOOL and unknown observed tool inputs are provider-defined.
 * This schema admits any object. Declared as named_extension_map.
 */
const nativeEnvelopeSchema: SchemaRegistryEntry = {
  id: PiToolCallSchemaId.NATIVE,
  version: '1.0.0',
  owner: 'src/core/PiToolCallSchemas.ts',
  replayPolicy: 'BEST_EFFORT',
  compatibilityPolicy: 'FULL_COMPATIBLE',
  // Open by design: extension/native tool inputs are provider-defined.
  unknownPropertyPolicy: {
    kind: 'named_extension_map',
    valueSchemaId: PiToolCallSchemaId.NATIVE,
    replayImpact: 'BEST_EFFORT',
  },
  jsonSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: true, // unknownPropertyPolicy: named_extension_map — extension tool inputs are open by design
  },
  positiveFixtures: [
    { label: 'empty native args', value: {} },
    { label: 'native tool with arbitrary fields', value: { action: 'run', target: '/workspace/test.py' } },
  ],
  negativeFixtures: [
    { label: 'non-object rejected', value: null },
  ],
};

// ---------------------------------------------------------------------------
// Register at import time
// ---------------------------------------------------------------------------

(function registerPiToolCallSchemas(): void {
  const schemas = [readSchema, writeSchema, editSchema, bashSchema, findSchema, grepSchema, lsSchema, mcpSchema, nativeEnvelopeSchema];
  for (const schema of schemas) {
    if (!schemaRegistry.has(schema.id)) {
      schemaRegistry.register(schema);
    }
  }
})();

// ---------------------------------------------------------------------------
// PI_TOOL_CALL_SCHEMA_IDS — inventory set for TOOL_SCHEMA_BOUNDARY_IDS
//
// These ids must be added to TOOL_SCHEMA_BOUNDARY_IDS in SchemaRegistry.ts
// so the anti-drift/startup lint covers them. This export makes the ids
// discoverable for the test that validates the inventory.
// ---------------------------------------------------------------------------

export const PI_TOOL_CALL_SCHEMA_IDS: ReadonlySet<string> = new Set<string>(
  Object.values(PiToolCallSchemaId)
);

// Extend the shared boundary inventory so the startup lint covers these schemas.
// TOOL_SCHEMA_BOUNDARY_IDS is a ReadonlySet; we cast to bypass readonly for the
// extension pattern used by HandoffSchemas.ts (same approach).
(TOOL_SCHEMA_BOUNDARY_IDS as Set<string>).add(PiToolCallSchemaId.READ);
(TOOL_SCHEMA_BOUNDARY_IDS as Set<string>).add(PiToolCallSchemaId.WRITE);
(TOOL_SCHEMA_BOUNDARY_IDS as Set<string>).add(PiToolCallSchemaId.EDIT);
(TOOL_SCHEMA_BOUNDARY_IDS as Set<string>).add(PiToolCallSchemaId.BASH);
(TOOL_SCHEMA_BOUNDARY_IDS as Set<string>).add(PiToolCallSchemaId.FIND);
(TOOL_SCHEMA_BOUNDARY_IDS as Set<string>).add(PiToolCallSchemaId.GREP);
(TOOL_SCHEMA_BOUNDARY_IDS as Set<string>).add(PiToolCallSchemaId.LS);
(TOOL_SCHEMA_BOUNDARY_IDS as Set<string>).add(PiToolCallSchemaId.MCP);
(TOOL_SCHEMA_BOUNDARY_IDS as Set<string>).add(PiToolCallSchemaId.NATIVE);
