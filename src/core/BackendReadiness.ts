/**
 * BackendReadiness — generic backend readiness manifest schema + startup-lint module.
 *
 * PURPOSE
 * -------
 * This module provides a generic mechanism for consuming projects to declare and
 * probe their required backend services:
 *
 *   1. Defines the TypeScript types for a backend readiness manifest.
 *   2. Validates a raw manifest against the JSON Schema (via AJV, backed by the
 *      SchemaRegistry entry at harness.config.backendReadinessManifest).
 *   3. Runs TCP-connect probes for each backend entry and returns a sorted, structured
 *      result (name / required / ok / latencyMs / remediation).
 *   4. (pi-experiment-4ub5) Classifies each probe result into a BackendFailureMode
 *      with a central taxonomy rowId (FailureClass.BACKEND_READINESS) and caches
 *      results by a deterministic TTL so successful probes do not re-probe on every
 *      tool call.
 *
 * CONSTRAINTS
 * -----------
 * - Probes are TCP connect-only: no LLM calls, no Docker, no service startup.
 * - All probes complete within a configurable deadline (default 5 000 ms).
 * - Probe functions are injectable for testing (no real network in unit tests).
 * - The classified path never invokes the wrapper tool (honors safeForReadinessProbe:false).
 *
 * WIRING
 * ------
 * Consumer projects register their backend manifest via
 * conformanceFixtures.registerBackendManifest() in their pi extension at load.
 */

import * as net from 'node:net';
import { createHash } from 'node:crypto';
import AjvModule from 'ajv';
import addFormatsModule from 'ajv-formats';
import {
  FailureClass,
  LifecyclePhase,
  RetryBudget,
  AuthorityLevel,
  routeFailure,
  compactDescriptor,
  type CompactDescriptor,
} from './FailureTaxonomy.js';

const Ajv = AjvModule.default ?? AjvModule;
const addFormats = addFormatsModule.default ?? addFormatsModule;

// ---------------------------------------------------------------------------
// JSON Schema (canonical — also registered in SchemaRegistry)
// ---------------------------------------------------------------------------

/**
 * JSON Schema for a backend readiness manifest.
 *
 * A manifest is an object with a `backends` array. Each entry declares:
 *   - name:        unique service identifier
 *   - host:        hostname or IP (default: "localhost")
 *   - port:        TCP port to probe
 *   - required:    whether the harness must abort startup when this backend is down
 *   - remediation: human-readable fix hint (command or doc reference)
 *   - description: optional human-readable note
 */
export const BACKEND_READINESS_MANIFEST_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['backends'],
  additionalProperties: false,
  properties: {
    backends: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['name', 'port', 'required', 'remediation'],
        additionalProperties: false,
        properties: {
          name:        { type: 'string', minLength: 1 },
          host:        { type: 'string', minLength: 1 },
          port:        { type: 'integer', minimum: 1, maximum: 65535 },
          required:    { type: 'boolean' },
          remediation: { type: 'string', minLength: 1 },
          description: { type: 'string' }
        }
      }
    }
  }
} as const;

// ---------------------------------------------------------------------------
// TypeScript types
// ---------------------------------------------------------------------------

/** One backend entry in the readiness manifest. */
export interface BackendEntry {
  /** Unique service identifier, e.g. "python_lsp". */
  name: string;
  /** Hostname to probe. Defaults to "localhost" when omitted. */
  host?: string;
  /** TCP port to probe. */
  port: number;
  /** Whether a missing backend is a fatal startup failure. */
  required: boolean;
  /**
   * Remediation command or document reference surfaced in probe output.
   * Example: "cd /path && ./start_lsp.sh" or "See docs/backends.md".
   */
  remediation: string;
  /** Optional human-readable description. */
  description?: string;
}

/** A backend readiness manifest: a list of backend entries to probe. */
export interface BackendManifest {
  backends: BackendEntry[];
}

