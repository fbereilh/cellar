/**
 * Cellar — the one cell-execution core.
 *
 * Three callers need to run a cell against a notebook's kernel: the UI's `/run`
 * route, the MCP `run_cell` tool, and the imports cell (`imports-cell.js`). They
 * differ only in how they answer their caller — an NDJSON stream, a JSON tool
 * result, nothing — never in what executing a cell MEANS. That shared meaning
 * lives here, so a third run path cannot quietly drift from the run_status
 * doctrine the other two implement.
 *
 * What it is NOT: the queue. Claiming the kernel stays with each caller, because
 * each answers a refused (`duplicate`) or dropped (`cancelled`) ticket in its own
 * shape. Take the ticket, await it, then call this; release in a `finally`.
 *
 *   const ticket = enqueueRun({ nb, cellId, actor, source });
 *   await ticket.wait();
 *   try { return await executeCellRun({ nb, cellId, actor, source: ticket.source() }); }
 *   finally { ticket.done(); }
 */
import { currentSessionId, execute, ensureMojoMagic, KernelExecuteAborted, PROBE_STUCK_REASON } from './kernel';
import {
	setOutputs,
	setOutputsLive,
	setLastRun,
	clearOutputsLive,
	getCell,
	getNotebookLanguage,
	listCells
} from './notebook';
import { publish } from './events';
import { isChatCell, isMojoCell, isSqlCell, notebookKernelLanguage } from '../cellLanguage';
import { RustKernelMissing, rustKernelMissingOutput } from './rust';
import { sqlToPython } from './sql';
import { mojoMissingOutput, mojoToCellSource, type MojoSetup } from './mojo';
import { buildMojoProgram, type CarriedCell, type MojoProgram } from '../mojoCarry';
import { hasMojoHeader } from '../cellMagic';
import { mojoRunsIn, recordMojoRun } from './mojo-session';
import { executeChatRun, finalizeChatOutputs } from './chat/run-chat';
import { OutputAccumulator, OUTPUT_FLUSH_MS, type StreamDelta } from './output-accumulator';
import { registerRunOutputs, unregisterRunOutputs } from './run-output-registry';
import { noteRunStarted, noteRunInput, noteRunDebug } from './run-queue';
import type { Actor, CellOutput, LastRun, SessionId, RunStreamEvent, CellRunResult } from './types';

/**
 * The Mojo pre-flight ANSWERED that the toolchain is absent. Thrown from the
 * `prepare` hook so `execute()` sends nothing, and caught by `executeCellRun`,
 * which reports it as the cell's own error output carrying the install command.
 */
/** A SQL cell asked to run in a Rust notebook, whose kernel cannot run the Python it compiles to. */
class SqlInRustNotebook extends Error {
	constructor() {
		super(
			'SQL cells run through Spark in a Python kernel, and this is a Rust notebook. ' +
				'Run this query from a Python notebook, or change this cell to a code cell.'
		);
		this.name = 'SqlInRustNotebook';
	}
}

class MojoNotReady extends Error {
	setup: MojoSetup;
	constructor(setup: MojoSetup) {
		super('the Mojo toolchain is not available');
		this.name = 'MojoNotReady';
		this.setup = setup;
	}
}

/** Arguments to `executeCellRun`. */
export interface CellRunArgs {
	/** Absolute notebook path. */
	nb: string;
	cellId: string;
	actor: Actor;
	source: string;
	originId?: string | null;
	/** Receives, in wire order, run:start, every execute() frame, and run:end. */
	onEvent?: (
		event:
			| RunStreamEvent
			| { type: 'run:start'; cellId: string; at: number }
			| { type: 'output-append'; index: number; base: number; keep: number; chunk: string }
			| ({ type: 'run:end' } & LastRun)
	) => void;
}

/** A stdout stream output holding nothing but whitespace. */
function isBlankStdout(out: CellOutput): boolean {
	if (out.output_type !== 'stream' || out.name !== 'stdout') return false;
	const text = Array.isArray(out.text) ? out.text.join('') : String(out.text ?? '');
	return text.trim() === '';
}

/**
 * The cells whose declarations may carry into a run of `cellId`: every Mojo cell
 * that ran successfully in `session` and is STILL in the document as a Mojo cell.
 *
 * The running cell is left out, because a re-run replaces its own old definitions
 * rather than colliding with them. A deleted cell is left out too: its code would
 * otherwise be compiled into later programs with nothing on screen to explain it.
 */
