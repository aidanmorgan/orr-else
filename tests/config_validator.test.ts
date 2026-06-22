/**
 * config_validator.test.ts — zog2.14
 *
 * Unit tests for ConfigValidator.validateMcpExposureModeDeclared.
 *
 * COVERAGE
 * --------
 * 1. exposureMode missing: type:mcp tool without exposureMode is rejected at load.
 * 2. exposureMode bogus: type:mcp tool with unknown exposureMode is rejected.
 * 3. exposureMode valid: type:mcp tool with valid exposureMode is admitted.
 * 4. Non-MCP tools: no exposureMode requirement (command/extension/tsProjectTool unaffected).
 */

import { describe, expect, it } from 'vitest';
import { ConfigValidator } from '../src/core/ConfigValidator.js';
import { McpExposureMode } from '../src/core/vocabulary.js';
import { ProjectToolType } from '../src/constants/domain.js';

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
