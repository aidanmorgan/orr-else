/**
 * Architecture test: no non-composition-root module may consume RuntimeServices as a broad
 * service-locator bag (i.e. declare a bare `services: RuntimeServices` parameter or field).
 *
 * Narrow `RuntimeServices['field']` projection imports (e.g. WorkerRunController's
 * `plugins: RuntimeServices['plugins']`) are allowed.
 *
 * To check the allowlist is correct: temporarily add
 *   function _probe(services: RuntimeServices) {}
 * to src/extension/PiObservers.ts — this test must FAIL; then revert.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Files that are permitted to use RuntimeServices as a broad service-locator bag.
 * Key = src-relative path (forward-slash), Value = reason.
 */
const BROAD_CONSUMER_ALLOWLIST: Record<string, string> = {
  'extension.ts': 'Composition root — assembles and threads RuntimeServices through the extension.',
  'core/RuntimeServices.ts': 'Defines the RuntimeServices interface and createRuntimeServices factory.',
  'core/Supervisor.ts': 'Pre-amq0.6 broad consumer; designated for narrowing in a follow-up bead.',
  'core/ToolRegistry.ts': 'Pre-amq0.6 broad consumer; designated for narrowing in a follow-up bead.',
};

/** Regex that matches a bare `services: RuntimeServices` parameter or field. */
const BROAD_USAGE_RE = /services\s*:\s*RuntimeServices/;

function collectSrcFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSrcFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('RuntimeServices service-locator architecture gate', () => {
  it('no non-composition-root module uses RuntimeServices as a broad service-locator bag', () => {
    const srcRoot = path.resolve(__dirname, '../src');
    const files = collectSrcFiles(srcRoot);
    const violations: string[] = [];

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf-8');
      if (!BROAD_USAGE_RE.test(content)) continue;

      // Relative path from src/ for allowlist lookup (forward slashes)
      const rel = path.relative(srcRoot, file).replaceAll(path.sep, '/');
      if (rel in BROAD_CONSUMER_ALLOWLIST) continue;

      violations.push(`${rel} — uses 'services: RuntimeServices' but is not in the allowlist`);
    }

    if (violations.length > 0) {
      throw new Error(
        'Non-composition-root modules are consuming RuntimeServices as a broad service locator.\n' +
        'Either narrow the dependency surface (define a narrow Deps interface next to the consumer)\n' +
        'or add an entry to BROAD_CONSUMER_ALLOWLIST with a clear reason.\n\n' +
        'Violations:\n' + violations.map(v => `  ${v}`).join('\n')
      );
    }

    expect(violations).toHaveLength(0);
  });
});