function carriedMojoCells(nb: string, cellId: string, session: SessionId | null): CarriedCell[] {
	const runs = mojoRunsIn(nb, session);
	if (runs.length === 0) return [];
	const lang = getNotebookLanguage(nb);
	const live = new Set(listCells(nb).filter((c) => isMojoCell(c, lang)).map((c) => c.id));
	return runs.filter((r) => r.cellId !== cellId && live.has(r.cellId)).map((r) => ({ seq: r.seq, source: r.source }));
}

/**
 * Execute `source` as cell `cellId` of notebook `nb` (an ABSOLUTE path): stream
 * its outputs, persist them, stamp the runtime-only run metadata, and broadcast
 * the `run:start` / `run:output` / `run:end` lifecycle so every open tab reflects
 * it. The caller must already hold the kernel (see above).
 *
 * `onEvent` receives, in wire order, the synthesized `run:start`, every raw
 * `execute()` event, and the closing `run:end` — which is precisely what the UI
 * route forwards down its NDJSON stream to the initiating tab (that tab drops its
 * own SSE echo by `originId`, so this is the only way it learns its run started).
 *
 * `session` is the kernel-session epoch the run STARTED in, captured from
 * `execute()`'s `kernel` event and never re-read afterwards: an autorestart
 * mid-run bumps the live epoch, and this cell must then read as
 * not-this-session. `kernel_unavailable` marks the case where `execute()` threw
 * before any kernel existed, so no session can be stamped at all and the error is
 * LIVE rather than leftover.
 */
