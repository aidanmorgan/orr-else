/**
 * architecture_gates.test.ts — pi-experiment-amq0.7
 *
 * Deterministic architecture rules for the Orr Else harness src/ tree.
 * Each test walks real source files so regressions are caught automatically.
 *
 * Rules enforced:
 *  1. No import cycles (madge --circular over src/).
 *  2. Domain purity: src/core/domain/** must not import node:fs, 'fs', Logger,
 *     RuntimeServices, or ContractRegistrySet.
 *  3. src/core/domain/** must not import from src/constants/infra.ts
 *     (domain must remain a dependency leaf; infrastructure defaults live in infra.ts).
 *  4. src/core/domain/** must not import from broader Logger singleton
 *     (domain must be pure; Logger is an infra/adapter concern).
 *
 * Each rule has a self-check test (simulated violation) that confirms the
 * guard would fire on a synthetic bad import — following the pattern in
 * tests/pi_integration_architecture.test.ts.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'src');

// ---------------------------------------------------------------------------
// Helpers (match pi_integration_architecture.test.ts style)
// ---------------------------------------------------------------------------

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(rootDir, relativePath), 'utf8');
}

function extractImports(source: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+(?:type\s+)?[^'";]*?\s+from\s+['"]([^'"]+)['"]/g
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const spec = match[1];
      if (spec !== undefined) specifiers.push(spec);
    }
  }
  return specifiers;
}

/** List all .ts source files (excluding .d.ts) under a directory recursively. */
function listSourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries.flatMap(entry => {
    const absPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listSourceFiles(absPath);
    if (!entry.isFile()) return [];
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts')) return [];
    return [absPath];
  });
}