/** Result of probing one backend entry. */
export interface BackendProbeResult {
  /** Service identifier (matches BackendEntry.name). */
  name: string;
  /** Whether this backend is required for startup. */
  required: boolean;
  /** TCP probe outcome: true = port reachable, false = unreachable / timed-out. */
  ok: boolean;
  /** Round-trip latency in milliseconds. undefined when probe failed before connect. */
  latencyMs: number | undefined;
  /** Remediation command or document reference from the manifest entry. */
  remediation: string;
}

/**
 * Validation error for a malformed manifest.
 * Thrown by validateManifest() when the raw value does not satisfy the schema.
 */
export class BackendManifestValidationError extends Error {
  constructor(
    message: string,
    public readonly validationErrors: string[]
  ) {
    super(message);
    this.name = 'BackendManifestValidationError';
  }
}

// ---------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------

// Compile AJV validator once at module load (fail-fast on bad schema).
const _ajv = new Ajv({ allErrors: true });
addFormats(_ajv);
const _validateManifest = _ajv.compile(BACKEND_READINESS_MANIFEST_SCHEMA);

/**
 * Validate a raw value against the backend readiness manifest schema.
 *
 * @throws BackendManifestValidationError when the value does not conform.
 * @returns The typed BackendManifest when valid.
 */
export function validateManifest(raw: unknown): BackendManifest {
  const valid = _validateManifest(raw);
  if (!valid) {
    const errors = (_validateManifest.errors ?? []).map(
      e => `${e.instancePath || '(root)'}: ${e.message ?? 'validation error'}`
    );
    throw new BackendManifestValidationError(
      `Backend readiness manifest is invalid: ${errors.join('; ')}`,
      errors
    );
  }
  return raw as BackendManifest;
}

// ---------------------------------------------------------------------------
// TCP probe
// ---------------------------------------------------------------------------

/**
 * Injectable probe function type. Defaults to a real TCP connect probe.
 * Tests inject a fake probe to avoid real network calls.
 */
export type TcpProbe = (host: string, port: number, timeoutMs: number) => Promise<{ ok: boolean; latencyMs: number | undefined }>;

/**
 * Real TCP probe: attempts a TCP connection and resolves with ok/latencyMs.
 * Never throws — all errors are caught and returned as { ok: false }.
 */
export async function realTcpProbe(
  host: string,
  port: number,
  timeoutMs: number
): Promise<{ ok: boolean; latencyMs: number | undefined }> {
  return new Promise(resolve => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;

    function settle(ok: boolean): void {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, latencyMs: ok ? Date.now() - start : undefined });
    }

    socket.setTimeout(timeoutMs);
    socket.on('connect', () => settle(true));
    socket.on('timeout', () => settle(false));
    socket.on('error', () => settle(false));
    socket.connect(port, host);
  });
}

// ---------------------------------------------------------------------------
// Readiness check
// ---------------------------------------------------------------------------

/** Options for checkBackendReadiness(). */
export interface BackendReadinessOptions {
  /**
   * Maximum time to wait for all probes combined, in milliseconds.
   * Individual probes also respect this as their per-socket timeout.
   * Default: 5000 ms (AC2).
   */
  timeoutMs?: number;
  /**
   * Injectable probe function (for testing).
   * Defaults to realTcpProbe.
   */
  probe?: TcpProbe;
}

/**
 * Run TCP-connect readiness probes for all backends in the manifest.
 *
 * Results are returned sorted by service name (AC4). Each result includes:
 *   name / required / ok / latencyMs / remediation
 *
 * Constraints:
 *   - Never starts services, mutates files, calls LLMs, or invokes Docker (AC3).
 *   - Completes within timeoutMs (default 5 000 ms) when all backends are down (AC2).
 *
 * @param manifest A validated BackendManifest (call validateManifest() first).
 * @param options  Optional timeout and probe overrides.
 * @returns Sorted array of BackendProbeResult.
 */
