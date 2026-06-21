import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

describe('package lifecycle contract', () => {
  it('builds the declared CLI target when installed from a Git ref', () => {
    const packageJsonPath = path.join(PROJECT_ROOT, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
      bin?: Record<string, string>;
      scripts?: Record<string, string>;
    };

    expect(manifest.bin?.['orr-else']).toBe('dist/bin/init.js');
    expect(manifest.scripts?.['build']).toBe('tsc');
    expect(manifest.scripts?.['prepare']).toBe('npm run build');
  });

  it('exposes all required CI-gate scripts (amq0.7)', () => {
    const packageJsonPath = path.join(PROJECT_ROOT, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const scripts = manifest.scripts ?? {};

    // typecheck: strict tsconfig gate
    expect(scripts['typecheck'], 'typecheck script must exist').toBeDefined();
    expect(scripts['typecheck']).toContain('tsconfig.strict.json');

    // lint: eslint with ratchet baseline
    expect(scripts['lint'], 'lint script must exist').toBeDefined();
    expect(scripts['lint']).toContain('eslint');

    // dead-code: knip gate
    expect(scripts['dead-code'], 'dead-code script must exist').toBeDefined();
    expect(scripts['dead-code']).toContain('knip');

    // architecture: vitest architecture gate
    expect(scripts['architecture'], 'architecture script must exist').toBeDefined();
    expect(scripts['architecture']).toContain('architecture_gates');

    // check: umbrella gate that runs all gates
    expect(scripts['check'], 'check script must exist').toBeDefined();
    expect(scripts['check']).toContain('typecheck');
    expect(scripts['check']).toContain('lint');
    expect(scripts['check']).toContain('dead-code');
    expect(scripts['check']).toContain('architecture');
  });
});
