/**
 * The checkpoint history is ONE FOLDER PER NOTEBOOK, and the single index an older
 * Cellar wrote is split into that layout once, safely.
 *
 * The bug this pins: every notebook's history sat in one pretty-printed
 * `.cellar/checkpoints.json`, often with outputs stored inline by an even older
 * Cellar, so every checkpoint re-serialized the whole workspace's history on the
 * server's main thread. On a 98-notebook workspace that file reached 361 MB, two
 * thirds of the JavaScript string limit, and each write stalled the server.
 *
 * What is pinned: a checkpoint reads and writes only its own notebook's compact
 * index; the split moves inline outputs into sidecars and old flat sidecars into the
 * notebook's folder, restores both byte for byte, and keeps the old file as a backup;
 * a split that cannot finish leaves the old file and every old sidecar exactly as
 * they were and refuses with a reason; running it again after a partial run changes
 * nothing; and the store-wide budget still sheds the oldest sidecar of another
 * notebook while refusing to touch one whose index cannot be read.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Cp = typeof import('../../src/lib/server/checkpoints');
type Nb = typeof import('../../src/lib/server/notebook');

/** Lets a debounced index write (250ms) land before the test reads the disk. */
const waitForFlush = () => new Promise((r) => setTimeout(r, 400));

const out = (text: string) => [{ output_type: 'stream' as const, name: 'stdout' as const, text }];
const outputText = (c: { outputs?: unknown[] } | undefined) => (c?.outputs?.[0] as { text?: string } | undefined)?.text;

let started = false;

/** A fresh module graph on `ws`, so the store loads from disk again, as a new process would. */
async function load(ws: string): Promise<{ cp: Cp; nb: Nb }> {
	process.env.CELLAR_WORKSPACE = ws;
	vi.resetModules();
	const nb = await import('../../src/lib/server/notebook');
	const cp = await import('../../src/lib/server/checkpoints');
	return { cp, nb };
}

async function freshWorkspace(): Promise<string> {
	if (started) await waitForFlush();
	started = true;
	return mkdtempSync(join(tmpdir(), 'cellar-cp-split-'));
}

/** A notebook whose single code cell carries `text` as its saved output. */
function notebookWithOutput(nb: Nb, name: string, text: string): { target: string; cellId: string } {
	const target = nb.resolveNotebookPath(name);
	nb.createNotebook(name);
	const cell = nb.addCell(null, 'code', target, null, 'plot()');
	nb.setOutputs(cell.id, out(text), target);
	return { target, cellId: cell.id };
}

const legacyPath = (ws: string) => join(ws, '.cellar', 'checkpoints.json');
const flatSidecar = (ws: string, id: string) => join(ws, '.cellar', 'checkpoints', `${id}.json`);

/**
 * A workspace holding the single-file index an older Cellar wrote, in every shape it
 * left: a checkpoint with its outputs INLINE, one whose outputs sit in an old FLAT
 * sidecar, and one whose index entry claims a flat sidecar that is gone. Two
 * notebooks, so the split has to keep them apart. Returns the bytes of the old file.
 */
