/**
 * Cellar — notebook checkpoints (snapshot / restore).
 *
 * A checkpoint is a full point-in-time snapshot of a notebook's cells — their
 * source, outputs, and metadata — so a bad edit (yours or an agent's) can be
 * reverted. Two things create them:
 *
 *   - a MANUAL "Checkpoint now" action (trigger `manual`), and
 *   - an AUTOMATIC snapshot taken BEFORE an agent action (trigger `agent`), so an
 *     agent's mutation or run can be undone.
 *
 * THE AUTO PATH HAS TWO TIERS, and which tier an action takes is a statement about
 * what that action DESTROYS — not about how important it is.
 *
 *   - RECOVERABLE actions (a run, an edit, an add, a move, a consolidate) go through
 *     `autoCheckpointBeforeAgentAction`, which THROTTLES BY COUNT: it snapshots on
 *     the first agent action for a notebook and then once every
 *     `CHECKPOINT_EVERY_N_ACTIONS` actions, skipping the ones in between. Agent
 *     actions are frequent (a run_all is many run_cell calls; one agent turn fires
 *     several tools), so snapshotting before *every* one would mint far more
 *     checkpoints than `MAX_PER_NOTEBOOK` can hold and evict the very state worth
 *     going back to. Each snapshot is taken BEFORE the action, so it captures the
 *     state just before that batch of up to N actions began — restoring it walks the
 *     notebook back to before the batch. A `CHECKPOINT_MAX_GAP_MS` time backstop also
 *     snapshots if it's been a long while since the last auto checkpoint, so a slow,
 *     sparse agent still gets periodic backups. The count is the primary trigger;
 *     time is only a floor. What makes the throttle SAFE here is that the state these
 *     actions overwrite can be produced again: a run's outputs come back by re-running,
 *     and an edit's previous source is recoverable from the batch snapshot.
 *
 *   - DESTRUCTIVE actions — the ones that DELETE saved outputs, which nothing but a
 *     re-run can recreate and a re-run may be impossible (the kernel is gone, the
 *     cluster is down, the query cost an hour) — go through
 *     `checkpointBeforeDestructiveAgentAction`, which is NEVER throttled. Under the
 *     old single-tier rule four out of every five `clear_outputs` calls were preceded
 *     by NO snapshot at all, so "the agent wiped my results" had no undo behind it.
 *     Today that is `clear_outputs`, `delete_cells`, the `set_cell_type` conversions
 *     that drop a code cell's outputs, and a `consolidate_imports` sweep that would
 *     delete an imports-only cell carrying saved output. A run is deliberately NOT in
 *     this set: it is the highest-frequency action there is and re-running is its own
 *     recovery.
 *
 * Note the tier is decided from what the action WOULD destroy in THIS document, not
 * from which tool was called: a `set_cell_type` that keeps the outputs, and a
 * consolidate that deletes nothing, are both correctly on the throttled tier.
 *
 * STORAGE is ONE FOLDER PER NOTEBOOK under the workspace's `.cellar/` dir (already
 * gitignored in full), so history is per-project, port-independent, and never a
 * git diff:
 *
 *   .cellar/checkpoints/<slug>/index.json          that notebook's checkpoints: sources + metadata
 *   .cellar/checkpoints/<slug>/outputs/<id>.json   one outputs sidecar per checkpoint
 *
 * `<slug>` is the notebook's file name plus a hash of its workspace-relative path
 * (`slugFor`), and the index names the notebook it belongs to. A checkpoint call
 * loads and writes ONLY the index of the notebook it is about, as compact JSON.
 * This used to be ONE pretty-printed `.cellar/checkpoints.json` for every notebook
 * in the workspace, so every write re-serialized the whole history of all of them
 * on the server's main thread: on a 98-notebook workspace that file reached 361 MB,
 * stalled the server for seconds per write, and sat at two thirds of the JavaScript
 * string limit. Such a file is split into the per-notebook layout the first time
 * the store is used, then kept as a backup - see `ensureMigrated`. Loaded indexes
 * are cached in memory, which is the source of truth once loaded; disk writes are
 * debounced and flushed synchronously on process exit.
 *
 * AN INDEX IS WRITTEN ATOMICALLY AND AN UNREADABLE ONE IS NEVER TREATED AS EMPTY.
 * Every write goes to a temp file that is renamed over the index, so a kill in the
 * middle of a write leaves the old index whole. A missing index is an empty
 * history. An index that exists but cannot be read - a truncated file, bad JSON,
 * the wrong shape, another notebook's index, or a file past the JavaScript string
 * limit - makes every checkpoint call for THAT notebook throw
 * `CheckpointIndexUnreadableError`. Nothing is written over it and none of its
 * sidecars is swept or shed, because an empty history plus the orphan sweep is
 * exactly how a single bad read used to delete the whole history. See
 * `ensureHistory`. Other notebooks are unaffected.
 *
 * OUTPUTS ARE STORED OUT-OF-BAND, one sidecar per checkpoint in the notebook's
 * `outputs/` folder, and the index holds only sources + metadata. That split is
 * what makes undo after a clear actually work. Inline, every snapshot's outputs sat
 * in the index, which is held in memory and re-serialized on EVERY write — so a
 * per-snapshot `MAX_SNAPSHOT_BYTES` cap had to drop them, and it dropped them for
 * exactly the output-heavy notebook `clear_outputs` exists to shed weight from.
 * Out-of-band the sidecar is written ONCE, read only on restore, and deleted on
 * eviction, so the repeated-write path got CHEAPER at the same time as the
 * guarantee got real. Outputs an older Cellar stored inline are moved into
 * sidecars by the same one-time split.
 *
 * THE CAP AND THE THROTTLE RIDE TOGETHER, ON THE RECOVERABLE TIER ONLY. That
 * symmetry is the design, not an accident of two separate edits: both are licensed
 * by the SAME one fact — the state a recoverable action overwrites can be produced
 * again (a run's outputs come back by re-running; an edit does not touch outputs at
 * all) — so that tier keeps `MAX_SNAPSHOT_BYTES` per snapshot, past which the
 * outputs are dropped, the sources + metadata are kept, and the snapshot is flagged
 * `outputsTruncated`. The DESTRUCTIVE tier gets NEITHER, for that same one fact read
 * the other way: what it overwrites cannot be produced again, so it may not be
 * throttled and it may not be capped. Do NOT "simplify" the cap back onto both tiers
 * (a destructive action would again be undoable only up to the cap, which is the bug
 * this split exists to close) and do NOT lift it off both (every throttled run
 * checkpoint would again stringify and write the whole output set of an output-heavy
 * notebook, synchronously, on the process that also carries the kernel websockets
 * and the SSE output fan-out).
 *
 * THEY ARE STILL TWO QUESTIONS, and one caller answers them differently.
 * "May this snapshot be throttled away?" and "must it preserve the outputs it is
 * taking at any cost?" coincide for every tool whose guard is about outputs - a
 * `set_cell_type` that keeps them, or a consolidate that deletes nothing, destroys
 * nothing at all and drops to the throttled tier entire. `delete_cells` does not: it
 * destroys the cell's SOURCE whether or not that cell holds outputs, and that source
 * may exist in no snapshot at all if the cell was created inside the current throttle
 * batch, so it is NEVER throttled - while a delete that removes no outputs pays the
 * uncapped sidecar and the synchronous flush for results it was never going to touch.
 * `OutputRetention` is that second question, asked per call.
 *
 * BOUNDING. History is capped at `MAX_PER_NOTEBOOK` snapshots per notebook (FIFO
 * eviction, which deletes the evicted snapshot's sidecar with it). Sidecars are
 * bounded in total by `outputBudgetBytes()` across the workspace (256 MB, or
 * `CELLAR_CHECKPOINT_OUTPUT_BUDGET_BYTES`), and
 * the eviction rule is NEWEST-WINS: the snapshot just taken always keeps its
 * outputs, and older sidecars are shed until the store is under budget. That
 * inversion is the guarantee — "the destructive action you just took is undoable"
 * is a promise about the newest snapshot, while an old checkpoint losing its
 * outputs is a degradation of history, not a broken promise. A shed snapshot is
 * flagged `outputsTruncated` and still restores its sources. The budget spans
 * every notebook while only the notebook in use is loaded, so it counts the
 * sidecars ON DISK (`sidecarLedger`, one scan per process, then kept up to date by
 * this module's own writes and deletes) and loads another notebook's index only to
 * flag a sidecar it sheds there. See `enforceOutputBudget`.
 *
 * THE ONE REMAINING CASE where outputs cannot be preserved is a WRITE that failed -
 * the sidecar itself (a full disk, an unwritable `.cellar/`, a payload past the JS
 * string limit), or, on a `guaranteed` snapshot, the index entry that references it,
 * since an entry that never lands leaves the sidecar an orphan the next start's sweep
 * deletes. That is an error rather than a policy, so it is flagged
 * `outputsTruncated` with the cause on `outputsError`, and the destructive tools
 * REFUSE before destroying anything rather than reporting the loss afterwards. Such
 * a snapshot is ABANDONED before it is ever entered in the store
 * (`abandonIfOutputsLost`), never entered and then removed — see `createCheckpoint`
 * for why the difference is a real one and not bookkeeping.
 *
 * This module depends on `notebook.js` (read the live cells to snapshot, replace
 * the live cells to restore) but nothing in `notebook.js` depends on it — the
 * auto-checkpoint hook is called from the agent (MCP) layer, the one place that
 * unambiguously knows an *agent* is about to act.
 */

