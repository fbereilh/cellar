/**
 * A notebook's checkpoint INDEX (`.cellar/checkpoints/<slug>/index.json`) is written
 * atomically, and an index that exists but cannot be read is never treated as empty.
 *
 * The bug this pins: the index was written in place, so a kill in the middle of a
 * multi-second write left a truncated file. The next load could not parse it, kept
 * an EMPTY store, and the once-per-process orphan sweep then deleted every output
 * sidecar the real index referenced - the whole history gone with no message. An
 * index past the JavaScript string limit takes the same path.
 *
 * What is pinned: the write replaces the file by rename, an unreadable index makes
 * every checkpoint call refuse with a reason while the file and every sidecar stay
 * byte-for-byte, the agent's recoverable actions go on without a snapshot, its
 * destructive ones refuse before destroying, and moving the broken file aside starts
 * a new history without sweeping the old sidecars. Each notebook has its own index, so
 * one broken index stops checkpoints for that notebook only.
 */
import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../src/lib/server/run', () => ({
	executeCellRun: vi.fn(async () => ({
		outputs: [],
		status: 'ok',
		session: 1,
		kernelDown: false,
		lastRun: { at: 0, durationMs: 0, actor: 'agent', status: 'ok', session: 1 }
	})),
	clearOutputsForQueue: () => {}
}));

vi.mock('../../src/lib/server/dataflow', () => ({
	getNotebookStaleness: async () => ({ sid: null, cells: {} }),
	analyzeDataflow: async () => ({})
}));

type Cp = typeof import('../../src/lib/server/checkpoints');
type Nb = typeof import('../../src/lib/server/notebook');
type Svc = typeof import('../../src/lib/server/mcp/service');

/** Lets a debounced index write (250ms) land before the test reads the disk. */
const waitForFlush = () => new Promise((r) => setTimeout(r, 400));

const out = (text: string) => [{ output_type: 'stream' as const, name: 'stdout' as const, text }];
/** The history paths of `a.ipynb`, the notebook every workspace here is built around. */
let paths: { dir: string; index: string; outputs: string };
const indexPath = () => paths.index;
const sidecars = () => (existsSync(paths.outputs) ? readdirSync(paths.outputs).sort() : []);

let started = false;

/** A fresh module graph on `ws`, so the store loads from disk again. */
async function load(ws: string): Promise<{ cp: Cp; nb: Nb; svc: Svc }> {
	process.env.CELLAR_WORKSPACE = ws;
	vi.resetModules();
	const nb = await import('../../src/lib/server/notebook');
	const cp = await import('../../src/lib/server/checkpoints');
	const svc = await import('../../src/lib/server/mcp/service');
	return { cp, nb, svc };
}

/**
 * A workspace holding a real history: one notebook with an output-carrying cell and
 * a checkpoint whose outputs sit in a sidecar. Returns it with the index flushed.
 */
async function workspaceWithHistory(): Promise<{ ws: string; target: string; cellId: string }> {
	if (started) await waitForFlush();
	started = true;
	const ws = mkdtempSync(join(tmpdir(), 'cellar-cp-index-'));
	const { cp, nb } = await load(ws);
	const target = nb.resolveNotebookPath('a.ipynb');
	nb.createNotebook('a.ipynb');
	const cell = nb.addCell(null, 'code', target, null, 'plot()');
	nb.setOutputs(cell.id, out('result'), target);
	cp.createCheckpoint(target, { trigger: 'manual' });
	paths = cp.checkpointHistoryPaths(target);
	await waitForFlush();
	expect(existsSync(indexPath())).toBe(true);
	expect(sidecars()).toHaveLength(1);
	return { ws, target, cellId: cell.id };
}

/** Cut the index short, as a kill in the middle of an in-place write would. */
function truncateIndex(): string {
	const full = readFileSync(indexPath(), 'utf8');
	const cut = full.slice(0, Math.floor(full.length / 2));
	writeFileSync(indexPath(), cut);
	return cut;
}

