/**
 * config_validator.test.ts — zog2.14 + pi-experiment-yp1w
 *
 * Unit tests for:
 *   1. ConfigValidator.validateMcpExposureModeDeclared (zog2.14)
 *   2. ConfigValidator.validateRequiredToolReuseDeclarations (yp1w)
 *
 * COVERAGE
 * --------
 * zog2.14:
 *   1. exposureMode missing: type:mcp tool without exposureMode is rejected at load.
 *   2. exposureMode bogus: type:mcp tool with unknown exposureMode is rejected.
 *   3. exposureMode valid: type:mcp tool with valid exposureMode is admitted.
 *   4. Non-MCP tools: no exposureMode requirement (command/extension/tsProjectTool unaffected).
 *
 * yp1w:
 *   1. Happy path: explicit reuse rule admits cross-action prelude reuse.
 *   2. Dangling sourceActionId is rejected at startup.
 *   3. Dangling targetActionId is rejected at startup.
 *   4. Ambiguous prelude (tool runs as type:tool AND in requiredTools without a rule) → rejected.
 *   5. Reuse rule covers the ambiguity → admitted.
 *   6. No states → no-op (does not throw).
 */

import { describe, expect, it } from 'vitest';
import { ConfigValidator } from '../src/core/ConfigValidator.js';
import { McpExposureMode } from '../src/core/vocabulary.js';
import { ActionType, ProjectToolType } from '../src/constants/domain.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a ConfigValidator with a fake projectRoot (not needed for enum-admission tests). */
function makeValidator(): ConfigValidator {
  return new ConfigValidator('/fake/project', () => '/fake/harness.yaml');
}

// ---------------------------------------------------------------------------
// exposureMode tests
// ---------------------------------------------------------------------------

