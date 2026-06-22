/**
 * pi-experiment-dsm2.4 — ArtifactManifest contract module unit tests.
 *
 * AC1: ArtifactManifest contract module exists with build + fail-closed validate helpers
 *      and a registered schema.
 * AC2: Manifest contract unit tests pass, including rejection of malformed,
 *      wrong-content-schema, and OLD-shape manifests (no-backcompat).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import {
  ARTIFACT_MANIFEST_SCHEMA_VERSION,
  ARTIFACT_MANIFEST_SCHEMA_ID,
  buildArtifactManifest,
  writeArtifactManifest,
  validateArtifactManifest,
  loadValidatedManifest,
  type ArtifactManifest,
  type BuildArtifactManifestInput,
} from '../src/core/ArtifactManifest.js';

import { schemaRegistry, SchemaId } from '../src/core/SchemaRegistry.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-manifest-test-'));
}

function removeTmpDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeArtifact(dir: string, name: string, content: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function makeValidInput(artifactPath: string): BuildArtifactManifestInput {
  return {
    artifactId: 'planContract',
    producingTool: 'plan_contract',
    producingAction: 'verify',
    runId: 'run-abc123',
    beadId: 'bead-001',
    stateId: 'Planning',
    actionId: 'formulate-plan',
    semanticType: 'planContract',
    contentSchemaId: 'cerdiwen.artifact.planContract',
    contentSchemaVersion: '1.0.0',
    artifactPath,
    retentionClass: 'semantic',
    replayCritical: true,
    verifierConsumptionPolicy: 'required',
  };
}

/** Build a valid manifest object without writing it to disk. */
function buildValidManifest(artifactPath: string): ArtifactManifest {
  return buildArtifactManifest(makeValidInput(artifactPath));
}

// ---------------------------------------------------------------------------
// AC1: Schema registry
// ---------------------------------------------------------------------------

