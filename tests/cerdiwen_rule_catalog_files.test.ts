/**
 * pi-experiment-2tb1 — Cerdiwen rule catalog-to-files invariant test.
 *
 * GOAL
 * ----
 * Prove, from the harness CI side, that every entry in cerdiwen's RULES catalog
 * has a corresponding file on disk under the real cerdiwen .pi/rules/global
 * directory. This is the 'CI/package tests cover the catalog-to-files invariant
 * for consuming-project project tools' acceptance criterion.
 *
 * Uses the exported RULES + DEFAULT_RULES_DIR + validateRuleCatalog from the
 * REAL cerdiwen coding_standards.ts at the hardcoded cerdiwen path — same
 * pattern as cerdiwen_canonical_evidence_conformance.test.ts.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// Cerdiwen source paths (hardcoded, same as sibling cerdiwen tests)
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_CODING_STANDARDS_TS = path.join(
  CERDIWEN_ROOT,
  '.pi/project-tools/coding_standards.ts',
);
const CERDIWEN_RULES_DIR_RESOLVED = path.join(CERDIWEN_ROOT, '.pi/rules/global');

// ---------------------------------------------------------------------------
// Block A — Fail-loud source guards
// ---------------------------------------------------------------------------

describe('Block A: fail-loud cerdiwen source guards', () => {
  it('cerdiwen root directory exists', () => {
    expect(fs.existsSync(CERDIWEN_ROOT), `cerdiwen root not found at ${CERDIWEN_ROOT}`).toBe(true);
  });

  it('cerdiwen coding_standards.ts exists', () => {
    expect(
      fs.existsSync(CERDIWEN_CODING_STANDARDS_TS),
      `coding_standards.ts not found at ${CERDIWEN_CODING_STANDARDS_TS}`,
    ).toBe(true);
  });

  it('cerdiwen rules global directory exists', () => {
    expect(
      fs.existsSync(CERDIWEN_RULES_DIR_RESOLVED),
      `rules dir not found at ${CERDIWEN_RULES_DIR_RESOLVED}`,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Block B — Catalog-to-files invariant via imported validateRuleCatalog
// ---------------------------------------------------------------------------

describe('Block B: catalog-to-files invariant (real cerdiwen catalog + real files)', () => {
  let RULES: Awaited<ReturnType<typeof import('/Users/aidan/dev/bankwest/cerdiwen/.pi/project-tools/coding_standards.ts')>>['RULES'];
  let DEFAULT_RULES_DIR: string;
  let validateRuleCatalog: Awaited<
    ReturnType<typeof import('/Users/aidan/dev/bankwest/cerdiwen/.pi/project-tools/coding_standards.ts')>
  >['validateRuleCatalog'];

  // Dynamic import: the real cerdiwen coding_standards.ts (TypeScript strip-types via vitest)
  beforeAll(async () => {
    if (!fs.existsSync(CERDIWEN_CODING_STANDARDS_TS)) return;
    const mod = await import(CERDIWEN_CODING_STANDARDS_TS);
    RULES = mod.RULES;
    DEFAULT_RULES_DIR = mod.DEFAULT_RULES_DIR;
    validateRuleCatalog = mod.validateRuleCatalog;
  });

  it('RULES catalog is non-empty', () => {
    if (!fs.existsSync(CERDIWEN_CODING_STANDARDS_TS)) return;
    expect(Array.isArray(RULES)).toBe(true);
    expect(RULES.length).toBeGreaterThan(0);
  });

  it('DEFAULT_RULES_DIR resolves to the expected path', () => {
    if (!fs.existsSync(CERDIWEN_CODING_STANDARDS_TS)) return;
    const resolved = path.resolve(CERDIWEN_ROOT, DEFAULT_RULES_DIR);
    expect(resolved).toBe(CERDIWEN_RULES_DIR_RESOLVED);
  });

  it('validateRuleCatalog returns [] — no catalog drift against live files', () => {
    if (!fs.existsSync(CERDIWEN_CODING_STANDARDS_TS)) return;
    const errors = validateRuleCatalog(CERDIWEN_RULES_DIR_RESOLVED, RULES, (p) =>
      fs.existsSync(p),
    );
    expect(
      errors,
      `Catalog drift: missing files:\n${errors.map((e) => `  ${e.missingFilename}`).join('\n')}`,
    ).toHaveLength(0);
  });

  // Explicit per-file assertions for the three files named in the bead
  it('search-and-refactor.md exists in the live rules directory', () => {
    const filePath = path.join(CERDIWEN_RULES_DIR_RESOLVED, 'search-and-refactor.md');
    expect(
      fs.existsSync(filePath),
      `search-and-refactor.md not found at ${filePath}`,
    ).toBe(true);
  });

  it('refactoring.md exists in the live rules directory', () => {
    const filePath = path.join(CERDIWEN_RULES_DIR_RESOLVED, 'refactoring.md');
    expect(
      fs.existsSync(filePath),
      `refactoring.md not found at ${filePath}`,
    ).toBe(true);
  });

  it('backwards-compatibility.md exists in the live rules directory', () => {
    const filePath = path.join(CERDIWEN_RULES_DIR_RESOLVED, 'backwards-compatibility.md');
    expect(
      fs.existsSync(filePath),
      `backwards-compatibility.md not found at ${filePath}`,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Block C — Structured fail-closed behavior (synthetic missing entry)
// ---------------------------------------------------------------------------

describe('Block C: structured fail-closed behavior', () => {
  let validateRuleCatalog: Awaited<
    ReturnType<typeof import('/Users/aidan/dev/bankwest/cerdiwen/.pi/project-tools/coding_standards.ts')>
  >['validateRuleCatalog'];

  beforeAll(async () => {
    if (!fs.existsSync(CERDIWEN_CODING_STANDARDS_TS)) return;
    const mod = await import(CERDIWEN_CODING_STANDARDS_TS);
    validateRuleCatalog = mod.validateRuleCatalog;
  });

  it('returns a structured CatalogValidationError for a missing catalog file', () => {
    if (!fs.existsSync(CERDIWEN_CODING_STANDARDS_TS)) return;
    const errors = validateRuleCatalog(
      CERDIWEN_RULES_DIR_RESOLVED,
      [
        {
          filename: 'nonexistent-2tb1-harness-test.md',
          title: 'Nonexistent',
          reason: 'Test only',
          tags: [],
          keywords: [],
        },
      ],
      (p) => fs.existsSync(p),
    );
    expect(errors).toHaveLength(1);
    const err = errors[0];
    expect(err.code).toBe('CODING_STANDARDS_RULE_FILE_MISSING');
    expect(typeof err.catalogPath).toBe('string');
    expect(err.catalogPath.length).toBeGreaterThan(0);
    expect(err.catalogPath).toMatch(/coding_standards\.ts$/);
    expect(err.missingFilename).toBe('nonexistent-2tb1-harness-test.md');
    expect(typeof err.summary).toBe('string');
    expect(err.summary.length).toBeLessThan(200);
    expect(err.summary).not.toMatch(/Mandatory Cerdiwen invariants/);
  });
});