async function legacyWorkspace(): Promise<{
	ws: string;
	a: { target: string; cellId: string };
	b: { target: string; cellId: string };
	original: string;
}> {
	const ws = await freshWorkspace();
	const { nb } = await load(ws);
	const a = notebookWithOutput(nb, 'a.ipynb', 'INLINE_OUTPUT_A');
	const b = notebookWithOutput(nb, 'sub/b.ipynb', 'FLAT_OUTPUT_B');
	const cellsA = nb.listCells(a.target);
	const cellsB = nb.listCells(b.target);
	const sourcesOnly = (cells: typeof cellsB) => cells.map((c) => ({ ...c, outputs: [] }));
	mkdirSync(join(ws, '.cellar', 'checkpoints'), { recursive: true });
	// The flat sidecar of `flat-b`, and a stray flat file no index names.
	writeFileSync(flatSidecar(ws, 'flat-b'), JSON.stringify(cellsB.map((c) => c.outputs ?? [])));
	writeFileSync(flatSidecar(ws, 'stray'), '[[]]');
	const store = {
		'a.ipynb': [{ id: 'inline-a', at: 1_000, trigger: 'agent', label: 'Before agent action', cellCount: cellsA.length, cells: cellsA }],
		'sub/b.ipynb': [
			{
				id: 'flat-b',
				at: 2_000,
				trigger: 'manual',
				label: 'Manual checkpoint',
				cellCount: cellsB.length,
				outputsStored: true,
				outputBytes: statSync(flatSidecar(ws, 'flat-b')).size,
				cells: sourcesOnly(cellsB)
			},
			{
				id: 'gone-b',
				at: 3_000,
				trigger: 'manual',
				label: 'Manual checkpoint',
				cellCount: cellsB.length,
				outputsStored: true,
				outputBytes: 10,
				cells: sourcesOnly(cellsB)
			}
		]
	};
	// Pretty-printed, exactly as the old writer did.
	const original = JSON.stringify(store, null, 2) + '\n';
	writeFileSync(legacyPath(ws), original);
	return { ws, a, b, original };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('splitting the single-file index of an older Cellar', () => {
	it('moves every notebook into its own compact index, with no outputs inline, and keeps the old file as a backup', async () => {
		const { ws, a, b, original } = await legacyWorkspace();
		const { cp } = await load(ws);

		expect(cp.listCheckpoints(a.target).map((c) => c.id)).toEqual(['inline-a']);

		// The old file is kept, byte for byte, under a name the user can delete.
		expect(existsSync(legacyPath(ws))).toBe(false);
		expect(readFileSync(`${legacyPath(ws)}.backup`, 'utf8')).toBe(original);

		const indexA = readFileSync(cp.checkpointHistoryPaths(a.target).index, 'utf8');
		const indexB = readFileSync(cp.checkpointHistoryPaths(b.target).index, 'utf8');
		// Compact: one line, no pretty-printing.
		expect(indexA.trimEnd()).not.toContain('\n');
		expect(indexB.trimEnd()).not.toContain('\n');
		// Each index holds only its own notebook, and no output bytes.
		expect(JSON.parse(indexA)).toMatchObject({ version: 1, notebook: 'a.ipynb' });
		expect(JSON.parse(indexB)).toMatchObject({ version: 1, notebook: 'sub/b.ipynb' });
		expect(indexA).not.toContain('INLINE_OUTPUT_A');
		expect(indexB).not.toContain('FLAT_OUTPUT_B');
		expect(JSON.parse(indexA).checkpoints[0].outputsStored).toBe(true);
		expect(readFileSync(join(cp.checkpointHistoryPaths(a.target).outputs, 'inline-a.json'), 'utf8')).toContain('INLINE_OUTPUT_A');

		// The old flat sidecar now lives in its notebook's folder. The stray one, which
		// no index named, is left where it was: it is not the split's to judge.
		expect(existsSync(flatSidecar(ws, 'flat-b'))).toBe(false);
		expect(readFileSync(join(cp.checkpointHistoryPaths(b.target).outputs, 'flat-b.json'), 'utf8')).toContain('FLAT_OUTPUT_B');
		expect(existsSync(flatSidecar(ws, 'stray'))).toBe(true);
		// No staging folder is left behind.
		expect(readdirSync(join(ws, '.cellar', 'checkpoints')).filter((f) => f.startsWith('.'))).toEqual([]);
	});

	it('restores both old shapes byte for byte, and says so when an old sidecar was already gone', async () => {
		const { ws, a, b } = await legacyWorkspace();
		const { cp, nb } = await load(ws);
		nb.clearOutputs(a.cellId, a.target);
		nb.clearOutputs(b.cellId, b.target);

		expect(cp.restoreCheckpoint(a.target, 'inline-a').ok).toBe(true);
		expect(outputText(nb.listCells(a.target).find((c) => c.id === a.cellId))).toBe('INLINE_OUTPUT_A');
		expect(cp.restoreCheckpoint(b.target, 'flat-b').ok).toBe(true);
		expect(outputText(nb.listCells(b.target).find((c) => c.id === b.cellId))).toBe('FLAT_OUTPUT_B');

		// The index claimed a sidecar the old store had already lost: flagged, not hidden.
		const gone = cp.listCheckpoints(b.target).find((c) => c.id === 'gone-b');
		expect(gone).toMatchObject({ outputsTruncated: true, outputsError: 'the stored outputs could not be read (ENOENT)' });
		await waitForFlush();
	});

	it('gives a split sidecar its checkpoint time, so the budget still sheds it as the oldest', async () => {
		const { ws, a } = await legacyWorkspace();
		const { cp } = await load(ws);
		cp.listCheckpoints(a.target);
		const st = statSync(join(cp.checkpointHistoryPaths(a.target).outputs, 'inline-a.json'));
		expect(st.mtimeMs).toBe(1_000);
	});

	it('leaves the old file and every old sidecar untouched, and refuses with a reason, when the split cannot finish', async () => {
		const { ws, a, original } = await legacyWorkspace();
		const root = join(ws, '.cellar', 'checkpoints');
		const flatBefore = readdirSync(root).sort();
		const { cp } = await load(ws); // the split runs on first use, not on import
		chmodSync(root, 0o500); // no staging folder can be created
		try {
			expect(() => cp.listCheckpoints(a.target)).toThrow(cp.CheckpointIndexUnreadableError);
			expect(() => cp.listCheckpoints(a.target)).toThrow(/could not be moved into one history folder per notebook \(EACCES\)/);
			expect(() => cp.listCheckpoints(a.target)).toThrow(/has not changed that file or any stored outputs/);
			// A recoverable agent action goes on without a snapshot, as with an unreadable index.
			expect(cp.autoCheckpointBeforeAgentAction(a.target)).toBeNull();
			// A destructive one is told no checkpoint could be taken, and why.
			expect(cp.checkpointBeforeDestructiveAgentAction(a.target, { retention: 'guaranteed' })).toMatchObject({
				notTaken: true,
				outputsError: expect.stringMatching(/checkpoints\.json could not be moved/)
			});
		} finally {
			chmodSync(root, 0o700);
		}
		expect(readFileSync(legacyPath(ws), 'utf8')).toBe(original);
		expect(readdirSync(root).sort()).toEqual(flatBefore);

		// Still refused before the retry window, since nothing about the file changed...
		expect(() => cp.listCheckpoints(a.target)).toThrow(cp.CheckpointIndexUnreadableError);
		// ...and split once it has passed.
		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60 * 1000);
		expect(cp.listCheckpoints(a.target).map((c) => c.id)).toEqual(['inline-a']);
		expect(existsSync(legacyPath(ws))).toBe(false);
	});

	it('refuses to merge into a notebook folder whose index cannot be read, and changes nothing', async () => {
		const { ws, a, original } = await legacyWorkspace();
		const first = await load(ws);
		const paths = first.cp.checkpointHistoryPaths(a.target);
		mkdirSync(paths.dir, { recursive: true });
		writeFileSync(paths.index, '{"version":1,"notebook":"a.ipynb","checkpo');
		const { cp } = await load(ws);
		expect(() => cp.listCheckpoints(a.target)).toThrow(/index\.json could not be read \(SyntaxError\)/);
		expect(readFileSync(legacyPath(ws), 'utf8')).toBe(original);
		expect(readFileSync(paths.index, 'utf8')).toBe('{"version":1,"notebook":"a.ipynb","checkpo');
		expect(existsSync(flatSidecar(ws, 'flat-b'))).toBe(true);
	});

	it('changes nothing when it runs again over a split that stopped before renaming the old file', async () => {
		const { ws, a, b, original } = await legacyWorkspace();
		const { cp } = await load(ws);
		cp.listCheckpoints(a.target);
		// Put the old file back, as a kill between installing the folders and the
		// rename would have left it, with the old flat sidecar still beside it.
		renameSync(`${legacyPath(ws)}.backup`, legacyPath(ws));
		writeFileSync(flatSidecar(ws, 'flat-b'), readFileSync(join(cp.checkpointHistoryPaths(b.target).outputs, 'flat-b.json')));
		const indexB = readFileSync(cp.checkpointHistoryPaths(b.target).index, 'utf8');

		const again = await load(ws);
		expect(again.cp.listCheckpoints(b.target).map((c) => c.id)).toEqual(['gone-b', 'flat-b']);
		expect(readFileSync(again.cp.checkpointHistoryPaths(b.target).index, 'utf8')).toBe(indexB);
		expect(readFileSync(`${legacyPath(ws)}.backup`, 'utf8')).toBe(original);
		expect(existsSync(flatSidecar(ws, 'flat-b')), 'the redundant flat copy is removed').toBe(false);
	});

	it('refuses an old file it cannot read, keeps it and its sidecars, and starts afresh once it is moved aside', async () => {
		const { ws, a, original } = await legacyWorkspace();
		const cut = original.slice(0, Math.floor(original.length / 2));
		writeFileSync(legacyPath(ws), cut);
		const root = join(ws, '.cellar', 'checkpoints');
		const flatBefore = readdirSync(root).sort();
		const { cp } = await load(ws);
		expect(() => cp.listCheckpoints(a.target)).toThrow(/checkpoints\.json could not be read \(SyntaxError\)/);
		expect(() => cp.createCheckpoint(a.target)).toThrow(cp.CheckpointIndexUnreadableError);
		expect(readFileSync(legacyPath(ws), 'utf8')).toBe(cut);

		renameSync(legacyPath(ws), `${legacyPath(ws)}.broken`);
		expect(cp.listCheckpoints(a.target)).toEqual([]);
		cp.createCheckpoint(a.target);
		await waitForFlush();
		// The old flat sidecars stay, since no history references them any more.
		for (const f of flatBefore) expect(readdirSync(root)).toContain(f);
	});
});

