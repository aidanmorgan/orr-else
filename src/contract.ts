/**
 * orr-else/contract — the canonical, harness-OWNED tool + verify contract.
 *
 * This is the single source of truth for the tool-result base shape, the
 * verify() callback contract, and the two module-level registries
 * (`verifier`, `skeletons`) that consuming-project extensions register into.
 *
 * Design constraints (binding, see pi-experiment-0yt5.15):
 *  - PURE TYPES + a THIN register API only. This module must NOT import any
 *    heavy harness module (EventStore, ConfigLoader, plugins, winston Logger,
 *    …). Keeping the import graph lean lets tools depend on the TYPES and the
 *    pi extension depend on the runtime register API without dragging in the
 *    whole harness. A lean-import test asserts this.
 *  - The harness imports NO consumer code; consumers import FROM here.
 *  - The registries are module-level singletons created on FIRST IMPORT of
 *    this module, independent of extension load order.
 */

// ---------------------------------------------------------------------------
// (1) ToolResultBase — the thin "did the tool RUN" base shape.
//
// EXACTLY these 5 fields. `status` reports whether the tool RAN to completion
// (PASSED) or could not run (REJECTED) — it is NOT a semantic verdict. The
// semantic judgement lives in VerifyResult.verdict, produced by a registered
// verify() callback, never here.
// ---------------------------------------------------------------------------

/**
 * Did the tool RUN? Not a semantic verdict.
 *
 *   PASSED      — the tool ran to completion; its raw output is durable.
 *   REJECTED    — the tool could not complete (transport, timeout, input, infra).
 *   UNAVAILABLE — the tool binary / MCP server was not found (ENOENT / module
 *                 probe failure). Always non-PASSED; always blocks required-tool
 *                 satisfaction at the verifier gate.
 *
 * This is the SINGLE verifier-visible run-status union. All consumers must
 * import from this module; do NOT redefine a local PASSED/REJECTED/UNAVAILABLE
 * union elsewhere.
 */
export type ToolRunStatus = 'PASSED' | 'REJECTED' | 'UNAVAILABLE';

/** Why a tool could not RUN (advisory categorisation of a REJECTED run). */
export type ToolFailureCategory = 'TRANSPORT' | 'TIMEOUT' | 'INPUT' | 'INFRA';

export interface ToolResultBase {
  /** The tool name (matches the key it registered its verify() under). */
  tool: string;
  /** Did the tool RUN to completion? NOT a semantic pass/fail verdict. */
  status: ToolRunStatus;
  /** Present only when `status === 'REJECTED'`; categorises the run failure. */
  failureCategory?: ToolFailureCategory;
  /** Path to the file holding the tool's raw output. */
  outputFile: string;
  /** Size in bytes of `outputFile` (for the tool's own token accounting). */
  outputFileBytes: number;
}

// ---------------------------------------------------------------------------
// (2) VerifyVerdict + VerifyResult — the semantic judgement.
//
// `verdict` is the enum value and is NEVER null/undefined. There is NO boolean
// `pass` field. `failureOutcome` is ADVISORY metadata only — the harness NEVER
// auto-routes on it.
// ---------------------------------------------------------------------------

export enum VerifyVerdict {
  PASS = 'PASS',
  FAIL = 'FAIL',
  NOT_APPLICABLE = 'NOT_APPLICABLE'
}

export interface VerifyResult {
  /** The semantic judgement. Always one of the enum members; never null. */
  verdict: VerifyVerdict;
  /** Human-readable reasons backing the verdict. */
  reasons: string[];
  /** ADVISORY only — the harness never auto-routes on this. */
  failureOutcome?: string;
}

// ---------------------------------------------------------------------------
// (3) VerifyContext — canonical evidence handles exposed to every verify() callback.
//
// `artifacts` maps a declared-artifact NAME to its PATH.
// `evidenceHandles` maps a tool NAME to its VALIDATED canonical evidence handle
// (VerifyEvidenceHandle). The handle carries semanticArtifactPath, schema
// id/version, hash, byte count, invocationId, toolName, state/action identity
// (admittedExecutionBoundary), admitted fingerprint, and run status.
//
// Path-only toolOutputs is REMOVED. Verifiers read the semanticArtifactPath
// from the handle (handle.semanticArtifactPath) instead of a raw top-level
// path string. The gate validates every handle before it appears here: missing,
// malformed, outputFile-only, command-envelope, child-ToolResultBase, stale-
// fingerprint, hash-mismatch, and out-of-root handles never reach a callback.
// ---------------------------------------------------------------------------