export async function checkBackendReadiness(
  manifest: BackendManifest,
  options: BackendReadinessOptions = {}
): Promise<BackendProbeResult[]> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const probe = options.probe ?? realTcpProbe;

  const probes = manifest.backends.map(async (entry): Promise<BackendProbeResult> => {
    const host = entry.host ?? 'localhost';
    const { ok, latencyMs } = await probe(host, entry.port, timeoutMs);
    return {
      name: entry.name,
      required: entry.required,
      ok,
      latencyMs,
      remediation: entry.remediation
    };
  });

  const results = await Promise.all(probes);

  // Sort by name for deterministic output (AC4).
  results.sort((a, b) => a.name.localeCompare(b.name));

  return results;
}

// ---------------------------------------------------------------------------
// Classified readiness — pi-experiment-4ub5
// ---------------------------------------------------------------------------

/**
 * Failure mode for a single backend probe result.
 *
 * Mapped deterministically from the probe outcome and optional per-entry hints
 * (passed via ClassifiedBackendReadinessOptions.hints).
 */
export enum BackendFailureMode {
  /** Backend is reachable and ready. */
  READY = 'READY',
  /** TCP connect was refused (backend process not running). */
  CONNECTION_REFUSED = 'CONNECTION_REFUSED',
  /** Port file or PID file that the backend should write is absent. */
  MISSING_PORT_FILE = 'MISSING_PORT_FILE',
  /** SDK package resolution failed (e.g. @modelcontextprotocol/sdk not found). */
  BAD_SDK_RESOLUTION = 'BAD_SDK_RESOLUTION',
  /** Operator bootstrap script has not been run yet. */
  OPERATOR_BOOTSTRAP_NOT_RUN = 'OPERATOR_BOOTSTRAP_NOT_RUN',
  /** Permission denied connecting to the backend socket. */
  PERMISSION_DENIED = 'PERMISSION_DENIED',
  /** TCP probe timed out before a connection was established. */
  TIMEOUT = 'TIMEOUT',
}

/**
 * Per-entry hints used by the classification layer to assign a more specific
 * BackendFailureMode than the default CONNECTION_REFUSED for a failing probe.
 * All fields are optional; any combination may be present.
 */
export interface BackendClassificationHint {
  /** Name of the backend entry these hints apply to. */
  name: string;
  /**
   * When true, the probe result that's down is classified as
   * MISSING_PORT_FILE rather than CONNECTION_REFUSED.
   */
  missingPortFile?: boolean;
  /**
   * When true, the probe result that's down is classified as
   * BAD_SDK_RESOLUTION.
   */
  badSdkResolution?: boolean;
  /**
   * When true, the probe result that's down is classified as
   * OPERATOR_BOOTSTRAP_NOT_RUN.
   */
  operatorBootstrapNotRun?: boolean;
  /**
   * When true, the probe result that's down is classified as
   * PERMISSION_DENIED.
   */
  permissionDenied?: boolean;
  /**
   * When true, the probe result that's down is classified as TIMEOUT
   * even if the underlying probe returned ok:false without a separate timeout
   * signal (i.e. caller measured elapsed time externally).
   */
  timeout?: boolean;
}

/** Classified probe result extending the base BackendProbeResult. */
export interface ClassifiedBackendProbeResult extends BackendProbeResult {
  /** Failure mode determined from probe outcome + hints. READY when ok=true. */
  failureMode: BackendFailureMode;
  /** Taxonomy row ID from FailureTaxonomy.routeFailure (backend_readiness.*). */
  taxonomyRowId: string;
  /** Compact taxonomy descriptor (cls / rowId / action). */
  taxonomyDescriptor: CompactDescriptor;
  /** Next action from taxonomy routing (e.g. BOUNDED_RETRY, SCHEDULING_PAUSE). */
  nextAction: string;
  /**
   * Human-readable recommendation derived from the entry's remediation string
   * and the failureMode. Non-empty only when ok=false.
   */
  recommendation: string;
}