describe('one index per notebook', () => {
	it('writes only the index of the notebook a checkpoint is about', async () => {
		const ws = await freshWorkspace();
		const { cp, nb } = await load(ws);
		const a = notebookWithOutput(nb, 'a.ipynb', 'a');
		const b = notebookWithOutput(nb, 'b.ipynb', 'b');
		cp.createCheckpoint(a.target);
		cp.createCheckpoint(b.target);
		await waitForFlush();
		const before = statSync(cp.checkpointHistoryPaths(b.target).index);

		cp.createCheckpoint(a.target);
		await waitForFlush();
		const after = statSync(cp.checkpointHistoryPaths(b.target).index);
		expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
		expect(JSON.parse(readFileSync(cp.checkpointHistoryPaths(a.target).index, 'utf8')).checkpoints).toHaveLength(2);
	});

	it('keeps checkpoints working for every other notebook while one index cannot be read', async () => {
		const ws = await freshWorkspace();
		const first = await load(ws);
		const a = notebookWithOutput(first.nb, 'a.ipynb', 'a');
		const b = notebookWithOutput(first.nb, 'b.ipynb', 'b');
		first.cp.createCheckpoint(a.target);
		first.cp.createCheckpoint(b.target);
		await waitForFlush();
		const brokenB = first.cp.checkpointHistoryPaths(b.target);
		writeFileSync(brokenB.index, '{');
		const sidecarsB = readdirSync(brokenB.outputs);

		const { cp } = await load(ws);
		expect(() => cp.listCheckpoints(b.target)).toThrow(cp.CheckpointIndexUnreadableError);
		expect(cp.checkpointIndexUnreadable(b.target)).toBe(true);
		expect(cp.checkpointIndexUnreadable(a.target)).toBe(false);
		expect(cp.createCheckpoint(a.target).outputsTruncated).toBe(false);
		expect(cp.listCheckpoints(a.target)).toHaveLength(2);
		await waitForFlush();
		expect(readFileSync(brokenB.index, 'utf8')).toBe('{');
		expect(readdirSync(brokenB.outputs)).toEqual(sidecarsB);
	});

	it('refuses an index that names another notebook rather than restore the wrong history', async () => {
		const ws = await freshWorkspace();
		const first = await load(ws);
		const a = notebookWithOutput(first.nb, 'a.ipynb', 'a');
		first.cp.createCheckpoint(a.target);
		await waitForFlush();
		const index = first.cp.checkpointHistoryPaths(a.target).index;
		writeFileSync(index, readFileSync(index, 'utf8').replace('"notebook":"a.ipynb"', '"notebook":"other.ipynb"'));

		const { cp } = await load(ws);
		expect(() => cp.listCheckpoints(a.target)).toThrow(/it is the history of other\.ipynb/);
	});
});