import {
	constants as fsConstants,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { workspaceRoot } from '$lib/server/fstree';
import { listCells, replaceCells, resolveNotebookPath } from '$lib/server/notebook';
import { publishGlobal } from '$lib/server/events';
import { atomicWriteFileSync } from '$lib/server/atomic-write';
import { logInfo } from '$lib/server/logs';
import type { CellView } from './types';

/** Why a checkpoint was taken. */
export type CheckpointTrigger = 'manual' | 'agent' | 'restore';

/**
 * How hard a snapshot works to KEEP the outputs it is taking.
 *
 * This is the SECOND of the two questions the auto path answers, and it is
 * INDEPENDENT of the first. The first - may this snapshot be throttled away? - is
 * answered by WHICH entry point a caller uses (`autoCheckpointBeforeAgentAction` vs
 * `checkpointBeforeDestructiveAgentAction`). This one is answered per call, because
 * the two do not always fall together: `delete_cells` destroys a cell's SOURCE
 * whether or not that cell holds outputs, so it may NEVER be throttled (the source
 * may exist in no other snapshot at all if the cell was created inside the current
 * throttle batch), while a delete that removes no outputs has nothing to pay the
 * preservation cost FOR. Collapsing the two back into one tier enum is how one of
 * the halves gets lost: either an output-less delete starts synchronously writing
 * the whole unrelated output set of an output-heavy notebook, or a delete stops
 * being unthrottled and the source it destroys stops being recoverable.
 */
export type OutputRetention =
	/**
	 * Uncapped, and the index entry is flushed SYNCHRONOUSLY, so the undo record
	 * references its sidecar before the destruction it protects is persisted.
	 * `abandonIfOutputsLost` lets the caller refuse when either half could not be
	 * done. Only an action that DELETES saved outputs earns this.
	 */
	| 'guaranteed'
	/**
	 * Uncapped, index on the ordinary debounce. A human's `manual` save point and the
	 * pre-restore snapshot: no action is overwriting anything, so nothing licenses a
	 * cap and no destruction is racing the index write.
	 */
	| 'full'
	/**
	 * Capped at `MAX_SNAPSHOT_BYTES`, index on the ordinary debounce. What a snapshot
	 * takes when the action in front of it destroys no outputs - every recoverable
	 * action, and a `delete_cells` batch whose cells carry none. Past the cap the
	 * outputs are dropped, the sources + metadata are kept, and the snapshot is
	 * flagged `outputsTruncated`.
	 */
	| 'capped';

/** A full point-in-time snapshot of a notebook's cells (source + outputs + metadata). */
export interface Checkpoint {
	id: string;
	at: number;
	trigger: CheckpointTrigger;
	label: string;
	cellCount: number;
	/**
	 * Set when this snapshot holds NO outputs — either its sidecar was shed to keep
	 * the store under `outputBudgetBytes()`, or writing it failed. Sources
	 * and metadata are always kept, so such a checkpoint still restores.
	 */
	outputsTruncated?: boolean;
	/** Why the outputs are missing, when the sidecar could not be written or read. */
	outputsError?: string;
	/** True while the notebook's `outputs/<id>.json` holds this snapshot's outputs. */
	outputsStored?: boolean;
	/** Serialized size of that sidecar, for the store-wide budget. */
	outputBytes?: number;
	/**
	 * Sources + metadata. `outputs` is EMPTY here whenever `outputsStored` is set —
	 * the outputs live in the sidecar. A checkpoint written by an older Cellar has
	 * neither flag and carries its outputs inline; the one-time split moves them
	 * into a sidecar, and `snapshotCells` still reads both shapes.
	 */
	cells: CellView[];
}

/** The metadata view of a checkpoint (everything but the heavy `cells` payload). */
export interface CheckpointMeta {
	id: string;
	at: number;
	trigger: CheckpointTrigger;
	label: string;
	cellCount: number;
	outputsTruncated: boolean;
	/** Why the outputs are missing; present only alongside `outputsTruncated`. */
	outputsError?: string;
	/** Set when no checkpoint was entered at all, so undo restores nothing of this action. */
	notTaken?: true;
}

/** The outcome of a restore / undo. */
export interface RestoreResult {
	ok: boolean;
	error?: string;
	restored?: CheckpointMeta;
}

const WRITE_DEBOUNCE_MS = 250;
/** Max checkpoints retained per notebook (oldest evicted first). */
const MAX_PER_NOTEBOOK = 25;
/**
 * Total on-disk budget for output sidecars across the whole workspace. Past it the
 * OLDEST sidecars are shed (see NEWEST-WINS above), never the one just written — so
 * a destructive action's own undo is never the thing traded away. Overridable so a
 * test can drive the eviction without writing hundreds of megabytes.
 */
function outputBudgetBytes(): number {
	const raw = Number(process.env.CELLAR_CHECKPOINT_OUTPUT_BUDGET_BYTES);
	return Number.isFinite(raw) && raw > 0 ? raw : 256 * 1024 * 1024;
}
/** A byte count as a person reads it: `256 MB`, `48.8 KB`, `512 B`. Never rounds a nonzero size to 0. */
function sizeText(n: number): string {
	if (n >= 1024 * 1024) return `${+(n / (1024 * 1024)).toFixed(1)} MB`;
	if (n >= 1024) return `${+(n / 1024).toFixed(1)} KB`;
	return `${n} B`;
}
/**
 * Per-snapshot cap on the RECOVERABLE tier's stored outputs, measured on the
 * serialized sidecar bytes. Past it the outputs are dropped and the snapshot keeps
 * its sources + metadata, flagged `outputsTruncated`. It is the companion of the
 * throttle below and belongs to the same one tier for the same one reason — see the
 * tier symmetry in the header. The destructive tier is UNCAPPED.
 */
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
/**
 * Auto-checkpoint throttle: take one automatic snapshot per this many agent
 * actions (plus the very first). The captain may retune this single constant.
 */
const CHECKPOINT_EVERY_N_ACTIONS = 5;
/**
 * Time backstop for the count throttle: if this long has passed since the last
 * auto checkpoint while the agent is still acting, snapshot even when fewer than
 * `CHECKPOINT_EVERY_N_ACTIONS` actions have occurred — so a slow, sparse agent
 * still gets periodic backups. Secondary to the count trigger.
 */
const CHECKPOINT_MAX_GAP_MS = 3 * 60 * 1000;

/** A notebook folder's index file and its sidecar folder, inside `.cellar/checkpoints/<slug>/`. */
const INDEX_FILE = 'index.json';
const OUTPUTS_DIR = 'outputs';
/** The per-notebook index format. An index naming another version is refused, never guessed at. */
const INDEX_VERSION = 1;
/**
 * How many notebook histories stay in memory. A clean one past this is dropped after
 * a flush and read again from disk when next used, so a long session that touches
 * every notebook does not end up holding every history, which is what the single
 * index used to do.
 */
const MAX_LOADED_HISTORIES = 16;
/** How long a split that failed for a reason other than an unreadable file waits before trying again. */
const SPLIT_RETRY_MS = 5 * 60 * 1000;
/** A notebook folder's name: a readable stem plus 16 hex digits of the path's hash. */
const SLUG_PATTERN = /^[^.].*-[0-9a-f]{16}$/;
/** A checkpoint id is a file name here, so the split refuses any other shape. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** One notebook's history, as loaded from its folder. */
interface History {
	/** Workspace-relative notebook path, the key every caller addresses it by. */
	key: string;
	slug: string;
	/** Absolute folder path, fixed at load, so a late debounced write lands where it was read. */
	dir: string;
	list: Checkpoint[];
	dirty: boolean;
}

/** The on-disk shape of one notebook's `index.json`. */
interface IndexFile {
	version: number;
	notebook: string;
	checkpoints: Checkpoint[];
}

/** Loaded histories by notebook key, least recently used first. */
const histories = new Map<string, History>();
/**
 * Notebooks whose index exists but cannot be read. `sig` is the file's identity at
 * that read, so a later call retries only once the file has changed (repaired,
 * replaced or moved aside) instead of re-reading a broken file on every call.
 */
const unreadable = new Map<string, { sig: string; message: string; summary: string }>();
/**
 * Set once this process has seen no single-file index left to split. Until then
 * every checkpoint call first tries the split, because any notebook's history may
 * still be inside that file.
 */
let splitDone = false;
/** Why the split of the single-file index failed, so a call does not re-read a huge file it cannot use. */
let splitFailure: { sig: string; message: string; summary: string; at: number; retryAfterMs: number | null } | null =
	null;
let writeTimer: ReturnType<typeof setTimeout> | null = null;
let exitHookInstalled = false;

/** Per-notebook count of agent actions since the last auto checkpoint (in-memory only). */
const actionsSinceCheckpoint = new Map<string, number>();
/** Per-notebook timestamp of the last auto checkpoint, for the time backstop (in-memory only). */
const lastAutoCheckpointAt = new Map<string, number>();

function cellarDir(): string {
	return join(workspaceRoot(), '.cellar');
}

/** The single-file index an older Cellar wrote for every notebook at once. */
function legacyIndexPath(): string {
	return join(cellarDir(), 'checkpoints.json');
}

/** The folder holding one sub-folder per notebook. An older Cellar kept its sidecars flat in it. */
function historyRoot(): string {
	return join(cellarDir(), 'checkpoints');
}

/**
 * The folder name for a notebook's history: its file name, so a person can find it,
 * plus a hash of the whole key, so two notebooks never share a folder. Never starts
 * with a dot, so it is never mistaken for a temp or staging folder.
 */
function slugFor(key: string): string {
	const stem = (key.split(/[\\/]/).pop() || 'notebook').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\./, '_');
	const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
	return `${stem.slice(0, 64)}-${hash}`;
}