/** Options for checkBackendReadinessClassified(). */
export interface ClassifiedBackendReadinessOptions {
  /**
   * Per-socket TCP probe timeout in milliseconds.
   * Must be a positive integer. Default: 5000.
   */
  probeTimeoutMs?: number;
  /**
   * Maximum payload bytes accepted from the backend socket before classifying
   * as healthy (TCP-connect only — this is unused by the real TCP probe but
   * provided here to document the bound for future protocol probes).
   * Must be a positive integer. Default: 4096.
   */
  maxPayloadBytes?: number;
  /**
   * TTL for the result cache in milliseconds.
   * A second call within this window returns the cached array without re-probing.
   * Must be a non-negative integer. 0 = no caching. Default: 30000.
   */
  cacheTtlMs?: number;
  /**
   * Lifecycle phase used for taxonomy routing.
   * Default: LifecyclePhase.RUNNING.
   */
  lifecyclePhase?: LifecyclePhase;
  /**
   * Retry budget used for taxonomy routing (determines BOUNDED_RETRY vs SCHEDULING_PAUSE).
   * Default: RetryBudget.AVAILABLE.
   */
  retryBudget?: RetryBudget;
  /**
   * Per-entry classification hints to override the default CONNECTION_REFUSED
   * classification for failing probes.
   */
  hints?: BackendClassificationHint[];
  /**
   * Injectable probe function (for testing).
   * Defaults to realTcpProbe.
   */
  probe?: TcpProbe;
  /**
   * Injectable clock function returning the current epoch-ms.
   * Defaults to () => Date.now().
   */
  clock?: () => number;
}

/** Internal cache entry. */
interface _CacheEntry {
  results: ClassifiedBackendProbeResult[];
  cachedAt: number;
}

/**
 * Derive a stable string key for a BackendManifest (used for cache keying).
 * Keyed on the sorted JSON representation so manifests with the same backends
 * always hit the same cache slot regardless of insertion order.
 */
function _manifestCacheKey(manifest: BackendManifest): string {
  const sorted = [...manifest.backends]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(b => `${b.name}:${b.host ?? 'localhost'}:${b.port}`);
  return 'br:' + createHash('sha256').update(sorted.join('|')).digest('hex').slice(0, 16);
}

/**
 * Module-level TTL cache. Keyed by manifest signature → _CacheEntry.
 * Cleared implicitly when entries expire (checked on each call).
 * Not shared between test runs because each test that needs isolation should
 * pass a fresh clock or call checkBackendReadinessClassified with cacheTtlMs=0.
 */
const _classifiedCache = new Map<string, _CacheEntry>();

/**
 * Derive the BackendFailureMode for a single failing backend.
 * Uses hints when provided; defaults to CONNECTION_REFUSED.
 */
function _classifyFailureMode(
  entryName: string,
  hints: BackendClassificationHint[] | undefined
): BackendFailureMode {
  const hint = hints?.find(h => h.name === entryName);
  if (hint) {
    if (hint.missingPortFile) return BackendFailureMode.MISSING_PORT_FILE;
    if (hint.badSdkResolution) return BackendFailureMode.BAD_SDK_RESOLUTION;
    if (hint.operatorBootstrapNotRun) return BackendFailureMode.OPERATOR_BOOTSTRAP_NOT_RUN;
    if (hint.permissionDenied) return BackendFailureMode.PERMISSION_DENIED;
    if (hint.timeout) return BackendFailureMode.TIMEOUT;
  }
  return BackendFailureMode.CONNECTION_REFUSED;
}

/**
 * Build a human-readable recommendation from the entry's remediation string
 * and the classified failure mode.
 */
function _buildRecommendation(
  remediation: string,
  failureMode: BackendFailureMode
): string {
  if (failureMode === BackendFailureMode.READY) return '';
  const prefix: Record<BackendFailureMode, string> = {
    [BackendFailureMode.READY]: '',
    [BackendFailureMode.CONNECTION_REFUSED]: 'Backend not running — start or restart it:',
    [BackendFailureMode.MISSING_PORT_FILE]: 'Port file absent — operator bootstrap may not have run:',
    [BackendFailureMode.BAD_SDK_RESOLUTION]: 'SDK resolution failed — reinstall dependencies:',
    [BackendFailureMode.OPERATOR_BOOTSTRAP_NOT_RUN]: 'Operator bootstrap has not been run:',
    [BackendFailureMode.PERMISSION_DENIED]: 'Permission denied — check socket/file permissions:',
    [BackendFailureMode.TIMEOUT]: 'Backend probe timed out — restart or check load:',
  };
  return `${prefix[failureMode]} ${remediation}`.trim();
}