describe('splitting an old index whose outputs exceed the budget', () => {
	it('drops the oldest outputs at the split, flags them, keeps the newest byte for byte, and logs the real count', async () => {
		const ws = await freshWorkspace();
		const { nb } = await load(ws);
		const a = notebookWithOutput(nb, 'a.ipynb', 'x');
		const b = notebookWithOutput(nb, 'b.ipynb', 'x');
		// Every snapshot's outputs serialize to just over 20 KB, so a 50 KB budget fits two of them.
		const withText = (target: string, text: string) => nb.listCells(target).map((c) => ({ ...c, outputs: c.id === a.cellId || c.id === b.cellId ? out(text) : [] }));
		const sourcesOnly = (target: string) => nb.listCells(target).map((c) => ({ ...c, outputs: [] }));
		const big = (ch: string) => ch.repeat(20_000);
		mkdirSync(join(ws, '.cellar', 'checkpoints'), { recursive: true });
		const flatCells = withText(b.target, big('F'));
		writeFileSync(flatSidecar(ws, 'flat-oldest'), JSON.stringify(flatCells.map((c) => c.outputs)));
		const entry = (id: string, at: number, cells: unknown[]) => ({ id, at, trigger: 'manual', label: 'Manual checkpoint', cellCount: cells.length, cells });
		const store = {
			'a.ipynb': [entry('inline-old', 1_000, withText(a.target, big('O'))), entry('inline-newest', 3_000, withText(a.target, big('N')))],
			'b.ipynb': [
				{ ...entry('flat-oldest', 500, sourcesOnly(b.target)), outputsStored: true, outputBytes: statSync(flatSidecar(ws, 'flat-oldest')).size },
				entry('inline-mid', 2_000, withText(b.target, big('M')))
			]
		};
		const original = JSON.stringify(store, null, 2) + '\n';
		writeFileSync(legacyPath(ws), original);

		process.env.CELLAR_CHECKPOINT_OUTPUT_BUDGET_BYTES = '50000';
		try {
			const { cp, nb: nb2 } = await load(ws);
			const logs = await import('../../src/lib/server/logs');
			const metaA = cp.listCheckpoints(a.target);
			const metaB = cp.listCheckpoints(b.target);

			const flagged = [...metaA, ...metaB].filter((c) => c.outputsTruncated).map((c) => c.id).sort();
			expect(flagged).toEqual(['flat-oldest', 'inline-old']);
			for (const target of [a.target, b.target]) {
				const onDisk = JSON.parse(readFileSync(cp.checkpointHistoryPaths(target).index, 'utf8'));
				for (const c of onDisk.checkpoints) {
					if (!flagged.includes(c.id)) continue;
					expect(c).toMatchObject({ outputsTruncated: true, outputsStored: false, outputsError: expect.stringMatching(/budget/) });
					expect(existsSync(join(cp.checkpointHistoryPaths(target).outputs, `${c.id}.json`))).toBe(false);
				}
			}
			expect(existsSync(flatSidecar(ws, 'flat-oldest'))).toBe(false);

			// The newest outputs within the budget restore byte for byte.
			expect(cp.restoreCheckpoint(a.target, 'inline-newest').ok).toBe(true);
			expect(outputText(nb2.listCells(a.target).find((c) => c.id === a.cellId))).toBe(big('N'));
			expect(cp.restoreCheckpoint(b.target, 'inline-mid').ok).toBe(true);
			expect(outputText(nb2.listCells(b.target).find((c) => c.id === b.cellId))).toBe(big('M'));

			// The backup is the original file and still holds the dropped inline outputs.
			const backup = readFileSync(`${legacyPath(ws)}.backup`, 'utf8');
			expect(backup).toBe(original);
			const held = JSON.parse(backup)['a.ipynb'].find((c: { id: string }) => c.id === 'inline-old');
			expect(outputText(held.cells.find((c: { id: string }) => c.id === a.cellId))).toBe(big('O'));

			const line = logs.getLogs().find((e) => e.source === 'checkpoints' && /Moved the checkpoint history/.test(e.message))!.message;
			const inlineCount = Number(/(\d+) old checkpoint outputs? (?:was|were) dropped/.exec(line)?.[1]);
			const flatCount = Number(/(\d+) old checkpoint output files? (?:was|were) dropped/.exec(line)?.[1]);
			expect(inlineCount).toBe(1);
			expect(flatCount).toBe(1);
			expect(inlineCount + flatCount).toBe(flagged.length);
			// One of each, said in the singular, with the budget in units a reader can use:
			// 50,000 bytes is 48.8 KB, and rounding it to whole megabytes would print "0 MB".
			expect(line).toMatch(/1 old checkpoint output was dropped; \.cellar\/checkpoints\.json\.backup still holds it\./);
			expect(line).toMatch(/1 old checkpoint output file was dropped; it was a separate file that \.cellar\/checkpoints\.json\.backup does not hold\./);
			expect(line).toMatch(/within the 48\.8 KB checkpoint output budget/);
			expect(line).not.toMatch(/\(s\)|\b0 MB\b/);
			await waitForFlush();
		} finally {
			delete process.env.CELLAR_CHECKPOINT_OUTPUT_BUDGET_BYTES;
		}
	});

	it('says nothing about dropped outputs when everything fits', async () => {
		const { ws, a } = await legacyWorkspace();
		const { cp } = await load(ws);
		const logs = await import('../../src/lib/server/logs');
		cp.listCheckpoints(a.target);
		const line = logs.getLogs().find((e) => e.source === 'checkpoints' && /Moved the checkpoint history/.test(e.message))!.message;
		expect(line).not.toMatch(/dropped/);
		expect(line).toMatch(/history of 2 notebooks from/);
	});
});

