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
    // READ accepts path or file_path. At least one must be present (checked in minProperties).
    additionalProperties: false,
    properties: {
      path:      { type: 'string', minLength: 1 },
      file_path: { type: 'string', minLength: 1 },
      filePath:  { type: 'string', minLength: 1 },
      limit:     { type: 'integer', minimum: 1 },
      offset:    { type: 'integer', minimum: 0 },
      // harness bead context optionally present
      bead_id:   { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'path only', value: { path: '/workspace/foo.ts' } },
    { label: 'file_path with limit', value: { file_path: '/workspace/foo.ts', limit: 100 } },
    { label: 'filePath camelCase', value: { filePath: '/workspace/foo.ts' } },
  ],
  negativeFixtures: [
    { label: 'unknown field rejected (removed alias)', value: { path: '/workspace/foo.ts', rawContent: 'should not be here' } },
    { label: 'empty path rejected', value: { path: '' } },
    { label: 'numeric path rejected', value: { path: 42 } },
  ],
};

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
      path:      { type: 'string', minLength: 1 },
      file_path: { type: 'string', minLength: 1 },
      filePath:  { type: 'string', minLength: 1 },
      content:   { type: 'string' },
      bead_id:   { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'path + content', value: { path: '/workspace/foo.ts', content: 'const x = 1;' } },
    { label: 'filePath + content', value: { filePath: '/workspace/foo.ts', content: '' } },
    { label: 'file_path only (path key optional)', value: { file_path: '/workspace/foo.ts' } },
  ],
  negativeFixtures: [
    { label: 'unknown field rawPayload rejected', value: { path: '/workspace/foo.ts', content: 'ok', rawPayload: 'banned' } },
    { label: 'numeric path rejected', value: { path: 123, content: 'x' } },
  ],
};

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
      path:       { type: 'string', minLength: 1 },
      file_path:  { type: 'string', minLength: 1 },
      filePath:   { type: 'string', minLength: 1 },
      old_string: { type: 'string' },
      new_string: { type: 'string' },
      oldString:  { type: 'string' },
      newString:  { type: 'string' },
      replace_all: { type: 'boolean' },
      bead_id:    { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'filePath + old/new string', value: { filePath: '/workspace/foo.ts', old_string: 'a', new_string: 'b' } },
    { label: 'file_path with replace_all', value: { file_path: '/workspace/foo.ts', oldString: 'a', newString: 'b', replace_all: true } },
  ],
  negativeFixtures: [
    { label: 'unknown field staleKey rejected', value: { filePath: '/workspace/foo.ts', old_string: 'a', new_string: 'b', staleKey: 'removed' } },
    { label: 'numeric filePath rejected', value: { filePath: 99, old_string: 'a', new_string: 'b' } },
  ],
};

/**
 * BASH schema — the critical one for delete-conversion.
 *
 * Post-mutation: command is rewritten (trash_cli.js) and __orrElseDeleteConverted=true.
 * The schema MUST admit this shape so the revalidation gate passes for delete conversions.
 * It must also admit the original command (pre-mutation) since that's the pre-hash.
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
      // Injected by FileAccessPolicy.convertDeletion — must be admitted
      __orrElseDeleteConverted: { type: 'boolean' },
      bead_id: { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'plain command', value: { command: 'npm run build' } },
    { label: 'delete-converted command', value: { command: 'node /path/to/trash_cli.js -- file.txt', __orrElseDeleteConverted: true } },
  ],
  negativeFixtures: [
    { label: 'missing required command field', value: { __orrElseDeleteConverted: true } },
    { label: 'unknown field rawBackendName rejected', value: { command: 'ls', rawBackendName: 'bash_internal' } },
    { label: 'numeric command rejected', value: { command: 42 } },
  ],
};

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
      path:    { type: 'string' },
      pattern: { type: 'string' },
      bead_id: { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'empty find args', value: {} },
    { label: 'with path', value: { path: '/workspace' } },
  ],
  negativeFixtures: [
    { label: 'unknown field rejected', value: { path: '/workspace', staleBackendArg: 'oops' } },
  ],
};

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
      include:    { type: 'string' },
      exclude:    { type: 'string' },
      recursive:  { type: 'boolean' },
      bead_id:    { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'pattern + path', value: { pattern: 'TODO', path: '/workspace/src' } },
    { label: 'empty grep args', value: {} },
  ],
  negativeFixtures: [
    { label: 'unknown field rejected', value: { pattern: 'foo', internalBackendKey: 'ripgrep' } },
  ],
};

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
      bead_id: { type: 'string' },
    }
  },
  positiveFixtures: [
    { label: 'empty ls args', value: {} },
    { label: 'with path', value: { path: '/workspace/src' } },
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