function indexPathOf(h: History): string {
	return join(h.dir, INDEX_FILE);
}

function outputsDirOf(h: History): string {
	return join(h.dir, OUTPUTS_DIR);
}

function outputsPath(h: History, id: string): string {
	return join(outputsDirOf(h), `${id}.json`);
}

/** A path as the user sees it in a message: relative to the workspace. */
function shown(p: string): string {
	const rel = relative(workspaceRoot(), p);
	return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : p;
}

/** The message a failed sidecar write / read reports as `outputsError`. */
function outputsErrorText(e: unknown): string {
	const code = (e as { code?: string } | null)?.code;
	// A raw message can carry an absolute server path; the errno (or the error's
	// name for a RangeError from an over-long JSON string) says enough.
	return code || (e instanceof Error ? e.name : 'unknown error');
}

/**
 * Every outputs sidecar on disk, by `<slug>/<id>`, with its size and age - what the
 * store-wide budget counts. Scanned once per process, then kept up to date by
 * `writeSidecar` and `removeSidecar`. Only the folders of a notebook with a history
 * are counted: one loaded in this process, or one with an `index.json` on disk. A
 * folder whose index was moved aside holds files Cellar may not delete, and counting
 * them would make every other notebook shed its outputs to pay for them. The age is
 * the file's modification time, which is when the checkpoint was taken: a sidecar is
 * written once and never touched again, and the split sets it from the checkpoint's
 * own time.
 */
let sidecarLedger: Map<string, { bytes: number; at: number }> | null = null;

function scanSidecars(): Map<string, { bytes: number; at: number }> {
	const ledger = new Map<string, { bytes: number; at: number }>();
	let slugs: string[];
	try {
		slugs = readdirSync(historyRoot());
	} catch {
		return ledger;
	}
	const loaded = new Set([...histories.values()].map((h) => h.slug));
	for (const slug of slugs) {
		if (!SLUG_PATTERN.test(slug)) continue;
		if (!loaded.has(slug) && !existsSync(join(historyRoot(), slug, INDEX_FILE))) continue;
		let names: string[];
		try {
			names = readdirSync(join(historyRoot(), slug, OUTPUTS_DIR));
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith('.json') || name.startsWith('.')) continue;
			try {
				const st = statSync(join(historyRoot(), slug, OUTPUTS_DIR, name));
				if (st.isFile()) ledger.set(`${slug}/${name.slice(0, -'.json'.length)}`, { bytes: st.size, at: st.mtimeMs });
			} catch {}
		}
	}
	return ledger;
}

/** Write a sidecar and count it. Throws what the write throws. */
function writeSidecar(h: History, id: string, json: string): void {
	mkdirSync(outputsDirOf(h), { recursive: true });
	const p = outputsPath(h, id);
	writeFileSync(p, json);
	if (!sidecarLedger) return;
	// The file's own time, so it orders against scanned sidecars on the same clock.
	let at = Date.now();
	try {
		at = statSync(p).mtimeMs;
	} catch {}
	sidecarLedger.set(`${h.slug}/${id}`, { bytes: Buffer.byteLength(json), at });
}

/** Delete a sidecar and stop counting it. */
function removeSidecar(h: History, id: string): void {
	try {
		rmSync(outputsPath(h, id), { force: true });
	} catch {}
	sidecarLedger?.delete(`${h.slug}/${id}`);
}

const BUDGET_SHED_REASON = 'shed to keep the checkpoint store under its size budget';

/**
 * Drop a checkpoint's outputs: delete its sidecar and record that it no longer
 * holds them. The checkpoint itself survives and still restores its sources — this
 * is the budget's eviction step, not a deletion.
 */
function shedOutputs(h: History, cp: Checkpoint, reason: string): void {
	if (cp.outputsStored) removeSidecar(h, cp.id);
	cp.outputsStored = false;
	delete cp.outputBytes;
	cp.outputsTruncated = true;
	cp.outputsError = reason;
}

/**
 * Keep the sidecar store under `outputBudgetBytes()` by shedding the OLDEST sidecars
 * first, across every notebook. `keepId` — the snapshot just taken — is never shed
 * even when it alone exceeds the budget: it is the one whose outputs a destructive
 * action's undo depends on, and the next checkpoint's own budget pass ages it out
 * once it is no longer the newest.
 *
 * The total comes from the sidecar ledger, not from loaded indexes, because only the
 * notebook in use is loaded. Shedding a sidecar of another notebook loads that
 * notebook's index to flag the entry, and is skipped when that index cannot be read:
 * a sidecar is never deleted behind an index that may still reference it. Such a
 * folder's files stop counting for the rest of the process, so they cannot make
 * every other notebook shed its outputs on their behalf.
 */
function enforceOutputBudget(keepId: string): void {
	const ledger = (sidecarLedger ??= scanSidecars());
	let total = 0;
	for (const e of ledger.values()) total += e.bytes;
	const budget = outputBudgetBytes();
	if (total <= budget) return;
	const oldestFirst = [...ledger.entries()].sort((a, b) => a[1].at - b[1].at);
	for (const [entryKey, entry] of oldestFirst) {
		if (total <= budget) break;
		if (!ledger.has(entryKey)) continue; // swept as an orphan while loading its owner
		const [slug, id] = entryKey.split('/');
		if (id === keepId) continue;
		const owner = historyForSlug(slug);
		if (!owner) {
			for (const k of [...ledger.keys()]) {
				if (!k.startsWith(`${slug}/`)) continue;
				total -= ledger.get(k)!.bytes;
				ledger.delete(k);
			}
			continue;
		}
		if (!ledger.has(entryKey)) {
			total -= entry.bytes; // loading the owner swept it as an orphan
			continue;
		}
		const cp = owner.list.find((c) => c.id === id && c.outputsStored);
		if (!cp) continue;
		total -= entry.bytes;
		shedOutputs(owner, cp, BUDGET_SHED_REASON);
		markDirty(owner);
	}
}

/**
 * Delete sidecars a notebook's index no longer refers to — a partial write this
 * process could not clean up, or a crash mid-write. Runs once per load of that
 * notebook's index, over that notebook's own `outputs/` folder only.
 *
 * It runs ONLY over an index that was really read. A missing index, or one that
 * exists but could not be read, is never swept against: every sidecar would look
 * like an orphan and the whole history would go with one bad read or one move.
 *
 * It deliberately does NOT need to cover "the sidecar landed but the index write was
 * still debounced" ON THE DESTRUCTIVE TIER: `createCheckpoint` flushes the index
 * synchronously there, precisely so this sweep can never erase the undo record for a
 * destruction that is already durable. Every other path keeps the debounced write, so
 * a SIGKILL inside that 250ms window can leave a sidecar this sweep then deletes —
 * which for a recoverable-tier snapshot costs outputs a re-run can produce again, the
 * same degradation of history the budget's own eviction already makes.
 *
 * STATED LIMIT: a SECOND Cellar instance in the same workspace (`cellar --new`,
 * which the per-folder instance lock otherwise prevents) can sweep a sidecar the
 * first has written but not yet flushed into its index. It degrades honestly rather
 * than silently — the later restore finds the file gone, sheds the entry and reports
 * `outputsTruncated` — and it is the same last-writer-wins hazard each index file
 * itself already carries between two instances.
 */