/**
 * Validated canonical evidence handle exposed to verifier callbacks.
 *
 * This is the verifier-facing subset of the full ToolEvidenceHandle shape
 * (src/core/ToolEvidenceHandle.ts). It is defined inline here to keep
 * contract.ts lean (no ./core imports). VerifierGate validates incoming
 * ToolEvidenceHandle instances and casts them to this type before passing
 * them into VerifyContext — the shapes are structurally identical for all
 * verifier-visible fields.
 *
 * DO NOT add mutable fields or non-readonly properties. This is a read-only
 * view of the validated evidence: a verifier callback MUST NOT modify handles.
 */
export interface VerifyEvidenceHandle {
  /** Handle schema revision (= TOOL_EVIDENCE_HANDLE_SCHEMA_VERSION). */
  readonly schemaVersion: string;
  /** The tool name as registered with Pi. */
  readonly toolName: string;
  /** Unique per-invocation id (from ToolCallPathAllocation). */
  readonly invocationId: string;
  /** Did the tool EXECUTE to completion? NOT a semantic verdict. */
  readonly runStatus: 'PASSED' | 'REJECTED' | 'UNAVAILABLE';
  /** Why it was REJECTED (present only when REJECTED). */
  readonly failureCategory?: 'TRANSPORT' | 'TIMEOUT' | 'INPUT' | 'INFRA';
  /**
   * Absolute path to the primary semantic output file.
   * Gate logic uses this path. REQUIRED for PASSED runs (zog2.8).
   * May be absent for REJECTED/UNAVAILABLE runs.
   */
  readonly semanticArtifactPath?: string;
  /** Byte count of semanticArtifactPath (for token accounting). */
  readonly semanticArtifactBytes?: number;
  /** Hex SHA-256 of semanticArtifactPath (for integrity checking). */
  readonly semanticArtifactSha256?: string;
  /** Absolute path to PI_TOOL_OUTPUT_DIR for this project. */
  readonly toolOutputRoot: string;
  /** 'summary' | 'none' — whether an RTK summary is present. */
  readonly summaryMode: 'summary' | 'none';
  /** Harness build fingerprint at the time this handle was produced. */
  readonly admittedHarnessFingerprint: string;
  /** The (bead, state, action) scope this handle was produced in. */
  readonly admittedExecutionBoundary: string;
}

export interface VerifyContext {
  beadId: string;
  stateId: string;
  actionId: string;
  /** The write-set paths for this transition. */
  writeSet: string[];
  /** Declared-artifact name → artifact PATH. */
  artifacts: Record<string, string>;
  /**
   * Tool name → validated canonical evidence handle.
   *
   * Replaces the old path-only toolOutputs map (pi-experiment-yhec, no-backcompat).
   * Every handle in this map has been validated by the gate:
   *   - schemaVersion, toolName, invocationId, runStatus, toolOutputRoot,
   *     admittedHarnessFingerprint, admittedExecutionBoundary are non-empty.
   *   - semanticArtifactPath (when present) is inside toolOutputRoot.
   *   - No rawOutput / modelFacingRawOutput fields.
   *   - Missing/malformed/outputFile-only events never appear here.
   *
   * To read the artifact path: handle.semanticArtifactPath
   * To check run status:       handle.runStatus
   */
  evidenceHandles: Record<string, VerifyEvidenceHandle>;
}

// ---------------------------------------------------------------------------
// (4) Callback function types.
// ---------------------------------------------------------------------------

/** A per-tool verify() callback. May be sync or async. */
export type VerifyCallback = (ctx: VerifyContext) => VerifyResult | Promise<VerifyResult>;

/** A read_path_context skeleton extractor: source text → skeleton text. */
export type SkeletonExtractor = (source: string) => string;

/**
 * A named artifact projection: a SCHEMA-FREE mapping from a model-facing
 * projection name to the ordered list of candidate dot-path selectors that
 * extract the relevant subtree from an artifact's JSON.
 *
 * This is deliberately generic — it embeds NO knowledge of any specific
 * project's artifact schema. The harness query_artifact tool resolves a named
 * projection by looking it up in the `projections` registry and trying each
 * candidate selector against the artifact JSON in order, returning the first
 * that resolves to a defined value. Consuming-project extensions register
 * their own projections (e.g. cerdiwen's planContract/requirementsAnalysis
 * projections) at load via `projections.register(name, def)`.
 */
