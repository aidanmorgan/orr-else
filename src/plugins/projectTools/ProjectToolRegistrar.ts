/**
 * ProjectToolRegistrar — adapts ToolSurfaceCatalog PROJECT_TOOL descriptors
 * to Pi ExtensionAPI registerTool() definitions.
 *
 * pi-experiment-amq0.16
 *
 * DESIGN
 * ------
 * This module is the ONLY place in the project-tools plugin that imports from
 * the Pi SDK (@earendil-works/pi-coding-agent).  All execution concerns are
 * delegated to ProjectToolRunner (Pi-free).
 *
 * The ToolSurfaceCatalog (pi-experiment-amq0.15) is the SINGLE source of truth
 * for which project tools to register; this module does NOT rebuild a parallel
 * tool list — it reads PROJECT_TOOL entries from the catalog.
 *
 * MOVE NOTE
 * ---------
 * The registration body was moved verbatim from the old registerConfiguredProjectTools
 * implementation in src/plugins/projectTools.ts (which deleted it).  The change:
 *   - Iterates catalog.getToolEntries() for PROJECT_TOOL entries (instead of
 *     config.tools with a type !== EXTENSION guard) to consume the catalog
 *     as the single source of truth (amq0.15 contract).
 *   - Keeps config for the Pi registerTool parameter schemas (Type.Object),
 *     runtimeContext, and the frameworkRoot / namedRoots injection.
 *   - Calls executeConfiguredProjectTool from ProjectToolRunner (not from
 *     the old projectTools.ts location which no longer has the body).
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type, StringEnum } from '@earendil-works/pi-ai';
import type { ToolSurfaceCatalog } from '../../core/ToolSurfaceCatalog.js';
import type { EventStore } from '../../core/EventStore.js';
import type { ToolCallPathFactory } from '../../core/ToolCallPathFactory.js';
import type { RuntimeEnvironment } from '../../core/RuntimeEnvironment.js';
import type { ResolvedHarnessConfig } from '../../core/ConfigLoader.js';
import { ProjectToolType } from '../../constants/domain.js';
import type { ProjectCommandToolConfig, ProjectToolConfig } from '../../core/domain/StateModels.js';
import type { ProjectToolBackpressure } from '../../core/RuntimeServices.js';
import { frameworkRootFromConfig, namedRootsFromConfig } from './contextHelpers.js';
import { Logger, type LoggerPort } from '../../core/Logger.js';
import {
  ProjectToolParameter,
  PROJECT_TOOL_DESCRIPTION_SUFFIX,
} from './constants.js';
import { executeConfiguredProjectTool } from './ProjectToolRunner.js';
import { schemaRegistry, ToolSchemaId, type SchemaRegistryEntry } from '../../core/SchemaRegistry.js';

// ---------------------------------------------------------------------------
// dsm2.2: generic call-args schema for tsProjectTool / command invocations.
//
// Registered on module import so ToolSurfaceCatalog PROJECT_TOOL entries can
// bind callSchemaId = ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS.
// ---------------------------------------------------------------------------

(function registerTsProjectToolCallArgsSchema(): void {
  if (schemaRegistry.has(ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS)) return;

  const tsProjectToolCallArgsSchema: SchemaRegistryEntry = {
    id: ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS,
    version: '1.0.0',
    owner: 'src/plugins/projectTools/ProjectToolRegistrar.ts',
    replayPolicy: 'NONE',
    compatibilityPolicy: 'FULL_COMPATIBLE',
    unknownPropertyPolicy: 'closed',
    jsonSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      properties: {
        // ProjectToolParameter.ARGUMENTS — array or object args passed to the tool
        arguments: {},
        // ProjectToolParameter.CWD — working directory override
        cwd: { type: 'string' },
        // Bead/state/action context injected at runtime
        bead_id:   { type: 'string' },
        state_id:  { type: 'string' },
        action_id: { type: 'string' },
      }
    },
    positiveFixtures: [
      {
        label: 'empty args (no arguments key)',
        value: {}
      },
      {
        label: 'argv array arguments',
        value: { arguments: ['--file', 'src/foo.ts'] }
      },
      {
        label: 'object arguments',
        value: { arguments: { file: 'src/foo.ts' } }
      },
      {
        label: 'with cwd override',
        value: { arguments: [], cwd: '/workspace/worktrees/bead-001' }
      }
    ],
    negativeFixtures: [
      {
        label: 'extra unknown field rejected (additionalProperties:false)',
        value: { unknownField: 'oops' }
      }
    ]
  };

  schemaRegistry.register(tsProjectToolCallArgsSchema);
})();

// ---- ProjectToolRuntimeContext ----

export interface ProjectToolRuntimeContext {
  beadId?: string;
  stateId?: string;
  actionId?: string;
}

// ---- projectToolDescription (local) ----

function projectToolDescription(definition: ProjectToolConfig): string {
  const base = definition.description || `Project-specific tool: ${definition.name}`;
  return `${base} ${PROJECT_TOOL_DESCRIPTION_SUFFIX}`;
}

// ---- registerConfiguredProjectTools ----

export function registerConfiguredProjectTools(
  eventStore: EventStore,
  pathFactory: ToolCallPathFactory,
  pi: ExtensionAPI,
  config: ResolvedHarnessConfig,
  seen: Set<string>,
  wrapper: (tool: { name: string; description: string; parameters: unknown; execute(params: unknown, ctx?: unknown, signal?: AbortSignal): unknown | Promise<unknown> }) => Parameters<ExtensionAPI['registerTool']>[0],
  runtimeContext: (() => ProjectToolRuntimeContext | undefined) | undefined,
  env: RuntimeEnvironment | undefined,
  backpressure: ProjectToolBackpressure,
  injectedRoot: string = process.cwd(),
  catalog: ToolSurfaceCatalog,
  logger: LoggerPort = Logger
) {
  // Index catalog PROJECT_TOOL entries by name for schema-id lookup in execute().
  const catalogEntryByName = new Map(
    catalog.getToolEntries()
      .filter(e => e.kind === 'PROJECT_TOOL')
      .map(e => [e.name, e])
  );

  const toolConfigs: ProjectToolConfig[] = catalog
    .getToolEntries()
    .filter(e => e.kind === 'PROJECT_TOOL' && e.configEntry !== undefined)
    .map(e => e.configEntry!);

  for (const definition of toolConfigs) {
    if (seen.has(definition.name)) continue;
    seen.add(definition.name);
    const commandArgumentDescription = definition.type === ProjectToolType.COMMAND
      && (definition as ProjectCommandToolConfig).argumentPathScope
      ? 'Command arguments. Use an argv array for exact control, or an object whose keys become stable --kebab-case flags. Configured path arguments are normalized into the configured root and rejected before execution if they escape that root.'
      : 'Command arguments. Use an argv array for exact control, or an object whose keys become stable --kebab-case flags.';

    // dsm2.2: resolve bound schema ids from the catalog entry for invocation-boundary validation.
    const catalogEntry = catalogEntryByName.get(definition.name);
    const callSchemaId = catalogEntry?.callSchemaId ?? ToolSchemaId.TS_PROJECT_TOOL_CALL_ARGS;
    const resultSchemaId = catalogEntry?.resultSchemaId ?? ToolSchemaId.EVIDENCE_HANDLE;

    // pi-experiment-6q0y.5: forward config-provided promptSnippet/promptGuidelines to Pi's ToolDefinition.
    // Read from configEntry (raw string[] for guidelines) so Pi receives the typed array.
    const configSnippet = (definition as { promptSnippet?: string }).promptSnippet;
    const configGuidelines = (definition as { promptGuidelines?: string[] }).promptGuidelines;
    const promptSnippetForPi = configSnippet && configSnippet.trim() ? configSnippet : undefined;
    const promptGuidelinesForPi = Array.isArray(configGuidelines) && configGuidelines.length > 0
      ? configGuidelines
      : undefined;

    pi.registerTool(wrapper({
      name: definition.name,
      description: projectToolDescription(definition),
      ...(promptSnippetForPi !== undefined ? { promptSnippet: promptSnippetForPi } : {}),
      ...(promptGuidelinesForPi !== undefined ? { promptGuidelines: promptGuidelinesForPi } : {}),
      parameters: definition.type === ProjectToolType.COMMAND
        ? Type.Object({
            [ProjectToolParameter.ARGUMENTS]: Type.Optional(Type.Any({
              description: commandArgumentDescription
            })),
            [ProjectToolParameter.CWD]: Type.Optional(Type.String({
              description: 'Optional execution directory override when the tool configuration has allowCwdOverride=true. Use "worktree", "project", or a configured path template.'
            }))
          })
        : (() => {
            // zog2.13: use a canonical StringEnum over finite operation names when
            // the tool config declares a finite operations array.  Removes alias-
            // advertising wording from the model-facing operation parameter.
            const mcpDef = definition as { operations?: unknown };
            const ops = Array.isArray(mcpDef.operations) && mcpDef.operations.length > 0
              ? (mcpDef.operations as string[]).filter((o): o is string => typeof o === 'string')
              : null;
            const operationSchema = ops && ops.length > 0
              ? StringEnum(ops as readonly string[] & [string, ...string[]], {
                  description: 'The configured MCP operation to perform',
                })
              : Type.String({ description: 'The configured MCP operation to perform' });
            return Type.Object({
              operation: Type.Optional(operationSchema),
              arguments: Type.Optional(Type.Object({}, { additionalProperties: true, description: 'JSON object arguments for the MCP tool operation' }))
            });
          })(),
      execute: async (params: unknown, ctx: ExtensionContext, signal?: AbortSignal) => {
        const hiddenContext = runtimeContext?.() || {};
        const configuredFrameworkRoot = frameworkRootFromConfig(config, env, injectedRoot);
        const configuredNamedRoots = namedRootsFromConfig(config, env, injectedRoot);
        const paramsRecord = params && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};

        // dsm2.2: validate call args against the bound callSchemaId BEFORE executing.
        // Validate model-provided paramsRecord only — NOT merged with hiddenContext.
        // hiddenContext carries harness-internal fields (beadId, stateId, actionId) that
        // are not model-facing and must not be validated against the model call-args schema.
        // Fail closed: if the schema is registered and model args fail, reject without executing.
        if (callSchemaId !== ToolSchemaId.NOT_CALLABLE && schemaRegistry.has(callSchemaId)) {
          const callValidator = schemaRegistry.getValidator(callSchemaId);
          if (!callValidator(paramsRecord)) {
            logger.warn('ProjectToolRegistrar', `[dsm2.2] Call-args schema validation failed for tool "${definition.name}" (${callSchemaId})`, {
              errors: callValidator.errors,
            });
            // Reject: return a structured rejection result before tool execution.
            return {
              status: 'REJECTED',
              failureCategory: 'INPUT',
              rejectionReason: `[dsm2.2] Call-args failed schema validation for ${callSchemaId}: ${JSON.stringify(callValidator.errors)}`,
            };
          }
        }

        const result = await executeConfiguredProjectTool(eventStore, pathFactory, definition, {
          ...paramsRecord,
          ...hiddenContext,
          ...(configuredFrameworkRoot ? { frameworkRoot: configuredFrameworkRoot } : {}),
          ...(configuredNamedRoots ? { namedRoots: configuredNamedRoots } : {})
        }, ctx, env, backpressure, injectedRoot, signal, logger);

        // dsm2.2: quarantine malformed canonical evidence handles BEFORE the result
        // reaches the VerifierGate, replay, retention, or model summaries.
        // Only applies when the tool returns a _canonicalEvidenceHandle (opt-in canonical path).
        // Non-canonical/legacy tools that return no _canonicalEvidenceHandle are unaffected.
        if (
          resultSchemaId !== ToolSchemaId.NOT_CALLABLE &&
          resultSchemaId !== ToolSchemaId.SUMMARY_MODE_NONE &&
          schemaRegistry.has(resultSchemaId) &&
          result !== null &&
          typeof result === 'object' &&
          '_canonicalEvidenceHandle' in (result as Record<string, unknown>)
        ) {
          const evidenceHandle = (result as Record<string, unknown>)['_canonicalEvidenceHandle'];
          const resultValidator = schemaRegistry.getValidator(resultSchemaId);
          if (!resultValidator(evidenceHandle)) {
            logger.warn('ProjectToolRegistrar', `[dsm2.2] Canonical evidence handle failed schema validation for tool "${definition.name}" (${resultSchemaId}) — quarantining result`, {
              errors: resultValidator.errors,
            });
            // Quarantine: block the malformed result from reaching VerifierGate/replay/retention.
            // Return a QUARANTINED sentinel so downstream processors treat this as a failed run.
            return {
              status: 'QUARANTINED',
              failureCategory: 'SCHEMA_VIOLATION',
              quarantineReason: `[dsm2.2] Canonical evidence handle failed schema validation for ${resultSchemaId}: ${JSON.stringify(resultValidator.errors)}`,
            };
          }
        }

        return result;
      }
    }));
  }
}