function sweepOrphanOutputs(h: History): void {
	let names: string[];
	try {
		names = readdirSync(outputsDirOf(h));
	} catch {
		return;
	}
	const live = new Set<string>();
	for (const cp of h.list) if (cp.outputsStored) live.add(cp.id);
	for (const name of names) {
		if (!name.endsWith('.json') || name.startsWith('.')) continue;
		const id = name.slice(0, -'.json'.length);
		if (!live.has(id)) removeSidecar(h, id);
	}
}

/** Workspace-relative key for a notebook path (absolute, relative, or nullish → active). */
function keyFor(nb?: string | null): string {
	const abs = resolveNotebookPath(nb); // canonical absolute id
	const rel = relative(workspaceRoot(), abs);
	// A path outside the workspace (shouldn't happen for a notebook) falls back to
	// its absolute form so the key stays stable rather than an unusable `../…`.
	return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : abs;
}

/**
 * Thrown by every checkpoint call for a notebook whose history cannot be read: its
 * own `index.json` exists but is unreadable, or the single-file index an older
 * Cellar wrote is still waiting to be split and cannot be. The files and every
 * sidecar are left as they are; see the header. `summary` is the one-line cause a
 * refusal names.
 */
export class CheckpointIndexUnreadableError extends Error {
	summary: string;
	constructor(message: string, summary: string) {
		super(message);
		this.name = 'CheckpointIndexUnreadableError';
		this.summary = summary;
	}
}

/** Whether this notebook's checkpoint history is known to be unreadable right now. */
export function checkpointIndexUnreadable(nb?: string | null): boolean {
	return splitFailure !== null || unreadable.has(keyFor(nb));
}

/**
 * Where a notebook's history lives: its folder, its `index.json` and its `outputs/`
 * folder. For messages and tests; nothing is created.
 */
export function checkpointHistoryPaths(nb?: string | null): { dir: string; index: string; outputs: string } {
	const dir = join(historyRoot(), slugFor(keyFor(nb)));
	return { dir, index: join(dir, INDEX_FILE), outputs: join(dir, OUTPUTS_DIR) };
}

/** A file's identity, so a changed file is read again. */
function fileSignature(p: string): string {
	try {
		const st = statSync(p);
		return `${st.ino}:${st.size}:${st.mtimeMs}`;
	} catch {
		return 'missing';
	}
}

/** Whether a parsed `index.json` has the per-notebook index shape. */
function isIndexFile(v: unknown): v is IndexFile {
	if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
	const o = v as Partial<IndexFile>;
	return o.version === INDEX_VERSION && typeof o.notebook === 'string' && Array.isArray(o.checkpoints);
}

/** Record that a notebook's index cannot be read, and throw the error every caller sees. */
function refuseUnreadable(key: string, p: string, why: string): never {
	const file = shown(p);
	const folder = shown(join(p, '..'));
	const message =
		`The checkpoint history of ${key} in ${file} could not be read (${why}). ` +
		'Cellar has not changed that file or any stored outputs, and checkpoints are off for this notebook until it can be read. ' +
		'Repair the file, or move it aside to start a new history for this notebook. ' +
		`The stored outputs in ${folder}/${OUTPUTS_DIR} are kept while no history file exists there; ` +
		'the first start that reads a new history file there deletes the ones it does not reference, ' +
		`so move the whole ${folder} folder aside to keep them.`;
	const summary = `the checkpoint index ${file} could not be read (${why}); repair it or move it aside`;
	unreadable.set(key, { sig: fileSignature(p), message, summary });
	throw new CheckpointIndexUnreadableError(message, summary);
}

/**
 * Load one notebook's history. A MISSING `index.json` is an empty history. A file
 * that exists but cannot be read or parsed, is not the index shape, or names another
 * notebook throws `CheckpointIndexUnreadableError`: the history stays unloaded, so
 * nothing can be written over the file, and the orphan sweep does not run. The
 * sweep also skips a missing index: with no index there is nothing to tell an orphan
 * from a sidecar of an index that was moved aside.
 *
 * The single-file index of an older Cellar is split first, since this notebook's
 * history may still be inside it.
 */
function ensureHistory(key: string): History {
	ensureMigrated();
	const hit = histories.get(key);
	if (hit) {
		histories.delete(key); // most recently used goes last
		histories.set(key, hit);
		return hit;
	}
	const slug = slugFor(key);
	const dir = join(historyRoot(), slug);
	const p = join(dir, INDEX_FILE);
	const known = unreadable.get(key);
	if (known && fileSignature(p) === known.sig) throw new CheckpointIndexUnreadableError(known.message, known.summary);
	let text: string | null;
	try {
		text = readFileSync(p, 'utf8');
	} catch (e) {
		if ((e as { code?: string } | null)?.code !== 'ENOENT') refuseUnreadable(key, p, outputsErrorText(e));
		text = null;
	}
	let list: Checkpoint[] = [];
	if (text !== null) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (e) {
			refuseUnreadable(key, p, outputsErrorText(e));
		}
		// Dynamic disk boundary: shape-guard the file, then trust its entries as written.
		if (!isIndexFile(parsed)) refuseUnreadable(key, p, 'unexpected shape');
		if (parsed.notebook !== key) refuseUnreadable(key, p, `it is the history of ${parsed.notebook}`);
		list = parsed.checkpoints;
	}
	unreadable.delete(key);
	const h: History = { key, slug, dir, list, dirty: false };
	histories.set(key, h);
	if (text !== null) sweepOrphanOutputs(h);
	return h;
}

/**
 * The history that owns a notebook folder, loaded if needed - for the budget, which
 * finds a sidecar by folder and must flag the entry that references it. Null when
 * the folder has no readable index of its own, in which case nothing in it may be
 * deleted. Loading runs that notebook's orphan sweep, exactly as `ensureHistory` does.
 */
function historyForSlug(slug: string): History | null {
	for (const h of histories.values()) if (h.slug === slug) return h;
	const dir = join(historyRoot(), slug);
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(dir, INDEX_FILE), 'utf8'));
	} catch {
		return null;
	}
	if (!isIndexFile(parsed) || slugFor(parsed.notebook) !== slug) return null;
	const h: History = { key: parsed.notebook, slug, dir, list: parsed.checkpoints, dirty: false };
	unreadable.delete(h.key);
	histories.set(h.key, h);
	sweepOrphanOutputs(h);
	return h;
}

/** The serialized index of one notebook: compact, since nobody reads it by eye and size is the cost. */
function serializeIndex(key: string, list: Checkpoint[]): string {
	const file: IndexFile = { version: INDEX_VERSION, notebook: key, checkpoints: list };
	return JSON.stringify(file) + '\n';
}

/**
 * Split the single-file index an older Cellar wrote into one folder per notebook,
 * once. It holds every notebook's history, often with outputs stored inline, and
 * every write re-serialized all of it; see the header.
 *
 * THE OLD FILE IS THE TRUTH UNTIL THE NEW ONES ARE VERIFIED. The split builds the
 * whole new layout in a hidden staging folder beside the per-notebook folders:
 * inline outputs are written out as sidecars, the old flat sidecars are hard-linked
 * (copied where links are not supported, never moved) and each notebook's index is
 * written. Every staged index is then read back and checked: it parses, names its
 * notebook, holds every checkpoint id, and every sidecar it claims exists at the
 * expected size. Only then is the staging moved into place and the old file renamed
 * to `checkpoints.json.backup`, which is kept for the user to delete. The old flat
 * sidecars are removed last, since each now lives in its notebook's folder.
 *
 * The moved outputs count against `outputBudgetBytes()` like any sidecar, so the
 * split applies the budget itself: the newest that fit are moved, every older one is
 * left out and its entry flagged as shed, and the log line says how many. Inline
 * outputs left out are still in the backup; old flat sidecars left out are not. Any
 * failure before the rename deletes the staging folder and leaves the old file and
 * every old sidecar exactly as they were, and the store refuses with the reason.
 *
 * A notebook that already has a folder (a split that stopped after moving its
 * staging into place, or history made by an older Cellar after a split) is merged:
 * entries already in its index are kept as they are and only new ids are added, so
 * running the split twice changes nothing.
 *
 * STATED LIMIT: a kill between the rename and the removal of the old flat sidecars
 * leaves those files in `.cellar/checkpoints/` for the user to delete. They are
 * hard links to the moved sidecars, or copies where links are not supported.
 */
