/**
 * orr-else lint
 *
 * pi-experiment-1elr.5: Standalone admission lint CLI.
 *
 * Runs the same admission rules as startup lint (runStartupLint) without
 * starting the harness, spawning a Supervisor, or requiring a Pi session.
 * Uses a no-op eventStore — no domain events are recorded.
 *
 * The report is written to <projectRoot>/.pi/startup-lint-report.json and
 * deterministic JSON is printed to stdout.
 *
 * Usage: orr-else lint [--json] [--config <path>] [--cwd <dir>]
 *
 * Exit codes:
 *   0 — all admission checks passed.
 *   1 — one or more blockers found (same static diagnostic as startup validation).
 */

import * as path from 'node:path';
import { ConfigLoader } from '../core/ConfigLoader.js';
import { Logger } from '../core/Logger.js';
import { runStartupLint } from '../core/StartupLint.js';
import { buildToolSurfaceCatalog } from '../core/ToolSurfaceCatalog.js';
import { SchemaRegistry } from '../core/SchemaRegistry.js';
import type { Command } from 'commander';

// ---------------------------------------------------------------------------
// No-op EventStore (lint runs without recording domain events)
// ---------------------------------------------------------------------------

const noopEventStore = {
  record: async (_type: string, _data: Record<string, unknown>): Promise<void> => { /* no-op */ },
} as import('../core/EventStore.js').EventStore;

// ---------------------------------------------------------------------------
// Main lint logic
// ---------------------------------------------------------------------------

export interface LintOptions {
  json: boolean;
  configPath?: string;
  projectRoot: string;
}

export async function runLint(opts: LintOptions): Promise<void> {
  const { json: jsonMode, configPath, projectRoot } = opts;

  // Suppress info/warn logger output so --json stdout is clean JSON.
  Logger.configure('error');
  const loader = new ConfigLoader(undefined, projectRoot, Logger);

  let config: import('../core/ConfigLoader.js').HarnessConfig;
  try {
    config = loader.load(configPath);
  } catch (err) {
    process.stderr.write(`orr-else lint: config admission failed\n${String(err)}\n`);
    process.exit(1);
  }

  const resolvedConfigPath = loader.getConfigPath();

  // Build a minimal schema registry (no external schemas — static checks only).
  const schemaRegistry = new SchemaRegistry();
  const knownSchemaInventory = new Set<string>();

  // Build the tool surface catalog.
  const catalog = buildToolSurfaceCatalog(config, [], []);

  const report = await runStartupLint({
    startupConfig: config,
    catalog,
    schemaRegistry,
    knownSchemaInventory,
    verifierRegistry: { has: () => false },
    configPath: resolvedConfigPath,
    projectRoot,
    eventStore: noopEventStore,
    // Inject no-op overrides for all checks that require runtime context the CLI
    // cannot provide: full schema registry, registered verifiers, project tools
    // running, coordinator extension path, backend manifests, or filesystem
    // policy files. Only static catalog/prompt-surface checks run.
    checks: {
      // Schema-registry-dependent: skip (no registered schemas in CLI mode).
      checkSchemaRegistryValid: () => { /* no schema registry in CLI mode */ },
      checkToolSchemaContractsValid: () => { /* no schema registry in CLI mode */ },
      checkGateSatisfyingNativeToolContracts: () => { /* no schema registry in CLI mode */ },
      checkBoundaryInventoryConforming: () => { /* no schema registry in CLI mode */ },
      // Verifier-dependent: skip (no registered verifiers in CLI mode).
      checkRequiredToolVerifiers: () => { /* no registered verifiers in CLI mode */ },
      checkRequiredToolContract: () => { /* no registered verifiers in CLI mode */ },
      // Runtime probe: skip (no project tools running in CLI mode).
      checkStartupProbeAdmission: async () => { /* no probes in CLI mode */ },
      // Extension-dependent: skip (no coordinator extension path in CLI mode).
      checkProjectAssetReadiness: async () => { /* no extension in CLI mode */ },
      // Backend-dependent: skip (no backend manifests in CLI mode).
      checkBackendReadinessAdmission: async () => { /* no backend manifests in CLI mode */ },
      // MCP exposure policy: skip (needs backend manifests in CLI mode).
      checkMcpExposurePolicy: () => { /* no backend manifests in CLI mode */ },
      // Trust/execution policy: skip (needs .pi/settings.json and execution-policy.json).
      checkProjectTrustConforming: () => { /* no policy files in CLI mode */ },
      checkExecutionBoundaryConforming: () => { /* no policy files in CLI mode */ },
    },
  });

  if (jsonMode) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    const status = report.ok ? 'PASSED' : 'FAILED';
    process.stdout.write(`orr-else lint\n`);
    process.stdout.write(`  config:   ${resolvedConfigPath}\n`);
    process.stdout.write(`  status:   ${status}\n`);
    process.stdout.write(`  blockers: ${report.blockers.length}\n`);
    process.stdout.write(`  warnings: ${report.warnings.length}\n`);
    if (report.blockers.length > 0) {
      process.stdout.write(`\nBlockers:\n`);
      for (const b of report.blockers) {
        process.stdout.write(`  [${b.ruleCode}] ${b.message}\n`);
      }
    }
    if (report.warnings.length > 0) {
      process.stdout.write(`\nWarnings:\n`);
      for (const w of report.warnings) {
        process.stdout.write(`  [${w.ruleCode}] ${w.message}\n`);
      }
    }
    process.stdout.write(`\nRun with --json for the stable deterministic output contract.\n`);
  }

  if (!report.ok) {
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Commander command registration (called from init.ts)
// ---------------------------------------------------------------------------

export function registerLintCommand(program: Command): void {
  program
    .command('lint')
    .description('Run admission lint checks without starting the harness')
    .option('--json', 'Output stable deterministic JSON (the stable contract)', false)
    .option('--config <path>', 'Path to harness.yaml (default: harness.yaml in cwd or ORR_ELSE_CONFIG_PATH)')
    .option('--cwd <dir>', 'Project root directory (default: process.cwd())', process.cwd())
    .action(async (opts: { json: boolean; config?: string; cwd: string }) => {
      const projectRoot = path.resolve(opts.cwd);
      await runLint({
        json: opts.json,
        configPath: opts.config,
        projectRoot,
      });
    });
}