export interface ProjectionDef {
  /**
   * Ordered list of candidate dot-paths to try against the artifact JSON.
   * The first selector that resolves to a defined value wins.
   * An empty string means "return the root".
   */
  selectors: [string, ...string[]];
  /** Short human description for summaries / rejection hints. */
  description?: string;
}

// ---------------------------------------------------------------------------
// Minimal lean logger.
//
// The override log MUST NOT drag in the heavy winston Logger. We accept an
// injectable logger and default to a tiny console-backed one. This keeps the
// contract's import graph lean while still surfacing last-wins overrides.
// ---------------------------------------------------------------------------

export interface ContractLogger {
  warn(message: string): void;
}

const defaultLogger: ContractLogger = {
  warn(message: string): void {
     
    console.warn(message);
  }
};

// ---------------------------------------------------------------------------
// (5) The three module-level singleton registries.
//
// A generic last-wins registry: a second registration of the same name
// REPLACES the prior callback and LOGS the override (it does NOT throw).
// ---------------------------------------------------------------------------

class Registry<Fn> {
  private readonly entries = new Map<string, Fn>();

  constructor(
    private readonly label: string,
    private logger: ContractLogger = defaultLogger
  ) {}

  /**
   * Register `fn` under `name`. LAST-WINS idempotent override: a second
   * registration of the same name REPLACES the prior one and logs the
   * override — it does NOT throw.
   */
  register(name: string, fn: Fn): void {
    if (this.entries.has(name)) {
      this.logger.warn(
        `[orr-else/contract] ${this.label}: re-registering "${name}" — replacing the prior registration (last-wins).`
      );
    }
    this.entries.set(name, fn);
  }

  /** Look up the callback registered under `name`, if any. */
  get(name: string): Fn | undefined {
    return this.entries.get(name);
  }