export async function executeCellRun({ nb, cellId, actor, source, originId, onEvent }: CellRunArgs): Promise<CellRunResult> {
	const startedAt = Date.now();
	// Clear stale output. For a queued run this already happened at ENQUEUE
	// (`clearOutputsForQueue`), so this is an idempotent backstop that also covers
	// any run path which did not clear on enqueue; clearing an already-empty cell is
	// a no-op. The browser likewise clears on the `run:start` frame below, and this
	// keeps the live in-memory model in step so a tab loading mid-run reads an empty
	// cell rather than the prior run's outputs.
	clearOutputsLive(cellId, nb);
	// Publish the start on all three channels a client can learn it from, all
	// carrying THIS `startedAt` — the same origin `durationMs` below is measured
	// from, so a live elapsed clock and the settled badge that replaces it can never
	// disagree. The queue snapshot is the one a client that missed the events reads
	// (a tab connecting, or a notebook mounting, mid-run); the other two are for
	// clients already listening (SSE) and for this run's own caller (NDJSON).
	noteRunStarted(nb, cellId, startedAt);
	publish({ type: 'run:start', nb, cellId, actor, at: startedAt, originId });
	onEvent?.({ type: 'run:start', cellId, at: startedAt });

	// A SQL cell stores raw SQL but the kernel is Python: compile it to the
	// `spark.sql(...)` wrapper at run time (source on disk stays SQL). Everything
	// downstream - persist, stamp, broadcast - is identical to a code cell.
	// A CHAT cell never reaches the kernel at all: its source is a question the
	// ChatEngine answers (see chat/run-chat.ts), streamed through this same
	// accumulator so the wire, persist and clear behavior stay identical.
	// A MOJO cell - a plain code cell in a notebook whose declared language is
	// `mojo`, since the language is the NOTEBOOK's and never a per-cell tag -
	// stores bare Mojo and compiles to the `%%mojo` cell magic, which
	// exists only after `import mojo.notebook` has run in this session - so the run
	// is preceded by a lazy, once-per-session setup (see mojo.ts for why it is not
	// an `initKernel` injection). A setup that did not take is reported as the
	// cell's OWN error output below, carrying the install command, rather than
	// letting IPython answer with `UsageError: Cell magic function %%mojo not
	// found`, which says nothing about the toolchain.
	const cell = getCell(cellId, nb);
	const isChat = isChatCell(cell);
	// The notebook decides, so it is read here - this is the ONE place a run learns
	// what language the cell it is about to execute is written in, and it is what
	// makes "the selector's code cells run as Mojo" true for every run path (the UI
	// route, MCP `run_cell` and the imports cell all funnel through this function).
	const nbLang = getNotebookLanguage(nb);
	const isMojo = isMojoCell(cell, nbLang);
	// The pre-flight runs INSIDE `execute()`'s abort window (its `prepare` hook), not
	// in front of it: it is the first thing that needs the kernel, so on a notebook's
	// first run it is what waits out the kernel START - and before it moved there, a
	// run waiting on that start held the queue's `running` slot and read RUNNING while
	// being reachable by no abort path at all. `prepare` is the same window a run
	// parked on the start or the exec lock is settled in.
	//
	// NULL means NO VERDICT - the kernel could not be reached, or the bounded setup
	// did not settle in time. Either way the run goes on to execute, which owns
	// the run watchdog and reports honestly (`kernel_unavailable` where that is what
	// happened): claiming a missing TOOLCHAIN on a reading that observed nothing
	// would name a cause nobody saw, and would send the user installing 534 MB they
	// may already have.
	const prepare = isMojo
		? async () => {
				let setup: MojoSetup | null = null;
				try {
					setup = await ensureMojoMagic(nb);
				} catch {
					/* no verdict; see above */
				}
				// The probe ANSWERED that the toolchain is absent: nothing is sent.
				if (setup && !setup.ready) throw new MojoNotReady(setup);
			}
		: undefined;
	// A SQL cell compiles to Python (`spark.sql(...)`), which only ipykernel can run.
	const sqlOnRust = isSqlCell(cell) && notebookKernelLanguage(nbLang) === 'rust';
	// A Mojo cell is a fresh `mojo run` process, so nothing it declares survives it.
	// The program sent to the compiler is therefore the cell's own source plus the
	// declarations it reaches in cells that already ran this session (see
	// `$lib/mojoCarry` for the rules, and `mojo-session.ts` for what "ran" means).
	// The session is read here, before the kernel is claimed: with no kernel yet
	// there is no session, so nothing has run and nothing is carried.
	let mojoProgram: MojoProgram | null = null;
	if (isMojo) mojoProgram = buildMojoProgram(source, carriedMojoCells(nb, cellId, currentSessionId(nb)));
	const execSource = isSqlCell(cell) ? sqlToPython(source) : mojoProgram ? mojoToCellSource(mojoProgram.program) : source;

	// Bound + coalesce the run's output across all three consumers (persist, SSE
	// broadcast, this caller's stream). The accumulator merges consecutive
	// same-stream chunks and caps runaway output; `emit` fans each committed/updated
	// element out with its STABLE index. A growing stream element is re-emitted as a
	// small `run:output-append` DELTA (only the bytes that changed since the last
	// flush) instead of its whole buffer, so a slow streaming cell no longer
	// re-broadcasts O(size) to every tab each tick — see output-accumulator's header.
	// The full-element `run:output` is kept for the element's first emission and for
	// rich/marker outputs; a dropped delta is a no-op on the client and resyncs with
	// one `load()`, which is authoritative because each emit also mirrors the
	// accumulator's current outputs into the in-memory doc (setOutputsLive) so a
	// mid-run read returns the last-flushed text rather than empty.
	const emit = (output: CellOutput, index: number, delta?: StreamDelta) => {
		if (delta) {
			publish({ type: 'run:output-append', nb, cellId, index, base: delta.base, keep: delta.keep, chunk: delta.chunk, originId });
			onEvent?.({ type: 'output-append', index, base: delta.base, keep: delta.keep, chunk: delta.chunk });
		} else {
			publish({ type: 'run:output', nb, cellId, output, index, originId });
			onEvent?.({ type: 'output', output, index });
		}
		// Keep the live doc current (in-memory only, no persist/event) so a client that
		// desynced does ONE load() that genuinely resyncs. `acc.outputs` is already
		// updated for this emit; a shallow copy detaches the doc from the array the
		// accumulator keeps mutating in place.
		setOutputsLive(cellId, acc.outputs.slice(), nb);
	};
	const acc = new OutputAccumulator(emit);
	// Publish this run's accumulator so a mid-run "clear outputs" of this cell can
	// discard what it has produced so far (see run-output-registry). Removed in the
	// `finally` below, which spans the persist: a clear landing between the last
	// flush and `setOutputs` must still be able to keep the pre-clear buffer off disk.
	registerRunOutputs(nb, cellId, acc);
	// Flush buffered stream text on a ~40ms tick so a long run shows live progress;
	// ordering with rich outputs is preserved by flushing immediately before each
	// (in `acc.push`) and at run end (`acc.finish`), not by this timer.
	const flushTimer = setInterval(() => acc.flush(), OUTPUT_FLUSH_MS);
	if (typeof flushTimer.unref === 'function') flushTimer.unref();

	let status = 'ok';
	let session: SessionId | null = null;
	let kernelDown = false;
	let refused = false;
	let outputs: CellOutput[];
	try {
		try {
			if (isChat) {
				// No kernel, no session epoch: the reply streams from the ChatEngine into
				// the same accumulator. `session` stays null - a chat run touches no
				// namespace, so ran_this_session honestly reads false.
				status = (await executeChatRun({ nb, cellId, question: source, acc })).status;
			} else {
				// Refused before anything reaches the kernel.
				if (sqlOnRust) throw new SqlInRustNotebook();
				const reply = await execute(
					nb,
					execSource,
					(ev) => {
						if (ev.type === 'output') {
							// A cell with no `main` of its own ran a no-op one, and the magic
							// prints the captured stdout even when it is empty. That blank line
							// is Cellar's doing, so it is not the cell's output.
							if (mojoProgram?.synthesizedMain && isBlankStdout(ev.output)) return;
							acc.push(ev.output);
						} else if (ev.type === 'kernel') {
							session = ev.session;
							onEvent?.(ev);
						} else if (ev.type === 'input_request') {
							// Flush first, so what the cell printed before it asked is on
							// screen above the input box.
							acc.flush();
							noteRunInput(nb, cellId, { id: ev.id, prompt: ev.prompt, password: ev.password });
						} else if (ev.type === 'input_done') {
							noteRunInput(nb, cellId, null);
						} else if (ev.type === 'debug') {
							noteRunDebug(nb, cellId, ev.state);
						} else {
							onEvent?.(ev);
						}
					},
					// Stdin only for a run someone can answer: a user's run from the UI.
					// An agent run gets `StdinNotImplementedError` at once instead of a
					// kernel blocked on a prompt nobody sees (see mcp/service.ts runCell).
					{ prepare, allowStdin: actor === 'user' }
				);
				status = reply?.status ?? 'ok';
				// Only a run that compiled and exited cleanly has declared anything. A
				// `%%mojo …` cell speaks to the magic directly and stays out of it.
				const ranIn = session as SessionId | null;
				if (isMojo && status === 'ok' && ranIn !== null && !hasMojoHeader(source)) recordMojoRun(nb, ranIn, cellId, source);
			}
		} catch (err) {
			if (err instanceof MojoNotReady) {
				// The probe ANSWERED, and it answered that the toolchain is absent - a
				// probe that could not answer is NO VERDICT (null) and never lands here,
				// so this branch never asserts an absence nobody observed. The kernel is
				// alive - `ensureMojoMagic` started it and ran a probe in it - so this run
				// really did happen in `err.setup.session`'s namespace and is stamped with
				// it: reporting no session would drop the cell into `error_persisted`, the
				// label agents are told to distrust as a leftover from a previous session,
				// for a failure raised seconds ago.
				session = err.setup.session ?? null;
				acc.push(mojoMissingOutput(err.setup));
				status = 'error';
			} else if (err instanceof RustKernelMissing) {
				// Evcxr is not installed, so no kernel was ever started and nothing ran.
				// The cell's own output names the install command. It is not a
				// kernel-down either: the sidecar answered, the Rust kernel is simply absent.
				acc.push(rustKernelMissingOutput(err.message));
				status = 'error';
				// No session exists to stamp, so the marker is what tells the agent
				// surface this failure is live rather than a leftover (`error_refused`).
				refused = true;
			} else if (err instanceof SqlInRustNotebook) {
				acc.push({ output_type: 'error', ename: err.name, evalue: err.message, traceback: [err.message] });
				status = 'error';
				refused = true;
			} else {
				const message = err instanceof Error ? err.message : String(err);
				acc.push({
					output_type: 'error',
					ename: 'CellarError',
					evalue: message,
					traceback: [message]
				});
				status = 'error';
				// Refused because Cellar's own probe is stuck in the kernel: nothing of this
				// run was sent, and the failure is live, so it is marked like the other
				// refusals rather than read as a leftover from a previous session.
				if (err instanceof KernelExecuteAborted && err.reason === PROBE_STUCK_REASON) refused = true;
				// `kernelDown` means one thing only: execute() threw before it ever had a
				// kernel in hand (the sidecar was unreachable), which is why the absent
				// session epoch stands in for it. A chat run never has a kernel, so its
				// failures are never "kernel down" - and neither is an ABORT: a run
				// force-settled while parked on the exec lock or the kernel start also
				// throws with no session, but nothing observed an unreachable kernel.
				// Reporting that as kernel_unavailable asserts what was never seen, and
				// drops the cell into `error_persisted` - the label agents are told to
				// distrust as a leftover from a previous session, for a run that was
				// aborted seconds ago.
				if (session === null && !isChat && !(err instanceof KernelExecuteAborted)) kernelDown = true;
			}
		} finally {
			clearInterval(flushTimer);
		}
		// Flush the tail + finalize the truncation marker; this is the array we persist.
		outputs = acc.finish();

		// A chat run finalizes its streamed reply into ONE markdown display_data - on
		// EVERY outcome, a failure and a cancel as much as a success, since a partial
		// reply left as raw stream text shows its own markdown and Cellar's tool-line
		// syntax literally, for good. Built from the accumulator's SURVIVING text, so
		// a mid-run clear truncates the reply exactly as it truncates a kernel cell's
		// output. Re-emitted as a full frame at the same stable index; the client's
		// applyOutput replaces in place, snapping the live stream to rendered markdown.
		// A failure message is already a display_data of its own and keeps its index.
		//
		// There is NO retract frame, so a finalize may only REPLACE an index every
		// client already holds: `finalizeChatOutputs` returns an array of the same
		// length differing only at index 0, which is the one index republished here.
		// That is also why a CAPPED run skips it: the accumulator appended a truncation
		// marker as a SECOND stream element, and folding two elements into one would
		// persist ONE output while every client still held the marker at index 1,
		// orphaned until a reload. A capped reply therefore stays as streamed text
		// beside its honest marker - the client's array and the document agree, which
		// outranks rendering the markdown for a reply that is already incomplete.
		if (isChat && !acc.wasCapped) {
			const finalized = finalizeChatOutputs(outputs);
			if (finalized) {
				outputs = finalized;
				const reply = finalized[0];
				publish({ type: 'run:output', nb, cellId, output: reply, index: 0, originId });
				onEvent?.({ type: 'output', output: reply, index: 0 });
			}
		}

		// A notebook is "loaded in the kernel" iff it has a live kernel entry, which the
		// manager tracks directly — no separate marking step. A kernel-down run (session
		// === null) touched no namespace; either way there is nothing to record here.

		setOutputs(cellId, outputs, nb); // clean-on-save persists the .ipynb
	} finally {
		unregisterRunOutputs(nb, cellId);
	}
	// Runtime-only run metadata (stripped from disk by clean.js); `at` = run start,
	// so "ran X ago" reads as when the run began.
	const lastRun: LastRun = {
		at: startedAt,
		durationMs: Date.now() - startedAt,
		actor,
		status,
		session,
		...(kernelDown ? { kernel_unavailable: true } : {}),
		...(refused ? { refused: true } : {})
	};
	setLastRun(cellId, lastRun, nb);
	onEvent?.({ type: 'run:end', ...lastRun });
	publish({ type: 'run:end', nb, cellId, ...lastRun, originId });

	return { outputs, status, session, kernelDown, lastRun };
}