describe('ConfigValidator.validateMcpExposureModeDeclared — exposureMode', () => {
  it('rejects a type:mcp tool with missing exposureMode', () => {
    const validator = makeValidator();
    const config = {
      tools: [
        { name: 'my_mcp', type: 'mcp', server: 'srv' }, // no exposureMode
      ],
    };
    expect(() => validator.validateMcpExposureModeDeclared(config)).toThrow(/exposureMode/);
    expect(() => validator.validateMcpExposureModeDeclared(config)).toThrow(/my_mcp/);
  });

  it('rejects a type:mcp tool with a bogus exposureMode value', () => {
    const validator = makeValidator();
    const config = {
      tools: [
        { name: 'my_mcp', type: 'mcp', server: 'srv', exposureMode: 'fully_open' }, // unknown value
      ],
    };
    expect(() => validator.validateMcpExposureModeDeclared(config)).toThrow(/fully_open/);
    expect(() => validator.validateMcpExposureModeDeclared(config)).toThrow(/McpExposureMode/);
  });

  it('admits a type:mcp tool with exposureMode: proxy', () => {
    const validator = makeValidator();
    const config = {
      tools: [
        { name: 'my_mcp', type: 'mcp', server: 'srv', exposureMode: McpExposureMode.PROXY },
      ],
    };
    expect(() => validator.validateMcpExposureModeDeclared(config)).not.toThrow();
  });

  it('admits a type:mcp tool with exposureMode: direct_allowlist', () => {
    const validator = makeValidator();
    const config = {
      tools: [
        { name: 'my_mcp', type: 'mcp', server: 'srv', exposureMode: McpExposureMode.DIRECT_ALLOWLIST },
      ],
    };
    expect(() => validator.validateMcpExposureModeDeclared(config)).not.toThrow();
  });

  it('admits a type:mcp tool with exposureMode: direct_denylist', () => {
    const validator = makeValidator();
    const config = {
      tools: [
        { name: 'my_mcp', type: 'mcp', server: 'srv', exposureMode: McpExposureMode.DIRECT_DENYLIST },
      ],
    };
    expect(() => validator.validateMcpExposureModeDeclared(config)).not.toThrow();
  });

  it('admits a type:mcp tool with exposureMode: hidden', () => {
    const validator = makeValidator();
    const config = {
      tools: [
        { name: 'my_mcp', type: 'mcp', server: 'srv', exposureMode: McpExposureMode.HIDDEN },
      ],
    };
    expect(() => validator.validateMcpExposureModeDeclared(config)).not.toThrow();
  });

  it('does not require exposureMode on non-MCP tools', () => {
    const validator = makeValidator();
    const config = {
      tools: [
        { name: 'my_cmd', type: 'command', command: 'echo hello' }, // no exposureMode, not mcp
        { name: 'my_ext', type: 'extension' }, // no exposureMode, not mcp
      ],
    };
    expect(() => validator.validateMcpExposureModeDeclared(config)).not.toThrow();
  });

  it('passes when tools array is empty', () => {
    const validator = makeValidator();
    const config = { tools: [] };
    expect(() => validator.validateMcpExposureModeDeclared(config)).not.toThrow();
  });

  it('passes when tools field is absent', () => {
    const validator = makeValidator();
    const config = {};
    expect(() => validator.validateMcpExposureModeDeclared(config)).not.toThrow();
  });

  it('reports all violations in one throw (not fail-fast)', () => {
    const validator = makeValidator();
    const config = {
      tools: [
        { name: 'mcp_a', type: 'mcp', server: 'srv_a' }, // missing
        { name: 'mcp_b', type: 'mcp', server: 'srv_b', exposureMode: 'bad_mode' }, // bogus
      ],
    };
    let caught: Error | undefined;
    try {
      validator.validateMcpExposureModeDeclared(config);
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeDefined();
    // Both violations should appear in the message
    expect(caught!.message).toContain('mcp_a');
    expect(caught!.message).toContain('mcp_b');
  });
});

// ---------------------------------------------------------------------------
// pi-experiment-yp1w: validateRequiredToolReuseDeclarations
// ---------------------------------------------------------------------------

describe('ConfigValidator.validateRequiredToolReuseDeclarations — yp1w', () => {
  const validator = new ConfigValidator('/fake/project', () => '/fake/harness.yaml');

  /** Minimal config with one state that has a prelude tool action and a prompt action. */
  function makeCerdiwen(withReuseRule = false): object {
    const reuseRules = withReuseRule
      ? [{
          tool: 'coding_standards',
          sourceActionId: 'requirements-coding-standards',
          targetActionId: 'analyze-requirements',
        }]
      : [];
    return {
      states: {
        RequirementsAnalysis: {
          actions: [
            {
              id: 'requirements-coding-standards',
              type: ActionType.TOOL,
              tool: 'coding_standards',
            },
            {
              id: 'analyze-requirements',
              type: ActionType.PROMPT,
              requiredTools: ['coding_standards'],
            },
          ],
          ...(reuseRules.length > 0 ? { requiredToolReuse: reuseRules } : {}),
        },
      },
    };
  }

  it('admits a valid reuse rule (happy path)', () => {
    const config = makeCerdiwen(true);
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).not.toThrow();
  });

  it('rejects ambiguous prelude: tool in requiredTools AND type:tool action without a reuse rule', () => {
    const config = makeCerdiwen(false); // no reuse rule → ambiguous
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).toThrow(/ambiguous|requiredToolReuse/i);
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).toThrow(/coding_standards/);
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).toThrow(/analyze-requirements/);
  });

  it('rejects dangling sourceActionId in reuse rule', () => {
    const config = {
      states: {
        RequirementsAnalysis: {
          actions: [
            { id: 'analyze-requirements', type: ActionType.PROMPT, requiredTools: ['coding_standards'] },
          ],
          requiredToolReuse: [{
            tool: 'coding_standards',
            sourceActionId: 'nonexistent-prelude', // dangling
            targetActionId: 'analyze-requirements',
          }],
        },
      },
    };
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).toThrow(/sourceActionId/);
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).toThrow(/nonexistent-prelude/);
  });

  it('rejects dangling targetActionId in reuse rule', () => {
    const config = {
      states: {
        RequirementsAnalysis: {
          actions: [
            {
              id: 'requirements-coding-standards',
              type: ActionType.TOOL,
              tool: 'coding_standards',
            },
          ],
          requiredToolReuse: [{
            tool: 'coding_standards',
            sourceActionId: 'requirements-coding-standards',
            targetActionId: 'nonexistent-target', // dangling
          }],
        },
      },
    };
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).toThrow(/targetActionId/);
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).toThrow(/nonexistent-target/);
  });

  it('no-op when config has no states', () => {
    const config = {};
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).not.toThrow();
  });

  it('no-op when state has no actions', () => {
    const config = {
      states: {
        RequirementsAnalysis: {},
      },
    };
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).not.toThrow();
  });

  it('admits when tool runs as type:tool but is NOT in requiredTools of any other action', () => {
    // No ambiguity: the prelude tool result is not referenced in requiredTools.
    const config = {
      states: {
        RequirementsAnalysis: {
          actions: [
            {
              id: 'requirements-coding-standards',
              type: ActionType.TOOL,
              tool: 'coding_standards',
            },
            {
              id: 'analyze-requirements',
              type: ActionType.PROMPT,
              requiredTools: [], // coding_standards NOT in requiredTools → no ambiguity
            },
          ],
          // No reuse rule needed.
        },
      },
    };
    expect(() => validator.validateRequiredToolReuseDeclarations(config as any)).not.toThrow();
  });

  it('reports all violations in one throw (not fail-fast)', () => {
    // Two different states, each with an ambiguous prelude — both should appear in the error.
    const config = {
      states: {
        StateA: {
          actions: [
            { id: 'a-prelude', type: ActionType.TOOL, tool: 'tool_x' },
            { id: 'a-prompt', type: ActionType.PROMPT, requiredTools: ['tool_x'] },
          ],
        },
        StateB: {
          actions: [
            { id: 'b-prelude', type: ActionType.TOOL, tool: 'tool_y' },
            { id: 'b-prompt', type: ActionType.PROMPT, requiredTools: ['tool_y'] },
          ],
        },
      },
    };
    let caught: Error | undefined;
    try {
      validator.validateRequiredToolReuseDeclarations(config as any);
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeDefined();
    expect(caught!.message).toContain('StateA');
    expect(caught!.message).toContain('StateB');
    expect(caught!.message).toContain('tool_x');
    expect(caught!.message).toContain('tool_y');
  });
});