function ensureMigrated(): void {
	if (splitDone) return;
	const p = legacyIndexPath();
	if (splitFailure) {
		const changed = fileSignature(p) !== splitFailure.sig;
		const due = splitFailure.retryAfterMs !== null && Date.now() - splitFailure.at >= splitFailure.retryAfterMs;
		if (!changed && !due) throw new CheckpointIndexUnreadableError(splitFailure.message, splitFailure.summary);
	}
	const sig = fileSignature(p);
	let text: string | null;
	try {
		text = readFileSync(p, 'utf8');
	} catch (e) {
		if ((e as { code?: string } | null)?.code !== 'ENOENT') failUnreadableLegacy(sig, outputsErrorText(e));
		text = null;
	}
	if (text === null) {
		splitDone = true;
		splitFailure = null;
		return;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (e) {
		failUnreadableLegacy(sig, outputsErrorText(e));
	}
	text = null; // the parsed store is all the split needs; let the string go
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.values(parsed).every(Array.isArray)) {
		failUnreadableLegacy(sig, 'unexpected shape');
	}
	const store = parsed as Record<string, unknown[]>;
	for (const list of Object.values(store)) {
		for (const cp of list) {
			const c = cp as Partial<Checkpoint> | null;
			if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !ID_PATTERN.test(c.id) || !Array.isArray(c.cells)) {
				failUnreadableLegacy(sig, 'unexpected shape');
			}
		}
	}
	const staging = join(historyRoot(), `.split-${process.pid}-${Date.now()}`);
	let installed: SplitResult;
	try {
		installed = splitLegacyStore(store as Record<string, Checkpoint[]>, staging);
	} catch (e) {
		try {
			rmSync(staging, { recursive: true, force: true });
		} catch {}
		failSplit(sig, e instanceof SplitRefusal ? e.message : outputsErrorText(e));
	}
	const backup = existsSync(`${p}.backup`) ? `${p}.backup-${Date.now()}` : `${p}.backup`;
	try {
		renameSync(p, backup);
	} catch (e) {
		failSplit(sig, outputsErrorText(e));
	}
	for (const flat of installed.flatSidecars) {
		try {
			rmSync(flat, { force: true });
		} catch {}
	}
	splitDone = true;
	splitFailure = null;
	sidecarLedger = null; // the split added sidecars; count them afresh on the next budget pass
	const budget = sizeText(outputBudgetBytes());
	const { notebooks, droppedInline: inline, droppedFlat: flat } = installed;
	logInfo(
		'checkpoints',
		`Moved the checkpoint history of ${notebooks} ${notebooks === 1 ? 'notebook' : 'notebooks'} from .cellar/checkpoints.json into one folder per notebook in .cellar/checkpoints/. ` +
			(inline
				? `To stay within the ${budget} checkpoint output budget, ${inline} old checkpoint ${inline === 1 ? 'output was' : 'outputs were'} dropped; ${shown(backup)} still holds ${inline === 1 ? 'it' : 'them'}. `
				: '') +
			(flat
				? `To stay within the ${budget} checkpoint output budget, ${flat} old checkpoint output ${flat === 1 ? 'file was' : 'files were'} dropped; ${flat === 1 ? 'it was a separate file' : 'they were separate files'} that ${shown(backup)} does not hold. `
				: '') +
			`The old file is kept as ${shown(backup)}; delete it once you no longer need it.`
	);
}

/** What a finished split did, for the cleanup that follows its commit. */
interface SplitResult {
	notebooks: number;
	/** Inline outputs left out to stay within the budget; the backup still holds them. */
	droppedInline: number;
	/** Old flat sidecars left out to stay within the budget; the backup does not hold them. */
	droppedFlat: number;
	/** Old flat sidecars that now live in a notebook folder, to remove once the old index is renamed. */
	flatSidecars: string[];
}

/** One notebook's part of a split: where it is staged, where it goes, and what to verify. */
interface SplitPlan {
	key: string;
	staged: string;
	target: string;
	/** The target folder already exists, so its files are moved in one by one. */
	merge: boolean;
	/** Every checkpoint id the staged index must hold, in order. */
	ids: string[];
	/** Each sidecar staged for this notebook, with its expected size. */
	sidecars: Map<string, number>;
}

/** A split stopped by something other than a failed system call, with the reason to show. */
class SplitRefusal extends Error {}

/**
 * Stage, verify and install the per-notebook layout for every notebook in `store`.
 * Throws on any failure before the install, leaving the old file and old sidecars
 * untouched; the caller removes the staging folder. See `ensureMigrated`.
 */
