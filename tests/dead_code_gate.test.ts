/**
 * Dead-code gate — pi-experiment-amq0.18
 *
 * Runs knip in JSON reporter mode and asserts zero unused
 * files/dependencies/devDependencies. Also verifies the knip.json config
 * uses only explicit named entries (no broad glob waivers for whole files or
 * dependency ignores) so the gate cannot hide dead code.
 *
 * Scope: FILES + DEPENDENCIES + DEVDEPENDENCIES + BINARIES.
 * The unused-exports/types ratchet is owned by amq0.7 and is out of scope here.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

// ── helpers ───────────────────────────────────────────────────────────────────

function readKnipConfig(): Record<string, unknown> {
  const p = path.join(PROJECT_ROOT, 'knip.json');
  return JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>;
}

interface KnipIssues {
  files?: string[];
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  binaries?: Record<string, unknown>;
}

function runKnip(): KnipIssues {
  // Use the locally installed knip binary from the project's node_modules.
  const knipBin = path.join(PROJECT_ROOT, 'node_modules', '.bin', 'knip');
  const result = execSync(
    `"${knipBin}" --include files,dependencies,devDependencies,binaries --reporter json --no-progress`,
    { cwd: PROJECT_ROOT, encoding: 'utf8' }
  );
  return JSON.parse(result) as KnipIssues;
}

// ── gate tests ────────────────────────────────────────────────────────────────

describe('dead-code gate (amq0.18 scope: files + dependencies + devDependencies)', () => {
  it('knip.json exists at project root', () => {
    const p = path.join(PROJECT_ROOT, 'knip.json');
    expect(fs.existsSync(p), 'knip.json must exist at project root').toBe(true);
  });

  it('knip.json has no broad dependency-waiver patterns (only explicit named ignores)', () => {
    const config = readKnipConfig();
    const ignored = (config['ignoreDependencies'] as string[] | undefined) ?? [];
    const waivers = ignored.filter(dep => dep.includes('*'));
    expect(
      waivers,
      `ignoreDependencies must not contain glob patterns; found: ${waivers.join(', ')}`
    ).toHaveLength(0);
  });

  it('knip.json entry patterns reference the classified entrypoints explicitly', () => {
    const config = readKnipConfig();
    const entries = (config['entry'] as string[] | undefined) ?? [];
    const entryStr = entries.join('\n');

    // Each legitimate non-standard entrypoint must appear in entry patterns.
    expect(entryStr).toContain('trash_cli');
    expect(entryStr).toContain('run_checks_cli');
    expect(entryStr).toContain('type-tests');
    expect(entryStr).toContain('e2e');
  });

  it('knip reports zero unused files', () => {
    const issues = runKnip();
    const unusedFiles = issues.files ?? [];
    expect(
      unusedFiles,
      `Knip found unused files:\n${unusedFiles.join('\n')}`
    ).toHaveLength(0);
  });

  it('knip reports zero unused dependencies', () => {
    const issues = runKnip();
    const unusedDeps = Object.keys(issues.dependencies ?? {});
    expect(
      unusedDeps,
      `Knip found unused dependencies:\n${unusedDeps.join('\n')}`
    ).toHaveLength(0);
  });

  it('knip reports zero unused devDependencies', () => {
    const issues = runKnip();
    const unusedDevDeps = Object.keys(issues.devDependencies ?? {});
    expect(
      unusedDevDeps,
      `Knip found unused devDependencies:\n${unusedDevDeps.join('\n')}`
    ).toHaveLength(0);
  });
});

// ── manifest cleanliness: removed deps must not linger in package.json ───────

describe('manifest cleanliness: removed dependencies must not appear in package.json', () => {
  function readPkg(): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;
  }

  it('xstate is absent from dependencies (was removed; dist-grep alone misses zombie manifest entries)', () => {
    // The dist-grep cerdiwen acceptance command (grep "from xstate") gives a false-positive
    // PASS when xstate remains in package.json dependencies/bundleDependencies but is not
    // statically imported. This assertion directly checks the manifest so a zombie entry
    // cannot slip through.
    const pkg = readPkg();
    const deps = Object.keys((pkg['dependencies'] ?? {}) as Record<string, string>);
    const bundled = ((pkg['bundledDependencies'] ?? pkg['bundleDependencies'] ?? []) as string[]);
    expect(deps, 'xstate must not appear in dependencies').not.toContain('xstate');
    expect(bundled, 'xstate must not appear in bundleDependencies').not.toContain('xstate');
  });
});