describe('AC1: ArtifactManifest schema is registered in the schema registry', () => {
  it('schema id is registered in the singleton schemaRegistry', () => {
    // SchemaRegistry imports ArtifactManifest.ts which triggers registration
    expect(schemaRegistry.has(ARTIFACT_MANIFEST_SCHEMA_ID)).toBe(true);
  });

  it('schema id matches SchemaId.ARTIFACT_MANIFEST', () => {
    expect(ARTIFACT_MANIFEST_SCHEMA_ID).toBe(SchemaId.ARTIFACT_MANIFEST);
  });

  it('registered entry has correct metadata', () => {
    const entry = schemaRegistry.getEntry(ARTIFACT_MANIFEST_SCHEMA_ID);
    expect(entry.version).toBe('1.0.0');
    expect(entry.owner).toBe('src/core/ArtifactManifest.ts');
    expect(entry.replayPolicy).toBe('CRITICAL');
    expect(entry.compatibilityPolicy).toBe('ADDITIVE_ONLY');
  });

  it('registered entry has at least one positive and one negative fixture', () => {
    const entry = schemaRegistry.getEntry(ARTIFACT_MANIFEST_SCHEMA_ID);
    expect(entry.positiveFixtures.length).toBeGreaterThan(0);
    expect(entry.negativeFixtures.length).toBeGreaterThan(0);
  });

  it('registered validator accepts a valid manifest payload', () => {
    const validate = schemaRegistry.getValidator(ARTIFACT_MANIFEST_SCHEMA_ID);
    const valid = validate({
      schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
      artifactId: 'planContract',
      producingTool: 'plan_contract',
      producingAction: 'verify',
      runId: 'run-abc123',
      beadId: 'bead-001',
      stateId: 'Planning',
      actionId: 'formulate-plan',
      semanticType: 'planContract',
      contentSchemaId: 'cerdiwen.artifact.planContract',
      contentSchemaVersion: '1.0.0',
      path: '/project/.pi/artifacts/plan.json',
      byteCount: 4096,
      sha256: 'abc123def456abcd',
      retentionClass: 'semantic',
      replayCritical: true,
      verifierConsumptionPolicy: 'required'
    });
    expect(valid).toBe(true);
  });

  it('all positive fixtures pass AJV validation', () => {
    const validate = schemaRegistry.getValidator(ARTIFACT_MANIFEST_SCHEMA_ID);
    const entry = schemaRegistry.getEntry(ARTIFACT_MANIFEST_SCHEMA_ID);
    for (const fixture of entry.positiveFixtures) {
      expect(validate(fixture.value), `fixture "${fixture.label}" should pass`).toBe(true);
    }
  });

  it('all negative fixtures fail AJV validation', () => {
    const validate = schemaRegistry.getValidator(ARTIFACT_MANIFEST_SCHEMA_ID);
    const entry = schemaRegistry.getEntry(ARTIFACT_MANIFEST_SCHEMA_ID);
    for (const fixture of entry.negativeFixtures) {
      expect(validate(fixture.value), `fixture "${fixture.label}" should fail`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// buildArtifactManifest — determinism
// ---------------------------------------------------------------------------

describe('buildArtifactManifest — determinism', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    removeTmpDir(tmpDir);
  });

  it('produces the same manifest for the same artifact content (determinism)', () => {
    const filePath = writeArtifact(tmpDir, 'plan.json', JSON.stringify({ key: 'value' }));
    const m1 = buildArtifactManifest(makeValidInput(filePath));
    const m2 = buildArtifactManifest(makeValidInput(filePath));
    expect(m1).toEqual(m2);
  });

  it('manifest.schemaVersion equals ARTIFACT_MANIFEST_SCHEMA_VERSION', () => {
    const filePath = writeArtifact(tmpDir, 'plan.json', 'content');
    const m = buildValidManifest(filePath);
    expect(m.schemaVersion).toBe(ARTIFACT_MANIFEST_SCHEMA_VERSION);
  });

  it('manifest.byteCount matches the file size in bytes', () => {
    const content = 'hello artifact content';
    const filePath = writeArtifact(tmpDir, 'artifact.txt', content);
    const m = buildValidManifest(filePath);
    expect(m.byteCount).toBe(Buffer.byteLength(content, 'utf8'));
  });

  it('manifest.sha256 matches the first 16 hex chars of SHA-256 of the file', () => {
    const content = 'deterministic content for sha256 check';
    const filePath = writeArtifact(tmpDir, 'artifact.txt', content);
    const m = buildValidManifest(filePath);
    const expected = createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex').slice(0, 16);
    expect(m.sha256).toBe(expected);
  });

  it('manifest.path equals the artifactPath', () => {
    const filePath = writeArtifact(tmpDir, 'plan.json', '{}');
    const m = buildValidManifest(filePath);
    expect(m.path).toBe(filePath);
  });

  it('manifest with different content produces different sha256', () => {
    const f1 = writeArtifact(tmpDir, 'a.json', '{"a": 1}');
    const f2 = writeArtifact(tmpDir, 'b.json', '{"b": 2}');
    const m1 = buildArtifactManifest({ ...makeValidInput(f1), artifactId: 'a', artifactPath: f1 });
    const m2 = buildArtifactManifest({ ...makeValidInput(f2), artifactId: 'b', artifactPath: f2 });
    expect(m1.sha256).not.toBe(m2.sha256);
  });
});

// ---------------------------------------------------------------------------
// validateArtifactManifest — positive cases
// ---------------------------------------------------------------------------

describe('validateArtifactManifest — positive cases', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => { removeTmpDir(tmpDir); });

  it('accepts a fully valid manifest object', () => {
    const filePath = writeArtifact(tmpDir, 'plan.json', '{"x":1}');
    const m = buildValidManifest(filePath);
    const result = validateArtifactManifest(m);
    expect(result.valid).toBe(true);
  });

  it('accepts a manifest without optional toolInvocationId', () => {
    const filePath = writeArtifact(tmpDir, 'plan.json', '{"x":1}');
    const m = buildValidManifest(filePath);
    expect('toolInvocationId' in m).toBe(false);
    const result = validateArtifactManifest(m);
    expect(result.valid).toBe(true);
  });

  it('accepts a manifest with optional toolInvocationId', () => {
    const filePath = writeArtifact(tmpDir, 'plan.json', '{"x":1}');
    const input: BuildArtifactManifestInput = { ...makeValidInput(filePath), toolInvocationId: 'inv-xyz' };
    const m = buildArtifactManifest(input);
    const result = validateArtifactManifest(m);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.manifest.toolInvocationId).toBe('inv-xyz');
    }
  });

  it('accepts transport retentionClass', () => {
    const filePath = writeArtifact(tmpDir, 'transport.json', '{}');
    const input: BuildArtifactManifestInput = { ...makeValidInput(filePath), retentionClass: 'transport', replayCritical: false, verifierConsumptionPolicy: 'advisory' };
    const m = buildArtifactManifest(input);
    const result = validateArtifactManifest(m);
    expect(result.valid).toBe(true);
  });

  it('accepts scratch retentionClass', () => {
    const filePath = writeArtifact(tmpDir, 'scratch.json', '{}');
    const input: BuildArtifactManifestInput = { ...makeValidInput(filePath), retentionClass: 'scratch', replayCritical: false, verifierConsumptionPolicy: 'none' };
    const m = buildArtifactManifest(input);
    const result = validateArtifactManifest(m);
    expect(result.valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// validateArtifactManifest — AC2: negative cases (malformed/old-shape rejection)
// ---------------------------------------------------------------------------

describe('validateArtifactManifest — AC2: negative cases', () => {
  it('rejects a non-object (null)', () => {
    const result = validateArtifactManifest(null);
    expect(result.valid).toBe(false);
  });

  it('rejects a non-object (array)', () => {
    const result = validateArtifactManifest([]);
    expect(result.valid).toBe(false);
  });

  it('rejects a non-object (string)', () => {
    const result = validateArtifactManifest('manifest');
    expect(result.valid).toBe(false);
  });

  it('rejects OLD manifest shape missing schemaVersion (no backcompat)', () => {
    const result = validateArtifactManifest({
      // schemaVersion absent — old shape
      artifactId: 'planContract',
      producingTool: 'plan_contract',
      producingAction: 'verify',
      runId: 'run-abc123',
      beadId: 'bead-001',
      stateId: 'Planning',
      actionId: 'formulate-plan',
      semanticType: 'planContract',
      contentSchemaId: 'cerdiwen.artifact.planContract',
      contentSchemaVersion: '1.0.0',
      path: '/path/to/plan.json',
      byteCount: 100,
      sha256: 'abc123',
      retentionClass: 'semantic',
      replayCritical: true,
      verifierConsumptionPolicy: 'required',
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.diagnostics.some(d => d.kind === 'old_shape')).toBe(true);
    }
  });

  it('rejects OLD manifest shape with wrong schemaVersion value (no backcompat)', () => {
    const result = validateArtifactManifest({
      schemaVersion: '0.9.0', // not the current version
      artifactId: 'planContract',
      producingTool: 'plan_contract',
      producingAction: 'verify',
      runId: 'run-abc123',
      beadId: 'bead-001',
      stateId: 'Planning',
      actionId: 'formulate-plan',
      semanticType: 'planContract',
      contentSchemaId: 'cerdiwen.artifact.planContract',
      contentSchemaVersion: '1.0.0',
      path: '/path/to/plan.json',
      byteCount: 100,
      sha256: 'abc123',
      retentionClass: 'semantic',
      replayCritical: true,
      verifierConsumptionPolicy: 'required',
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.diagnostics.some(d => d.kind === 'old_shape')).toBe(true);
    }
  });

  it('rejects manifest missing required contentSchemaId (old shape — no backcompat)', () => {
    const result = validateArtifactManifest({
      schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
      artifactId: 'planContract',
      producingTool: 'plan_contract',
      producingAction: 'verify',
      runId: 'run-abc123',
      beadId: 'bead-001',
      stateId: 'Planning',
      actionId: 'formulate-plan',
      semanticType: 'planContract',
      // contentSchemaId: intentionally absent
      contentSchemaVersion: '1.0.0',
      path: '/path/to/plan.json',
      byteCount: 100,
      sha256: 'abc123',
      retentionClass: 'semantic',
      replayCritical: true,
      verifierConsumptionPolicy: 'required',
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      // contentSchemaId absent triggers old_shape diagnostic
      expect(result.diagnostics.some(d => d.kind === 'old_shape')).toBe(true);
    }
  });

  it('rejects manifest with empty contentSchemaId', () => {
    const result = validateArtifactManifest({
      schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
      artifactId: 'planContract',
      producingTool: 'plan_contract',
      producingAction: 'verify',
      runId: 'run-abc123',
      beadId: 'bead-001',
      stateId: 'Planning',
      actionId: 'formulate-plan',
      semanticType: 'planContract',
      contentSchemaId: '',  // empty — invalid
      contentSchemaVersion: '1.0.0',
      path: '/path/to/plan.json',
      byteCount: 100,
      sha256: 'abc123',
      retentionClass: 'semantic',
      replayCritical: true,
      verifierConsumptionPolicy: 'required',
    });
    expect(result.valid).toBe(false);
  });

  it('rejects unknown retentionClass value', () => {
    const result = validateArtifactManifest({
      schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
      artifactId: 'planContract',
      producingTool: 'plan_contract',
      producingAction: 'verify',
      runId: 'run-abc123',
      beadId: 'bead-001',
      stateId: 'Planning',
      actionId: 'formulate-plan',
      semanticType: 'planContract',
      contentSchemaId: 'cerdiwen.artifact.planContract',
      contentSchemaVersion: '1.0.0',
      path: '/path/to/plan.json',
      byteCount: 100,
      sha256: 'abc123',
      retentionClass: 'permanent',  // not a valid value
      replayCritical: true,
      verifierConsumptionPolicy: 'required',
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some(e => e.includes('retentionClass'))).toBe(true);
    }
  });

  it('rejects unknown verifierConsumptionPolicy value', () => {
    const result = validateArtifactManifest({
      schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
      artifactId: 'planContract',
      producingTool: 'plan_contract',
      producingAction: 'verify',
      runId: 'run-abc123',
      beadId: 'bead-001',
      stateId: 'Planning',
      actionId: 'formulate-plan',
      semanticType: 'planContract',
      contentSchemaId: 'cerdiwen.artifact.planContract',
      contentSchemaVersion: '1.0.0',
      path: '/path/to/plan.json',
      byteCount: 100,
      sha256: 'abc123',
      retentionClass: 'semantic',
      replayCritical: true,
      verifierConsumptionPolicy: 'mandatory',  // not a valid value
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some(e => e.includes('verifierConsumptionPolicy'))).toBe(true);
    }
  });

  it('rejects manifest with additional unknown property (additionalProperties: false)', () => {
    const result = validateArtifactManifest({
      schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
      artifactId: 'planContract',
      producingTool: 'plan_contract',
      producingAction: 'verify',
      runId: 'run-abc123',
      beadId: 'bead-001',
      stateId: 'Planning',
      actionId: 'formulate-plan',
      semanticType: 'planContract',
      contentSchemaId: 'cerdiwen.artifact.planContract',
      contentSchemaVersion: '1.0.0',
      path: '/path/to/plan.json',
      byteCount: 100,
      sha256: 'abc123',
      retentionClass: 'semantic',
      replayCritical: true,
      verifierConsumptionPolicy: 'required',
      unknownField: 'oops',  // additional property
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some(e => e.includes('unknownField'))).toBe(true);
    }
  });

  it('rejects manifest with non-boolean replayCritical', () => {
    const result = validateArtifactManifest({
      schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
      artifactId: 'planContract',
      producingTool: 'plan_contract',
      producingAction: 'verify',
      runId: 'run-abc123',
      beadId: 'bead-001',
      stateId: 'Planning',
      actionId: 'formulate-plan',
      semanticType: 'planContract',
      contentSchemaId: 'cerdiwen.artifact.planContract',
      contentSchemaVersion: '1.0.0',
      path: '/path/to/plan.json',
      byteCount: 100,
      sha256: 'abc123',
      retentionClass: 'semantic',
      replayCritical: 'yes',  // should be boolean
      verifierConsumptionPolicy: 'required',
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some(e => e.includes('replayCritical'))).toBe(true);
    }
  });

  it('rejects manifest with negative byteCount', () => {
    const result = validateArtifactManifest({
      schemaVersion: ARTIFACT_MANIFEST_SCHEMA_VERSION,
      artifactId: 'planContract',
      producingTool: 'plan_contract',
      producingAction: 'verify',
      runId: 'run-abc123',
      beadId: 'bead-001',
      stateId: 'Planning',
      actionId: 'formulate-plan',
      semanticType: 'planContract',
      contentSchemaId: 'cerdiwen.artifact.planContract',
      contentSchemaVersion: '1.0.0',
      path: '/path/to/plan.json',
      byteCount: -1,  // invalid
      sha256: 'abc123',
      retentionClass: 'semantic',
      replayCritical: true,
      verifierConsumptionPolicy: 'required',
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some(e => e.includes('byteCount'))).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// loadValidatedManifest — filesystem boundary tests
// ---------------------------------------------------------------------------

describe('loadValidatedManifest — fail-closed filesystem reader', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => { removeTmpDir(tmpDir); });

  it('returns valid manifest when artifact + manifest sidecar both exist and hash matches', () => {
    const content = JSON.stringify({ data: 'test' });
    const artifactPath = writeArtifact(tmpDir, 'plan.json', content);
    const manifest = buildValidManifest(artifactPath);
    writeArtifactManifest(manifest);

    const result = loadValidatedManifest(artifactPath);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.manifest.artifactId).toBe('planContract');
      expect(result.manifest.sha256).toBe(manifest.sha256);
    }
  });

  it('fails with missing_manifest when no sidecar exists', () => {
    const artifactPath = writeArtifact(tmpDir, 'plan.json', '{}');
    const result = loadValidatedManifest(artifactPath);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.diagnostics.some(d => d.kind === 'missing_manifest')).toBe(true);
    }
  });

  it('fails with stale when artifact file is deleted after manifest written', () => {
    const artifactPath = writeArtifact(tmpDir, 'plan.json', '{"data": "original"}');
    const manifest = buildValidManifest(artifactPath);
    writeArtifactManifest(manifest);
    fs.unlinkSync(artifactPath); // delete the artifact

    const result = loadValidatedManifest(artifactPath);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.diagnostics.some(d => d.kind === 'stale')).toBe(true);
    }
  });

  it('fails with hash_mismatch when artifact is tampered after manifest written', () => {
    const artifactPath = writeArtifact(tmpDir, 'plan.json', '{"original": true}');
    const manifest = buildValidManifest(artifactPath);
    writeArtifactManifest(manifest);
    // Tamper the artifact
    fs.writeFileSync(artifactPath, '{"tampered": true}', 'utf8');

    const result = loadValidatedManifest(artifactPath);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      const hasHashOrByte = result.diagnostics.some(d =>
        d.kind === 'hash_mismatch' || d.kind === 'byte_mismatch'
      );
      expect(hasHashOrByte).toBe(true);
    }
  });

  it('fails with truncated when artifact is emptied after manifest written', () => {
    const artifactPath = writeArtifact(tmpDir, 'plan.json', '{"data": "content here"}');
    const manifest = buildValidManifest(artifactPath);
    writeArtifactManifest(manifest);
    // Truncate the artifact to zero bytes
    fs.writeFileSync(artifactPath, '', 'utf8');

    const result = loadValidatedManifest(artifactPath);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.diagnostics.some(d => d.kind === 'truncated')).toBe(true);
    }
  });

  it('fails with path_mismatch when manifest.path does not match artifactPath', () => {
    const artifactPath = writeArtifact(tmpDir, 'plan.json', '{"data": "ok"}');
    const manifest = buildValidManifest(artifactPath);
    // Modify manifest.path to point elsewhere
    const tamperedManifest = { ...manifest, path: path.join(tmpDir, 'other.json') };
    const manifestPath = `${artifactPath}.manifest.json`;
    fs.writeFileSync(manifestPath, JSON.stringify(tamperedManifest), 'utf8');

    const result = loadValidatedManifest(artifactPath);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.diagnostics.some(d => d.kind === 'path_mismatch')).toBe(true);
    }
  });

  it('fails with path_escaping when manifest.path is outside allowed root', () => {
    const artifactPath = writeArtifact(tmpDir, 'plan.json', '{"ok": true}');
    const manifest = buildValidManifest(artifactPath);
    writeArtifactManifest(manifest);

    // Provide a restricted allowed root that does NOT contain tmpDir
    const restrictedRoot = path.join(tmpDir, 'restricted-subdir');
    fs.mkdirSync(restrictedRoot, { recursive: true });

    const result = loadValidatedManifest(artifactPath, restrictedRoot);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.diagnostics.some(d => d.kind === 'path_escaping')).toBe(true);
    }
  });

  it('fails with old_shape when manifest sidecar has wrong schemaVersion', () => {
    const artifactPath = writeArtifact(tmpDir, 'plan.json', '{"ok": true}');
    const manifest = buildValidManifest(artifactPath);
    const oldManifest = { ...manifest, schemaVersion: '0.0.1' };
    const manifestPath = `${artifactPath}.manifest.json`;
    fs.writeFileSync(manifestPath, JSON.stringify(oldManifest), 'utf8');

    const result = loadValidatedManifest(artifactPath, undefined, false); // skip integrity for this test
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.diagnostics.some(d => d.kind === 'old_shape')).toBe(true);
    }
  });

  it('fails with schema_invalid when manifest sidecar is not valid JSON', () => {
    const artifactPath = writeArtifact(tmpDir, 'plan.json', '{"ok": true}');
    const manifestPath = `${artifactPath}.manifest.json`;
    fs.writeFileSync(manifestPath, '{ invalid json !!!', 'utf8');

    const result = loadValidatedManifest(artifactPath);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.diagnostics.some(d => d.kind === 'schema_invalid')).toBe(true);
    }
  });

  it('succeeds when allowedRoot is the parent dir (path does not escape)', () => {
    const artifactPath = writeArtifact(tmpDir, 'plan.json', '{"ok": true}');
    const manifest = buildValidManifest(artifactPath);
    writeArtifactManifest(manifest);

    const result = loadValidatedManifest(artifactPath, tmpDir);
    expect(result.valid).toBe(true);
  });
});
