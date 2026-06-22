/**
 * pi-experiment-6q0y.5 — Cerdiwen prompt-snippet byte-baseline fixture.
 *
 * GOAL
 * ----
 * Prove that the total UTF-8 byte count of:
 *   (a) describeConfiguredProjectTools (stable project-tool listing), and
 *   (b) per-tool Pi metadata (promptSnippet + promptGuidelines catalog fields)
 * is <= a committed baseline when loading the REAL cerdiwen harness.yaml.
 *
 * This ensures zero-net-token growth: adding a compact promptSnippet that
 * replaces an equivalent amount of description prose must not inflate the
 * combined model-facing byte budget.
 *
 * BASELINE
 * --------
 * Captured from the state of master + 6q0y.5 changes (no cerdiwen snippets yet).
 * Tool metadata bytes (snippet+guidelines): 3663
 * Listing bytes: 5027
 * Total: 8690
 * Committed baseline: 9000 (10% headroom above actual)
 *
 * MUTATION CHECK
 * --------------
 * Oversizing a snippet (adding 2000 bytes) must break the budget assertion.
 * This proves the assertion is load-bearing, not vacuous.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigLoader } from '../src/core/ConfigLoader.js';
import {
  buildToolSurfaceCatalog,
  assertPromptSurfaceValid,
  ToolSurfaceCatalog,
} from '../src/core/ToolSurfaceCatalog.js';
import { describeConfiguredProjectTools } from '../src/plugins/projectTools.js';
import type { ToolSurfaceEntry } from '../src/core/ToolSurfaceCatalog.js';

// ---------------------------------------------------------------------------
// Cerdiwen root resolution (mirrors cerdiwen_state_skill_profiles.test.ts)
// ---------------------------------------------------------------------------

function findCerdiwenRoot(): string {
  const testsDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(testsDir, '..');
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

// ---------------------------------------------------------------------------
// Byte-budget baseline (committed from master + 6q0y.5 baseline)
// ---------------------------------------------------------------------------

/**
 * Upper bound for combined (listing bytes + per-tool Pi metadata bytes).
 * Set to 10% above the measured baseline of 8690 bytes.
 * If this fails, a change has grown the model-facing prompt surface.
 */
const BYTE_BUDGET_BASELINE = 9_000;

// ---------------------------------------------------------------------------
// Helper: compute total bytes
// ---------------------------------------------------------------------------

function computeTotalBytes(cerdiwenRoot: string): {
  listingBytes: number;
  metadataBytes: number;
  total: number;
  toolDetails: Array<{ name: string; snippetBytes: number; guidelinesBytes: number }>;
} {
  const loader = new ConfigLoader(undefined, cerdiwenRoot);
  const config = loader.load(path.join(cerdiwenRoot, 'harness.yaml'));
  const piToolNames = config.settings.pi?.tools ?? [];
  const catalog = buildToolSurfaceCatalog(config, piToolNames, []);

  // Per-tool Pi metadata bytes (promptSnippet + promptGuidelines catalog fields)
  const projectTools = catalog.getToolEntries().filter(e => e.kind === 'PROJECT_TOOL');
  let metadataBytes = 0;
  const toolDetails: Array<{ name: string; snippetBytes: number; guidelinesBytes: number }> = [];
  for (const entry of projectTools) {
    const snippetBytes = Buffer.byteLength(entry.promptSnippet || '', 'utf8');
    const guidelinesBytes = Buffer.byteLength(entry.promptGuidelines || '', 'utf8');
    metadataBytes += snippetBytes + guidelinesBytes;
    toolDetails.push({ name: entry.name, snippetBytes, guidelinesBytes });
  }

  // Stable listing bytes
  const listing = describeConfiguredProjectTools(config);
  const listingBytes = Buffer.byteLength(listing, 'utf8');

  return { listingBytes, metadataBytes, total: listingBytes + metadataBytes, toolDetails };
}

// ---------------------------------------------------------------------------
// cerdiwen source guard
// ---------------------------------------------------------------------------