function splitLegacyStore(store: Record<string, Checkpoint[]>, staging: string): SplitResult {
	const root = historyRoot();
	// A staging folder left by a split that was killed holds only links and copies.
	try {
		for (const name of readdirSync(root)) {
			if (name.startsWith('.split-')) rmSync(join(root, name), { recursive: true, force: true });
		}
	} catch {}
	const plans: SplitPlan[] = [];
	const flatSidecars: string[] = [];
	const existingByKey = new Map<string, Checkpoint[] | null>();
	const candidates: { id: string; at: number; flatBytes: number | null; old: Checkpoint; stagedOutputs: string }[] = [];
	for (const key of Object.keys(store)) {
		const list = store[key];
		if (!list.length) continue;
		const existing = readTargetIndex(join(root, slugFor(key)), key);
		existingByKey.set(key, existing);
		const stagedOutputs = join(staging, slugFor(key), OUTPUTS_DIR);
		mkdirSync(stagedOutputs, { recursive: true });
		const kept = new Set(existing?.map((c) => c.id));
		for (const old of list) {
			if (kept.has(old.id)) continue;
			const id = `${key}\0${old.id}`;
			const at = Number.isFinite(old.at) ? old.at : 0;
			if (old.outputsStored) {
				const flat = join(root, `${old.id}.json`);
				if (existsSync(flat)) candidates.push({ id, at, flatBytes: statSync(flat).size, old, stagedOutputs });
			} else if (old.cells.some((c) => c?.outputs?.length)) {
				candidates.push({ id, at, flatBytes: null, old, stagedOutputs });
			}
		}
	}
	// The budget, applied as `enforceOutputBudget` would: the newest outputs are kept
	// while they fit beside the sidecars already in notebook folders, and every older
	// one is left out unwritten, so none of them is staged only to be shed by the next
	// checkpoint. Inline outputs are serialized once, newest first, in the positional
	// sidecar shape `snapshotCells` reads, and written only when they fit. A plain write,
	// like every sidecar: syncing each one to disk cost about 4 ms a file, seconds for a
	// large history, and the backup keeps the original bytes.
	let room = outputBudgetBytes();
	for (const e of scanSidecars().values()) room -= e.bytes;
	const dropped = new Set<string>();
	const inlineBytes = new Map<string, number>();
	for (const c of candidates.sort((x, y) => y.at - x.at)) {
		if (dropped.size) {
			dropped.add(c.id);
			continue;
		}
		if (c.flatBytes !== null) {
			if (c.flatBytes <= room) room -= c.flatBytes;
			else dropped.add(c.id);
			continue;
		}
		const json = JSON.stringify(c.old.cells.map((cell) => cell?.outputs ?? []));
		const bytes = Buffer.byteLength(json);
		if (bytes > room) {
			dropped.add(c.id);
			continue;
		}
		writeFileSync(join(c.stagedOutputs, `${c.old.id}.json`), json);
		inlineBytes.set(c.id, bytes);
		room -= bytes;
	}
	candidates.length = 0;
	let droppedInline = 0;
	let droppedFlat = 0;
	for (const [key, existing] of existingByKey) {
		const list = store[key];
		const slug = slugFor(key);
		const target = join(root, slug);
		const staged = join(staging, slug);
		const kept = new Set(existing?.map((c) => c.id));
		const added: Checkpoint[] = [];
		const sidecars = new Map<string, number>();
		for (const old of list) {
			if (kept.has(old.id)) {
				// Already split. Its old flat sidecar, if one is still there, is redundant.
				const flat = join(root, `${old.id}.json`);
				const moved = join(target, OUTPUTS_DIR, `${old.id}.json`);
				if (old.outputsStored && existsSync(flat) && existsSync(moved)) flatSidecars.push(flat);
				continue;
			}
			const cp: Checkpoint = { ...old, cells: old.cells.map((c) => ({ ...c, outputs: [] })) };
			const dest = join(staged, OUTPUTS_DIR, `${old.id}.json`);
			if (dropped.has(`${key}\0${old.id}`)) {
				if (old.outputsStored) {
					droppedFlat++;
					flatSidecars.push(join(root, `${old.id}.json`));
				} else {
					droppedInline++;
				}
				cp.outputsStored = false;
				delete cp.outputBytes;
				cp.outputsTruncated = true;
				cp.outputsError = BUDGET_SHED_REASON;
			} else if (old.outputsStored) {
				const flat = join(root, `${old.id}.json`);
				if (existsSync(flat)) {
					linkOrCopy(flat, dest);
					flatSidecars.push(flat);
					sidecars.set(old.id, statSync(flat).size);
				} else {
					// The index claimed outputs whose file is gone: say so now rather than at restore.
					cp.outputsStored = false;
					delete cp.outputBytes;
					cp.outputsTruncated = true;
					cp.outputsError = 'the stored outputs could not be read (ENOENT)';
				}
			} else if (inlineBytes.has(`${key}\0${old.id}`)) {
				cp.outputsStored = true;
				cp.outputBytes = inlineBytes.get(`${key}\0${old.id}`)!;
				sidecars.set(old.id, cp.outputBytes);
			}
			if (cp.outputsStored && Number.isFinite(cp.at)) {
				// The budget orders sidecars by file time; this keeps a split one at its checkpoint's age.
				utimesSync(dest, cp.at / 1000, cp.at / 1000);
			}
			added.push(cp);
		}
		const merged = existing ? [...existing, ...added].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)) : added;
		atomicWriteFileSync(join(staged, INDEX_FILE), serializeIndex(key, merged));
		plans.push({ key, staged, target, merge: existsSync(target), ids: merged.map((c) => c.id), sidecars });
		delete store[key]; // let the old entries go as soon as they are staged
	}
	// Verify every staged notebook before anything is moved into place.
	for (const plan of plans) {
		let back: unknown;
		try {
			back = JSON.parse(readFileSync(join(plan.staged, INDEX_FILE), 'utf8'));
		} catch (e) {
			throw new SplitRefusal(`the new history of ${plan.key} did not read back (${outputsErrorText(e)})`);
		}
		const ids = isIndexFile(back) && back.notebook === plan.key ? back.checkpoints.map((c) => c.id) : null;
		if (!ids || ids.length !== plan.ids.length || ids.some((id, i) => id !== plan.ids[i])) {
			throw new SplitRefusal(`the new history of ${plan.key} did not read back as written`);
		}
		for (const [id, bytes] of plan.sidecars) {
			let size: number;
			try {
				size = statSync(join(plan.staged, OUTPUTS_DIR, `${id}.json`)).size;
			} catch (e) {
				throw new SplitRefusal(`a stored output of ${plan.key} was not staged (${outputsErrorText(e)})`);
			}
			if (size !== bytes) throw new SplitRefusal(`a stored output of ${plan.key} was staged at the wrong size`);
		}
	}
	// Install. A new notebook folder is one rename; an existing one takes each new
	// sidecar and then its index, so the index never names a file that is not there.
	for (const plan of plans) {
		if (!plan.merge) {
			renameSync(plan.staged, plan.target);
			continue;
		}
		mkdirSync(join(plan.target, OUTPUTS_DIR), { recursive: true });
		for (const id of plan.sidecars.keys()) {
			renameSync(join(plan.staged, OUTPUTS_DIR, `${id}.json`), join(plan.target, OUTPUTS_DIR, `${id}.json`));
		}
		renameSync(join(plan.staged, INDEX_FILE), join(plan.target, INDEX_FILE));
	}
	rmSync(staging, { recursive: true, force: true });
	return { notebooks: plans.length, droppedInline, droppedFlat, flatSidecars };
}

/**
 * The checkpoints already in a notebook folder the split is about to write into, or
 * null when it has no index. An index there that cannot be read stops the split:
 * merging into it would mean writing over a file nobody could check.
 */
