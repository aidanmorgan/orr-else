/**
 * cerdiwen_evidence_restart_prompt_fixture.test.ts — pi-experiment-6q0y.38
 *
 * GOAL
 * ----
 * Prove that the real cerdiwen restart prompt is evidence-aware, free of the
 * stale get_compatibility_context reference, and that summary-only restart
 * contracts are rejected by the harness RestartHandoffValidation gate.
 *
 * AC3: cerdiwen_context_restart.md does NOT contain 'get_compatibility_context'.
 * AC4: prompt DOES contain:
 *   - progress / state-chart projection directive (bd_get_state_chart)
 *   - event-store route events directive
 *   - canonical evidence handles directive
 *   - semantic artifact manifests directive
 *   - diagnostic-only directive for worklogs/raw tool paths/tmux transcripts/prose
 * AC6 (summary-only rejection): validateRestartHandoffContract rejects a contract
 *   with only narrativeSummary and no evidenceRefs/handoverArtifactPath/compaction
 *   pointer — proved via the real RestartHandoffValidation path.
 *
 * DESIGN
 * ------
 * - Block 1: prompt file guard.
 * - Block 2: AC3 — get_compatibility_context absent.
 * - Block 3: AC4 — evidence-aware directives present.
 * - Block 4: AC4 — diagnostic-only directive present.
 * - Block 5: AC6 — summary-only restart REJECTED via real validateRestartHandoffContract.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  validateRestartHandoffContract,
  type RestartHandoffContract,
} from '../src/core/RestartHandoffValidation.js';
// Import HandoffSchemas so schema registration side effects run.
import '../src/core/HandoffSchemas.js';

// ---------------------------------------------------------------------------
// Cerdiwen restart prompt path
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const RESTART_PROMPT = path.join(
  CERDIWEN_ROOT,
  '.pi/prompts/restart/cerdiwen_context_restart.md'
);

// ---------------------------------------------------------------------------
// Block 1 — prompt file guard
// ---------------------------------------------------------------------------

describe('cerdiwen evidence restart prompt fixture: file guard (6q0y.38)', () => {
  it('cerdiwen_context_restart.md exists on disk', () => {
    expect(
      fs.existsSync(RESTART_PROMPT),
      `Restart prompt missing at ${RESTART_PROMPT} — file MUST exist`
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Block 2 — AC3: get_compatibility_context absent
// ---------------------------------------------------------------------------

describe('cerdiwen evidence restart prompt fixture: AC3 no stale tool reference (6q0y.38)', () => {
  it('restart prompt does NOT contain get_compatibility_context', () => {
    const content = fs.readFileSync(RESTART_PROMPT, 'utf8');
    expect(content).not.toContain('get_compatibility_context');
  });
});

// ---------------------------------------------------------------------------
// Block 3 — AC4: evidence-aware directives present
// ---------------------------------------------------------------------------

describe('cerdiwen evidence restart prompt fixture: AC4 evidence-aware directives (6q0y.38)', () => {
  it('restart prompt references the bd_get_state_chart (progress/state-chart) projection', () => {
    const content = fs.readFileSync(RESTART_PROMPT, 'utf8');
    expect(content).toContain('bd_get_state_chart');
  });

  it('restart prompt instructs verifying against event-store route events', () => {
    const content = fs.readFileSync(RESTART_PROMPT, 'utf8');
    expect(content).toMatch(/event.store/i);
  });

  it('restart prompt instructs verifying canonical evidence handles', () => {
    const content = fs.readFileSync(RESTART_PROMPT, 'utf8');
    // Must mention evidence in context of verification
    expect(content).toMatch(/canonical evidence|evidence handle/i);
  });

  it('restart prompt instructs verifying semantic artifact manifests', () => {
    const content = fs.readFileSync(RESTART_PROMPT, 'utf8');
    expect(content).toMatch(/semantic artifact|artifact manifest/i);
  });
});

// ---------------------------------------------------------------------------
// Block 4 — AC4: diagnostic-only directive for worklogs / raw paths / tmux / prose
// ---------------------------------------------------------------------------

describe('cerdiwen evidence restart prompt fixture: AC4 diagnostic-only directive (6q0y.38)', () => {
  it('restart prompt declares worklogs are DIAGNOSTIC ONLY', () => {
    const content = fs.readFileSync(RESTART_PROMPT, 'utf8');
    expect(content).toMatch(/worklog/i);
    expect(content).toMatch(/diagnostic/i);
  });

  it('restart prompt declares raw tool paths are DIAGNOSTIC ONLY', () => {
    const content = fs.readFileSync(RESTART_PROMPT, 'utf8');
    expect(content).toMatch(/raw tool path|raw.+path/i);
  });

  it('restart prompt declares tmux transcripts are DIAGNOSTIC ONLY', () => {
    const content = fs.readFileSync(RESTART_PROMPT, 'utf8');
    expect(content).toMatch(/tmux transcript/i);
  });

  it('restart prompt declares prose summaries are DIAGNOSTIC ONLY and cannot satisfy gates', () => {
    const content = fs.readFileSync(RESTART_PROMPT, 'utf8');
    expect(content).toMatch(/prose summar/i);
    // Must say these cannot satisfy progress/gates/evidence
    expect(content).toMatch(/cannot satisfy|not.*satisfy/i);
  });
});

// ---------------------------------------------------------------------------
// Block 5 — AC6: summary-only restart REJECTED via real RestartHandoffValidation
// ---------------------------------------------------------------------------

describe('cerdiwen evidence restart prompt fixture: AC6 summary-only restart rejected (6q0y.38)', () => {
  it('validateRestartHandoffContract rejects a summary-only contract (no evidenceRefs, no handoverArtifactPath, no compaction pointer)', () => {
    const summaryOnlyContract: RestartHandoffContract = {
      evidenceRefs: [],
      narrativeSummary: 'Worker completed implementation of the new feature.',
    };

    const result = validateRestartHandoffContract(summaryOnlyContract, []);

    expect(result.admitted).toBe(false);
    if (result.admitted) throw new Error('Expected rejection but got admitted');
    expect(result.rejections).toHaveLength(1);
    expect(result.rejections[0].reason).toBe('SUMMARY_ONLY');
    expect(result.rejections[0].diagnostic).toContain('narrative summary');
  });

  it('validateRestartHandoffContract also rejects when narrativeSummary absent and no evidence (empty contract)', () => {
    const emptyContract: RestartHandoffContract = {
      evidenceRefs: [],
    };

    const result = validateRestartHandoffContract(emptyContract, []);

    expect(result.admitted).toBe(false);
    if (result.admitted) throw new Error('Expected rejection but got admitted');
    expect(result.rejections[0].reason).toBe('SUMMARY_ONLY');
  });

  it('POSITIVE control: a contract with valid evidenceRefs IS admitted (confirms gate is not over-broad)', () => {
    const ref = {
      schemaId: 'harness.handoff.workerCompletion',
      semanticArtifactPath: 'implementation/handoff.json',
      bytes: 1024,
      sha256: 'a'.repeat(64),
    };
    const validContract: RestartHandoffContract = {
      evidenceRefs: [ref],
      handoverArtifactPath: 'implementation/handoff.json',
    };

    const result = validateRestartHandoffContract(validContract, []);

    expect(result.admitted).toBe(true);
  });
});