/**
 * Classify a raw BackendProbeResult into a ClassifiedBackendProbeResult.
 */
function _classify(
  result: BackendProbeResult,
  lifecyclePhase: LifecyclePhase,
  retryBudget: RetryBudget,
  hints: BackendClassificationHint[] | undefined
): ClassifiedBackendProbeResult {
  if (result.ok) {
    const routingResult = routeFailure({
      failureClass: FailureClass.BACKEND_READINESS,
      lifecyclePhase,
      retryBudget,
      authorityLevel: AuthorityLevel.TOOL,
    });
    return {
      ...result,
      failureMode: BackendFailureMode.READY,
      taxonomyRowId: routingResult.rowId,
      taxonomyDescriptor: compactDescriptor(routingResult),
      nextAction: routingResult.nextAction,
      recommendation: '',
    };
  }

  const failureMode = _classifyFailureMode(result.name, hints);
  const routingResult = routeFailure({
    failureClass: FailureClass.BACKEND_READINESS,
    lifecyclePhase,
    retryBudget,
    authorityLevel: AuthorityLevel.TOOL,
  });
  return {
    ...result,
    failureMode,
    taxonomyRowId: routingResult.rowId,
    taxonomyDescriptor: compactDescriptor(routingResult),
    nextAction: routingResult.nextAction,
    recommendation: _buildRecommendation(result.remediation, failureMode),
  };
}

/**
 * Run classified TCP-connect readiness probes for all backends in the manifest.
 *
 * Wraps checkBackendReadiness() and classifies each result into a
 * ClassifiedBackendProbeResult with a BackendFailureMode, central taxonomy rowId
 * (under FailureClass.BACKEND_READINESS), and a human-readable recommendation.
 *
 * Results are cached by a deterministic manifest signature for cacheTtlMs
 * milliseconds. A second call within the TTL window returns the cached array
 * without re-invoking the probe.
 *
 * Constraints:
 *   - TCP-connect only (honors safeForReadinessProbe:false; never invokes wrapper).
 *   - probeTimeoutMs, maxPayloadBytes, cacheTtlMs are explicit integers with named defaults.
 *   - Clock is injectable for deterministic TTL tests.
 *
 * @param manifest A validated BackendManifest (call validateManifest() first).
 * @param options  Options including timing, caching, hints, and injection points.
 */
export async function checkBackendReadinessClassified(
  manifest: BackendManifest,
  options: ClassifiedBackendReadinessOptions = {}
): Promise<ClassifiedBackendProbeResult[]> {
  const probeTimeoutMs: number = options.probeTimeoutMs ?? 5000;
  const cacheTtlMs: number = options.cacheTtlMs ?? 30000;
  const lifecyclePhase = options.lifecyclePhase ?? LifecyclePhase.RUNNING;
  const retryBudget = options.retryBudget ?? RetryBudget.AVAILABLE;
  const clock = options.clock ?? (() => Date.now());

  const cacheKey = _manifestCacheKey(manifest);
  if (cacheTtlMs > 0) {
    const cached = _classifiedCache.get(cacheKey);
    if (cached && (clock() - cached.cachedAt) < cacheTtlMs) {
      return cached.results;
    }
  }

  const rawResults = await checkBackendReadiness(manifest, {
    timeoutMs: probeTimeoutMs,
    probe: options.probe,
  });

  const classified = rawResults.map(r =>
    _classify(r, lifecyclePhase, retryBudget, options.hints)
  );

  if (cacheTtlMs > 0) {
    _classifiedCache.set(cacheKey, { results: classified, cachedAt: clock() });
  }

  return classified;
}

/**
 * Clear the classified readiness cache for a given manifest.
 * Useful in tests that need isolation without setting cacheTtlMs=0.
 */
export function clearClassifiedCache(manifest: BackendManifest): void {
  _classifiedCache.delete(_manifestCacheKey(manifest));
}

