/**
 * pi-experiment-ojxl — cerdiwen v2 structural migration regression test.
 *
 * Confirms that cerdiwen's harness.yaml was migrated to the v2 structural
 * single-file shape (pi-experiment-ojxl) and remains in that form.
 *
 * COVERED
 * -------
 * 1. version: 2 is declared
 * 2. statechart block present with initial + terminal keys (v2 placement)
 * 3. Top-level events block present with all four categories
 * 4. tools is map form (not an array) — v2 structural shape
 * 5. validationGates is map form (not an array)
 * 6. State actions are map form (not arrays) — v2 structural shape
 * 7. No v1-forbidden fields: settings.startState, settings.worktreePolicy,
 *    settings.pi.workerExtensions, settings.pi.workerArgs
 * 8. Loads cleanly through the real ConfigLoader (zero errors)
 * 9. Config normalized to array form by ConfigLoader (post-load shape)
 * 10. All 7 expected states are present in the loaded config
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ConfigLoader } from '../src/core/ConfigLoader.js';

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');
const cerdiwenExists = fs.existsSync(CERDIWEN_HARNESS_YAML);

describe('cerdiwen v2 structural migration (pi-experiment-ojxl)', () => {
  it.skipIf(!cerdiwenExists)('harness.yaml is present', () => {
    expect(cerdiwenExists).toBe(true);
  });

  it.skipIf(!cerdiwenExists)('1. version: 2 is declared', () => {
    const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown>;
    expect(parsed['version'], 'version must be 2').toBe(2);
  });

  it.skipIf(!cerdiwenExists)('2. statechart block has initial + terminal (v2 placement)', () => {
    const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown>;
    const statechart = parsed['statechart'] as Record<string, unknown> | undefined;
    expect(statechart, 'statechart block must be present').toBeDefined();
    expect(statechart!['initial'], 'statechart.initial must be defined').toBeTruthy();
    expect(Array.isArray(statechart!['terminal']), 'statechart.terminal must be an array').toBe(true);
    expect((statechart!['terminal'] as string[]).length, 'statechart.terminal must be non-empty').toBeGreaterThan(0);
    // v2 must NOT have settings.startState or settings.terminalStates
    const settings = parsed['settings'] as Record<string, unknown> | undefined;
    expect(settings?.['startState'], 'settings.startState must be absent in v2').toBeUndefined();
  });

  it.skipIf(!cerdiwenExists)('3. top-level events block with all four categories', () => {
    const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown>;
    const events = parsed['events'] as Record<string, unknown> | undefined;
    expect(events, 'top-level events block must be present').toBeDefined();
    expect(Array.isArray(events!['advance']), 'events.advance must be an array').toBe(true);
    expect(Array.isArray(events!['failure']), 'events.failure must be an array').toBe(true);
    expect(Array.isArray(events!['blocked']), 'events.blocked must be an array').toBe(true);
    expect(Array.isArray(events!['neutral']), 'events.neutral must be an array').toBe(true);
    // advance must include SUCCESS
    expect((events!['advance'] as string[]).includes('SUCCESS'), 'events.advance must include SUCCESS').toBe(true);
  });

  it.skipIf(!cerdiwenExists)('4. tools is map form (object, not array) — v2 structural shape', () => {
    const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown>;
    const tools = parsed['tools'];
    expect(Array.isArray(tools), 'tools must NOT be an array in v2 raw YAML (map form)').toBe(false);
    expect(typeof tools, 'tools must be an object (map form)').toBe('object');
    expect(tools, 'tools must not be null').not.toBeNull();
    // Must have at least the expected number of tools
    const toolNames = Object.keys(tools as Record<string, unknown>);
    expect(toolNames.length, 'tools map must declare at least 12 tools').toBeGreaterThanOrEqual(12);
  });

  it.skipIf(!cerdiwenExists)('5. validationGates is map form (object, not array)', () => {
    const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown>;
    const gates = parsed['validationGates'];
    expect(Array.isArray(gates), 'validationGates must NOT be an array in v2 raw YAML (map form)').toBe(false);
    expect(typeof gates, 'validationGates must be an object (map form)').toBe('object');
    expect(gates, 'validationGates must not be null').not.toBeNull();
  });

  it.skipIf(!cerdiwenExists)('6. state actions are map form (objects, not arrays) in v2 YAML', () => {
    const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown>;
    const states = (parsed['states'] ?? {}) as Record<string, Record<string, unknown>>;
    let checkedAtLeastOne = false;
    for (const [stateId, stateDef] of Object.entries(states)) {
      const actions = stateDef['actions'];
      if (actions === undefined || actions === null) continue;
      expect(Array.isArray(actions), `state "${stateId}" actions must NOT be an array in v2 raw YAML`).toBe(false);
      expect(typeof actions, `state "${stateId}" actions must be an object (map form)`).toBe('object');
      checkedAtLeastOne = true;
    }
    expect(checkedAtLeastOne, 'At least one state must have an actions map').toBe(true);
  });

  it.skipIf(!cerdiwenExists)('7. no v1-forbidden fields in settings', () => {
    const raw = fs.readFileSync(CERDIWEN_HARNESS_YAML, 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown>;
    const settings = (parsed['settings'] ?? {}) as Record<string, unknown>;
    const pi = (settings['pi'] ?? {}) as Record<string, unknown>;

    expect(settings['startState'], 'settings.startState must be absent in v2').toBeUndefined();
    expect(settings['worktreePolicy'], 'settings.worktreePolicy must be absent in v2').toBeUndefined();
    expect(settings['teamLeadSystemPrompt'], 'settings.teamLeadSystemPrompt must be absent in v2').toBeUndefined();
    expect(settings['projectObjective'], 'settings.projectObjective must be absent in v2').toBeUndefined();
    expect(pi['workerExtensions'], 'settings.pi.workerExtensions must be absent in v2').toBeUndefined();
    expect(pi['workerArgs'], 'settings.pi.workerArgs must be absent in v2').toBeUndefined();
  });

  it.skipIf(!cerdiwenExists)('8. loads cleanly through ConfigLoader (zero errors, exit 0)', () => {
    const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
    expect(() => loader.load(CERDIWEN_HARNESS_YAML)).not.toThrow();
  });

  it.skipIf(!cerdiwenExists)('9. ConfigLoader normalizes map-form tools to sorted array (post-load shape)', () => {
    const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
    const config = loader.load(CERDIWEN_HARNESS_YAML);
    expect(Array.isArray(config.tools), 'config.tools must be an array after ConfigLoader.load()').toBe(true);
    const toolNames = (config.tools as Array<{ name: string }>).map(t => t.name);
    expect(toolNames.length, 'post-load tools array must have at least 12 entries').toBeGreaterThanOrEqual(12);
    // Verify map keys become the name field
    for (const tool of config.tools as Array<{ name: string }>) {
      expect(tool.name, 'each tool must have a non-empty name field').toBeTruthy();
    }
  });

  it.skipIf(!cerdiwenExists)('10. all 7 expected states present in loaded config', () => {
    const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
    const config = loader.load(CERDIWEN_HARNESS_YAML);
    const EXPECTED_STATES = [
      'RequirementsAnalysis',
      'RequirementsClarification',
      'Planning',
      'AdversarialPreReview',
      'Implementation',
      'AdversarialPostReview',
      'LessonCapture',
    ];
    for (const state of EXPECTED_STATES) {
      expect(
        Object.keys(config.states as Record<string, unknown>).includes(state),
        `state "${state}" must be present in loaded config`
      ).toBe(true);
    }
  });
});