  /** True if a callback is registered under `name`. */
  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** All registered names (for diagnostics / the harness loops). */
  names(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * Swap the logger (test seam). Returns the registry for chaining.
   * Not used in production; the default console logger is lean enough.
   */
  withLogger(logger: ContractLogger): this {
    this.logger = logger;
    return this;
  }
}

/**
 * The harness-owned verify() registry. Consuming-project extensions call
 * `verifier.register(toolName, fn)` once per tool at load; the harness verifier
 * loop looks the callback up via `verifier.get(toolName)` and invokes it.
 */
export const verifier = new Registry<VerifyCallback>('verifier');

/**
 * The harness-owned read_path_context skeleton-extractor registry. Consuming
 * extensions call `skeletons.register(ext, fn)`; the skeleton loop looks the
 * extractor up by file extension and invokes it.
 */
export const skeletons = new Registry<SkeletonExtractor>('skeletons');

/**
 * The harness-owned named-projection registry. Consuming-project extensions
 * call `projections.register(name, def)` once per projection at load; the
 * generic query_artifact tool looks a projection up via `projections.get(name)`
 * and resolves its candidate selectors against the artifact JSON.
 *
 * Projection names are namespaced by artifact type using a `<artifactId>:<name>`
 * key (e.g. `planContract:writeSet`) so the flat last-wins Registry can hold
 * projections for any artifact type without coupling to a schema. The harness
 * NEVER pre-registers any project's projections — an UNregistered named
 * projection falls back to the generic dot-path selector.
 */
export const projections = new Registry<ProjectionDef>('projections');

/** Exported for tests that need to assert registry behaviour generically. */
export type { Registry };

// ---------------------------------------------------------------------------
// (6) Conformance Fixture interfaces, validator, and registry (qggd.1).
//
// Three generic fixture shapes — ToolClassificationFixture, BackendManifestFixture,
// SchemaExampleFixture — declared locally (NO imports) so contract.ts stays lean.
// Consumers call conformanceFixtures.register* at extension load; harness/tests
// read via the getters. The harness ships ZERO consumer fixtures here.
// ---------------------------------------------------------------------------

/**
 * Which class of evidence a tool produces.
 * Declared locally here to keep contract.ts free of ./core imports
 * (lean-imports invariant).
 */
export type ConformanceEvidenceClass =
  | 'VERIFIER_BACKED_SEMANTIC_ARTIFACT'
  | 'CONTROL_PLANE_ACK'
  | 'PRESENCE_ONLY';

/**
 * Who owns the verify() callback for a tool, from the conformance perspective.
 * Declared locally here (no ./core import).
 */
export type ConformanceVerifyOwner = 'harness' | 'consumer-extension' | 'none';

/**
 * Generic per-tool evidence-class classification fixture.
 *
 * Consumers register one entry per required tool to describe how the harness
 * should classify its evidence. The harness embeds NO consumer tool names —
 * fixtures are registered by the consumer extension at load.
 */
export interface ToolClassificationFixture {
  /** Tool name as declared in the consumer's harness.yaml requiredTools. */
  toolName: string;
  /** Which class of evidence this tool produces. */
  evidenceClass: ConformanceEvidenceClass;
  /** Whether the consumer declares expectsVerify:true for this tool. */
  expectsVerify: boolean;
  /** Whether a verify() callback is registered for this tool. */
  hasVerifyCallback: boolean;
  /** Who owns the verify() callback. */
  verifyOwner: ConformanceVerifyOwner;
  /**
   * Whether this tool emits an RTK summary on PASSED runs.
   *
   *   'summary' — the tool emits summaryMode:'summary' + rtkSummary on PASSED runs
   *               (canonical-path tools on the full evidence pipeline).
   *   'none'    — the tool explicitly opts out of RTK summary on PASSED runs
   *               (emits summaryMode:'none' + noSummaryReason).
   *
   * Required for every configured project tool. The startup lint
   * checkToolSummaryDeclarations() flags any required tool whose fixture
   * omits this field.
   */
  summaryDeclaration: 'summary' | 'none';
  /** Optional rationale note. */
  notes?: string;
}

/**
 * One backend entry in a backend readiness manifest fixture.
 * Mirrors BackendEntry in src/core/BackendReadiness.ts but declared locally.
 */
export interface BackendManifestFixtureEntry {
  /** Unique service identifier. */
  name: string;
  /** Hostname to probe. Defaults to "localhost" when omitted. */
  host?: string;
  /** TCP port to probe (integer 1..65535). */
  port: number;
  /** Whether a missing backend is a fatal startup failure. */
  required: boolean;
  /** Human-readable remediation hint. */
  remediation: string;
  /** Optional human-readable description. */
  description?: string;
}

/**
 * Generic backend readiness manifest fixture.
 *
 * Consumers register one manifest describing their required backend services.
 * The harness embeds NO consumer backend names — fixtures are registered by
 * the consumer extension at load.
 */
export interface BackendManifestFixture {
  /** Non-empty list of backend entries to probe. */
  backends: BackendManifestFixtureEntry[];
}

/**
 * One schema example (positive or negative) within a SchemaExampleFixture.
 */
export interface SchemaExampleEntry {
  /** Optional human-readable label for the example. */
  label?: string;
  /** The example value (any JSON-compatible value). */
  value: unknown;
}

/**
 * Generic schema example fixture.
 *
 * Consumers register positive + negative examples for each schema they own.
 * The harness embeds NO consumer schema ids — fixtures are registered by the
 * consumer extension at load.
 */
export interface SchemaExampleFixture {
  /** The schema id this fixture covers. */
  schemaId: string;
  /** One or more valid examples (must have at least one). */
  positiveFixtures: SchemaExampleEntry[];
  /** One or more invalid examples (must have at least one). */
  negativeFixtures: SchemaExampleEntry[];
}

/**
 * Thrown by the pure structural validators when a conformance fixture is
 * malformed. Consumers catch this at registration time to surface clear errors.
 */
export class ConformanceFixtureValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConformanceFixtureValidationError';
  }
}

// ---------------------------------------------------------------------------
// Pure structural validators (no AJV, no imports, no side effects).
// Each validator throws ConformanceFixtureValidationError on malformed input.
// ---------------------------------------------------------------------------

const VALID_EVIDENCE_CLASSES: readonly ConformanceEvidenceClass[] = [
  'VERIFIER_BACKED_SEMANTIC_ARTIFACT',
  'CONTROL_PLANE_ACK',
  'PRESENCE_ONLY',
];

