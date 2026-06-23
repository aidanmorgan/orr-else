/**
 * cerdiwen_loop_detection_fixture.test.ts — pi-experiment-6q0y.49 / 6q0y.54
 *
 * GOAL
 * ----
 * Prove that cerdiwen's harness.yaml loopDetection block is consumed correctly
 * by the real LoopDetector, end-to-end.
 *
 * ASSERTIONS
 * ----------
 * (a) cerdiwen's real harness.yaml loads via ConfigLoader without throwing
 *     (proves loopDetection block lints clean against cerdiwen's vocabulary).
 * (b) Default maxLoops resolves to 10 for an unconfigured scope.
 * (c) Per-scope override (toolCall / toolCallSemantic) resolves to 20.
 * (d) Repeated identical codemap/reference_docs calls trip LOOP_DETECTED at
 *     the configured toolCall max (20), while N narrowed reruns (distinct args)
 *     do NOT trip (semantic class gives each distinct call its own fingerprint).
 * (e) Cross-bead isolation: different beadId => different fingerprint =>
 *     independent counters.
 *
 * DESIGN
 * ------
 * Uses:
 *   - Real ConfigLoader to load cerdiwen's actual harness.yaml.
 *   - Real LoopDetector built from that config.
 *   - Minimal no-op EventStore (counters are in-memory; no disk needed).
 *   - No cerdiwen edits — cerdiwen is observed only.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ConfigLoader } from '../src/core/ConfigLoader.js';
import { EventStore } from '../src/core/EventStore.js';
import { LoopDetector, LOOP_DETECTION_DEFAULT_MAX_LOOPS } from '../src/core/LoopDetector.js';

// ---------------------------------------------------------------------------
// Cerdiwen paths
// ---------------------------------------------------------------------------

const CERDIWEN_ROOT = '/Users/aidan/dev/bankwest/cerdiwen';
const CERDIWEN_HARNESS = path.join(CERDIWEN_ROOT, 'harness.yaml');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function loadCerdiwenConfig() {
  if (!fs.existsSync(CERDIWEN_HARNESS)) {
    throw new Error(
      `[cerdiwen_loop_detection_fixture] cerdiwen harness.yaml missing: ${CERDIWEN_HARNESS}. ` +
      `This test is load-bearing — the file MUST exist.`
    );
  }
  const loader = new ConfigLoader(undefined, CERDIWEN_ROOT);
  return { config: loader.load(CERDIWEN_HARNESS), loader };
}

function makeEventStore(tmpDir: string, loader: ConfigLoader): EventStore {
  const store = new EventStore(loader, undefined, undefined, tmpDir);
  store.setSessionId(`cerdiwen-loop-fixture-${process.pid}`);
  return store;
}

// ---------------------------------------------------------------------------
// Block 1 — harness.yaml guard
// ---------------------------------------------------------------------------

describe('cerdiwen loop detection fixture: harness.yaml guard (6q0y.49)', () => {
  it('cerdiwen harness.yaml exists on disk', () => {
    expect(fs.existsSync(CERDIWEN_HARNESS)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Block 2 — Config loads cleanly (loopDetection block lints clean)
// ---------------------------------------------------------------------------

describe('cerdiwen loop detection fixture: config loads cleanly (6q0y.49)', () => {
  it('(a) ConfigLoader loads cerdiwen harness.yaml with loopDetection block without throwing', () => {
    // If the loopDetection block declares a routeEvent not in cerdiwen's vocabulary,
    // ConfigValidator throws. This test proves the block passes lint.
    expect(() => loadCerdiwenConfig()).not.toThrow();
  });

  it('(a) cerdiwen config has explicit loopDetection settings block', () => {
    const { config } = loadCerdiwenConfig();
    const ld = (config.settings as Record<string, unknown>)['loopDetection'] as Record<string, unknown> | undefined;
    expect(ld, 'loopDetection block must be present in cerdiwen config').toBeDefined();
    expect(typeof ld!['maxLoops']).toBe('number');
    expect(ld!['defaultRouteEvent']).toBe('BLOCKED');
  });
});

// ---------------------------------------------------------------------------
// Block 3 — Default + override maxLoops resolve correctly
// ---------------------------------------------------------------------------

describe('cerdiwen loop detection fixture: maxLoops resolution (6q0y.49)', () => {
  let tmpDir: string;

  function setup() {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cerdiwen-loop-res-')));
    const { config, loader } = loadCerdiwenConfig();
    const store = makeEventStore(tmpDir, loader);
    const detector = new LoopDetector(config, store);
    return { config, detector, loader };
  }

  function teardown() {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  it('(b) default maxLoops resolves to 10 (LOOP_DETECTION_DEFAULT_MAX_LOOPS) for unconfigured scope', () => {
    const { config } = setup();
    try {
      // verifierFail scope has no per-scope override in cerdiwen → falls back to global maxLoops=10
      const ld = (config.settings as Record<string, unknown>)['loopDetection'] as Record<string, unknown>;
      expect(ld['maxLoops']).toBe(LOOP_DETECTION_DEFAULT_MAX_LOOPS);
      expect((ld['verifierFail'] as unknown) ?? undefined).toBeUndefined();
    } finally {
      teardown();
    }
  });

  it('(c) toolCall scope override resolves to 20 (per-scope higher maxLoops for high-volume tools)', () => {
    const { config } = setup();
    try {
      const ld = (config.settings as Record<string, unknown>)['loopDetection'] as Record<string, unknown>;
      const toolCallScope = ld['toolCall'] as Record<string, unknown> | undefined;
      expect(toolCallScope, 'toolCall scope override must be present').toBeDefined();
      expect(toolCallScope!['maxLoops']).toBe(20);
    } finally {
      teardown();
    }
  });

  it('(c) toolCallSemantic scope override resolves to 20 (per-scope higher maxLoops)', () => {
    const { config } = setup();
    try {
      const ld = (config.settings as Record<string, unknown>)['loopDetection'] as Record<string, unknown>;
      const semScope = ld['toolCallSemantic'] as Record<string, unknown> | undefined;
      expect(semScope, 'toolCallSemantic scope override must be present').toBeDefined();
      expect(semScope!['maxLoops']).toBe(20);
    } finally {
      teardown();
    }
  });
});

// ---------------------------------------------------------------------------
// Block 4 — Repeated calls trip LOOP_DETECTED; narrowed reruns do NOT
// ---------------------------------------------------------------------------

describe('cerdiwen loop detection fixture: repeated calls trip; narrowed reruns do not (6q0y.49)', () => {
  let tmpDir: string;

  function setup() {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cerdiwen-loop-trip-')));
    const { config, loader } = loadCerdiwenConfig();
    const store = makeEventStore(tmpDir, loader);
    const detector = new LoopDetector(config, store);
    return { detector, loader };
  }

  function teardown() {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  it('(d) 19 identical codemap calls do NOT trip; 20th trips LOOP_DETECTED (LOAD-BEARING)', () => {
    const { detector } = setup();
    try {
      const opts = { toolName: 'codemap', args: { query: 'find all classes', scope: 'src' }, beadId: 'bd-loop-x', stateId: 'Implementation' };

      // Calls 1-19: must NOT exceed (toolCall maxLoops=20 per cerdiwen config)
      for (let i = 1; i <= 19; i++) {
        const result = detector.checkToolCall(opts);
        expect(result.exceeded, `call ${i} should NOT exceed`).toBe(false);
      }
      // 20th call: MUST exceed
      const result = detector.checkToolCall(opts);
      expect(result.exceeded, '20th identical codemap call MUST exceed (LOAD-BEARING: toolCall maxLoops=20)').toBe(true);
      expect(result.scope).toBe('toolCall');
      expect(result.count).toBe(20);
      expect(result.max).toBe(20);
      expect(result.routeEvent).toBe('BLOCKED');
    } finally {
      teardown();
    }
  });

  it('(d) 19 identical reference_docs calls do NOT trip; 20th trips LOOP_DETECTED (LOAD-BEARING)', () => {
    const { detector } = setup();
    try {
      const opts = { toolName: 'reference_docs', args: { topic: 'PL/I arithmetic', section: 'overflow' }, beadId: 'bd-loop-y', stateId: 'Implementation' };

      for (let i = 1; i <= 19; i++) {
        const result = detector.checkToolCall(opts);
        expect(result.exceeded, `call ${i} should NOT exceed`).toBe(false);
      }
      const result = detector.checkToolCall(opts);
      expect(result.exceeded, '20th identical reference_docs call MUST exceed (LOAD-BEARING)').toBe(true);
      expect(result.max).toBe(20);
      expect(result.routeEvent).toBe('BLOCKED');
    } finally {
      teardown();
    }
  });

  it('(d) narrowed reruns (distinct args) do NOT trip the toolCall class (LOAD-BEARING)', () => {
    const { detector } = setup();
    try {
      const beadId = 'bd-loop-narrowed';
      const stateId = 'Implementation';

      // 20 distinct calls (different path each time) — each has a unique fingerprint
      // and must NOT trip even though they share the same tool name.
      for (let i = 1; i <= 20; i++) {
        const result = detector.checkToolCall({
          toolName: 'codemap',
          args: { query: 'find all classes', scope: `src/module_${i}` }, // distinct per call
          beadId,
          stateId,
        });
        expect(result.exceeded, `narrowed rerun ${i} with distinct args must NOT exceed`).toBe(false);
      }
    } finally {
      teardown();
    }
  });

  it('(d) narrowed reruns do NOT trip the toolCallSemantic class (LOAD-BEARING)', () => {
    const { detector } = setup();
    try {
      const beadId = 'bd-loop-sem';
      const stateId = 'Implementation';

      // 20 distinct semantic calls — different arg values = different fingerprints
      for (let i = 1; i <= 20; i++) {
        const result = detector.checkToolCallSemantic({
          toolName: 'pytest',
          args: { targets: [`tests/test_module_${i}.py`] }, // distinct per call
          beadId,
          stateId,
        });
        expect(result.exceeded, `narrowed semantic rerun ${i} must NOT exceed`).toBe(false);
      }
    } finally {
      teardown();
    }
  });
});

// ---------------------------------------------------------------------------
// Block 5 — Cross-bead isolation
// ---------------------------------------------------------------------------

describe('cerdiwen loop detection fixture: cross-bead isolation (6q0y.49)', () => {
  let tmpDir: string;

  function setup() {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cerdiwen-loop-iso-')));
    const { config, loader } = loadCerdiwenConfig();
    const store = makeEventStore(tmpDir, loader);
    const detector = new LoopDetector(config, store);
    return { detector, loader };
  }

  function teardown() {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  it('(e) different beadId produces independent counters (cross-bead isolation, LOAD-BEARING)', () => {
    const { detector } = setup();
    try {
      const sharedArgs = { query: 'find all classes', scope: 'src' };
      const stateId = 'Implementation';

      // bead-A: 20 identical calls → trips
      for (let i = 1; i <= 19; i++) {
        expect(detector.checkToolCall({ toolName: 'codemap', args: sharedArgs, beadId: 'bead-A', stateId }).exceeded).toBe(false);
      }
      const beadAResult = detector.checkToolCall({ toolName: 'codemap', args: sharedArgs, beadId: 'bead-A', stateId });
      expect(beadAResult.exceeded, 'bead-A 20th call must exceed').toBe(true);

      // bead-B: the SAME tool+args with a different beadId must start at 0 (LOAD-BEARING)
      // If isolation fails, bead-B's first call would immediately exceed.
      const beadBResult = detector.checkToolCall({ toolName: 'codemap', args: sharedArgs, beadId: 'bead-B', stateId });
      expect(beadBResult.exceeded, 'bead-B first call must NOT exceed (cross-bead isolation)').toBe(false);
      expect(beadBResult.count).toBe(1);
    } finally {
      teardown();
    }
  });
});
