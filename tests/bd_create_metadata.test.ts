/**
 * Tests for bead/myv3.4: optional metadata parameter on bd_create.
 *
 * AC coverage:
 * (a) ARGV ASSERTION — bd_create with metadata pushes '--metadata' + JSON.stringify
 *     onto the create argv (NOT --set-metadata).
 * (b) ROUND-TRIP — metadata round-trips through bd_get_bead with native types
 *     (bool/int/string preserved, not stringified).
 * (c) GUARD — bd_create with orr_else in metadata rejects fail-closed; no bd call.
 * (d) NO-METADATA — bd_create without metadata emits no '--metadata' flag.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execa } from 'execa';
import { createBdPlugin } from '../src/plugins/bd.js';

// Mock node:fs/promises so BeadsClient lock operations don't hit the real FS.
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

// Build a bd show --json response carrying a single issue record.
function showResponse(id: string, metadata?: Record<string, unknown>) {
  const rec: Record<string, unknown> = { id, title: `Bead ${id}`, status: 'open', priority: 1 };
  if (metadata) rec.metadata = metadata;
  return JSON.stringify([rec]);
}

// Build a bd create --json response (bd create returns a single object, not an array).
function createResponse(id: string, title: string, metadata?: Record<string, unknown>) {
  const rec: Record<string, unknown> = { id, title, status: 'open', priority: 1 };
  if (metadata) rec.metadata = metadata;
  return JSON.stringify(rec);
}

describe('bd_create metadata parameter', () => {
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

  // (a) ARGV ASSERTION — --metadata flag with JSON.stringify appears in create call.
  it('(a) appends --metadata JSON to bd create argv when metadata is supplied', async () => {
    const metadata = { phase: 'planning', ready_for_merge: true, count: 3 };

    // Sequence: bd create (mutation), bd export (exportJsonlAfterMutation).
    execaMock
      .mockResolvedValueOnce({ stdout: createResponse('bd-new', 'Test Bead', metadata), stderr: '' })  // create
      .mockResolvedValueOnce({ stdout: '', stderr: '' });                                               // export

    await tool('bd_create').execute({ title: 'Test Bead', metadata });

    const calls = vi.mocked(execa).mock.calls.map(c => c[1] as string[]);
    const createCall = calls.find(args => args.includes('create'));
    expect(createCall).toBeDefined();

    // --metadata flag must be present.
    const metaIdx = createCall!.indexOf('--metadata');
    expect(metaIdx).toBeGreaterThanOrEqual(0);

    // The value immediately after --metadata must be the JSON-stringified metadata.
    const metaArg = createCall![metaIdx + 1];
    expect(metaArg).toBe(JSON.stringify(metadata));

    // Must NOT use --set-metadata.
    expect(createCall).not.toContain('--set-metadata');
  });

  // (b) ROUND-TRIP — metadata round-trips through bd_get_bead with native types.
  it('(b) metadata round-trips through bd_get_bead with bool/int/string types preserved', async () => {
    const metadata = { phase: 'planning', ready_for_merge: true, count: 3 };

    // Sequence: bd create (mutation), bd export, then bd_get_bead bd show (read).
    execaMock
      .mockResolvedValueOnce({ stdout: createResponse('bd-rt', 'Round Trip', metadata), stderr: '' })  // create
      .mockResolvedValueOnce({ stdout: '', stderr: '' })                                               // export
      .mockResolvedValueOnce({ stdout: showResponse('bd-rt', metadata), stderr: '' });                 // show (bd_get_bead)

    await tool('bd_create').execute({ title: 'Round Trip', metadata });
    const bead = await tool('bd_get_bead').execute({ id: 'bd-rt', includeDetails: false }) as any;

    expect(bead.metadata).toBeDefined();
    expect(bead.metadata.phase).toBe('planning');
    expect(bead.metadata.ready_for_merge).toBe(true);     // boolean preserved, not string 'true'
    expect(bead.metadata.count).toBe(3);                  // number preserved, not string '3'
  });

  // (c) GUARD — orr_else in metadata rejects fail-closed, no bd call made.
  it('(c) rejects fail-closed with no bd call when metadata contains orr_else', async () => {
    await expect(
      tool('bd_create').execute({
        title: 'Bad Bead',
        metadata: { phase: 'p', orr_else: 'x' } as any
      })
    ).rejects.toThrow(/orr_else/);

    // No execa calls should have been made.
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  // (c-variant) Nested orr_else object also rejected.
  it('(c-variant) rejects fail-closed when metadata contains orr_else as object value', async () => {
    await expect(
      tool('bd_create').execute({
        title: 'Bad Bead 2',
        metadata: { phase: 'p', orr_else: { status: 'Planning' } } as any
      })
    ).rejects.toThrow(/orr_else/);

    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  // (d) NO-METADATA — bd_create without metadata does not emit --metadata flag.
  it('(d) omits --metadata flag entirely when no metadata parameter is supplied', async () => {
    execaMock
      .mockResolvedValueOnce({ stdout: createResponse('bd-plain', 'Plain Bead'), stderr: '' })  // create
      .mockResolvedValueOnce({ stdout: '', stderr: '' });                                        // export

    await tool('bd_create').execute({ title: 'Plain Bead' });

    const calls = vi.mocked(execa).mock.calls.map(c => c[1] as string[]);
    const createCall = calls.find(args => args.includes('create'));
    expect(createCall).toBeDefined();
    expect(createCall).not.toContain('--metadata');
    expect(createCall).not.toContain('--set-metadata');
  });
});