/**
 * Clear a cell's LIVE outputs the moment its run is QUEUED, rather than waiting
 * for the kernel to free. Empties the in-memory doc and broadcasts a `run:cleared`
 * event so every open tab empties the cell right away — otherwise the prior run's
 * output lingers under the "queued · N" badge until the cell's turn finally comes.
 *
 * Call it once per FRESH (non-duplicate) enqueue, right after taking the ticket. A
 * duplicate submission is already running or already queued, so its outputs were
 * cleared when it first entered — clearing again would wipe a live run's output.
 *
 * It is idempotent (clearing an already-empty cell is a no-op) and touches no disk
 * — persist happens once, at run:end via `setOutputs` — so queuing writes no
 * transient empty-output `.ipynb`. When `onEvent` is given it also emits the frame
 * on the caller's own stream: the UI `/run` route passes its NDJSON `send`, so the
 * initiating tab (which drops its own `originId`-tagged SSE echo) still clears
 * immediately instead of only when the run eventually starts.
 */
export function clearOutputsForQueue({
	nb,
	cellId,
	originId,
	onEvent
}: {
	nb: string;
	cellId: string;
	originId?: string | null;
	onEvent?: (event: { type: 'run:cleared'; cellId: string }) => void;
}): void {
	clearOutputsLive(cellId, nb);
	onEvent?.({ type: 'run:cleared', cellId });
	publish({ type: 'run:cleared', nb, cellId, originId });
}