describe('cerdiwen prompt-snippet budget — source guard', () => {
  it('cerdiwen harness.yaml exists', () => {
    expect(
      cerdiwenExists,
      `cerdiwen harness.yaml not found at ${CERDIWEN_HARNESS_YAML}`
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AC1: byte budget <= baseline
// ---------------------------------------------------------------------------

describe('cerdiwen prompt-snippet budget — AC1: total bytes <= baseline', () => {
  it.skipIf(!cerdiwenExists)(
    `total (listing + Pi metadata) bytes is <= ${BYTE_BUDGET_BASELINE} (committed baseline)`,
    () => {
      const { total, listingBytes, metadataBytes, toolDetails } = computeTotalBytes(CERDIWEN_ROOT);

      expect(
        total,
        `Total prompt bytes ${total} exceeds committed baseline ${BYTE_BUDGET_BASELINE}.\n` +
        `  Listing bytes: ${listingBytes}\n` +
        `  Metadata bytes: ${metadataBytes}\n` +
        `  Per-tool details:\n` +
        toolDetails.map(t => `    ${t.name}: snippet=${t.snippetBytes}+guidelines=${t.guidelinesBytes}`).join('\n')
      ).toBeLessThanOrEqual(BYTE_BUDGET_BASELINE);
    }
  );

  it.skipIf(!cerdiwenExists)(
    'cerdiwen config loads cleanly via ConfigLoader (no startup rejection)',
    () => {
      // Should not throw — config must be valid against the updated schema
      expect(() => {
        const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
        loader.load(path.join(CERDIWEN_ROOT, 'harness.yaml'));
      }).not.toThrow();
    }
  );
});

// ---------------------------------------------------------------------------
// AC2: mutation check — oversizing a snippet breaks the assertion
// ---------------------------------------------------------------------------

describe('cerdiwen prompt-snippet budget — AC2: mutation check', () => {
  it.skipIf(!cerdiwenExists)(
    'mutation: adding 2000 bytes to a catalog entry snippet breaks the budget assertion',
    () => {
      const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
      const config = loader.load(path.join(CERDIWEN_ROOT, 'harness.yaml'));
      const piToolNames = config.settings.pi?.tools ?? [];
      const catalog = buildToolSurfaceCatalog(config, piToolNames, []);

      // Pick any PROJECT_TOOL and mutate its promptSnippet to be huge
      const projectTool = catalog.getToolEntries().find(e => e.kind === 'PROJECT_TOOL');
      if (!projectTool) {
        // No project tools — mutation check trivially inapplicable
        return;
      }

      // Build a mutated catalog with an oversized snippet (2000 extra bytes)
      const oversizedSnippet = projectTool.promptSnippet + ' ' + 'x'.repeat(2000);
      const mutatedEntries = catalog.entries.map((e: ToolSurfaceEntry) =>
        e.name === projectTool.name
          ? { ...e, promptSnippet: oversizedSnippet }
          : e
      );
      const mutatedCatalog = new ToolSurfaceCatalog(mutatedEntries as ToolSurfaceEntry[]);

      // Recompute metadata bytes with mutated catalog
      let mutatedMetadataBytes = 0;
      for (const entry of mutatedCatalog.getToolEntries().filter((e: ToolSurfaceEntry) => e.kind === 'PROJECT_TOOL')) {
        mutatedMetadataBytes += Buffer.byteLength(entry.promptSnippet || '', 'utf8');
        mutatedMetadataBytes += Buffer.byteLength(entry.promptGuidelines || '', 'utf8');
      }
      const listing = describeConfiguredProjectTools(config);
      const mutatedTotal = Buffer.byteLength(listing, 'utf8') + mutatedMetadataBytes;

      // The mutated total MUST exceed the baseline (proving the assertion is load-bearing)
      expect(mutatedTotal).toBeGreaterThan(BYTE_BUDGET_BASELINE);
    }
  );
});

// ---------------------------------------------------------------------------
// AC3: cerdiwen config still loads cleanly + assertPromptSurfaceValid passes
// ---------------------------------------------------------------------------

describe('cerdiwen prompt-snippet budget — AC3: config loads + prompt surface valid', () => {
  it.skipIf(!cerdiwenExists)(
    'cerdiwen catalog passes assertPromptSurfaceValid (including any configured snippets)',
    () => {
      const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
      const config = loader.load(path.join(CERDIWEN_ROOT, 'harness.yaml'));
      const piToolNames = config.settings.pi?.tools ?? [];
      const catalog = buildToolSurfaceCatalog(config, piToolNames, []);
      expect(() => assertPromptSurfaceValid(catalog)).not.toThrow();
    }
  );
});
