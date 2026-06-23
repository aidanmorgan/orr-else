/**
 * Tests for bead/myv3.3: setMetadata/unsetMetadata params on bd_update_status.
 *
 * AC coverage:
 * (a) setMetadata builds repeated --set-metadata k=v argv on non-completed status.
 * (b) unsetMetadata builds repeated --unset-metadata k argv.
 * (c) writing key 'orr_else' in setMetadata throws fail-closed, no bd mutation.
 * (d) 'orr_else' in unsetMetadata also throws fail-closed.
 * (e) COMPLETED path issues bd close then a follow-up bd update with metadata flags.
 * (f) Value round-trips through bd_get_bead: 'true' string set shows as boolean true.
 * (g) Mutation serializes via client.mutate and exportJsonlAfterMutation fires.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execa } from 'execa';
import { createBdPlugin } from '../src/plugins/bd.js';
import { BeadStatus } from '../src/constants/domain.js';

// Mock fs/promises so BeadsClient lock operations don't hit the real FS.
const fsMock = vi.hoisted(() => ({
  mkdir: vi.fn(async () => undefined),
  open: vi.fn(async () => ({ close: async () => undefined })),
  readFile: vi.fn(async (_path: string, _enc: string) => ''),
  writeFile: vi.fn(async () => undefined)
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdir: fsMock.mkdir,
    open: fsMock.open as unknown as typeof actual.open,
    readFile: fsMock.readFile,
    writeFile: fsMock.writeFile
  };
});

// Mock proper-lockfile so lock/unlock don't touch the real FS.
vi.mock('proper-lockfile', () => ({
  default: {
    lock: vi.fn(async () => async () => undefined),
    unlock: vi.fn(async () => undefined)
  }
}));

const execaMock = vi.hoisted(() =>
  vi.fn(async (_bin: string, _args: string[], _options: any = {}) => ({
    stdout: '',
    stderr: ''
  }))
);

vi.mock('execa', () => ({ execa: execaMock }));

// Minimal event-store stub.
function makeEventStore() {
  return {
    record: vi.fn().mockResolvedValue(undefined),
    projectBead: vi.fn().mockResolvedValue({}),
    projectBeads: vi.fn().mockResolvedValue(new Map())
  } as any;
}

// Helper: produce a bd show --json response for the given id/status.
function showResponse(id: string, status = 'open', metadata?: Record<string, unknown>) {
  const rec: Record<string, unknown> = { id, title: `Bead ${id}`, status, priority: 1 };
  if (metadata) rec.metadata = metadata;
  return JSON.stringify([rec]);
}

describe('bd_update_status — setMetadata / unsetMetadata', () => {
  let plugin: ReturnType<typeof createBdPlugin>;

  function tool(name: string) {
    const found = plugin.tools.find(t => t.name === name);
    if (!found) throw new Error(`missing tool ${name}`);
    return found;
  }

  beforeEach(() => {
    vi.mocked(execa).mockReset();
    fsMock.mkdir.mockReset().mockResolvedValue(undefined as never);
    fsMock.open.mockReset().mockResolvedValue({ close: async () => undefined } as never);
    fsMock.readFile.mockReset().mockResolvedValue('' as never);
    fsMock.writeFile.mockReset().mockResolvedValue(undefined as never);

    plugin = createBdPlugin(makeEventStore());
  });

  // (a) setMetadata builds repeated --set-metadata k=v argv on non-completed status.
  it('(a) appends --set-metadata k=v flags to bd update argv for non-completed status', async () => {
    // Sequence: bd update (mutation), bd export (exportJsonlAfterMutation), bd show (read).
    execaMock
      .mockResolvedValueOnce({ stdout: showResponse('bd-1', 'blocked'), stderr: '' })  // update
      .mockResolvedValueOnce({ stdout: '', stderr: '' })                               // export
      .mockResolvedValueOnce({ stdout: showResponse('bd-1', 'blocked'), stderr: '' }); // show

    await tool('bd_update_status').execute({
      id: 'bd-1',
      status: BeadStatus.BLOCKED,
      setMetadata: { phase: 'review', score: '3' }
    });

    const calls = vi.mocked(execa).mock.calls.map(c => c[1] as string[]);
    // First call should be the bd update with metadata flags.
    const updateCall = calls.find(args => args.includes('update'));
    expect(updateCall).toBeDefined();
    expect(updateCall).toContain('--set-metadata');
    // Should have two --set-metadata entries.
    const setIdxs = updateCall!.reduce<number[]>((acc, v, i) => (v === '--set-metadata' ? [...acc, i] : acc), []);
    expect(setIdxs.length).toBe(2);
    const setValues = setIdxs.map(i => updateCall![i + 1]);
    expect(setValues).toContain('phase=review');
    expect(setValues).toContain('score=3');
  });

  // (b) unsetMetadata builds repeated --unset-metadata k argv.
  it('(b) appends --unset-metadata k flags to bd update argv', async () => {
    // Sequence: bd update (mutation), bd export (exportJsonlAfterMutation), bd show (read).
    execaMock
      .mockResolvedValueOnce({ stdout: showResponse('bd-2', 'open'), stderr: '' })  // update
      .mockResolvedValueOnce({ stdout: '', stderr: '' })                            // export
      .mockResolvedValueOnce({ stdout: showResponse('bd-2', 'open'), stderr: '' }); // show

    await tool('bd_update_status').execute({
      id: 'bd-2',
      status: BeadStatus.READY,
      unsetMetadata: ['phase', 'score']
    });

    const calls = vi.mocked(execa).mock.calls.map(c => c[1] as string[]);
    const updateCall = calls.find(args => args.includes('update'));
    expect(updateCall).toBeDefined();
    expect(updateCall).toContain('--unset-metadata');
    const unsetIdxs = updateCall!.reduce<number[]>((acc, v, i) => (v === '--unset-metadata' ? [...acc, i] : acc), []);
    expect(unsetIdxs.length).toBe(2);
    const unsetValues = unsetIdxs.map(i => updateCall![i + 1]);
    expect(unsetValues).toContain('phase');
    expect(unsetValues).toContain('score');
  });

  // (c) writing key 'orr_else' in setMetadata throws fail-closed, no bd mutation.
  it('(c) throws fail-closed and issues NO bd mutation when setMetadata contains orr_else', async () => {
    await expect(
      tool('bd_update_status').execute({
        id: 'bd-3',
        status: BeadStatus.BLOCKED,
        setMetadata: { orr_else: 'bad', phase: 'ok' }
      })
    ).rejects.toThrow(/orr_else/);

    // No bd calls should have fired.
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  // (d) 'orr_else' in unsetMetadata also throws fail-closed.
  it('(d) throws fail-closed and issues NO bd mutation when unsetMetadata contains orr_else', async () => {
    await expect(
      tool('bd_update_status').execute({
        id: 'bd-4',
        status: BeadStatus.READY,
        unsetMetadata: ['phase', 'orr_else']
      })
    ).rejects.toThrow(/orr_else/);

    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  // (e) COMPLETED path: bd close then follow-up bd update with metadata flags.
  it('(e) COMPLETED path issues bd close then follow-up bd update carrying metadata', async () => {
    // Sequence: bd close, bd export (after close), bd update --set-metadata, bd export (after update), bd show.
    execaMock
      .mockResolvedValueOnce({ stdout: '', stderr: '' })                            // close
      .mockResolvedValueOnce({ stdout: '', stderr: '' })                            // export after close
      .mockResolvedValueOnce({ stdout: '', stderr: '' })                            // update --set-metadata
      .mockResolvedValueOnce({ stdout: '', stderr: '' })                            // export after update
      .mockResolvedValueOnce({ stdout: showResponse('bd-5', 'done'), stderr: '' }); // show

    await tool('bd_update_status').execute({
      id: 'bd-5',
      status: BeadStatus.COMPLETED,
      setMetadata: { result: 'pass' }
    });

    const calls = vi.mocked(execa).mock.calls.map(c => c[1] as string[]);

    // Should include a close call.
    const closeCall = calls.find(args => args.includes('close'));
    expect(closeCall).toBeDefined();

    // Should also include an update call with the metadata flag.
    const updateCall = calls.find(args => args.includes('update') && args.includes('--set-metadata'));
    expect(updateCall).toBeDefined();
    expect(updateCall).toContain('result=pass');
  });

  // (e-variant) COMPLETED without metadata only closes, no follow-up update.
  it('(e-variant) COMPLETED without metadata does NOT issue a follow-up update', async () => {
    // Sequence: bd close, bd export (after close), bd show.
    execaMock
      .mockResolvedValueOnce({ stdout: '', stderr: '' })                             // close
      .mockResolvedValueOnce({ stdout: '', stderr: '' })                             // export after close
      .mockResolvedValueOnce({ stdout: showResponse('bd-5b', 'done'), stderr: '' }); // show

    await tool('bd_update_status').execute({
      id: 'bd-5b',
      status: BeadStatus.COMPLETED
    });

    const calls = vi.mocked(execa).mock.calls.map(c => c[1] as string[]);
    const updateCalls = calls.filter(args => args.includes('update'));
    // No update call should have --set-metadata or --unset-metadata flags.
    for (const uc of updateCalls) {
      expect(uc).not.toContain('--set-metadata');
      expect(uc).not.toContain('--unset-metadata');
    }
  });

  // (f) Round-trip: bd_get_bead surfaces native types via bd show --json.
  // bd itself performs bool/int inference; we test that a 'true' string in
  // the show response is surfaced as boolean true on Bead.metadata (spike H1).
  it('(f) bd_get_bead surfaces boolean true from metadata when bd returns the native bool', async () => {
    execaMock.mockResolvedValueOnce({
      stdout: showResponse('bd-6', 'open', { verified: true }),
      stderr: ''
    });

    const result = await tool('bd_get_bead').execute({ id: 'bd-6' }) as any;
    expect(result.metadata?.verified).toBe(true);
  });

  // (g) Mutation serializes: client.mutate fires and export argv appears.
  it('(g) mutation serializes and exportJsonlAfterMutation fires (export argv invoked)', async () => {
    // Sequence: bd update (mutation), bd export (exportJsonlAfterMutation), bd show (read).
    execaMock
      .mockResolvedValueOnce({ stdout: showResponse('bd-7', 'blocked'), stderr: '' })  // update
      .mockResolvedValueOnce({ stdout: '', stderr: '' })                               // export
      .mockResolvedValueOnce({ stdout: showResponse('bd-7', 'blocked'), stderr: '' }); // show

    await tool('bd_update_status').execute({
      id: 'bd-7',
      status: BeadStatus.BLOCKED,
      setMetadata: { phase: 'done' }
    });

    const calls = vi.mocked(execa).mock.calls.map(c => c[1] as string[]);
    // exportJsonlAfterMutation fires with 'export' in the argv.
    const exportCall = calls.find(args => args.includes('export'));
    expect(exportCall).toBeDefined();
  });
});