describe('the checkpoint index write', () => {
	it('replaces the file by rename, so a kill mid-write cannot truncate it', async () => {
		const { ws, target } = await workspaceWithHistory();
		const before = statSync(indexPath()).ino;
		const { cp } = await load(ws);
		cp.createCheckpoint(target, { trigger: 'manual' });
		await waitForFlush();
		// An in-place write keeps the inode; a temp file renamed over it does not.
		expect(statSync(indexPath()).ino).not.toBe(before);
		expect(JSON.parse(readFileSync(indexPath(), 'utf8')).checkpoints).toHaveLength(2);
		expect(readdirSync(paths.dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
	});
});

describe('an unreadable checkpoint index', () => {
	it('refuses with a reason and keeps the index and every sidecar', async () => {
		const { ws, target } = await workspaceWithHistory();
		const cut = truncateIndex();
		const kept = sidecars();
		const { cp } = await load(ws);

		expect(() => cp.listCheckpoints(target)).toThrow(cp.CheckpointIndexUnreadableError);
		expect(() => cp.listCheckpoints(target)).toThrow(/could not be read \(SyntaxError\)/);
		expect(() => cp.createCheckpoint(target, { trigger: 'manual' })).toThrow(cp.CheckpointIndexUnreadableError);
		expect(() => cp.undoLastAgentAction(target)).toThrow(cp.CheckpointIndexUnreadableError);
		expect(cp.checkpointIndexUnreadable(target)).toBe(true);
		await waitForFlush();

		expect(readFileSync(indexPath(), 'utf8')).toBe(cut);
		expect(sidecars()).toEqual(kept);
	});

	it('refuses an index of the wrong shape the same way', async () => {
		const { ws, target } = await workspaceWithHistory();
		writeFileSync(indexPath(), '[]\n');
		const kept = sidecars();
		const { cp } = await load(ws);
		expect(() => cp.listCheckpoints(target)).toThrow(/unexpected shape/);
		expect(sidecars()).toEqual(kept);
	});

	it('lets a recoverable agent action go on without a snapshot', async () => {
		const { ws, target } = await workspaceWithHistory();
		const cut = truncateIndex();
		const { cp } = await load(ws);
		expect(cp.autoCheckpointBeforeAgentAction(target)).toBeNull();
		await waitForFlush();
		expect(readFileSync(indexPath(), 'utf8')).toBe(cut);
	});

	it('makes a destructive agent tool refuse before destroying anything', async () => {
		const { ws, target, cellId } = await workspaceWithHistory();
		const cut = truncateIndex();
		const { svc, nb } = await load(ws);
		const r = svc.clearOutputs([cellId], target, { allowUnrecoverable: false });
		expect(r).toMatchObject({ ok: false, refused: 'outputs_unrecoverable' });
		expect((r as { reason: string }).reason).toMatch(/index\.json could not be read/);
		expect((r as { reason: string }).reason).toMatch(/no pre-action checkpoint could be taken/);
		expect((r as { reason: string }).reason).toMatch(/move it aside/);
		expect(nb.getCell(cellId, target)?.outputs).toHaveLength(1);
		await waitForFlush();
		expect(readFileSync(indexPath(), 'utf8')).toBe(cut);
	});

	it('refuses to delete an output-less cell, whose source no checkpoint could keep', async () => {
		const { ws, target } = await workspaceWithHistory();
		const cut = truncateIndex();
		const { svc, nb } = await load(ws);
		const bare = nb.addCell(null, 'code', target, null, 'x = 1');
		const r = svc.removeCells([bare.id], target, { allowUnrecoverable: false });
		expect(r).toMatchObject({ ok: false, refused: 'outputs_unrecoverable' });
		expect((r as { reason: string }).reason).toMatch(/no pre-action checkpoint could be taken/);
		expect(nb.getCell(bare.id, target)?.source).toBe('x = 1');

		const waived = svc.removeCells([bare.id], target, { allowUnrecoverable: true });
		expect(waived).toMatchObject({ ok: true, undo: { outputs_recoverable: false } });
		expect((waived as { undo: { reason: string } }).undo.reason).toMatch(/no pre-action checkpoint could be taken/);
		expect(nb.getCell(bare.id, target)).toBeFalsy();
		await waitForFlush();
		expect(readFileSync(indexPath(), 'utf8')).toBe(cut);
	});

	it('tells a waiving caller that no checkpoint was taken, not only that outputs were lost', async () => {
		const { ws, target, cellId } = await workspaceWithHistory();
		truncateIndex();
		const { svc, nb } = await load(ws);
		const r = svc.removeCells([cellId], target, { allowUnrecoverable: true });
		expect(r).toMatchObject({ ok: true, undo: { outputs_recoverable: false } });
		expect((r as { undo: { reason: string } }).undo.reason).toMatch(/no pre-action checkpoint could be taken/);
		expect((r as { undo: { reason: string } }).undo.reason).toMatch(/cannot restore anything this call changed/);
		expect(nb.getCell(cellId, target)).toBeFalsy();
		await waitForFlush();
	});

	it('keeps every sidecar across a restart after the broken index is moved aside', async () => {
		const { ws, target } = await workspaceWithHistory();
		truncateIndex();
		const kept = sidecars();
		const first = await load(ws);
		expect(() => first.cp.listCheckpoints(target)).toThrow(first.cp.CheckpointIndexUnreadableError);
		renameSync(indexPath(), indexPath() + '.broken');

		// A new process on the same workspace, with no index file on disk.
		const { cp } = await load(ws);
		expect(cp.listCheckpoints(target)).toEqual([]);
		expect(sidecars()).toEqual(kept);
	});

	it('starts a new history once the file is moved aside, without sweeping the old sidecars', async () => {
		const { ws, target } = await workspaceWithHistory();
		truncateIndex();
		const kept = sidecars();
		const { cp } = await load(ws);
		expect(() => cp.listCheckpoints(target)).toThrow(cp.CheckpointIndexUnreadableError);

		renameSync(indexPath(), indexPath() + '.broken');
		expect(cp.listCheckpoints(target)).toEqual([]);
		expect(cp.checkpointIndexUnreadable(target)).toBe(false);
		cp.createCheckpoint(target, { trigger: 'manual' });
		await waitForFlush();
		expect(JSON.parse(readFileSync(indexPath(), 'utf8')).checkpoints).toHaveLength(1);
		for (const f of kept) expect(sidecars()).toContain(f);
	});
});