const VALID_VERIFY_OWNERS: readonly ConformanceVerifyOwner[] = [
  'harness',
  'consumer-extension',
  'none',
];

const VALID_SUMMARY_DECLARATIONS: readonly string[] = ['summary', 'none'];

/** Validate a ToolClassificationFixture. Throws ConformanceFixtureValidationError on failure. */
export function validateToolClassificationFixture(f: unknown): asserts f is ToolClassificationFixture {
  if (typeof f !== 'object' || f === null) {
    throw new ConformanceFixtureValidationError('ToolClassificationFixture must be a non-null object');
  }
  const obj = f as Record<string, unknown>;
  if (typeof obj['toolName'] !== 'string' || (obj['toolName'] as string).length === 0) {
    throw new ConformanceFixtureValidationError('ToolClassificationFixture.toolName must be a non-empty string');
  }
  if (!VALID_EVIDENCE_CLASSES.includes(obj['evidenceClass'] as ConformanceEvidenceClass)) {
    throw new ConformanceFixtureValidationError(
      `ToolClassificationFixture.evidenceClass must be one of: ${VALID_EVIDENCE_CLASSES.join(', ')}; got: ${String(obj['evidenceClass'])}`
    );
  }
  if (typeof obj['expectsVerify'] !== 'boolean') {
    throw new ConformanceFixtureValidationError('ToolClassificationFixture.expectsVerify must be a boolean');
  }
  if (typeof obj['hasVerifyCallback'] !== 'boolean') {
    throw new ConformanceFixtureValidationError('ToolClassificationFixture.hasVerifyCallback must be a boolean');
  }
  if (!VALID_VERIFY_OWNERS.includes(obj['verifyOwner'] as ConformanceVerifyOwner)) {
    throw new ConformanceFixtureValidationError(
      `ToolClassificationFixture.verifyOwner must be one of: ${VALID_VERIFY_OWNERS.join(', ')}; got: ${String(obj['verifyOwner'])}`
    );
  }
  if (!VALID_SUMMARY_DECLARATIONS.includes(obj['summaryDeclaration'] as string)) {
    throw new ConformanceFixtureValidationError(
      `ToolClassificationFixture.summaryDeclaration must be one of: ${VALID_SUMMARY_DECLARATIONS.join(', ')}; got: ${String(obj['summaryDeclaration'])}`
    );
  }
}

/** Validate a BackendManifestFixture. Throws ConformanceFixtureValidationError on failure. */
export function validateBackendManifestFixture(f: unknown): asserts f is BackendManifestFixture {
  if (typeof f !== 'object' || f === null) {
    throw new ConformanceFixtureValidationError('BackendManifestFixture must be a non-null object');
  }
  const obj = f as Record<string, unknown>;
  if (!Array.isArray(obj['backends']) || (obj['backends'] as unknown[]).length === 0) {
    throw new ConformanceFixtureValidationError('BackendManifestFixture.backends must be a non-empty array');
  }
  const backends = obj['backends'] as unknown[];
  for (let i = 0; i < backends.length; i++) {
    const entry = backends[i];
    if (typeof entry !== 'object' || entry === null) {
      throw new ConformanceFixtureValidationError(`BackendManifestFixture.backends[${i}] must be a non-null object`);
    }
    const e = entry as Record<string, unknown>;
    if (typeof e['name'] !== 'string' || (e['name'] as string).length === 0) {
      throw new ConformanceFixtureValidationError(`BackendManifestFixture.backends[${i}].name must be a non-empty string`);
    }
    if (
      typeof e['port'] !== 'number' ||
      !Number.isInteger(e['port']) ||
      (e['port'] as number) < 1 ||
      (e['port'] as number) > 65535
    ) {
      throw new ConformanceFixtureValidationError(
        `BackendManifestFixture.backends[${i}].port must be an integer in 1..65535; got: ${String(e['port'])}`
      );
    }
    if (typeof e['required'] !== 'boolean') {
      throw new ConformanceFixtureValidationError(`BackendManifestFixture.backends[${i}].required must be a boolean`);
    }
    if (typeof e['remediation'] !== 'string' || (e['remediation'] as string).length === 0) {
      throw new ConformanceFixtureValidationError(`BackendManifestFixture.backends[${i}].remediation must be a non-empty string`);
    }
  }
}

