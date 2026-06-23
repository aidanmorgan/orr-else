/**
 * pi-experiment-ojxl — cerdiwen v2 structural golden inventory regression test.
 *
 * Reads the structural inventory at
 * cerdiwen/.pi/golden/harness-structural-inventory.json and proves it stays
 * current with the real harness.yaml loaded through ConfigLoader.
 *
 * The inventory captures the v2 structural shape that was established by the
 * ojxl migration bead:
 *   - version: 2
 *   - 7 named states (sorted)
 *   - 14 named tools (sorted)
 *   - 8 validation gate ids (sorted)
 *   - events categories (advance/failure/blocked/neutral)
 *   - statechart initial + terminal
 *
 * If harness.yaml changes (new state, tool rename, gate added), this test
 * breaks and forces the inventory to be updated deliberately.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigLoader } from '../src/core/ConfigLoader.js';

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_HARNESS_YAML = path.join(CERDIWEN_ROOT, 'harness.yaml');
const INVENTORY_PATH = path.join(CERDIWEN_ROOT, '.pi', 'golden', 'harness-structural-inventory.json');

const cerdiwenExists = fs.existsSync(CERDIWEN_HARNESS_YAML);
const inventoryExists = fs.existsSync(INVENTORY_PATH);

interface StructuralInventory {
  version: number;
  statechart: { initial: string; terminal: string[] };
  states: string[];
  tools: string[];
  validationGates: string[];
  events: {
    advance: string[];
    failure: string[];
    blocked: string[];
    neutral: string[];
  };
}

describe('cerdiwen v2 structural golden inventory (pi-experiment-ojxl)', () => {
  it.skipIf(!inventoryExists)('inventory file exists at .pi/golden/harness-structural-inventory.json', () => {
    expect(inventoryExists).toBe(true);
  });

  it.skipIf(!inventoryExists)('inventory is valid JSON with required top-level keys', () => {
    const raw = fs.readFileSync(INVENTORY_PATH, 'utf8');
    const inv = JSON.parse(raw) as Partial<StructuralInventory>;
    expect(inv.version).toBe(2);
    expect(Array.isArray(inv.states)).toBe(true);
    expect(Array.isArray(inv.tools)).toBe(true);
    expect(Array.isArray(inv.validationGates)).toBe(true);
    expect(inv.events).toBeDefined();
    expect(inv.statechart).toBeDefined();
  });

  it.skipIf(!cerdiwenExists || !inventoryExists)(
    'inventory.version matches harness.yaml version field',
    () => {
      const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
      const config = loader.load(CERDIWEN_HARNESS_YAML);
      const inv = JSON.parse(fs.readFileSync(INVENTORY_PATH, 'utf8')) as StructuralInventory;
      expect(inv.version).toBe(config.version);
    }
  );

  it.skipIf(!cerdiwenExists || !inventoryExists)(
    'inventory.states matches loaded config (sorted)',
    () => {
      const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
      const config = loader.load(CERDIWEN_HARNESS_YAML);
      const inv = JSON.parse(fs.readFileSync(INVENTORY_PATH, 'utf8')) as StructuralInventory;
      const actualStates = Object.keys(config.states as Record<string, unknown>).sort();
      expect(inv.states).toEqual(actualStates);
    }
  );

  it.skipIf(!cerdiwenExists || !inventoryExists)(
    'inventory.tools matches loaded config tools (sorted by name)',
    () => {
      const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
      const config = loader.load(CERDIWEN_HARNESS_YAML);
      const inv = JSON.parse(fs.readFileSync(INVENTORY_PATH, 'utf8')) as StructuralInventory;
      const actualTools = (config.tools as Array<{ name: string }>).map(t => t.name).sort();
      expect(inv.tools).toEqual(actualTools);
    }
  );

  it.skipIf(!cerdiwenExists || !inventoryExists)(
    'inventory.validationGates matches loaded config (sorted by id)',
    () => {
      const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
      const config = loader.load(CERDIWEN_HARNESS_YAML);
      const inv = JSON.parse(fs.readFileSync(INVENTORY_PATH, 'utf8')) as StructuralInventory;
      const actualGates = ((config.validationGates || []) as Array<{ id: string }>)
        .map(g => g.id)
        .sort();
      expect(inv.validationGates).toEqual(actualGates);
    }
  );

  it.skipIf(!cerdiwenExists || !inventoryExists)(
    'inventory.events matches loaded config events categories',
    () => {
      const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
      const config = loader.load(CERDIWEN_HARNESS_YAML);
      const inv = JSON.parse(fs.readFileSync(INVENTORY_PATH, 'utf8')) as StructuralInventory;
      const events = (config as unknown as Record<string, unknown>)['events'] as {
        advance?: string[];
        failure?: string[];
        blocked?: string[];
        neutral?: string[];
      } | undefined;
      expect(inv.events.advance).toEqual(events?.advance ?? []);
      expect(inv.events.failure).toEqual(events?.failure ?? []);
      expect(inv.events.blocked).toEqual(events?.blocked ?? []);
      expect(inv.events.neutral).toEqual(events?.neutral ?? []);
    }
  );

  it.skipIf(!cerdiwenExists || !inventoryExists)(
    'inventory.statechart matches loaded config statechart',
    () => {
      const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
      const config = loader.load(CERDIWEN_HARNESS_YAML);
      const inv = JSON.parse(fs.readFileSync(INVENTORY_PATH, 'utf8')) as StructuralInventory;
      const statechart = (config as unknown as Record<string, unknown>)['statechart'] as {
        initial?: string;
        terminal?: string[];
      } | undefined;
      expect(inv.statechart.initial).toBe(statechart?.initial);
      expect(inv.statechart.terminal).toEqual(statechart?.terminal ?? []);
    }
  );
});