describe('the store-wide budget across notebook folders', () => {
	it('sheds the oldest sidecar of a notebook that is not loaded, and flags it in that notebook\'s index', async () => {
		const ws = await freshWorkspace();
		const first = await load(ws);
		const a = notebookWithOutput(first.nb, 'a.ipynb', 'a'.repeat(40_000));
		const old = first.cp.createCheckpoint(a.target);
		await waitForFlush();

		process.env.CELLAR_CHECKPOINT_OUTPUT_BUDGET_BYTES = '50000';
		try {
			// A new process that only ever touches `b.ipynb`.
			const { cp, nb } = await load(ws);
			const b = notebookWithOutput(nb, 'b.ipynb', 'b'.repeat(40_000));
			expect(cp.createCheckpoint(b.target).outputsTruncated).toBe(false);
			await waitForFlush();
			expect(existsSync(join(cp.checkpointHistoryPaths(a.target).outputs, `${old.id}.json`))).toBe(false);
			const onDisk = JSON.parse(readFileSync(cp.checkpointHistoryPaths(a.target).index, 'utf8'));
			expect(onDisk.checkpoints[0]).toMatchObject({ id: old.id, outputsTruncated: true, outputsError: expect.stringMatching(/budget/) });
		} finally {
			delete process.env.CELLAR_CHECKPOINT_OUTPUT_BUDGET_BYTES;
		}
	});

	it('never sheds a sidecar behind an index that cannot be read', async () => {
		const ws = await freshWorkspace();
		const first = await load(ws);
		const a = notebookWithOutput(first.nb, 'a.ipynb', 'a'.repeat(40_000));
		first.cp.createCheckpoint(a.target);
		await waitForFlush();
		const pathsA = first.cp.checkpointHistoryPaths(a.target);
		writeFileSync(pathsA.index, '{');
		const kept = readdirSync(pathsA.outputs);

		process.env.CELLAR_CHECKPOINT_OUTPUT_BUDGET_BYTES = '50000';
		try {
			const { cp, nb } = await load(ws);
			const b = notebookWithOutput(nb, 'b.ipynb', 'b'.repeat(20_000));
			const first20 = cp.createCheckpoint(b.target);
			nb.setOutputs(nb.listCells(b.target)[1]!.id, out('c'.repeat(20_000)), b.target);
			cp.createCheckpoint(b.target);
			await waitForFlush();
			expect(readdirSync(pathsA.outputs)).toEqual(kept);
			expect(readFileSync(pathsA.index, 'utf8')).toBe('{');
			// The unreadable folder's bytes do not count, so b's own history keeps its outputs.
			expect(cp.listCheckpoints(b.target).find((c) => c.id === first20.id)?.outputsTruncated).toBe(false);
		} finally {
			delete process.env.CELLAR_CHECKPOINT_OUTPUT_BUDGET_BYTES;
		}
		rmSync(ws, { recursive: true, force: true });
	});
});