/** Validate a SchemaExampleFixture. Throws ConformanceFixtureValidationError on failure. */
export function validateSchemaExampleFixture(f: unknown): asserts f is SchemaExampleFixture {
  if (typeof f !== 'object' || f === null) {
    throw new ConformanceFixtureValidationError('SchemaExampleFixture must be a non-null object');
  }
  const obj = f as Record<string, unknown>;
  if (typeof obj['schemaId'] !== 'string' || (obj['schemaId'] as string).length === 0) {
    throw new ConformanceFixtureValidationError('SchemaExampleFixture.schemaId must be a non-empty string');
  }
  if (!Array.isArray(obj['positiveFixtures']) || (obj['positiveFixtures'] as unknown[]).length === 0) {
    throw new ConformanceFixtureValidationError('SchemaExampleFixture.positiveFixtures must be a non-empty array');
  }
  if (!Array.isArray(obj['negativeFixtures']) || (obj['negativeFixtures'] as unknown[]).length === 0) {
    throw new ConformanceFixtureValidationError('SchemaExampleFixture.negativeFixtures must be a non-empty array');
  }
}

// ---------------------------------------------------------------------------
// ConformanceFixtureRegistry — last-wins-with-warn semantics.
// Classifications keyed by toolName; schemaExamples keyed by schemaId;
// manifests accumulated as a list (no natural key for a whole manifest).
// ---------------------------------------------------------------------------

class ConformanceFixtureRegistry {
  private readonly classifications = new Map<string, ToolClassificationFixture>();
  private readonly manifests: BackendManifestFixture[] = [];
  private readonly examples = new Map<string, SchemaExampleFixture>();
  private logger: ContractLogger = defaultLogger;

  /**
   * Register a ToolClassificationFixture. Last-wins: a second registration for
   * the same toolName replaces the prior one and logs the override.
   */
  registerToolClassification(fixture: ToolClassificationFixture): void {
    validateToolClassificationFixture(fixture);
    if (this.classifications.has(fixture.toolName)) {
      this.logger.warn(
        `[orr-else/contract] conformanceFixtures: re-registering toolClassification "${fixture.toolName}" — replacing the prior registration (last-wins).`
      );
    }
    this.classifications.set(fixture.toolName, fixture);
  }

  /**
   * Register a BackendManifestFixture. Manifests are accumulated as a list
   * (no single natural key). Appends unconditionally.
   */
  registerBackendManifest(fixture: BackendManifestFixture): void {
    validateBackendManifestFixture(fixture);
    this.manifests.push(fixture);
  }

  /**
   * Register a SchemaExampleFixture. Last-wins: a second registration for
   * the same schemaId replaces the prior one and logs the override.
   */
  registerSchemaExample(fixture: SchemaExampleFixture): void {
    validateSchemaExampleFixture(fixture);
    if (this.examples.has(fixture.schemaId)) {
      this.logger.warn(
        `[orr-else/contract] conformanceFixtures: re-registering schemaExample "${fixture.schemaId}" — replacing the prior registration (last-wins).`
      );
    }
    this.examples.set(fixture.schemaId, fixture);
  }

  /** All registered tool classification fixtures (in insertion order). */
  toolClassifications(): readonly ToolClassificationFixture[] {
    return [...this.classifications.values()];
  }

  /** All registered backend manifest fixtures (in registration order). */
  backendManifests(): readonly BackendManifestFixture[] {
    return [...this.manifests];
  }

  /** All registered schema example fixtures (in insertion order). */
  schemaExamples(): readonly SchemaExampleFixture[] {
    return [...this.examples.values()];
  }

  /** All registered tool names (for diagnostics). */
  toolClassificationNames(): string[] {
    return [...this.classifications.keys()];
  }

  /** All registered schema ids (for diagnostics). */
  schemaExampleIds(): string[] {
    return [...this.examples.keys()];
  }

  /**
   * Swap the logger (test seam). Returns the registry for chaining.
   */
  withLogger(logger: ContractLogger): this {
    this.logger = logger;
    return this;
  }

  /**
   * Remove all registered backend manifests. FOR TEST USE ONLY.
   * Call in afterEach to prevent manifest leak between wiring tests.
   * pi-experiment-6q0y.34
   */
  _clearBackendManifestsForTest(): void {
    (this.manifests as BackendManifestFixture[]).length = 0;
  }
}

