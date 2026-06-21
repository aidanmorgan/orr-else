/**
 * cerdiwenExtensionFixture.ts — harness-side fixture that mirrors the REAL
 * cerdiwen extension at /Users/aidan/dev/bankwest/cerdiwen/.pi/extensions/cerdiwen.ts.
 *
 * Importing cerdiwen.ts directly is infeasible in a vitest run (it resolves the
 * installed orr-else/contract singleton via createRequire under cerdiwen's
 * .pi/npm/node_modules — a different module instance than src/contract.ts — and
 * pulls 9 verify() modules with MCP SDK deps). This fixture mirrors the same
 * registrations against an INJECTED ContractRegistrySet (not the global singletons)
 * so tests get deterministic, isolated registry state.
 *
 * IMPORTANT: The derivation guard in cerdiwen_extension_projection_fixture.test.ts
 * reads the REAL cerdiwen.ts and asserts that the canonical name lists exported
 * below match the live consumer. Any drift between this fixture and the real
 * cerdiwen.ts will fail the derivation guard — update BOTH together.
 *
 * Uses src/contract.ts types + src/core/ContractRegistrySet.ts only.
 */

import {
  VerifyVerdict,
  type VerifyResult,
  type SkeletonExtractor,
  type ProjectionDef,
} from '../../../src/contract.js';
import type { ContractRegistrySet } from '../../../src/core/ContractRegistrySet.js';

// ---------------------------------------------------------------------------
// Canonical name lists (exported so both the test and the derivation guard
// can reuse them without duplicating the literal strings).
// ---------------------------------------------------------------------------

/**
 * The 11 namespaced projection keys registered by the real cerdiwen extension.
 * Format: "<artifactId>:<name>" (matches projections.register() call keys).
 */
export const CERDIWEN_PROJECTION_KEYS: readonly string[] = [
  'planContract:planSteps',
  'requirementsAnalysis:requirementsInventory',
  'requirementsAnalysis:traceability',
  'requirementsAnalysis:completenessGaps',
  'requirementsAnalysis:clarificationQuestions',
  'planContract:writeSet',
  'planContract:verifierObligations',
  'planContract:riskList',
  'requirementsAnalysis:referenceCitations',
  'contextCompactionSummary:nextAction',
  'contextCompactionSummary:evidenceRefs',
] as const;

/**
 * The file extensions for which cerdiwen registers skeleton extractors.
 * Mirrors the two loops in the real cerdiwen.ts extension.
 */
export const CERDIWEN_SKELETON_EXTS: readonly string[] = [
  '.py',
  '.pyi',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
] as const;

/**
 * The 9 tool names for which cerdiwen registers verify() callbacks.
 * Mirrors the verifier.register() calls in the real cerdiwen.ts extension.
 */
export const CERDIWEN_VERIFIER_TOOLS: readonly string[] = [
  'sonarqube',
  'codemap',
  'python_lsp',
  'reference_docs',
  'ast_grep',
  'smt_lib',
  'run_quality_checks',
  'requirements_schema',
  'plan_contract',
] as const;

// ---------------------------------------------------------------------------
// Projection definitions (mirrors the projections.register() calls in cerdiwen.ts)
// ---------------------------------------------------------------------------

const PROJECTION_DEFS: Record<string, ProjectionDef> = {
  'planContract:planSteps': {
    selectors: ['planSteps'],
    description: 'Ordered plan steps from the cerdiwen planContract artifact',
  },
  'requirementsAnalysis:requirementsInventory': {
    selectors: ['requirementsInventory'],
    description: 'Full inventory of discovered requirements',
  },
  'requirementsAnalysis:traceability': {
    selectors: ['traceability'],
    description: 'Traceability map (cerdiwen requirementsAnalysis schema)',
  },
  'requirementsAnalysis:completenessGaps': {
    selectors: ['completenessGaps'],
    description: 'Completeness gaps (cerdiwen requirementsAnalysis schema)',
  },
  'requirementsAnalysis:clarificationQuestions': {
    selectors: ['clarificationQuestions'],
    description: 'Clarification questions (cerdiwen requirementsAnalysis schema)',
  },
  'planContract:writeSet': {
    selectors: ['writeSet'],
    description: 'Approved write set (file paths the plan is allowed to modify)',
  },
  'planContract:verifierObligations': {
    selectors: ['verifierObligations'],
    description: 'Verifier obligations from the cerdiwen planContract artifact',
  },
  'planContract:riskList': {
    selectors: ['riskList'],
    description: 'Risk list from the cerdiwen planContract artifact',
  },
  'requirementsAnalysis:referenceCitations': {
    selectors: ['referenceDocsEvidence', 'returnedRuleReferences'],
    description: 'Reference-citation evidence from the cerdiwen requirementsAnalysis artifact',
  },
  'contextCompactionSummary:nextAction': {
    selectors: ['nextActionHint', 'nextAction'],
    description: 'Next-action hint from the cerdiwen contextCompactionSummary artifact',
  },
  'contextCompactionSummary:evidenceRefs': {
    selectors: ['evidenceRefs'],
    description: 'Evidence references from the cerdiwen contextCompactionSummary artifact',
  },
};

// ---------------------------------------------------------------------------
// Stub skeleton extractor (no-op; the fixture proves registration, not parsing)
// ---------------------------------------------------------------------------

const stubPythonExtractor: SkeletonExtractor = (_source: string): string => '';
const stubTsExtractor: SkeletonExtractor = (_source: string): string => '';

// ---------------------------------------------------------------------------
// Stub verify() (no-op NOT_APPLICABLE; proves registration, not semantics)
// ---------------------------------------------------------------------------

function stubVerify(): VerifyResult {
  return { verdict: VerifyVerdict.NOT_APPLICABLE, reasons: [] };
}

// ---------------------------------------------------------------------------
// Activation function — registers against the INJECTED registrySet, not globals
// ---------------------------------------------------------------------------

/**
 * Activate the cerdiwen extension against the given ContractRegistrySet.
 *
 * Mirrors what the real cerdiwen.ts does at module load against the global
 * singleton registries, but operates against an injected per-runtime set so
 * tests get isolated, deterministic registry state.
 *
 * Calling this function twice on the same registrySet is idempotent (last-wins
 * override): the second call replaces the prior registration and logs a warn,
 * but the resulting registry state is identical to a single call. No duplicate
 * entries accumulate.
 *
 * @param registrySet - The ContractRegistrySet to register into.
 */
export function activateCerdiwenExtension(registrySet: ContractRegistrySet): void {
  // (a) Register projection definitions
  for (const key of CERDIWEN_PROJECTION_KEYS) {
    const def = PROJECTION_DEFS[key];
    if (def !== undefined) {
      registrySet.projections.register(key, def);
    }
  }

  // (b) Register skeleton extractors
  for (const ext of ['.py', '.pyi']) {
    registrySet.skeletons.register(ext, stubPythonExtractor);
  }
  for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']) {
    registrySet.skeletons.register(ext, stubTsExtractor);
  }

  // (c) Register verifier callbacks
  for (const tool of CERDIWEN_VERIFIER_TOOLS) {
    registrySet.verifier.register(tool, stubVerify);
  }
}
