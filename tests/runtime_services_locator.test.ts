/**
 * Architecture test: no non-composition-root module may consume RuntimeServices as a broad
 * service-locator bag (i.e. declare a bare `services: RuntimeServices` parameter or field).
 *
 * Narrow `RuntimeServices['field']` projection imports (e.g. WorkerRunController's
 * `plugins: RuntimeServices['plugins']`) are allowed.
 *
 * To check the allowlist is correct: temporarily add
 *   function _probe(services: RuntimeServices) {}
 * to src/extension/CoordinatorController.ts — this test must FAIL; then revert.
 *
 * NOTE: The extension/ subfiles below are allowlisted because they pre-date this
 * architectural gate (pi-experiment-amq0.6) and use the broad bag for historical
 * reasons. Future beads should narrow each one; adding new broad consumers to
 * this allowlist requires explicit justification.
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
  // extension/ subfiles below pre-date the architectural gate; pending narrowing in future beads.
  'extension/AgentLifecycleController.ts': 'Pre-dates gate; pending narrowing.',
  'extension/ExtensionBootstrap.ts': 'Pre-dates gate; pending narrowing.',
  'extension/NativeToolPolicy.ts': 'Pre-dates gate; pending narrowing.',
  'extension/PiObservers.ts': 'Pre-dates gate; pending narrowing.',
  'extension/SignalController.ts': 'Pre-dates gate; pending narrowing.',
  'extension/ToolExecutionWrapper.ts': 'Pre-dates gate; pending narrowing.',
  'extension/WorkerRunController.ts': 'Pre-dates gate; scanTerminalFailureLimit/preloadTerminalFailureLimit narrowed; remaining functions pending.',
};

/** Regex that matches a bare `services: RuntimeServices` parameter or field. */
const BROAD_USAGE_RE = /services\s*:\s*RuntimeServices/;

/**
 * Worker-run functions must use WorkerRunDeps, not the broad RuntimeServices bag.
 * This assertion catches cases where the allowlisted extension.ts retains broad parameters
 * for functions that were already narrowed.
 */
const WORKER_RUN_NARROW_RE = /services:\s*WorkerRunDeps/;
const WORKER_RUN_FUNCTION_NAMES = ['initializeWorkerRun', 'runParentSequenceActionsBeforeActive'];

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

  it('worker-run functions use WorkerRunDeps, not the broad RuntimeServices bag', () => {
    const srcRoot = path.resolve(__dirname, '../src');
    const extensionFile = path.join(srcRoot, 'extension.ts');
    const content = fs.readFileSync(extensionFile, 'utf-8');

    // Each worker-run function must have a services: WorkerRunDeps parameter
    const missingNarrow: string[] = [];
    for (const fnName of WORKER_RUN_FUNCTION_NAMES) {
      // Find the function definition and check the parameter within ~5 lines
      const fnIdx = content.indexOf(`function ${fnName}`);
      if (fnIdx === -1) {
        missingNarrow.push(`${fnName} — function not found in extension.ts`);
        continue;
      }
      // Scan the next 300 chars for the parameter declaration
      const window = content.slice(fnIdx, fnIdx + 300);
      if (!WORKER_RUN_NARROW_RE.test(window)) {
        missingNarrow.push(`${fnName} — does not declare 'services: WorkerRunDeps'`);
      }
    }

    if (missingNarrow.length > 0) {
      throw new Error(
        'Worker-run functions must use WorkerRunDeps, not services: RuntimeServices.\n' +
        'These functions were supposed to be narrowed:\n' +
        missingNarrow.map(v => `  ${v}`).join('\n')
      );
    }

    expect(missingNarrow).toHaveLength(0);
  });
});