/**
 * The harness-owned conformance fixture registry. Consuming-project extensions
 * call `conformanceFixtures.register*` at load; the harness/tests read via the
 * getters. The harness ships ZERO consumer fixtures here — all fixtures are
 * registered by consumers.
 *
 * Three fixture kinds are supported:
 *   - toolClassifications: per-tool evidence-class classifications (keyed by toolName).
 *   - backendManifests: backend readiness manifest descriptions (accumulated list).
 *   - schemaExamples: schema positive/negative fixture sets (keyed by schemaId).
 */
export const conformanceFixtures = new ConformanceFixtureRegistry();

/** Exported for tests that need to construct or type the registry. */
export type { ConformanceFixtureRegistry };

// ---------------------------------------------------------------------------
// (7) Generic drift-check scaffolding (qggd.1).
//
// Pure functions that operate over WHATEVER is registered, not hardcoded constants.
// Takes inputs as arguments — the harness embeds no consumer lists.
// ---------------------------------------------------------------------------

/**
 * Result of a coverage check: which required names are missing from the registered
 * set, and which registered names are not in the required set.
 */
export interface CoverageCheckResult {
  /** Required names absent from the registered fixtures. */
  missing: string[];
  /** Registered names not present in the required set. */
  extra: string[];
}

/**
 * Check whether the registered tool classifications cover a given required set.
 *
 * @param registeredClassifications - Fixtures currently registered (from toolClassifications()).
 * @param requiredToolNames - The consumer-supplied set of required tool names to cover.
 * @returns { missing, extra } — both empty arrays means full coverage with no extras.
 */
export function checkToolClassificationCoverage(
  registeredClassifications: readonly ToolClassificationFixture[],
  requiredToolNames: readonly string[]
): CoverageCheckResult {
  const registeredSet = new Set(registeredClassifications.map((f) => f.toolName));
  const requiredSet = new Set(requiredToolNames);
  const missing = [...requiredSet].filter((n) => !registeredSet.has(n));
  const extra = [...registeredSet].filter((n) => !requiredSet.has(n));
  return { missing, extra };
}

/**
 * Check whether the registered schema examples cover a given set of schema ids.
 *
 * @param registeredExamples - Fixtures currently registered (from schemaExamples()).
 * @param requiredSchemaIds - The consumer-supplied set of schema ids to cover.
 * @returns { missing, extra } — both empty arrays means full coverage with no extras.
 */
export function checkSchemaExampleCoverage(
  registeredExamples: readonly SchemaExampleFixture[],
  requiredSchemaIds: readonly string[]
): CoverageCheckResult {
  const registeredSet = new Set(registeredExamples.map((f) => f.schemaId));
  const requiredSet = new Set(requiredSchemaIds);
  const missing = [...requiredSet].filter((n) => !registeredSet.has(n));
  const extra = [...registeredSet].filter((n) => !requiredSet.has(n));
  return { missing, extra };
}

/**
 * Result of a summary declaration check: which required project tools have
 * no summaryDeclaration in their registered fixture.
 */
export interface SummaryDeclarationCheckResult {
  /** Required tool names whose registered fixture is missing summaryDeclaration. */
  missingDeclaration: string[];
}

/**
 * Check whether every configured project tool's registered classification fixture
 * carries a summaryDeclaration ('summary' | 'none').
 *
 * Since validateToolClassificationFixture now enforces summaryDeclaration at
 * registration, a fixture can only appear here with a valid declaration. This
 * function flags required tool names that have NO registered fixture at all
 * (i.e. their classification was never registered). Tools whose fixture is
 * registered but whose summaryDeclaration is invalid are rejected at
 * registration time, not here.
 *
 * @param registeredClassifications - Fixtures currently registered (from toolClassifications()).
 * @param requiredToolNames - The consumer-supplied set of required project tool names to check.
 * @returns { missingDeclaration } — empty means every required tool has declared its summary mode.
 */
export function checkToolSummaryDeclarations(
  registeredClassifications: readonly ToolClassificationFixture[],
  requiredToolNames: readonly string[]
): SummaryDeclarationCheckResult {
  const registeredMap = new Map(registeredClassifications.map((f) => [f.toolName, f]));
  const missingDeclaration = requiredToolNames.filter((name) => !registeredMap.has(name));
  return { missingDeclaration };
}