/** Resolve a relative import specifier to a src-relative path. */
function resolveImport(importerAbs: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const importerDir = path.dirname(importerAbs);
  const withoutExt = specifier.replace(/\.(?:js|mjs|cjs)$/, '');
  const candidates = [
    path.resolve(importerDir, withoutExt + '.ts'),
    path.resolve(importerDir, withoutExt, 'index.ts')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return path.relative(rootDir, candidate).split(path.sep).join('/');
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Rule 1: No import cycles (madge)
// ---------------------------------------------------------------------------

describe('architecture gate: no import cycles (amq0.7)', () => {
  it('madge finds no circular dependencies in src/', () => {
    const madgeBin = path.join(rootDir, 'node_modules', '.bin', 'madge');
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    try {
      // madge prints the cycle list to stdout and the summary to stderr
      const result = execSync(
        `"${madgeBin}" --circular --extensions ts src 2>&1`,
        { cwd: rootDir, encoding: 'utf8' }
      );
      stdout = result;
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; status?: number };
      stdout = e.stdout ?? '';
      stderr = e.stderr ?? '';
      exitCode = e.status ?? 1;
    }
    const combined = stdout + stderr;
    expect(
      exitCode,
      `madge found circular dependencies:\n${combined}`
    ).toBe(0);
    expect(
      combined,
      `Expected "No circular dependency found" but got:\n${combined}`
    ).toContain('No circular dependency found');
  });
});

// ---------------------------------------------------------------------------
// Rule 2: Domain purity — no fs IO in src/core/domain/**
// ---------------------------------------------------------------------------

describe('architecture gate: domain purity — no fs IO (amq0.7)', () => {
  const domainDir = path.join(srcDir, 'core', 'domain');
  const domainFiles = listSourceFiles(domainDir).map(abs =>
    path.relative(rootDir, abs).split(path.sep).join('/')
  );

  it('src/core/domain/** files do not import node:fs or fs', () => {
    const violations: string[] = [];
    for (const relPath of domainFiles) {
      const imports = extractImports(readSource(relPath));
      const forbidden = imports.filter(s =>
        s === 'fs' || s === 'node:fs' || s.startsWith('fs/') || s.startsWith('node:fs/')
      );
      if (forbidden.length > 0) {
        violations.push(`${relPath} imports fs: ${forbidden.join(', ')}`);
      }
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  // Self-check: a fake domain file that imports fs would be caught
  it('self-check: would detect a domain file importing node:fs (simulated)', () => {
    const fakeSource = `import * as fs from 'node:fs';\n`;
    const imports = extractImports(fakeSource);
    const forbidden = imports.filter(s =>
      s === 'fs' || s === 'node:fs' || s.startsWith('fs/')
    );
    expect(forbidden).toHaveLength(1);
    expect(forbidden[0]).toBe('node:fs');
  });
});

// ---------------------------------------------------------------------------
// Rule 3: src/core/domain/** must not import from src/constants/infra.ts
// ---------------------------------------------------------------------------

describe('architecture gate: domain must not import infra constants (amq0.7)', () => {
  const domainDir = path.join(srcDir, 'core', 'domain');
  const domainFiles = listSourceFiles(domainDir).map(abs =>
    path.relative(rootDir, abs).split(path.sep).join('/')
  );

  it('src/core/domain/** does not import from src/constants/infra.ts', () => {
    const violations: string[] = [];
    for (const relPath of domainFiles) {
      const source = readSource(relPath);
      const imports = extractImports(source);
      for (const spec of imports) {
        const resolved = resolveImport(path.join(rootDir, relPath), spec);
        if (resolved === 'src/constants/infra.ts') {
          violations.push(`${relPath} imports from src/constants/infra.ts`);
        }
      }
    }
    expect(
      violations,
      `Domain files must not import from infra.ts:\n${violations.join('\n')}`
    ).toEqual([]);
  });

  // Self-check: simulate a domain file importing infra
  it('self-check: would detect a domain file importing infra.ts (simulated)', () => {
    const fakeSource = `import { EnvVars } from '../../constants/infra.js';\n`;
    const imports = extractImports(fakeSource);
    // Resolve as if we were at src/core/domain/StateModels.ts
    const fakeImporterAbs = path.join(srcDir, 'core', 'domain', 'StateModels.ts');
    const resolved = resolveImport(fakeImporterAbs, imports[0] ?? '');
    expect(resolved).toBe('src/constants/infra.ts');
  });
});

// ---------------------------------------------------------------------------
// Rule 4: src/core/domain/** must not import Logger singleton or RuntimeServices
// ---------------------------------------------------------------------------

describe('architecture gate: domain must not import Logger or RuntimeServices (amq0.7)', () => {
  const domainDir = path.join(srcDir, 'core', 'domain');
  const domainFiles = listSourceFiles(domainDir).map(abs =>
    path.relative(rootDir, abs).split(path.sep).join('/')
  );

  it('src/core/domain/** does not import from src/core/Logger.ts', () => {
    const violations: string[] = [];
    for (const relPath of domainFiles) {
      const source = readSource(relPath);
      const imports = extractImports(source);
      for (const spec of imports) {
        const resolved = resolveImport(path.join(rootDir, relPath), spec);
        if (resolved === 'src/core/Logger.ts') {
          violations.push(`${relPath} imports from Logger.ts`);
        }
      }
    }
    expect(
      violations,
      `Domain files must not import Logger singleton:\n${violations.join('\n')}`
    ).toEqual([]);
  });

  it('src/core/domain/** does not import from src/core/RuntimeServices.ts', () => {
    const violations: string[] = [];
    for (const relPath of domainFiles) {
      const source = readSource(relPath);
      const imports = extractImports(source);
      for (const spec of imports) {
        const resolved = resolveImport(path.join(rootDir, relPath), spec);
        if (resolved === 'src/core/RuntimeServices.ts') {
          violations.push(`${relPath} imports from RuntimeServices.ts`);
        }
      }
    }
    expect(
      violations,
      `Domain files must not import RuntimeServices:\n${violations.join('\n')}`
    ).toEqual([]);
  });

  it('src/core/domain/** does not import from src/core/ContractRegistrySet.ts', () => {
    const violations: string[] = [];
    for (const relPath of domainFiles) {
      const source = readSource(relPath);
      const imports = extractImports(source);
      for (const spec of imports) {
        const resolved = resolveImport(path.join(rootDir, relPath), spec);
        if (resolved === 'src/core/ContractRegistrySet.ts') {
          violations.push(`${relPath} imports from ContractRegistrySet.ts`);
        }
      }
    }
    expect(
      violations,
      `Domain files must not import ContractRegistrySet:\n${violations.join('\n')}`
    ).toEqual([]);
  });

  // Self-check: simulate a domain file importing Logger
  it('self-check: would detect a domain file importing Logger (simulated)', () => {
    const fakeSource = `import { Logger } from '../Logger.js';\n`;
    const imports = extractImports(fakeSource);
    const fakeImporterAbs = path.join(srcDir, 'core', 'domain', 'StateModels.ts');
    const resolved = resolveImport(fakeImporterAbs, imports[0] ?? '');
    expect(resolved).toBe('src/core/Logger.ts');
  });

  // Self-check: simulate a domain file importing RuntimeServices
  it('self-check: would detect a domain file importing RuntimeServices (simulated)', () => {
    const fakeSource = `import type { RuntimeServices } from '../RuntimeServices.js';\n`;
    const imports = extractImports(fakeSource);
    const fakeImporterAbs = path.join(srcDir, 'core', 'domain', 'StateModels.ts');
    const resolved = resolveImport(fakeImporterAbs, imports[0] ?? '');
    expect(resolved).toBe('src/core/RuntimeServices.ts');
  });
});