function readTargetIndex(target: string, key: string): Checkpoint[] | null {
	const p = join(target, INDEX_FILE);
	let text: string;
	try {
		text = readFileSync(p, 'utf8');
	} catch (e) {
		if ((e as { code?: string } | null)?.code === 'ENOENT') return null;
		throw new SplitRefusal(`${shown(p)} could not be read (${outputsErrorText(e)})`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (e) {
		throw new SplitRefusal(`${shown(p)} could not be read (${outputsErrorText(e)})`);
	}
	if (!isIndexFile(parsed) || parsed.notebook !== key) throw new SplitRefusal(`${shown(p)} could not be read (unexpected shape)`);
	return parsed.checkpoints;
}

/** Give `dest` the bytes of `src` without moving `src`: a hard link, or a copy where links are not supported. */
function linkOrCopy(src: string, dest: string): void {
	try {
		linkSync(src, dest);
	} catch {
		copyFileSync(src, dest, fsConstants.COPYFILE_FICLONE);
	}
}

/** The single-file index cannot be read: refuse every call until it changes. */
function failUnreadableLegacy(sig: string, why: string): never {
	const message =
		`The checkpoint history in .cellar/checkpoints.json could not be read (${why}). ` +
		'Cellar has not changed that file or any stored outputs, and checkpoints are off for this workspace until it can be read. ' +
		'Cellar moves this file into one history folder per notebook the first time it can read it. ' +
		'Repair the file, or move it aside to start a new history. The stored outputs in .cellar/checkpoints/ are kept.';
	const summary = `the checkpoint index .cellar/checkpoints.json could not be read (${why}); repair it or move it aside`;
	splitFailure = { sig, message, summary, at: Date.now(), retryAfterMs: null };
	throw new CheckpointIndexUnreadableError(message, summary);
}

/** The split itself failed: refuse every call, and try again later or once the file changes. */
function failSplit(sig: string, why: string): never {
	const message =
		`The checkpoint history in .cellar/checkpoints.json could not be moved into one history folder per notebook (${why}). ` +
		'Cellar has not changed that file or any stored outputs, and checkpoints are off for this workspace until the move succeeds. ' +
		`Fix the cause, such as a full disk or the permissions on .cellar; Cellar tries again ${SPLIT_RETRY_MS / 60000} minutes after this failure, or as soon as the file changes.`;
	const summary = `the checkpoint index .cellar/checkpoints.json could not be moved into one folder per notebook (${why})`;
	splitFailure = { sig, message, summary, at: Date.now(), retryAfterMs: SPLIT_RETRY_MS };
	throw new CheckpointIndexUnreadableError(message, summary);
}

/** Metadata view of a checkpoint (everything but the heavy `cells` payload). */
function metaOf(cp: Checkpoint): CheckpointMeta {
	return {
		id: cp.id,
		at: cp.at,
		trigger: cp.trigger,
		label: cp.label,
		cellCount: cp.cellCount,
		outputsTruncated: !!cp.outputsTruncated,
		...(cp.outputsTruncated && cp.outputsError ? { outputsError: cp.outputsError } : {})
	};
}

/** Checkpoints for a notebook, newest first, metadata only. */
export function listCheckpoints(nb?: string | null): CheckpointMeta[] {
	return ensureHistory(keyFor(nb)).list.map(metaOf).reverse();
}

/**
 * Snapshot the notebook's current cells into a new checkpoint and return its
 * metadata. `trigger` labels why it was taken (`manual` / `agent` / `restore`).
 *
 * `abandonIfOutputsLost` is for a caller that will REFUSE its action when the
 * outputs could not be stored (the destructive tier). It decides that BEFORE the
 * entry is committed, and that ordering is the whole point: committing the entry
 * and then removing it cannot be a no-op, because `list.push` is what triggers
 * FIFO eviction, so at `MAX_PER_NOTEBOOK` a call that is about to refuse had
 * already destroyed the oldest snapshot and `rmSync`'d its sidecar - possibly a
 * human `manual` one - while its own refusal said "nothing was changed". Abandoned,
 * nothing is pushed, nothing is evicted and no `checkpoints:changed` is published, so
 * a refused call really does leave the store where it found it. The metadata is still
 * RETURNED, so the caller can name the cause in its refusal. A `guaranteed` snapshot
 * whose INDEX write fails is abandoned the same way, one step later - see the flush
 * below, which is deliberately settled while the push is the only change made.
 *
 * `retention` decides how hard this snapshot works to keep its outputs - the
 * per-snapshot cap, and whether the index write is synchronous. It is a question
 * apart from whether the snapshot may be throttled away; see `OutputRetention` and
 * the tier symmetry in the header.
 */
export function createCheckpoint(
	nb?: string | null,
	{
		trigger = 'manual',
		label,
		abandonIfOutputsLost = false,
		retention = 'full'
	}: {
		trigger?: CheckpointTrigger;
		label?: string;
		abandonIfOutputsLost?: boolean;
		retention?: OutputRetention;
	} = {}
): CheckpointMeta {
	const h = ensureHistory(keyFor(nb));
	const live = listCells(nb);
	// The two halves are cloned SEPARATELY and never held at once: sources + metadata
	// are cloned into the index entry (metadata is the only mutable part - id,
	// cell_type and source are strings), while the outputs stay ALIASED to the live
	// doc just long enough to be serialized straight into the sidecar. Cloning the
	// whole cell first and then serializing it, as this used to, held two full copies
	// of a multi-megabyte output set in memory to write one.
	//
	// Runtime metadata (lastRun/editedAt/importBindings) rides along - it lives only in
	// the ephemeral `.cellar` history, never the `.ipynb`, and restoring it keeps
	// run-status AND staleness honest (the kernel-session epoch check still gates
	// ran_this_session; the import-change stamps still scope an imports-cell edit).
	const cells: CellView[] = live.map((c) => ({
		id: c.id,
		cell_type: c.cell_type,
		source: c.source,
		outputs: [],
		metadata: structuredClone(c.metadata ?? {})
	}));
	const cp: Checkpoint = {
		id: randomUUID(),
		at: Date.now(),
		trigger,
		label: label || defaultLabel(trigger),
		cellCount: cells.length,
		cells
	};
	storeOutputs(h, cp, live, retention === 'capped' ? MAX_SNAPSHOT_BYTES : Infinity);
	// Decided BEFORE anything is committed - see `abandonIfOutputsLost` above.
	if (abandonIfOutputsLost && cp.outputsTruncated) return metaOf(cp);
	const list = h.list;
	list.push(cp);
	// A sidecar on disk that the index does not yet REFERENCE is a file
	// `sweepOrphanOutputs` deletes on the next start - so between the synchronous
	// sidecar write and the 250ms debounced index write there is a window in which a
	// SIGKILL makes a destruction durable and its undo record not merely lost but
	// actively erased. Flushing the index synchronously closes it, and only a
	// `guaranteed` snapshot has such a window: nothing else is racing a destruction it
	// is the undo record for, so nothing else pays a synchronous index write on the
	// highest-frequency action there is. Where it does run it is proportionate - it
	// writes this one notebook's index, and this path has just done a synchronous
	// whole-file write of the outputs themselves - and a checkpoint that stored NO
	// sidecar has nothing a sweep could delete.
	//
	// The flush sits BEFORE eviction on purpose. Its failure is a reason to ABANDON
	// (an entry that never reaches disk is an undo record the next start's sweep
	// deletes, which is the sidecar-unwritable case with the same user-visible
	// consequence), and abandoning may only ever un-do things this call did: eviction
	// `rmSync`s an older snapshot's sidecar, which no rollback can put back. So the
	// durable-reference question is settled while the push is still the only change
	// made.
	markDirty(h);
	if (retention === 'guaranteed' && cp.outputsStored && !writeHistory(h)) {
		if (abandonIfOutputsLost) {
			list.pop();
			// Nothing references this sidecar now, so remove it rather than leave the
			// sweep to find it - the same cleanup a failed sidecar write does for its own
			// partial file.
			removeSidecar(h, cp.id);
			cp.outputsStored = false;
			cp.outputsTruncated = true;
			cp.outputsError = 'the checkpoint index could not be written, so nothing would reference the stored outputs';
			return metaOf(cp);
		}
		// The caller WAIVED the guarantee, so the entry stays: the sidecar is on disk
		// and the in-memory index references it, so undo works in this process, and
		// `dirty` is still set so the exit hook and the next scheduled write retry.
		// Only a crash before one of those lands loses the reference - which is
		// precisely what was waived.
	}
	// FIFO eviction takes the evicted snapshot's sidecar with it, or `.cellar/` would
	// accumulate a file per checkpoint the index no longer knows about.
	while (list.length > MAX_PER_NOTEBOOK) {
		const gone = list.shift();
		if (gone?.outputsStored) removeSidecar(h, gone.id);
	}
	enforceOutputBudget(cp.id);
	markDirty(h);
	publishGlobal({ type: 'checkpoints:changed', nb: resolveNotebookPath(nb) });
	return metaOf(cp);
}

/**
 * Write this snapshot's outputs to its sidecar, or record why it could not be done.
 * A notebook with no outputs at all writes nothing and is NOT flagged truncated -
 * there is nothing missing, so a destructive action on it has nothing to warn about.
 *
 * `maxBytes` is the caller's tier cap (`Infinity` for an uncapped one). Past it the
 * outputs are DROPPED: no sidecar is written, the entry keeps its sources + metadata
 * and is flagged `outputsTruncated`. Measured on the serialized bytes, the same unit
 * the store-wide budget counts in, so the two bounds speak one language.
 *
 * `live` is the live document's cell views, so the outputs are serialized without a
 * second copy; the resulting string is the sidecar's exact bytes.
 */
function storeOutputs(h: History, cp: Checkpoint, live: CellView[], maxBytes: number): void {
	if (!live.some((c) => c.outputs?.length)) return;
	try {
		const json = JSON.stringify(live.map((c) => c.outputs ?? []));
		if (Buffer.byteLength(json) > maxBytes) {
			cp.outputsStored = false;
			cp.outputsTruncated = true;
			cp.outputsError = `the outputs are larger than this checkpoint tier's ${maxBytes}-byte per-snapshot cap`;
			return;
		}
		writeSidecar(h, cp.id, json);
		cp.outputsStored = true;
		cp.outputBytes = Buffer.byteLength(json);
	} catch (e) {
		// A full disk, an unwritable `.cellar/`, or a payload past the JS string limit.
		// Flagged rather than thrown: a source-only checkpoint is still worth keeping,
		// and the destructive tools read this flag to refuse BEFORE destroying anything.
		//
		// A failed `writeFileSync` can leave a PARTIAL file behind (ENOSPC truncates
		// mid-write), and this entry will never claim to own it, so nothing but the
		// orphan sweep on the next load would ever remove it. Delete it here instead:
		// the entry may also be ABANDONED outright above, in which case there is no
		// entry left to attribute the file to at all.
		removeSidecar(h, cp.id);
		cp.outputsStored = false;
		cp.outputsTruncated = true;
		cp.outputsError = outputsErrorText(e);
	}
}

/**
 * A checkpoint's cells with their outputs re-attached from the sidecar. A snapshot
 * written by an older Cellar carries them inline and is returned as-is.
 *
 * A sidecar that cannot be read is recorded on the stored entry (so the History
 * panel and every later read stop claiming outputs that are gone) and the sources
 * are still returned - restoring them beats refusing the restore outright.
 */
function snapshotCells(h: History, cp: Checkpoint): CellView[] {
	if (!cp.outputsStored) return cp.cells;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(outputsPath(h, cp.id), 'utf8'));
	} catch (e) {
		return withoutOutputs(h, cp, outputsErrorText(e));
	}
	// The payload is POSITIONAL - one outputs array per cell, in the snapshot's own
	// order - so a length mismatch means it does not belong to these cells and must
	// not be zipped onto them.
	if (!Array.isArray(parsed) || parsed.length !== cp.cells.length) return withoutOutputs(h, cp, 'unexpected shape');
	return cp.cells.map((c, i) => ({ ...c, outputs: (parsed[i] ?? []) as CellView['outputs'] }));
}

/** Record that a sidecar is unusable and fall back to the snapshot's sources. */
function withoutOutputs(h: History, cp: Checkpoint, why: string): CellView[] {
	shedOutputs(h, cp, `the stored outputs could not be read (${why})`);
	markDirty(h);
	return cp.cells;
}

function defaultLabel(trigger: string): string {
	if (trigger === 'agent') return 'Before agent action';
	if (trigger === 'restore') return 'Before restore';
	return 'Manual checkpoint';
}

/**
 * Take an automatic pre-action checkpoint before an AGENT mutation/run, throttled
 * to one snapshot per `CHECKPOINT_EVERY_N_ACTIONS` agent actions (plus the first
 * action for a notebook, and a `CHECKPOINT_MAX_GAP_MS` time backstop). Returns the
 * checkpoint metadata when one was taken, else null (this action was skipped and
 * folded into the batch protected by the previous checkpoint). Because the snapshot
 * is taken BEFORE the action, restoring it walks the notebook back to before the
 * current batch of up to N actions. Called from the MCP service layer.
 *
 * Its snapshots are also CAPPED at `MAX_SNAPSHOT_BYTES` of outputs, by the very
 * argument that licenses the throttle: what these actions overwrite can be produced
 * again. Cap and throttle are one decision on one tier - see the header.
 */
export function autoCheckpointBeforeAgentAction(nb?: string | null): CheckpointMeta | null {
	const key = keyFor(nb);
	const now = Date.now();
	// `undefined` = never acted on this notebook → always snapshot the first action.
	const firstAction = !actionsSinceCheckpoint.has(key);
	const count = (actionsSinceCheckpoint.get(key) ?? 0) + 1;
	const lastAt = lastAutoCheckpointAt.get(key) ?? 0;

	const dueByCount = firstAction || count >= CHECKPOINT_EVERY_N_ACTIONS;
	// Backstop only after a prior checkpoint exists; the first action already covers t=0.
	const dueByTime = lastAt !== 0 && now - lastAt >= CHECKPOINT_MAX_GAP_MS;

	if (dueByCount || dueByTime) {
		actionsSinceCheckpoint.set(key, 0); // reset → exactly one checkpoint per N actions
		lastAutoCheckpointAt.set(key, now);
		try {
			return createCheckpoint(nb, { trigger: 'agent', retention: 'capped' });
		} catch (e) {
			// An unreadable index takes no snapshot, like any action the throttle skips;
			// the History panel shows why. The recoverable tier may go on without one.
			if (e instanceof CheckpointIndexUnreadableError) return null;
			throw e;
		}
	}
	actionsSinceCheckpoint.set(key, count);
	return null;
}

/**
 * Snapshot before a DESTRUCTIVE agent action and NEVER throttle it. That much is
 * unconditional: what such an action overwrites cannot be produced again, so the
 * position of the call in the agent's action sequence may not decide whether it is
 * recoverable. Returns the checkpoint's metadata; the caller reads
 * `outputsTruncated` to decide whether the action it is about to take is
 * recoverable (see the tiers in the header).
 *
 * `retention` is the SECOND, independent question - how hard this snapshot works to
 * keep its outputs - and it is REQUIRED so that every caller states its answer
 * rather than inheriting one by omission. `guaranteed` for an action that deletes
 * saved outputs; `capped` for one that destroys only sources or structure, which
 * still may not be throttled but has no outputs of its own to preserve. See
 * `OutputRetention` for why the two questions cannot be collapsed.
 *
 * Deliberately does NOT touch the throttle counters, in either direction. Reading
 * them would make a destructive action's snapshot depend on how many runs preceded
 * it, which is the bug; writing them would let a destructive action grant or spend
 * credit the recoverable tier is owed, so an ABANDONED call would leave the counters
 * describing a snapshot that was never entered. The two tiers are independent
 * mechanisms over one store.
 *
 * `abandonIfOutputsLost` is passed straight through: a caller that will refuse when
 * the outputs could not be stored must ALSO not commit the entry, or the commit's
 * own FIFO eviction destroys an older snapshot on the way to a refusal claiming
 * nothing was changed. See `createCheckpoint`.
 */
export function checkpointBeforeDestructiveAgentAction(
	nb: string | null | undefined,
	{ retention, abandonIfOutputsLost = false }: { retention: OutputRetention; abandonIfOutputsLost?: boolean }
): CheckpointMeta {
	try {
		return createCheckpoint(nb, { trigger: 'agent', abandonIfOutputsLost, retention });
	} catch (e) {
		if (!(e instanceof CheckpointIndexUnreadableError)) throw e;
		// No snapshot could be entered: flagged `notTaken` so the destructive tools
		// refuse before destroying anything, and say undo restores nothing of the call.
		return {
			id: randomUUID(),
			at: Date.now(),
			trigger: 'agent',
			label: defaultLabel('agent'),
			cellCount: listCells(nb).length,
			outputsTruncated: true,
			outputsError: e.summary,
			notTaken: true
		};
	}
}

/** Find a stored checkpoint (with its cells) by id, with the history that holds it, or null. */
function findCheckpoint(key: string, id: string): { h: History; cp: Checkpoint } | null {
	const h = ensureHistory(key);
	const cp = h.list.find((c) => c.id === id);
	return cp ? { h, cp } : null;
}

/**
 * Restore a notebook to a checkpoint: replace the live document's cells with the
 * snapshot, persist (clean-on-save keeps the `.ipynb` git-clean), and broadcast
 * `notebook:restored` so every open tab refetches. The pre-restore state is
 * snapshotted first (trigger `restore`), so a restore is itself undoable.
 */
export function restoreCheckpoint(nb: string | null | undefined, id: string, originId?: string | null): RestoreResult {
	const found = findCheckpoint(keyFor(nb), id);
	if (!found) return { ok: false, error: 'not_found' };
	const { h, cp } = found;
	// Read the sidecar FIRST. The pre-restore snapshot below runs the store-wide
	// budget pass, which sheds the OLDEST sidecars and spares only the snapshot it
	// just took - so `cp`, being older, is exactly what a tight budget would shed out
	// from under this restore.
	const cells = snapshotCells(h, cp);
	// Read the meta HERE - after `snapshotCells`, which flags the entry when the
	// sidecar could not be read, and BEFORE the pre-restore snapshot below, whose
	// budget pass may shed this checkpoint's (already-read) sidecar. Either side of
	// that window the result would describe something other than what this restore
	// actually did: too optimistic before, too pessimistic after.
	const restored = metaOf(cp);
	// Capture the current (about-to-be-replaced) state so the user can walk it back.
	createCheckpoint(nb, { trigger: 'restore' });
	replaceCells(nb, cells, originId);
	return { ok: true, restored };
}

/**
 * Restore the newest AGENT-triggered checkpoint — the "undo last agent action"
 * headline flow. Returns `{ok:false, error:'no_agent_checkpoint'}` when the agent
 * has not acted (so there is nothing to undo).
 */
export function undoLastAgentAction(nb: string | null | undefined, originId?: string | null): RestoreResult {
	const list = ensureHistory(keyFor(nb)).list;
	for (let i = list.length - 1; i >= 0; i--) {
		if (list[i].trigger === 'agent') return restoreCheckpoint(nb, list[i].id, originId);
	}
	return { ok: false, error: 'no_agent_checkpoint' };
}

/** Mark a notebook's index as needing a write, and arm the debounced write. */
function markDirty(h: History): void {
	h.dirty = true;
	scheduleWrite();
}

function scheduleWrite(): void {
	installExitHook();
	if (writeTimer) return;
	writeTimer = setTimeout(flush, WRITE_DEBOUNCE_MS);
	if (typeof writeTimer.unref === 'function') writeTimer.unref();
}

/**
 * Write one notebook's index now. Returns whether it is on disk - true when the
 * write succeeded, and true when there was nothing pending.
 *
 * `dirty` is cleared only AFTER a successful write. Cleared before it, as this used
 * to, a FAILED write was indistinguishable from a successful one: the exit hook's own
 * `flush` then returned early and the entry never reached disk by any route. The
 * verdict is returned because the `guaranteed` path acts on it - there an index entry
 * that never lands is an undo record the next load's orphan sweep deletes - while
 * the ordinary debounced path still swallows the failure, as it always has, because
 * that path destroys nothing.
 */
function writeHistory(h: History): boolean {
	if (!h.dirty) return true;
	try {
		const p = indexPathOf(h);
		// A history that never held an entry (its only one was abandoned) has nothing to record.
		if (h.list.length === 0 && !existsSync(p)) {
			h.dirty = false;
			return true;
		}
		mkdirSync(h.dir, { recursive: true });
		// Atomic: a kill mid-write leaves the previous index whole, never a truncated
		// file the next load cannot read.
		atomicWriteFileSync(p, serializeIndex(h.key, h.list));
	} catch {
		return false;
	}
	h.dirty = false;
	return true;
}

/**
 * Write every notebook index that has changed, then let go of clean histories past
 * `MAX_LOADED_HISTORIES`, least recently used first. A history with a pending or
 * failed write is never dropped. Returns whether every write succeeded.
 */
function flush(): boolean {
	if (writeTimer) {
		clearTimeout(writeTimer);
		writeTimer = null;
	}
	let ok = true;
	for (const h of histories.values()) if (!writeHistory(h)) ok = false;
	for (const [key, h] of histories) {
		if (histories.size <= MAX_LOADED_HISTORIES) break;
		if (!h.dirty) histories.delete(key);
	}
	return ok;
}

function installExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.once('exit', flush);
}
