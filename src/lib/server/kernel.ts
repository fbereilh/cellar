/**
 * Cellar — kernel manager (one kernel per notebook).
 *
 * Cellar runs ONE Jupyter kernel per open notebook, keyed by the notebook's
 * absolute path, so notebooks execute in PARALLEL against ISOLATED namespaces:
 * a name defined in notebook A is not visible in notebook B, and a long cell in
 * A never blocks a cell in B. Each kernel is a full Python process the shared
 * `jupyter_server` sidecar hosts; `@jupyterlab/services` connects to each over
 * Jupyter's REST + WebSocket protocol. Kernels are LAZY: a notebook gets its
 * kernel on its FIRST run, not when its tab opens.
 *
 * The core wiring, per notebook:
 *   SvelteKit (Node) <-> @jupyterlab/services <-> one Jupyter kernel.
 *
 * This module is the manager: a `Map<nbPath, NotebookKernel>` replacing the old
 * single `currentKernel`. Every operation that used to act on "the kernel" now
 * takes an `nbPath` (defaulting to the ACTIVE notebook, so callers that still
 * think in terms of one kernel — the sidebar, the kernel routes, the MCP tools —
 * keep working while later phases expose the N-kernel reality). Each
 * `NotebookKernel` owns exactly what was process-global before: its connection,
 * its session epoch, its widget comms, its autorestart handler.
 *
 * Each execute() call streams its own IOPub messages back through an onEvent
 * callback — the caller (the run route / MCP tool) pipes those straight into that
 * request's response, so one run == one stream. No global broadcast, so there is
 * no way for outputs to be duplicated or cross runs.
 */
import { realpathSync } from 'node:fs';
import { basename, sep } from 'node:path';
import { KernelManager, ServerConnection, CommsOverSubshells, KernelAPI } from '@jupyterlab/services';
import type { Kernel, KernelMessage } from '@jupyterlab/services';
import { clearRunQueue, queueStateFor } from './run-queue';
import { abortChatRuns, abortChatRunsUnder } from './chat/active';
import { getActiveNotebookPath, getNotebookLanguage, workspaceRelative, resolveNotebookPath } from './notebook';
import { workspaceRoot } from './fstree';
import { addProjectRootToPath, injectDatabricksRuntime, databricksRuntimeVersion } from './ui-state';
import { projectRootAddCode, projectRootRemoveCode } from './projectRoot';
import { notebookRoot } from './notebookRoot';
import { databricksRuntimeEnvCode } from './databricksRuntime';
import { MOJO_SETUP_CODE, parseMojoSetup, type MojoSetup } from './mojo';
import { RUST_KERNEL_NAME, ensureRustKernelspec } from './rust';
import { ensurePythonKernelspec } from './venv-bind';
import { notebookKernelLanguage, type KernelLanguage } from '$lib/cellLanguage';
import { CONTROL_COMM_TARGET, RESTART_MAGIC_CODE, controlOp } from './controlMagic';
import { WIDGETS_SHIM_CODE } from './widgetsShim';
import { DEBUGGER_HOOK_CODE } from './debugHook';
import { EOF_REPLY, inputEcho, parseDebugState, type DebugStateView } from '$lib/debugger';
import { pagePayloadOutputs } from './execPayload';
import { publish, publishGlobal } from './events';
import {
	openWidget,
	updateWidget,
	closeWidget,
	resetWidgets,
	setOutputCapture,
	outputCommForMsg,
	appendWidgetOutput,
	clearWidgetOutput
} from './widgets';
import { logInfo, logWarn, logError } from './logs';
import { sampleKernelMemory } from './kernelMemory';
import { kernelCullPolicy } from './kernel-cull.js';
import { classifyVanishedKernel, forgetKernelLossesUnder, recordKernelLoss } from './kernel-loss';
import type { RunStreamEvent, ExecuteOptions, SessionId, KernelStatus } from './types';
import type { KernelListEntry } from '$lib/kernelBadge';
import { asText, stripAnsi } from '$lib/outputText';
import type { CompleteOutcome, InspectOutcome, IntrospectRefusal } from '$lib/kernelIntrospect';

type KernelConnection = Kernel.IKernelConnection;
type StatusListener = (sender: KernelConnection, status: Kernel.Status) => void;

/**
 * One notebook's live kernel. Holds exactly what used to be a process-global
 * singleton, now scoped to a single notebook keyed by its absolute path.
 */
interface NotebookKernel {
	/** Absolute notebook path — the Map key. */
	nbPath: string;
	/** Resolves to the live kernel connection; cached so a lookup never re-starts. */
	startPromise: Promise<KernelConnection>;
	/** The resolved connection, once startup finished (null while still starting). */
	connection: KernelConnection | null;
	/**
	 * This notebook's session epoch. Every fresh namespace gets a new id (drawn
	 * from a process-global monotonic counter, so epochs never collide ACROSS
	 * notebooks either): a first start, a restart, a rebind, and a server-side
	 * autorestart all bump it. Callers stamp the epoch a cell ran in, so "this
	 * cell has saved outputs" (persisted, maybe from a previous session) can be
	 * told apart from "this cell executed against the namespace live right now".
	 */
	sessionId: number;
	/** Cell executions run in this notebook's current epoch (internal probes excluded). */
	execsThisSession: number;
	/**
	 * The absolute directory this kernel PROCESS was rooted at — the notebook's
	 * declared `metadata.cellar.root` resolved at start time, or the workspace root
	 * when it declared none. Recorded here (like `databricksRuntime`) because a
	 * kernel's cwd is fixed when its process spawns: `restart()` reuses the same
	 * process argv and cwd, so `initKernel` must re-inject `sys.path` for the root
	 * the namespace ACTUALLY runs in, not for whatever the document says now. A
	 * root that CHANGES tears the kernel down instead (see notebook-root-actions),
	 * which is what keeps cwd and `sys.path` in lockstep for a process's whole life.
	 */
	codeRoot: string;
	/**
	 * Which admission rule `codeRoot` came through, recorded for the same reason
	 * the directory is: a `worktree` root sits OUTSIDE the workspace and therefore
	 * reaches the kernel only through jupyter's `..`-relative `path` handling, so
	 * its cwd is verified once at startup (see `verifyKernelCwd`). Null when the
	 * notebook declares no root — the workspace path, which is left byte-for-byte
	 * as it was and is not verified.
	 */
	codeRootKind: 'workspace' | 'worktree' | null;
	/**
	 * Which KERNEL this process is: ipykernel (`python`, which also runs a Mojo
	 * notebook's `%%mojo` cells) or Evcxr (`rust`). Decided once, from the
	 * notebook's language at start time, and recorded here for the same reason
	 * `codeRoot` is: a process cannot change what it is, so a language change that
	 * moves this FREES the kernel (see notebook-language-actions) rather than
	 * leaving the document and the process in disagreement. Everything
	 * Python-shaped - the startup injections, the widget comms, the probes - is
	 * gated on this, never on the document's current language.
	 */
	kernelLanguage: KernelLanguage;
	/**
	 * The `DATABRICKS_RUNTIME_VERSION` this kernel's CURRENT session was actually
	 * started with, or null when it was started without one. Written by `initKernel`
	 * (the single place that decides the injection) and reset by `beginSession`, so
	 * it describes the LIVE namespace rather than the stored preference. The gate is
	 * import-time, so the two can legitimately disagree - a preference changed after
	 * the kernel started only takes effect on the next start - and the sidebar's
	 * Runtime card reports THIS, never the preference, so it can never claim a
	 * runtime the running kernel does not advertise.
	 */
	databricksRuntime: string | null;
	/**
	 * The `%%mojo` cell magic's registration in THIS session, once a mojo cell has
	 * asked for it (`ensureMojoMagic`), or null while nothing has. Session-scoped
	 * like `databricksRuntime`, and reset by `beginSession`, because the magic is
	 * registered by an `import mojo.notebook` in the namespace a restart destroys.
	 *
	 * Only a READY setup is remembered. A failed one is deliberately re-probed on
	 * every mojo run: the whole point of the missing-toolchain message is that the
	 * user runs `uv pip install max` and tries again, and a memoized failure would
	 * make Cellar go on refusing a toolchain that is now installed until the kernel
	 * is restarted - i.e. the instruction would appear not to work. The re-probe is
	 * an `ImportError` on a name Python already knows is absent, which is cheap.
	 */
	mojoSetup: MojoSetup | null;
	/**
	 * How many USER (non-internal) runs are currently executing on this kernel.
	 * Gates the status broadcast: a busy/idle flip is fanned out to the Kernels
	 * sidebar only while this is > 0. Flips caused solely by internal work — inspect/
	 * variable probes and the startup injections — leave it at 0, so they never
	 * flicker a card nor fan a redundant snapshot out to every open tab.
	 */
	userRuns: number;
	/** The autorestart status handler, identity-guarded to THIS connection. */
	statusHandler: StatusListener | null;
	/**
	 * Live comm objects for this kernel's open ipywidgets models, keyed by comm id.
	 * This is what lets the frontend send interaction BACK (a slider move, a button
	 * click) via `sendWidgetComm`. Cleared on every session change for this kernel.
	 */
	widgetComms: Map<string, Kernel.IComm>;
	/**
	 * Runs currently awaiting this kernel's `execute_reply`. Tracked so a restart /
	 * autorestart / teardown can force-abort a run whose reply the kernel change
	 * destroys (see `abortActiveRuns`); `clearRunQueue` drops only PENDING runs, so
	 * without this an ACTIVE run stuck awaiting a lost reply would wedge the notebook
	 * forever.
	 */
	activeRuns: Set<ActiveRun>;
	/**
	 * The in-flight `refreshKernelConnection()` attempt, or null. Single-flights the
	 * rung-1 socket refresh so a burst of triggers (the watchdog convicting a
	 * `disconnected` socket AND the next run's defensive dispatch check) reconnects
	 * ONCE, not once per caller. Mirrors `livenessInFlight` in `databricks.ts`.
	 */
	refreshInFlight: Promise<{ refreshed: boolean; reason: string }> | null;
	/**
	 * Serializes EVERY `execute()` on this kernel — a promise the next execute awaits
	 * before it sends `requestExecute`, replaced by its own completion promise. A
	 * kernel can only run one cell at a time anyway, but the wire protocol must match:
	 * two `requestExecute` in flight on ONE kernel make @jupyterlab mis-pair the
	 * interleaved iopub `status: idle` / `execute_reply` messages, so one run's
	 * `future.done` never resolves and its cell wedges "running" forever (recovered
	 * only by the idle watchdog, ~120-210s). The run queue (`run-queue.ts`) already
	 * serializes USER cell runs, but INTERNAL probes (the variables inspector, kernel
	 * state, Databricks connect/preview) call `execute({internal:true})` and BYPASS
	 * that queue — so during a bulk run an inspector probe would fire `requestExecute`
	 * concurrently with the next cell's, which is exactly the collision. This lock is
	 * the single seam where ALL executes — queued cell runs, internal probes, AND the
	 * silent startup/re-injection execs (`runSilent`) — line up, so no two are ever on
	 * the wire at once. It is released in `execute()`'s `finally` (including the abort
	 * path), so a wedged/aborted run can never hold it. See `execute()` + `runSilent`.
	 */
	execChain: Promise<void>;
	/**
	 * Set while a Cellar probe that ran past its time limit is still executing and did
	 * not stop when interrupted (see `execute()`'s `timeoutMs`). Until it ends, every
	 * new run on this kernel is refused with `PROBE_STUCK_REASON` instead of parking
	 * behind it, so a user's cell never reads "running" while Cellar's own code is
	 * what holds the kernel. Holds the stuck probe's execute msg_id. Cleared when the
	 * probe's own reply arrives, when the kernel reports idle for that msg_id, or by
	 * `beginSession` when a restart, autorestart or teardown replaces the process. An
	 * interrupt or watchdog force-settle leaves it set until one of those: the kernel
	 * may still be executing the probe.
	 */
	stuckProbe: string | null;
	/**
	 * The stdin request the running user run waits on, or null. One kernel runs one
	 * cell, so there is at most one. `answerInput` replies to it, and the run's
	 * `execute()` clears it when the request is answered or the run ends.
	 */
	pendingInput: PendingInput | null;
	/**
	 * Where the debugger hook's reports go: set by the running user run for its
	 * lifetime, so a `{op:'debug'}` comm reaches that run and nothing else. A
	 * `{op:'debug_end'}` comm passes null: pdb left its prompt for good.
	 */
	debugListener: ((state: DebugStateView | null) => void) | null;
}

/** A stdin request waiting for an answer (see `NotebookKernel.pendingInput`). */
interface PendingInput {
	/** The `input_request` msg_id. */
	id: string;
	/** The run that waits on it. */
	run: ActiveRun;
	/** Send `value` as the `input_reply`. False when the request is no longer pending. */
	reply: (value: string, opts?: { echo?: boolean }) => boolean;
}

/**
 * A run currently awaiting its kernel's reply. `abort` rejects the run's
 * `Promise.race` in `execute()`, causing it to dispose the future and throw — so
 * the run's OWNER releases its queue slot through its existing `finally`, the same
 * single release path a normal run uses (never a second one). The future itself is
 * disposed inside `execute()`'s finally, so it need not be held here.
 */
interface ActiveRun {
	abort: (reason: string) => void;
	/**
	 * Set the moment this run is ended by an ABORT rather than by the kernel's own
	 * reply. `settleAfterInterrupt` cannot tell those apart from the run merely
	 * leaving `activeRuns`, so without it a second, overlapping interrupt would
	 * report `stopped:'kernel'` - a clean kernel surrender - for a run the first one
	 * force-aborted.
	 */
	aborted?: boolean;
	/**
	 * Set once this run's `requestExecute` is on the wire. A run is registered before
	 * its kernel has even STARTED (see `execute()`), so it can leave `activeRuns`
	 * without the kernel ever having seen it - a start the sidecar refused, a failed
	 * send. `settleAfterInterrupt` reads this so such a run is never reported as the
	 * kernel having surrendered it.
	 */
	sent?: boolean;
	/**
	 * Set by an interrupt that watched this run before its code was sent. The run
	 * then refuses to send: the user asked to stop it, so it must not reach the
	 * kernel afterwards, even when the start or the exec lock it was parked on
	 * resolves inside the grace window. Per run, so it can never reach a later one.
	 */
	interruptRequested?: boolean;
	/**
	 * Set by an interrupt that watched this run after its code was sent. From then
	 * on every stdin request of this run is answered with EOF at once, so a pdb that
	 * prompts again cannot hold the stop (see `interruptKernel`).
	 */
	interrupting?: boolean;
}

/** One shared KernelManager hosts every notebook's kernel (N kernels, one host). */
let manager: KernelManager | null = null;
/** Every notebook's kernel, keyed by absolute notebook path. */
const kernels = new Map<string, NotebookKernel>();

/**
 * Process-global monotonic epoch source. Each new kernel session grabs the next
 * value, so a session id is unique across ALL notebooks — a cell stamped with
 * notebook A's epoch can never accidentally read as live under notebook B's.
 * Starts at 0, which means "no kernel session has ever existed"; the first
 * session is 1, so a stamp can never match before a kernel exists.
 */
let sessionCounter = 0;

/**
 * Resolve an optional notebook path to an absolute one (default: active notebook).
 *
 * The `kernels` Map is keyed by ABSOLUTE path, so a workspace-relative `nbPath`
 * MUST be resolved here or it simply misses every entry. It used to be passed
 * through verbatim, which silently broke every caller that addresses a notebook the
 * way the browser does (`notebook.ipynb`): `currentSessionId('notebook.ipynb')`
 * returned null, so `getNotebookStaleness` reconciled against "no kernel session"
 * and reported EVERY cell `not_run` — the whole staleness signal read dead in the
 * UI, whatever the cells had actually done. `resolveNotebookPath` is the same
 * resolver `notebook.ts` applies to its own `nb` arguments (it is idempotent on an
 * already-absolute path), so the two now agree on what a path names.
 */
function resolveNb(nbPath?: string | null): string {
	return nbPath ? resolveNotebookPath(nbPath) : getActiveNotebookPath();
}

/**
 * Idle window for `execute()`'s watchdog - now a PROBE INTERVAL, not a deadline.
 *
 * SILENCE IS NOT DEATH. This window elapsing means only "this kernel has sent us
 * nothing for a while", which a healthy kernel does constantly: a Spark query
 * (`spark.sql(...).toPandas()`, see `sql.ts`), a big pandas op, or model training
 * with no logging is ONE blocking call that emits NOTHING until it returns. The
 * watchdog used to abort on this window alone, which killed exactly those runs -
 * it could not tell a 20-minute cluster job from a dead kernel, because both are
 * silent. So the window no longer decides anything: it schedules a LIVENESS PROBE
 * (`probeKernelLiveness`), and only the probe's verdict may abort a run.
 *
 * ANY kernel activity still resets the window (see `resetWatchdog`), so a cell that
 * emits output is never probed at all. A cell that is silent but whose kernel probes
 * BUSY re-arms and keeps running, indefinitely - a 3-hour Spark job survives.
 *
 * Because a probe is cheap (one localhost HTTP GET, ~3-5ms, only while a run is
 * active) and no longer destructive, the interval is FAR shorter than the 15 minutes
 * the old abort-on-expiry window needed to be safe: a wedged notebook now recovers in
 * one window (proven death) to three (`SUSPECT_STRIKES`) - ~30-90s at the default -
 * instead of waiting 15 minutes for the watchdog's one shot. Override with
 * `CELLAR_KERNEL_IDLE_TIMEOUT_MS` (milliseconds); tests drive the trip with a tiny
 * window. An explicit `0` disables the per-run watchdog entirely (see
 * `kernelIdleTimeoutMs`) - a genuinely wedged kernel then frees its slot only on
 * manual Restart.
 */
const DEFAULT_KERNEL_IDLE_TIMEOUT_MS = 30 * 1000; // 30s between liveness probes

/**
 * Consecutive SUSPECT probes required before aborting a run. A suspect verdict is
 * ambiguous by nature (a websocket mid-reconnect, a status read racing the reply of
 * a cell that just finished), so one is not proof. `dead` needs no strikes - a
 * kernel the server no longer has is not a race that resolves. Mirrors
 * `parent-watch`'s CONFIRM_STRIKES: act on a repeated reading, never a single one.
 */
const SUSPECT_STRIKES = 3;

/**
 * How long a single liveness probe may take before it is abandoned as `unknown`.
 * Deliberately a fixed constant, NOT derived from the idle window: the window is a
 * probe INTERVAL that tests drive down to milliseconds, and a probe timeout that
 * short would time out every probe. This is a localhost GET that normally answers in
 * ~3-5ms, so 10s is generous. At the 30s default window this can never overlap another
 * probe: `armWatchdog()` re-arms only once a probe settles, and the only other arming
 * path (`resetWatchdog`, on kernel traffic) cannot fire a second probe within a window
 * longer than the timeout. Drive the window below the timeout and traffic mid-probe CAN
 * start a second one - tolerable, because a verdict only ever re-arms or accrues a
 * strike, never anything a stale reading could corrupt.
 * Override with `CELLAR_KERNEL_PROBE_TIMEOUT_MS`; tests drive it tiny.
 */
const DEFAULT_PROBE_TIMEOUT_MS = 10 * 1000;

/** Race token distinguishing "the probe timed out" from a real (possibly undefined) model. */
const PROBE_TIMED_OUT = Symbol('probe-timed-out');

/**
 * The verdict for a probe that failed or timed out - the one reading that has no view of
 * the kernel at all, so it turns entirely on the socket.
 *
 * A failed probe alone is `unknown` and NEVER convicts: absence of evidence is not
 * evidence, and a sidecar that is briefly unreachable proves nothing about the kernel.
 * That stance was written for a TRANSIENT failure, though, and a PERSISTENT one (a
 * black-holed or wedged jupyter-server that still holds the TCP connection open) would
 * fail every probe forever, so strikes could never accrue and the queue slot this
 * watchdog exists to free would wedge permanently.
 *
 * The socket closes that hole WITHOUT weakening the doctrine. The websocket rides the
 * SAME sidecar as this HTTP request, so a failed probe AND a socket that has exhausted
 * @jupyterlab's reconnect retries into 'disconnected' are two INDEPENDENT, CORROBORATING
 * signals that we cannot hear this kernel by ANY route. That is a POSITIVE match, which
 * is exactly what killing requires - so it convicts through the normal strike path.
 *
 * A socket that is 'connected' or 'connecting' is the opposite: we still have a route to
 * the kernel, so a failing probe stays `unknown` and re-arms forever. This is what keeps
 * a silent multi-hour Spark query safe - its socket is connected, so probe flakiness
 * alone can never abort it.
 *
 * As on every other path, the message asserts only what the reading established. Losing
 * both routes tells us LESS about the cell than ever - on a healthy kernel it is very
 * likely still executing - so this may never claim the cell stopped.
 */
function probeFailureVerdict(kernel: KernelConnection, detail: string): ProbeResult {
	if (kernel.connectionStatus === 'disconnected') {
		return {
			verdict: 'suspect',
			message: `Cannot reach the kernel by any route: ${detail} and the socket is 'disconnected'; run abandoned.`
		};
	}
	return { verdict: 'unknown', message: `${detail}.` };
}

/**
 * One parsing rule for every millisecond knob: unset, empty, non-numeric, or
 * non-positive all fall back, so a typo'd override can never disarm a timer.
 */
function envMs(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw == null || raw === '') return fallback;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

function probeTimeoutMs(): number {
	return envMs('CELLAR_KERNEL_PROBE_TIMEOUT_MS', DEFAULT_PROBE_TIMEOUT_MS);
}

/**
 * How long the once-per-session Mojo magic registration (`ensureMojoMagic`) may take
 * before the run gives up waiting for a verdict and falls through to `execute()`.
 * Generous against the 3-25 ms the import really costs, and short of anything a user
 * would sit through. Override with `CELLAR_MOJO_SETUP_TIMEOUT_MS`.
 */
const DEFAULT_MOJO_SETUP_TIMEOUT_MS = 30 * 1000;

function mojoSetupTimeoutMs(): number {
	return envMs('CELLAR_MOJO_SETUP_TIMEOUT_MS', DEFAULT_MOJO_SETUP_TIMEOUT_MS);
}

/**
 * How long a rung-1 socket refresh (`refreshKernelConnection` → `conn.reconnect()`)
 * may take before it is abandoned as a non-fatal `reconnect_timeout`. Longer than a
 * probe: `reconnect()` may retry the websocket handshake a few times before the
 * socket reaches 'connected', whereas a probe is a single localhost GET. On timeout
 * the reconnect keeps trying in the background (a later run's defensive check re-reads
 * the socket), so nothing is lost - the bound just stops the primitive from awaiting a
 * stalled handshake forever. Override with `CELLAR_KERNEL_RECONNECT_TIMEOUT_MS`.
 */
const DEFAULT_RECONNECT_TIMEOUT_MS = 15 * 1000;
function reconnectTimeoutMs(): number {
	return envMs('CELLAR_KERNEL_RECONNECT_TIMEOUT_MS', DEFAULT_RECONNECT_TIMEOUT_MS);
}

/**
 * How long a FRESH kernel connection may take, once its websocket is open, to answer
 * the `kernel_info_request` @jupyterlab sends on connect - see `awaitShellHandshake`.
 * MEASURED: 55 of 56 fresh connections answered within 535ms even with every core
 * saturated (most within 10ms), and the one that did not never answered at all, so
 * the bound only has to separate "slow" from "never". Override with
 * `CELLAR_KERNEL_HANDSHAKE_TIMEOUT_MS`.
 */
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5 * 1000;
function handshakeTimeoutMs(): number {
	return envMs('CELLAR_KERNEL_HANDSHAKE_TIMEOUT_MS', DEFAULT_HANDSHAKE_TIMEOUT_MS);
}
/** Fresh connections tried before a kernel start is refused as unreachable. */
const HANDSHAKE_ATTEMPTS = 3;

/**
 * The reason a run force-aborted because the kernel ignored an interrupt carries.
 * Distinct from the restart/teardown reasons because it means something different -
 * the namespace is INTACT and the code may still be running (see `abortMessage`).
 */
const INTERRUPT_ABORT_REASON = 'interrupt_unresponsive';

/**
 * The sibling reason for a run force-aborted because the interrupt could not even be
 * DELIVERED - the sidecar refused the POST, or black-holed it until `signalInterrupt`
 * gave up, or the kernel was still starting (`awaitKernelStart`) so there was nothing
 * to POST to. It is kept apart from `INTERRUPT_ABORT_REASON` because the two know
 * different things: that one means the kernel was asked and did not surrender, this
 * one means it was never asked at all. Telling the user the kernel ignored a request
 * we never managed to send is the same assert-more-than-was-observed defect the whole
 * interrupt path exists to retire.
 */
const INTERRUPT_UNDELIVERED_REASON = 'interrupt_undelivered';

/**
 * The reason a run is refused, never sent, because a Cellar probe is stuck in the
 * kernel (`NotebookKernel.stuckProbe`). Its own reason so the run's message can say
 * that Cellar's code, not the user's, is what holds the kernel.
 */
export const PROBE_STUCK_REASON = 'probe_stuck';

/**
 * How long the interrupt REST POST may take before Cellar stops waiting for it and
 * escalates without it.
 *
 * `fetch` has no default request timeout and the shared manager's settings carry no
 * signal, so an unbounded `interrupt()` against a black-holed sidecar (HTTP wedged
 * while the TCP socket stays up - the state `probeFailureVerdict` contemplates) never
 * returns, and with it the whole force-settle escalation, the `/api/kernel/interrupt`
 * route and the MCP tool. That is the very defect class this file fixed for the
 * liveness probe ("the probe MUST always settle"), so it takes the same treatment: an
 * `AbortSignal` threaded through `makeSettings` and raced against this bound, so the
 * hung request is CANCELLED rather than merely ignored.
 *
 * Its own knob, deliberately not the probe's: a probe is a background read, while
 * this is the user holding down "stop". Sized to be far below the point where the
 * button reads as broken - and it is never additive with the grace window, since an
 * undelivered signal gives the kernel nothing to answer and so skips the wait
 * entirely. Override with `CELLAR_KERNEL_INTERRUPT_SIGNAL_TIMEOUT_MS`.
 */
const DEFAULT_INTERRUPT_SIGNAL_TIMEOUT_MS = 5000;
function interruptSignalTimeoutMs(): number {
	return envMs('CELLAR_KERNEL_INTERRUPT_SIGNAL_TIMEOUT_MS', DEFAULT_INTERRUPT_SIGNAL_TIMEOUT_MS);
}

/**
 * How long `interruptKernel` waits for a kernel that is still STARTING before it
 * escalates without one.
 *
 * The sibling of the signal bound above, and there for the identical reason: a
 * cached `startPromise` is `mgr.startNew` (an unbounded `fetch`) followed by
 * `initKernel`'s injections (an unbounded `await future.done`), so awaiting it
 * outright put the whole promise back behind an operation that can fail or hang -
 * the very defect class this path exists to close. Against a black-holed sidecar the
 * user's run parks in `getKernel` holding the queue's `running` slot with `run:start`
 * already emitted (the cell reads RUNNING) while `/api/kernel/interrupt` and the MCP
 * tool never return at all.
 *
 * Its OWN knob, deliberately not the signal's: that one bounds a single localhost
 * POST, while this bounds a process spawn plus its startup injections, which is a
 * different operation with a different natural cost. Unlike the signal, the wait is
 * ABANDONED rather than cancelled - a start is work we still want to finish, and a
 * later run picks up the same promise - and it is never additive with the other two
 * bounds: giving up here means the kernel was never signalled, so the grace window is
 * skipped exactly as an undeliverable signal skips it. `envMs` rejects non-positive
 * values, so the escalation cannot be typo'd off. Override with
 * `CELLAR_KERNEL_INTERRUPT_START_TIMEOUT_MS`.
 */
const DEFAULT_INTERRUPT_START_TIMEOUT_MS = 5000;
function interruptStartTimeoutMs(): number {
	return envMs('CELLAR_KERNEL_INTERRUPT_START_TIMEOUT_MS', DEFAULT_INTERRUPT_START_TIMEOUT_MS);
}

/**
 * How long `interruptKernel` waits for the interrupted run to actually END before it
 * force-settles it.
 *
 * Interrupt is an EXPLICIT "stop" from the user, which is what makes escalating here
 * right where the idle watchdog's abort-on-silence was wrong: the watchdog acts on a
 * kernel that has merely gone quiet - a healthy 3-hour Spark job looks exactly like a
 * dead one - so killing there destroys work nobody asked to kill. Here the user asked.
 *
 * Sized off what a surrender actually costs, measured against a real kernel: an
 * ordinary python `time.sleep` raises KeyboardInterrupt ~100ms after the signal, and a
 * blocking Spark Connect gRPC call unwinds in ~2s. 5s leaves room for a cell whose
 * `finally` does real cleanup while still being far below the point where a user
 * concludes the button is broken. Being wrong is not symmetric: too SHORT costs the
 * output of a run that was about to stop cleanly, too LONG re-opens the bug. Override
 * with `CELLAR_KERNEL_INTERRUPT_GRACE_MS`; `envMs` rejects non-positive values, so the
 * escalation cannot be switched off by a typo - the promise is not optional.
 */
const DEFAULT_INTERRUPT_GRACE_MS = 5000;

/**
 * How often the grace window re-reads whether the run has ended. Small enough that a
 * cell which surrenders promptly - the overwhelming majority - is reported stopped
 * essentially at once rather than waiting out a coarse tick.
 */
const INTERRUPT_POLL_MS = 25;

function interruptGraceMs(): number {
	return envMs('CELLAR_KERNEL_INTERRUPT_GRACE_MS', DEFAULT_INTERRUPT_GRACE_MS);
}

/**
 * The idle window is the ONE knob that may be disabled outright. This branch exists
 * because the old watchdog aborted real work, and even the redesigned probe surfaced
 * several distinct false-positive shapes over a single review, so an explicit escape
 * hatch is cheap insurance for a user who hits a residual one: what it forgoes -
 * freeing a queue slot when the kernel is genuinely gone - is already recoverable by
 * the manual Restart control the abort message points to. So an EXPLICIT "0" disables
 * the per-run liveness watchdog entirely (`WATCHDOG_DISABLED`), matching the semantics
 * of its neighbour `CELLAR_KERNEL_IDLE_TIMEOUT=0` (which disables culling). Empty,
 * unset, non-numeric, and negative all still fall back to the default exactly as
 * before - unlike `probeTimeoutMs`, a 0 probe TIMEOUT would be a meaningless footgun,
 * so `envMs` keeps rejecting non-positive values as typos for every other knob.
 */
const WATCHDOG_DISABLED = 0;
function kernelIdleTimeoutMs(): number {
	if (process.env.CELLAR_KERNEL_IDLE_TIMEOUT_MS === '0') return WATCHDOG_DISABLED;
	return envMs('CELLAR_KERNEL_IDLE_TIMEOUT_MS', DEFAULT_KERNEL_IDLE_TIMEOUT_MS);
}

/**
 * A liveness verdict for a kernel we are awaiting a reply from.
 *   `alive`   - provably executing: the run is healthy, re-arm and let it run.
 *   `dead`    - provably gone: abort (this is the wedge the watchdog exists to clear).
 *   `suspect` - the reply can no longer reach us ('disconnected'), or we are connected
 *               and the kernel is not running our cell: needs strikes.
 *   `unknown` - the probe failed or timed out with a socket that is still connected or
 *               reconnecting, or the socket is mid-reconnect: PROVES NOTHING, so it
 *               never aborts.
 */
type ProbeVerdict = 'alive' | 'dead' | 'suspect' | 'unknown';

/**
 * A verdict plus the complete sentence describing it. Each path states only what its
 * own reading established and nothing more - the abort message is this sentence, not a
 * shared prefix pasted in front of a fragment. A `disconnected` socket in particular
 * may NOT claim the cell stopped running: we lost the socket, so on a healthy kernel
 * the cell is very likely still running, and asserting otherwise would be the same
 * confidently-wrong report ("no activity for 900s") this watchdog exists to retire.
 */
type ProbeResult = { verdict: ProbeVerdict; message: string };

/**
 * Probe a kernel's liveness OUT OF BAND, while its shell channel is blocked.
 *
 * The signal is the Jupyter server's own REST view of the kernel
 * (`GET /api/kernels/<id>` via `KernelAPI.getKernelModel`). This is the ONLY
 * usable one, verified empirically against a real sidecar running a blocking
 * `time.sleep` cell:
 *   - REST answers in ~3-5ms with `execution_state: 'busy'` while the cell blocks -
 *     it is the SERVER's bookkeeping, so the blocked kernel never gates it;
 *   - a `kernel_info_request` (or any `execute`, `internal:true` included) rides the
 *     SHELL channel and QUEUES behind the running cell - it does not answer until the
 *     cell finishes, so it would read "unresponsive" for precisely the workload this
 *     protects. Never probe with one.
 * `getKernelInfo()`/`listKernels()` cannot serve either: they report the LOCAL
 * `connection.status`, which a stalled websocket freezes at 'busy' forever.
 *
 * A gone kernel is reported by `getKernelModel` as `undefined` (it resolves the 404,
 * it does not throw); a throw means the sidecar itself was unreachable.
 *
 * The probe MUST always settle. `fetch` has no default request timeout, so a sidecar
 * that accepts the connection but never answers (a black-holed socket, a wedged
 * jupyter-server) would leave this pending forever - and because `armWatchdog()` only
 * runs once a probe settles, that would DISARM the watchdog permanently, wedging the
 * very queue slot it exists to free. So the request carries an abort signal and is
 * raced against `probeTimeoutMs()`, cancelling the hung request rather than leaking
 * its socket. A probe that fails or times out proves nothing about the kernel ON ITS
 * OWN, so it is `unknown` and the watchdog merely keeps CYCLING - EXCEPT when the
 * socket has also reached 'disconnected' (see `probeFailureVerdict`).
 *
 * The caller may pass its own `AbortController` so the request is cancelled the moment
 * the run settles, instead of holding a socket for the rest of the probe timeout.
 *
 * Note a kernel PROCESS death is not this probe's case: `jupyter_server` autorestarts
 * it, and `abortActiveRuns(…, 'kernel_autorestart')` already settles the run.
 */
async function probeKernelLiveness(
	kernel: KernelConnection,
	controller: AbortController = new AbortController()
): Promise<ProbeResult> {
	let model: { execution_state?: string } | undefined;
	const timeoutMs = probeTimeoutMs();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timedOut = new Promise<typeof PROBE_TIMED_OUT>((resolve) => {
			timer = setTimeout(() => {
				controller.abort();
				resolve(PROBE_TIMED_OUT);
			}, timeoutMs);
			// Like the watchdog itself, this must never keep the Node process alive.
			timer.unref?.();
		});
		const settled = await Promise.race([
			KernelAPI.getKernelModel(kernel.id, makeSettings(controller.signal)).then((m) => ({ model: m })),
			timedOut
		]);
		if (settled === PROBE_TIMED_OUT) {
			return probeFailureVerdict(kernel, `the liveness probe timed out after ${timeoutMs}ms`);
		}
		model = settled.model;
	} catch (err) {
		return probeFailureVerdict(kernel, `the liveness probe failed (${(err as Error)?.message ?? err})`);
	} finally {
		if (timer) clearTimeout(timer);
	}
	if (!model) {
		return {
			verdict: 'dead',
			message:
				'The kernel is gone from the Jupyter server (shut down or culled), so it is no longer running this cell; run aborted.'
		};
	}
	const state = model.execution_state;
	if (state === 'dead') {
		return {
			verdict: 'dead',
			message:
				'The Jupyter server reports the kernel process as dead, so it is no longer running this cell; run aborted.'
		};
	}
	// The server still HAS the kernel, so the verdict now turns on whether we can still
	// HEAR it. Exactly two paths below may accrue a strike, and each is spelled out on
	// its own rather than reached by falling through to a catch-all.
	const socket = kernel.connectionStatus;
	if (socket === 'disconnected') {
		// @jupyterlab exhausted its 7 reconnect attempts, so the reply can never reach us
		// however healthy the kernel is. That is ALL we know: without the socket we cannot
		// see whether the cell is still running, so the message must not claim it stopped.
		return {
			verdict: 'suspect',
			message: `Lost the connection to the kernel (socket 'disconnected'); run abandoned.`
		};
	}
	if (socket === 'connected') {
		if (state === 'busy') {
			return { verdict: 'alive', message: 'The kernel is busy executing.' };
		}
		// Connected, so we WOULD have heard the reply, and the kernel is not running our
		// cell: the reply was lost or never sent. The transport failure the watchdog
		// exists for.
		return {
			verdict: 'suspect',
			message: `The kernel is '${state}', no longer running this cell - its reply was lost; run aborted.`
		};
	}
	// The socket is mid-reconnect ('connecting'): INCONCLUSIVE whatever the kernel's
	// state, so never a strike. @jupyterlab retries 7 times with backoff (~120s) and
	// jupyter_server's `buffer_offline_messages` replays the buffered iopub/shell on
	// reconnect, so a run that rides the blip out really does complete - including one
	// whose cell FINISHED mid-blip, which reads 'idle' here while its `execute_reply`
	// sits buffered for delivery. Convicting either would destroy work the kernel has
	// already done, and report a lost reply that is about to arrive. A socket that is
	// truly dead is not spared: the retries exhaust into 'disconnected' above, which
	// convicts through the normal strike path - recovery is delayed, never lost.
	return {
		verdict: 'unknown',
		message: `The kernel is '${state}' while the connection is '${socket}' (reconnecting).`
	};
}

/**
 * Thrown by `execute()` when a run is aborted before its reply arrives. Three
 * families reach it, and they establish different things (see `abortMessage`):
 * the idle watchdog tripped (`reason: 'idle_watchdog'`); a restart/autorestart/
 * teardown force-aborted the active future (`'kernel_restart'` etc.); or an
 * INTERRUPT escalated, either because the kernel was signalled and did not
 * surrender (`'interrupt_unresponsive'`) or because the signal could not be
 * delivered at all (`'interrupt_undelivered'`) - neither of which is a restart or
 * an observed stop, so the kernel and its namespace may both still be there.
 * The caller (`executeCellRun`) catches it and turns it into an error output;
 * because `execute()` returns control to the caller, the owner's `finally`
 * releases the queue slot — unwedging the notebook. It also means the kernel WAS
 * in hand, so `run.ts` excludes it from the kernel-unavailable inference.
 */
export class KernelExecuteAborted extends Error {
	reason: string;
	constructor(message: string, reason: string) {
		super(message);
		this.name = 'KernelExecuteAborted';
		this.reason = reason;
	}
}

/**
 * The sentence a force-aborted run reports, in the THREE families the abort reasons
 * fall into. Each knows a different thing, and saying more than that is the defect
 * this repo keeps retiring (the watchdog's old "no activity for 900s"):
 *
 *   - INTERRUPT, in two shapes that must not be conflated. `interrupt_unresponsive`:
 *     the kernel WAS signalled and did not surrender within the grace window.
 *     `interrupt_undelivered`: the signal never reached it, so it was never asked -
 *     saying it "did not respond" there is a claim about a request that was never
 *     made. Both know only that Cellar stopped waiting and that the code may well
 *     still be executing up there, so both say exactly that plus the one action
 *     guaranteed to end it, and neither may claim a stop or a restart it never
 *     observed.
 *   - RESTART (`kernel_restart`, `kernel_autorestart`): the kernel really was
 *     restarted, so the awaited reply belongs to a namespace that is gone.
 *   - TEARDOWN (everything else: `kernel_shutdown`, `kernel_culled`,
 *     `notebook_deleted`, `kernel_gone`, `kernel_rebind`, `kernel_restart_failed`):
 *     the kernel this run was waiting on is gone. That is ALL they establish in
 *     common - a cull, a delete and a proven-dead process are not restarts - so the
 *     sentence names no cause beyond it.
 */
function abortMessage(reason: string, { sent = true }: { sent?: boolean } = {}): string {
	if (reason === PROBE_STUCK_REASON) {
		return (
			"Run not started: Cellar's own variable inspection is still running in this kernel and did not stop when " +
			'interrupted, so this code was not executed. Restart the kernel to recover.'
		);
	}
	// An interrupt that stopped a run BEFORE its code was sent - parked on the kernel
	// start, the socket refresh, the Mojo pre-flight or the exec lock - knows MORE than
	// the two sentences below, not less: nothing of this run reached the kernel, so
	// "the kernel may still be executing this code" would be false. A restart or a
	// teardown keeps its own sentence, which is true whichever side of the send it is.
	if (!sent && (reason === INTERRUPT_ABORT_REASON || reason === INTERRUPT_UNDELIVERED_REASON)) {
		return 'Run stopped before it reached the kernel: this code was not executed.';
	}
	if (reason === INTERRUPT_ABORT_REASON) {
		return (
			'Run stopped: the kernel did not respond to the interrupt in time, so Cellar stopped waiting for it. ' +
			'The kernel may still be executing this code - restart it to be certain.'
		);
	}
	if (reason === INTERRUPT_UNDELIVERED_REASON) {
		return (
			'Run stopped: Cellar could not deliver the interrupt to the kernel, so it stopped waiting for this run. ' +
			'The kernel may still be executing this code - restart it to be certain.'
		);
	}
	if (reason === 'kernel_restart' || reason === 'kernel_autorestart') {
		return 'Run aborted: the kernel was restarted.';
	}
	return 'Run aborted: the kernel this run was waiting on is gone.';
}

/**
 * Force-abort every run currently awaiting `nbKernel`'s reply. Each aborted run's
 * `execute()` disposes its future and throws `KernelExecuteAborted`, so the run's
 * OWNER releases its queue slot through its existing `finally` — no second release
 * path. Called from restart / autorestart / teardown, whose kernel change destroys
 * the namespace the awaited reply belonged to (the reply may now never arrive).
 * `clearRunQueue` drops only PENDING runs; this covers the ACTIVE one, so a manual
 * restart actually rescues a wedged run.
 *
 * `only` narrows it to a specific set of runs, still-registered members only. A
 * restart/teardown legitimately wants EVERY run (its kernel change invalidates them
 * all), so that stays the default; an INTERRUPT owns only the runs that were live
 * when it was signalled (see `settleAfterInterrupt`).
 */
function abortActiveRuns(nbKernel: NotebookKernel, reason: string, only?: readonly ActiveRun[]): void {
	const runs = (only ?? [...nbKernel.activeRuns]).filter((run) => nbKernel.activeRuns.has(run));
	if (runs.length === 0) return;
	for (const run of runs) nbKernel.activeRuns.delete(run);
	for (const run of runs) {
		try {
			run.abort(reason);
		} catch {}
	}
}

/**
 * Server settings for @jupyterlab/services.
 *
 * Exported for ONE claim worth pinning: that the returned `WebSocket` is always
 * a usable constructor. See `tests/unit/kernel-websocket-settings.test.ts`.
 */
export function makeSettings(signal?: AbortSignal) {
	const baseUrl = process.env.CELLAR_JUPYTER_URL || 'http://127.0.0.1:8888';
	const token = process.env.CELLAR_JUPYTER_TOKEN || '';
	const wsUrl = baseUrl.replace(/^http/, 'ws');
	return ServerConnection.makeSettings({
		baseUrl,
		wsUrl,
		token,
		// `init` REPLACES @jupyterlab's default rather than merging into it, so its
		// defaults are restated here alongside the caller's optional abort signal.
		init: { cache: 'no-store', credentials: 'same-origin', signal },
		// Node 18+ ships a global `fetch`, so passing it is always a real value.
		fetch: globalThis.fetch,
		// `WebSocket` is NOT the same story, and passing it unconditionally broke
		// every cell run on the Node versions `package.json` `engines` declares.
		// The global WebSocket is **Node 22+** (Node 21 had it behind
		// `--experimental-websocket`; 18 and 20 have none at all), while
		// `Private.makeSettings` spreads `...options` OVER its defaults - so on
		// Node 20 this key arrived as `undefined` and CLOBBERED @jupyterlab's own
		// default, which in Node is the `ws` package it already depends on
		// (`typeof window === 'undefined' ? require('ws') : WebSocket`). Every
		// `new settings.WebSocket(...)` then threw `WebSocket is not a
		// constructor`, so the kernel socket never opened and a cell's output was
		// that message. Invisible for as long as it was: the only layer that boots
		// a kernel is e2e, which had never run in CI, and every dev machine here is
		// on Node 26. Found by the first Linux run of .github/workflows/e2e.yml.
		//
		// So OMIT the key rather than passing undefined: on Node 22+ the global is
		// used exactly as before, and below it @jupyterlab falls back to `ws`.
		...(globalThis.WebSocket ? { WebSocket: globalThis.WebSocket } : {})
	});
}

/** What `future.dispose()` rejects a still-unanswered `kernel_info_request` with. */
const CANCELED_KERNEL_INFO = 'Canceled future for kernel_info_request message before replies were done';

/**
 * Keep a restart from crashing the server through @jupyterlab's connect-time
 * `kernel_info_request`.
 *
 * Each time a socket opens, @jupyterlab calls `this.requestKernelInfo()` and chains on
 * it with `void p.then(sendPendingOnce)`, with no rejection handler. `restart()` and a
 * server-side autorestart dispose every in-flight future, which rejects a request still
 * unanswered with `CANCELED_KERNEL_INFO`. `requestKernelInfo` swallows that only when
 * the whole connection is disposed. Otherwise nothing handles the rejection, and Node
 * exits on it, taking every kernel with it.
 *
 * It is not rare. About 1 restart in 15 under load, the reconnect's own request gets no
 * reply. The restart still succeeds because `restartKernelNow` re-asks, but the lost
 * request stays pending in the connection until the NEXT restart disposes it.
 *
 * So every connection gets a `requestKernelInfo` that turns exactly that rejection into
 * a promise that never settles. A canceled request has no reply to wait for, and never
 * settling keeps @jupyterlab's own flow as it was: `sendPendingOnce` still runs from its
 * failsafe timer, never early in the middle of a restart. Every other rejection still
 * reaches the caller. Cellar's own caller, the restart's re-ask, never awaits it.
 */
function absorbCanceledKernelInfo(kernel: KernelConnection): KernelConnection {
	if (typeof kernel.requestKernelInfo !== 'function') return kernel;
	const request = kernel.requestKernelInfo.bind(kernel);
	kernel.requestKernelInfo = () =>
		request().catch((err: unknown) => {
			if (err instanceof Error && err.message === CANCELED_KERNEL_INFO) return new Promise<never>(() => {});
			throw err;
		});
	return kernel;
}

/** The shared KernelManager, created on first use. */
async function getManager(): Promise<KernelManager> {
	if (!manager) {
		manager = new KernelManager({ serverSettings: makeSettings() });
		// Every connection the manager makes - `startNew` goes through `connectTo` too -
		// is guarded before its socket can open. See `absorbCanceledKernelInfo`.
		// Feature-guarded so a mock manager without `connectTo` is a harmless no-op.
		if (typeof manager.connectTo === 'function') {
			const connectTo = manager.connectTo.bind(manager);
			manager.connectTo = (options) => absorbCanceledKernelInfo(connectTo(options));
		}
		// Detect idle-culled kernels. The sidecar's MappingKernelManager culls a
		// kernel that has been idle past `cull_idle_timeout` (configured in
		// bin/cellar.js); when it does, the kernel vanishes from the server's running
		// list. The KernelManager polls that list (~10s) and fires `runningChanged`,
		// so we reconcile our Map against it: any kernel we hold that is gone
		// server-side was culled and must be torn down (card drops, epoch bumped, so
		// its cells correctly read "not run this session"). Feature-guarded so a mock
		// manager without the signal (unit tests) is a harmless no-op.
		manager.runningChanged?.connect?.(() => reconcileCulledKernels());
	}
	await manager.ready;
	return manager;
}

/**
 * Each running kernel's last activity (epoch ms), as the server's last poll
 * reported it, keyed by kernel id. A kernel that vanishes is gone from the list
 * by the time `runningChanged` fires, so its last reading is kept here to tell an
 * idle cull from a stop Cellar cannot explain (`classifyVanishedKernel`).
 */
const lastActivityById = new Map<string, number>();

/**
 * The idle timeout the launcher gave the sidecar's culler, or null when culling
 * is off. Read from the same environment with the same parser as `bin/cellar.js`.
 */
function cullIdleTimeoutSeconds(): number | null {
	return kernelCullPolicy(process.env)?.timeoutSeconds ?? null;
}

/**
 * Reconcile the kernel Map against the server's live running list: any kernel we
 * still hold whose connection is no longer running server-side was culled (idle
 * shutdown) or otherwise stopped outside Cellar - tear it down so its card drops
 * and its epoch is invalidated, and record the loss so the notebook says why its
 * variables are gone. Driven by the KernelManager's `runningChanged` poll. Safe
 * to call repeatedly: `teardownKernel` is idempotent (it removes the Map entry
 * synchronously), so a repeated poll can't double-process. A still-booting kernel
 * (null connection) is skipped - it isn't in the running list yet by our own
 * doing, not a cull.
 */
function reconcileCulledKernels(): void {
	const mgr = manager;
	if (!mgr || typeof mgr.running !== 'function') return;
	const liveIds = new Set<string>();
	try {
		for (const model of mgr.running()) {
			liveIds.add(model.id);
			const at = model.last_activity ? Date.parse(model.last_activity) : NaN;
			if (Number.isFinite(at)) lastActivityById.set(model.id, at);
		}
	} catch {
		return; // a transient poll error must never tear kernels down
	}
	for (const nbKernel of [...kernels.values()]) {
		const conn = nbKernel.connection;
		if (!conn) continue; // still starting — not a cull
		if (liveIds.has(conn.id)) continue; // still alive server-side
		const loss = classifyVanishedKernel({
			lastActivity: lastActivityById.get(conn.id) ?? null,
			idleTimeoutSeconds: cullIdleTimeoutSeconds(),
			now: Date.now()
		});
		logWarn(
			'kernel',
			loss.kind === 'culled'
				? `kernel for ${nbKernel.nbPath} was culled by the sidecar after ${loss.idleTimeoutSeconds}s idle; namespace cleared`
				: `kernel for ${nbKernel.nbPath} is no longer running on the Jupyter server; namespace cleared`
		);
		recordKernelLoss(nbKernel.nbPath, loss);
		void teardownKernel(nbKernel, 'kernel_culled', { alreadyGone: true }).then(publishKernelStatus);
	}
	for (const id of [...lastActivityById.keys()]) if (!liveIds.has(id)) lastActivityById.delete(id);
}

/**
 * Open a new session epoch for a notebook's kernel: bump its id from the global
 * counter, reset its exec count, and drop its widgets. Called on a fresh start
 * and on every restart/rebind/autorestart. Only THIS kernel's widgets are cleared
 * (by comm id) so restarting notebook A never wipes notebook B's live bars.
 */
function beginSession(nbKernel: NotebookKernel): void {
	nbKernel.sessionId = ++sessionCounter;
	nbKernel.execsThisSession = 0;
	// A fresh namespace advertises nothing until `initKernel` decides again: the env
	// is set by an injected snippet, so it dies with the namespace that held it.
	nbKernel.databricksRuntime = null;
	// The %%mojo magic lives in the namespace too (`import mojo.notebook` registers
	// it), so a new session has none until a mojo cell asks for it again.
	nbKernel.mojoSetup = null;
	nbKernel.stuckProbe = null;
	// A fresh namespace has no widgets: drop this kernel's progress/interactive
	// models and forget their comms so a send can never target a dead model.
	const commIds = [...nbKernel.widgetComms.keys()];
	nbKernel.widgetComms.clear();
	resetWidgets(commIds);
}

/**
 * Register the ipywidgets comm target on a freshly-connected kernel. ipywidgets
 * (tqdm bars AND interactive controls) push their state over comm channels on
 * target `jupyter.widget`; we receive it into the widget store and — for
 * interactive widgets — send interaction BACK through the stored comm (see
 * `sendWidgetComm`). Registered once per kernel connection: a plain
 * `restart()`/autorestart keeps the connection (and thus the target), while a
 * rebind builds a new connection and re-runs this via `startKernel()`. Comms land
 * in THIS kernel's `widgetComms` map so a send targets the right kernel.
 *
 * The initial `comm_open` state and every `comm_msg` update are dynamic Jupyter
 * wire payloads (`content.data`), narrowed here to the widget shape.
 */
function registerWidgetComm(nbKernel: NotebookKernel, kernel: KernelConnection): void {
	try {
		kernel.registerCommTarget('jupyter.widget', (comm, msg) => {
			const commId = comm.commId;
			// Keep the comm so a browser interaction can send an update/click back to
			// the model living in the kernel.
			nbKernel.widgetComms.set(commId, comm);
			const openState = (msg.content?.data ?? {}) as { state?: Record<string, unknown> };
			openWidget(nbKernel.nbPath, commId, openState.state ?? {});
			// An Output widget may already name a capture target in its opening state.
			if (openState.state && 'msg_id' in openState.state) setOutputCapture(commId, openState.state.msg_id);
			comm.onMsg = (m: KernelMessage.ICommMsgMsg) => {
				const d = (m.content?.data ?? {}) as { method?: string; state?: Record<string, unknown> };
				// Regular `update`s (a Python-side value change, an observer firing, an
				// `interact` re-run repopulating an Output widget) sync into the store.
				// ipywidgets 8's `echo_update` — the kernel echoing back a value the
				// frontend just set — is deliberately ignored: applying it while the
				// user is still dragging a slider would snap the thumb backward, and the
				// optimistic local update already reflects the change.
				if (d.method === 'update') {
					updateWidget(commId, d.state ?? {});
					// An Output widget publishes/clears its capture target via `msg_id`;
					// track it so the iopub router (below) knows where to route captured
					// outputs. This lands before any captured output message arrives (it is
					// an earlier iopub message), so ordering is safe.
					if (d.state && 'msg_id' in d.state) setOutputCapture(commId, d.state.msg_id);
				}
			};
			comm.onClose = () => {
				nbKernel.widgetComms.delete(commId);
				closeWidget(commId);
			};
		});
	} catch (err) {
		// A widget target that fails to register must never break kernel bring-up;
		// widgets just won't render.
		const message = err instanceof Error ? err.message : String(err);
		logWarn('kernel', `ipywidgets comm target not registered: ${message}`);
	}
}

/**
 * Register the `cellar.control` comm target on a freshly-connected kernel: the
 * channel a Cellar magic uses to ask the SERVER to act on this notebook's kernel.
 * Currently one op, `restart` (from `%restart_python`), which runs a managed
 * `restartKernel(nbPath)` for THIS notebook — the closure captures `nbKernel`, so
 * the restart targets the right kernel and never another notebook's.
 *
 * Registered once per kernel connection (like `registerWidgetComm`): a plain
 * `restart()`/autorestart keeps the connection and thus this target, while a
 * rebind builds a new connection and re-runs this via `getKernel()`.
 */
function registerControlComm(nbKernel: NotebookKernel, kernel: KernelConnection): void {
	try {
		kernel.registerCommTarget(CONTROL_COMM_TARGET, (comm, msg) => {
			handleControlData(nbKernel, msg.content?.data);
			comm.onMsg = (m: KernelMessage.ICommMsgMsg) => handleControlData(nbKernel, m.content?.data);
		});
	} catch (err) {
		// A control target that fails to register must never break kernel bring-up;
		// %restart_python just won't reach the server (it prints its friendly line and
		// the comm open is dropped).
		const message = err instanceof Error ? err.message : String(err);
		logWarn('kernel', `cellar control comm target not registered: ${message}`);
	}
}

/**
 * Act on a `cellar.control` payload. `restart` runs a managed restart of the
 * calling notebook's kernel, DEFERRED until the kernel is next idle: the restart
 * request arrives as an iopub `comm_open` WHILE the `%restart_python` cell is still
 * executing, and tearing the process down mid-run would reject that run's future
 * (surfacing a spurious error on the cell). Jupyter emits the kernel's `idle`
 * status only AFTER the cell's `execute_reply`, so waiting for idle guarantees the
 * run has completed (and its `run:end` published) before we restart. A bounded
 * fallback covers the pathological "no idle ever arrives" case.
 */
function handleControlData(nbKernel: NotebookKernel, data: unknown): void {
	const op = controlOp(data);
	if (op === 'debug') {
		// The debugger hook reports where pdb stopped. Only the running user run
		// listens; a report with no listener (a probe, or a run already over) is
		// dropped.
		const state = parseDebugState(data);
		if (state) nbKernel.debugListener?.(state);
		return;
	}
	if (op === 'debug_end') {
		nbKernel.debugListener?.(null);
		return;
	}
	if (op !== 'restart') return;
	const kernel = nbKernel.connection;
	if (!kernel) return;
	logInfo('kernel', `%restart_python requested for ${nbKernel.nbPath}`);
	void whenIdle(kernel).then(() => {
		// Guard against a rebind/teardown that replaced the connection while we waited:
		// only restart if this is still the notebook's live kernel.
		if (kernels.get(nbKernel.nbPath) !== nbKernel) return;
		return restartKernel(nbKernel.nbPath);
	}).catch((err: unknown) => {
		const message = err instanceof Error ? err.message : String(err);
		logError('kernel', `%restart_python restart failed for ${nbKernel.nbPath}: ${message}`);
	});
}

/**
 * Resolve once the kernel is idle: immediately if it already is, otherwise on its
 * next `idle` status. A bounded timeout resolves anyway so a caller can never hang
 * forever on a kernel that stops reporting status. The one-shot listener always
 * disconnects itself, so it never leaks.
 */
function whenIdle(kernel: KernelConnection, timeoutMs = 10000): Promise<void> {
	if (kernel.status === 'idle') return Promise.resolve();
	return new Promise<void>((resolve) => {
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			try {
				kernel.statusChanged.disconnect(handler);
			} catch {}
			clearTimeout(timer);
			resolve();
		};
		const handler: StatusListener = (_sender, status) => {
			if (status === 'idle') finish();
		};
		const timer = setTimeout(finish, timeoutMs);
		kernel.statusChanged.connect(handler);
	});
}

/**
 * Convert a raw iopub output message to an nbformat output object (the same shape
 * `execute()` emits), or null for a message type that isn't a rendered output.
 */
function iopubToNbformat(msg: KernelMessage.IIOPubMessage): Record<string, unknown> | null {
	const t = msg.header.msg_type;
	const c = msg.content as Record<string, unknown>;
	switch (t) {
		case 'stream':
			return { output_type: 'stream', name: c.name, text: c.text };
		case 'display_data':
			return { output_type: 'display_data', data: c.data, metadata: c.metadata ?? {} };
		case 'execute_result':
			return { output_type: 'execute_result', data: c.data, metadata: c.metadata ?? {}, execution_count: c.execution_count ?? null };
		case 'error':
			return { output_type: 'error', ename: c.ename, evalue: c.evalue, traceback: c.traceback };
		default:
			return null;
	}
}

/**
 * Route iopub outputs captured by an `Output` widget. An Output widget (built by
 * `interact`/`interactive`) captures every output whose `parent_header.msg_id`
 * matches the `msg_id` it published, INSTEAD of syncing them over its comm — so
 * a plain comm listener never sees them. This connects to the kernel's raw iopub
 * stream, and for a message whose parent is a registered capture target, appends
 * it to that Output widget's `outputs` (or honors its `clear_output`). This is
 * what makes `interact`'s result area update live as the user drives the control.
 * Registered once per connection, alongside `registerWidgetComm`.
 */
function registerWidgetOutputCapture(kernel: KernelConnection): void {
	try {
		kernel.iopubMessage.connect((_sender, msg: KernelMessage.IIOPubMessage) => {
			const parentId = msg.parent_header && 'msg_id' in msg.parent_header ? (msg.parent_header as { msg_id?: string }).msg_id : undefined;
			const commId = outputCommForMsg(parentId);
			if (!commId) return;
			if (msg.header.msg_type === 'clear_output') {
				clearWidgetOutput(commId, !!(msg.content as { wait?: boolean }).wait);
				return;
			}
			const output = iopubToNbformat(msg);
			if (output) appendWidgetOutput(commId, output);
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logWarn('kernel', `ipywidgets output capture not registered: ${message}`);
	}
}

/**
 * Send a `comm_msg` to an open widget model — the return direction that makes
 * interactive widgets work. `{method:'update', state:{<trait>:<value>}}` sets a
 * trait (a slider's `value`, a dropdown's `index`), so ipywidgets updates the
 * Python model and fires its `observe`/`interact` callbacks; `{method:'custom',
 * content:{event:'click'}}` is a Button press, firing its `on_click` handlers.
 * Any resulting trait/output changes flow back through the receive path above.
 *
 * Comm ids are globally unique per session, so the comm is looked up across every
 * notebook's kernel. Throws when the comm is unknown (widget from a dead session /
 * never opened) so the API route can answer with a clear error rather than
 * silently dropping it.
 */
export function sendWidgetComm(commId: string, data: Record<string, unknown>): void {
	let comm: Kernel.IComm | undefined;
	for (const nbKernel of kernels.values()) {
		comm = nbKernel.widgetComms.get(commId);
		if (comm) break;
	}
	if (!comm) throw new Error(`no live widget comm for ${commId}`);
	// Fire-and-forget: a comm_msg has no shell reply to await, and the kernel's
	// response (changed traits, new Output) arrives asynchronously over iopub. The
	// payload is a plain JSON object; cast to the comm API's JSON value type.
	comm.send(data as unknown as Parameters<typeof comm.send>[0]);
}

/** Absolute paths of the notebooks that currently have a live kernel entry. */
export function loadedNotebookPaths(): string[] {
	return [...kernels.keys()];
}

/**
 * Snapshot of every live per-notebook kernel — one card per entry in the
 * Kernels sidebar. Drives `/api/kernel` and the `kernel:status` SSE broadcast.
 * The workspace-relative `path` is the id the browser matches tabs on. Every
 * entry is a kernel Cellar is running: a notebook that never ran a cell has NO
 * entry (its "not started" card is built from the open tab instead). A booting
 * kernel (connection not yet resolved) reads `starting` with a null session so
 * its card appears the instant the first run is requested.
 */
export function listKernels(): KernelListEntry[] {
	const out: KernelListEntry[] = [];
	for (const [abs, nbKernel] of kernels) {
		const conn = nbKernel.connection;
		const status: KernelStatus = conn ? conn.status : 'starting';
		out.push({
			path: workspaceRelative(abs),
			name: conn?.name || 'python3',
			// A map entry IS a kernel (booting or up), so its card is never "not started".
			started: true,
			id: conn?.id ?? null,
			status,
			session_id: conn ? nbKernel.sessionId : null,
			busy: status === 'busy',
			memoryRss: conn?.id ? (kernelMemory.get(conn.id) ?? null) : null
		});
	}
	return out;
}

/**
 * Kernel-status broadcast — deduped, with a coalescing (debounced) fast path.
 *
 * The Kernels sidebar reflects a start / busy / idle / restart / shutdown by
 * reading a full `kernel:status` snapshot (like `queue:changed`, no `seq`, so a
 * missed one self-heals). Two problems this layer solves:
 *   1. REDUNDANCY — the internal-probe / startup-injection busy/idle flurry, and
 *      repeated lifecycle calls, would each fan the SAME snapshot out to every open
 *      tab. `emitKernelStatus` skips a snapshot byte-identical to the last one sent,
 *      so an unchanged status never fans out. Seeding a fresh tab is independent
 *      (the SSE route calls `listKernels()` on connect; the client replays the last
 *      snapshot to a late in-tab subscriber), so a skipped duplicate is always safe.
 *   2. BURSTS — a single run produces several flips (busy → … → idle). The
 *      high-frequency path (`scheduleKernelStatus`, used by the `statusChanged`
 *      handler and user-run boundaries) COALESCES a burst into one trailing
 *      broadcast that captures the final state.
 */
let lastStatusSnapshot: string | null = null;
let statusDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/** Debounce window for the coalesced status path (ms). Overridable so tests drive it. */
function statusDebounceMs(): number {
	const raw = process.env.CELLAR_KERNEL_STATUS_DEBOUNCE_MS;
	if (raw == null || raw === '') return 80;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : 80;
}

/** Fan the current kernel list out, unless it is byte-identical to the last one sent. */
function emitKernelStatus(): void {
	const kernelList = listKernels();
	const snapshot = JSON.stringify(kernelList);
	if (snapshot === lastStatusSnapshot) return; // nothing changed — no fan-out
	lastStatusSnapshot = snapshot;
	publishGlobal({ type: 'kernel:status', kernels: kernelList });
}

/**
 * Broadcast the kernel list NOW (deduped). Used by lifecycle transitions
 * (start / restart / shutdown / cull / rebind) — infrequent single events that
 * should reach tabs promptly. Cancels any pending coalesced broadcast, since this
 * one already carries the change.
 */
export function publishKernelStatus(): void {
	if (statusDebounceTimer) {
		clearTimeout(statusDebounceTimer);
		statusDebounceTimer = null;
	}
	emitKernelStatus();
}

/**
 * Broadcast the kernel list soon, coalescing a burst into ONE trailing message.
 * The high-frequency path: the `statusChanged` handler's user-run busy/idle flips
 * and the end-of-run boundary. A pending broadcast absorbs further calls and
 * captures the latest snapshot when it fires, so a run's flurry of flips collapses
 * to a single wire message.
 */
function scheduleKernelStatus(): void {
	if (statusDebounceTimer) return; // one already queued — it captures the latest state at fire time
	statusDebounceTimer = setTimeout(() => {
		statusDebounceTimer = null;
		emitKernelStatus();
	}, statusDebounceMs());
	// Never keep the Node process alive just to flush a status snapshot.
	statusDebounceTimer.unref?.();
}

/**
 * Per-kernel resident memory (bytes), keyed by Jupyter `kernel.id`, refreshed by a
 * background poller while any kernel is alive. `listKernels()`/`getKernelInfo()`
 * read from here so they stay synchronous; the poller samples RSS out-of-band (see
 * `kernelMemory.ts`) and fans a fresh `kernel:status` snapshot when a reading moves.
 * Values are rounded to whole MiB so a stable idle kernel's tiny RSS jitter does not
 * churn the deduped status broadcast.
 */
const kernelMemory = new Map<string, number>();
const MB = 1024 * 1024;
let memoryPollTimer: ReturnType<typeof setInterval> | null = null;

/** Poll cadence for the RSS sampler (ms). Cheap: one `ps` scan, off the run path. */
function memoryPollMs(): number {
	return envMs('CELLAR_KERNEL_MEMORY_POLL_MS', 4000);
}

/** Every live kernel's `id → absolute path`, for kernels whose connection resolved. */
function liveKernelIds(): Map<string, string> {
	const out = new Map<string, string>();
	for (const [abs, nbKernel] of kernels) {
		const id = nbKernel.connection?.id;
		if (id) out.set(id, abs);
	}
	return out;
}

/**
 * One memory sample: read RSS for every live kernel, update `kernelMemory`, and
 * broadcast if anything changed. Self-stops the timer when no kernel remains. A
 * transient `ps` failure keeps the last readings and retries next tick.
 */
async function pollKernelMemory(): Promise<void> {
	const ids = liveKernelIds();
	if (ids.size === 0) {
		stopMemoryPolling();
		if (kernelMemory.size > 0) {
			kernelMemory.clear();
			publishKernelStatus();
		}
		return;
	}
	let sample: Map<string, number>;
	try {
		sample = await sampleKernelMemory(ids.keys());
	} catch {
		return; // ps unavailable this tick — hold the last readings, try again
	}
	let changed = false;
	for (const id of ids.keys()) {
		const bytes = sample.get(id);
		const rounded = bytes == null ? null : Math.round(bytes / MB) * MB;
		const prev = kernelMemory.get(id) ?? null;
		if (rounded == null) {
			if (prev != null) {
				kernelMemory.delete(id);
				changed = true;
			}
		} else if (rounded !== prev) {
			kernelMemory.set(id, rounded);
			changed = true;
		}
	}
	// Drop readings for kernels that vanished between ticks.
	for (const id of [...kernelMemory.keys()]) {
		if (!ids.has(id)) {
			kernelMemory.delete(id);
			changed = true;
		}
	}
	if (changed) publishKernelStatus();
}

/** Start the RSS poller if not already running, and take one prompt sample. */
function ensureMemoryPolling(): void {
	if (memoryPollTimer) return;
	memoryPollTimer = setInterval(() => void pollKernelMemory(), memoryPollMs());
	// Never keep the Node process alive just to sample memory.
	memoryPollTimer.unref?.();
	void pollKernelMemory();
}

function stopMemoryPolling(): void {
	if (memoryPollTimer) {
		clearInterval(memoryPollTimer);
		memoryPollTimer = null;
	}
}

/**
 * Shut a single notebook's kernel down: terminate the process and REMOVE its
 * entry (its card drops from the sidebar), unlike `restartKernel` which keeps
 * the process/entry and only clears the namespace. The document and MCP session
 * are untouched; the notebook lazily gets a fresh kernel on its next run.
 * Shutting down a notebook that never started is a no-op FOR THE KERNEL - but
 * not for a chat run, which holds no kernel and so is the ordinary state of a
 * chat-only notebook. Its child is aborted here, ABOVE the early return, exactly
 * as `interruptKernel` and `restartKernel` do: the abort inside `teardownKernel`
 * is unreachable from a notebook that never started one.
 */
export async function shutdownKernel(nbPath?: string | null) {
	const abs = resolveNb(nbPath);
	abortChatRuns(abs);
	const nbKernel = kernels.get(abs);
	if (!nbKernel) return { status: 'not_started', id: null, session_id: null };
	await teardownKernel(nbKernel, 'kernel_shutdown');
	publishKernelStatus();
	return { status: 'not_started', id: null, session_id: null };
}

/**
 * Kernel startup injection: activate matplotlib's inline backend so a Figure
 * renders as an `image/png` in the display bundle instead of falling back to its
 * `<Figure …>` text repr — exactly what a classic notebook's `%matplotlib
 * inline` does, but without the user typing it. Runs silently (no history, no
 * broadcast) and is a no-op when matplotlib/ipykernel's inline backend is not
 * installed (it ships with ipykernel, but we guard anyway). Must run on every
 * fresh start AND after a restart(), which clears the namespace and backend.
 */
const STARTUP_CODE = [
	'try:',
	"    get_ipython().run_line_magic('matplotlib', 'inline')",
	'except Exception:',
	'    pass'
].join('\n');

/**
 * Kernel startup injection: register a Cellar display formatter for pandas
 * DataFrame/Series that emits a bounded, structured payload under our own
 * mimetype `application/vnd.cellar.dataframe+json` — column names + dtypes, a
 * capped page of rows, and the true row/column counts. The frontend renders that
 * payload as an interactive data grid (sort / filter / paginate) instead of the
 * static text/HTML repr; a bare `df` in a cell "just works", like pandas'
 * `_repr_html_` but ours.
 *
 * The payload is bounded (MAX_ROWS × MAX_COLS) so a million-row DataFrame never
 * lands in the output (nor the DOM); the grid shows "first N of TOTAL". Values
 * are serialized with pandas' own `to_json(orient='split')` (deterministic —
 * NaN→null, dates→ISO, numpy scalars→native, anything else via `default_handler`)
 * so an identical re-run yields an identical payload. Cellar's clean-on-save
 * strips this mimetype from the persisted `.ipynb`, so it never bloats the file
 * or dirties git; it is a purely live render of the output. pandas' text/plain
 * and text/html reprs are untouched, so a bare `df` degrades gracefully anywhere
 * the mimetype isn't understood.
 *
 * Spark DataFrames are deliberately NOT auto-collected: a bare `df` must not
 * trigger a hidden distributed job. Use `.toPandas()` (or the Databricks table
 * preview, which already does `.limit(N).toPandas()`) to get the grid.
 *
 * Guarded end-to-end: no pandas, an old IPython, or any failure is a silent
 * no-op. Must run on every fresh start AND after a restart (which drops the
 * registration along with the namespace).
 */
const DATAFRAME_FORMATTER_CODE = [
	'def _cellar_register_df_formatter():',
	'    try:',
	'        import json as _json',
	'        from IPython.core.formatters import BaseFormatter',
	'        from traitlets import Unicode, ObjectName',
	'    except Exception:',
	'        return',
	'    _ip = get_ipython()',
	'    if _ip is None:',
	'        return',
	"    _MIME = 'application/vnd.cellar.dataframe+json'",
	'    _MAX_ROWS = 500',
	'    _MAX_COLS = 100',
	// A MultiIndex column/row label arrives here as a tuple (and, once it has been
	// through `to_json`, as a list). Flatten it with ' / ' - the separator
	// `$lib/dataframeHtml` already uses for a flattened MultiIndex ROW label, so a
	// LIVE frame and the same frame RE-OPENED from its saved `_repr_html_` show the
	// same header. Before this the live grid showed python's tuple repr,
	// `('A', 'x')`. A scalar is returned untouched, so a plain frame's payload is
	// byte-identical and a numeric index label stays a number for the grid's sort.
	'    def _cellar_flat(_v):',
	'        if isinstance(_v, (list, tuple)):',
	"            return ' / '.join(str(_p) for _p in _v)",
	'        return _v',
	'    def _payload(_df):',
	'        _total_rows = int(_df.shape[0])',
	'        _total_cols = int(_df.shape[1])',
	'        _sub = _df.iloc[:_MAX_ROWS, :_MAX_COLS]',
	"        _split = _json.loads(_sub.to_json(orient='split', date_format='iso', default_handler=str))",
	'        try:',
	'            _idx_name = None if _sub.index.name is None else str(_sub.index.name)',
	'        except Exception:',
	'            _idx_name = None',
	'        return {',
	"            'columns': [str(_cellar_flat(_c)) for _c in _sub.columns],",
	"            'dtypes': [str(_t) for _t in _sub.dtypes],",
	"            'index': [_cellar_flat(_i) for _i in _split.get('index', [])],",
	"            'index_name': _idx_name,",
	"            'data': _split.get('data', []),",
	"            'total_rows': _total_rows,",
	"            'total_cols': _total_cols,",
	"            'shown_rows': int(_sub.shape[0]),",
	"            'shown_cols': int(_sub.shape[1]),",
	"            'truncated_rows': _total_rows > _MAX_ROWS,",
	"            'truncated_cols': _total_cols > _MAX_COLS,",
	'        }',
	'    try:',
	'        _fmts = _ip.display_formatter.formatters',
	'        if _MIME not in _fmts:',
	'            class _CellarDFFormatter(BaseFormatter):',
	'                format_type = Unicode(_MIME)',
	"                print_method = ObjectName('_repr_cellar_df_')",
	'                _return_type = (dict, str)',
	'            _fmts[_MIME] = _CellarDFFormatter(parent=_ip.display_formatter)',
	'        import pandas as _pd',
	'        _fmts[_MIME].for_type(_pd.DataFrame, _payload)',
	'        _fmts[_MIME].for_type(_pd.Series, lambda _s: _payload(_s.to_frame()))',
	'    except Exception:',
	'        pass',
	'_cellar_register_df_formatter()',
	'del _cellar_register_df_formatter'
].join('\n');

/**
 * Best-effort: after a kernel restart has re-established a notebook's namespace,
 * ask the Databricks layer to rebuild that notebook's `spark`/`w` session against
 * the same profile+cluster it had before (a no-op if it had none). Detached and
 * error-swallowing so it can NEVER block or break the restart. Loaded dynamically
 * to keep databricks.ts's dependency on this module one-directional (no import
 * cycle) - the reconnect is a pure side effect, not part of the restart's result.
 */
async function reconnectDatabricksAfterRestart(nbPath: string): Promise<void> {
	try {
		const { reconnectAfterKernelRestart } = await import('./databricks');
		await reconnectAfterKernelRestart(nbPath);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logWarn('kernel', `Databricks reconnect after restart of ${nbPath} errored: ${message}`);
	}
}

/**
 * Whether a notebook is bound to a Databricks cluster (a live session OR a kept
 * reconnect intent). Read at kernel-start time to scope the
 * `DATABRICKS_RUNTIME_VERSION` injection to connected notebooks. Loaded
 * dynamically to keep databricks.ts's dependency on this module one-directional
 * (no import cycle); a failure degrades to "not bound" so kernel bring-up is never
 * broken by it.
 */
async function databricksNotebookBound(nbPath: string): Promise<boolean> {
	try {
		const { databricksBound } = await import('./databricks');
		return databricksBound(nbPath);
	} catch {
		return false;
	}
}

/** The NotebookKernel that owns this live connection, if any (small linear scan). */
function nbKernelForConnection(kernel: KernelConnection): NotebookKernel | undefined {
	for (const nb of kernels.values()) if (nb.connection === kernel) return nb;
	return undefined;
}

/**
 * Thrown by `runSilent` when its request was never ACKNOWLEDGED - see `ackTimeoutMs`.
 * The one `runSilent` failure that is not swallowed, because it is not a failed
 * injection but a kernel that cannot be reached, which bring-up must not paper over.
 */
class StartupCodeUnanswered extends Error {}

async function runSilent(
	kernel: KernelConnection,
	code: string,
	{ locked = false, ackTimeoutMs = 0 }: { locked?: boolean; ackTimeoutMs?: number } = {}
): Promise<void> {
	// A silent injection is still a `requestExecute` on the wire, so it MUST take the
	// kernel's exec lock like every other execute — two in flight at once wedge a run's
	// `future.done` (see NotebookKernel.execChain). This covers the paths that bypass
	// `execute()`: startup/autorestart re-injection (`initKernel`) and the live-kernel
	// project-root toggle (`applyProjectRootToLiveKernels`). During a fresh start the
	// lock is uncontended (no user run can execute until `getKernel` resolves); after
	// an autorestart it waits behind the just-aborted run's release. Best-effort: if
	// the connection isn't tracked yet, fall through unlocked rather than block bring-up.
	// `locked` means the CALLER already holds this kernel's exec lock (`restartKernel`
	// holds it across the whole restart); taking it again would queue behind itself.
	//
	// `ackTimeoutMs` bounds how long the kernel may take to ACKNOWLEDGE the request -
	// any message whose parent it is, in practice the iopub `busy` its shell publishes
	// the moment it picks the request up. Only the acknowledgement is bounded, never the
	// run: an acknowledged injection is demonstrably executing and may take as long as
	// its imports take. What this catches is the request that never reached the shell -
	// MEASURED after a restart under load: the reconnect handshake answered, and the
	// injection sent a millisecond later got no reply of any kind, so its `future.done`
	// (which nothing else bounds) held the exec lock and the restart forever. On a miss
	// the future is disposed and `StartupCodeUnanswered` is thrown for the caller to
	// refuse the kernel. The healthy path waits on nothing extra: the acknowledgement is
	// observed as it arrives.
	const nbKernel = locked ? undefined : nbKernelForConnection(kernel);
	const release = nbKernel ? await acquireExecLock(nbKernel) : null;
	const watch = ackTimeoutMs > 0 ? watchReplies(kernel) : null;
	try {
		const future = kernel.requestExecute({
			code,
			silent: true,
			store_history: false,
			stop_on_error: false,
			// Nobody can answer Cellar's own code: a stdin request must fail at once.
			allow_stdin: false
		});
		const msgId = (future as { msg?: { header?: { msg_id?: string } } }).msg?.header?.msg_id;
		if (watch?.answered && msgId) {
			watch.track(msgId);
			const acknowledged = await Promise.race([
				watch.answered,
				future.done.then(
					() => true,
					() => true
				),
				delay(ackTimeoutMs).then(() => false)
			]);
			if (!acknowledged) {
				try {
					future.dispose();
				} catch {
					/* already disposed */
				}
				throw new StartupCodeUnanswered(
					`it did not acknowledge Cellar's startup code (no reply of any kind within ${ackTimeoutMs}ms of sending it)`
				);
			}
		}
		await future.done;
	} catch (err) {
		// A failed startup injection must never break kernel bring-up - but a kernel
		// that never received it is not a failed injection.
		if (err instanceof StartupCodeUnanswered) throw err;
	} finally {
		watch?.dispose();
		release?.();
	}
}

async function initKernel(
	nbKernel: NotebookKernel,
	kernel: KernelConnection,
	{ locked = false, ackTimeoutMs = 0 }: { locked?: boolean; ackTimeoutMs?: number } = {}
): Promise<void> {
	const { nbPath } = nbKernel;
	// Every injection below is PYTHON. A non-Python kernel gets none of them - sent
	// to one, they error at best and wedge it at worst - and keeps only the cwd
	// verification, asked in its own language.
	if (nbKernel.kernelLanguage !== 'python') {
		await verifyKernelCwd(nbKernel, kernel, { locked, timeoutMs: ackTimeoutMs });
		return;
	}
	// Coalesce every startup injection into ONE round-trip in front of the first
	// user result. Each block is independently guarded (a matplotlib/pandas/IPython
	// failure degrades to a no-op) and defines-then-`del`s its own private temp
	// names, so they compose cleanly as consecutive top-level statements — running
	// them as one silent exec, rather than four serial `execute_reply`s, gets the
	// kernel ready sooner without dropping anything they establish. Runs on every
	// fresh start AND after a restart/autorestart (which clears the namespace, the
	// matplotlib backend, the DataFrame formatter, the magic, and sys.path).
	const parts: string[] = [];
	// FIRST: advertise a Databricks runtime (set DATABRICKS_RUNTIME_VERSION) so a
	// notebook's `IS_DATABRICKS`-gated code takes its `dbutils.widgets` path - set
	// before every other injected snippet AND before the user's first import (the
	// gate is import-time). The order is load-bearing for the injections too, not
	// just for user code: `WIDGETS_SHIM_CODE` below reads this same env var to
	// decide whether to point `databricks.sdk.runtime.dbutils` at Cellar's shim
	// (see widgetsShim.ts), so the env IS that decision and must already be set.
	// Default OFF (the sidebar's Runtime toggle is the opt-in,
	// and the only thing that restarts the kernel for it), and additionally scoped to
	// notebooks BOUND to a Databricks cluster so a purely-local kernel is never told
	// it is on Databricks; an explicit env override can force it. Re-read here so a
	// restart of a bound notebook re-applies it - which is exactly the "restart to
	// apply" contract the toggle relies on. What is decided here is RECORDED on the
	// session (`databricksRuntime`), because it is the only place that knows what this
	// namespace was actually started with - the preference can change afterwards, and
	// the sidebar must report the kernel, not the preference.
	if (injectDatabricksRuntime(await databricksNotebookBound(nbPath))) {
		const version = databricksRuntimeVersion();
		nbKernel.databricksRuntime = version;
		parts.push(databricksRuntimeEnvCode(version));
	}
	parts.push(
		// matplotlib inline backend → Figures emit image/png, not their text repr.
		STARTUP_CODE,
		// The Cellar DataFrame/Series display formatter (interactive grid mimetype).
		DATAFRAME_FORMATTER_CODE,
		// The native `dbutils.widgets` shim (Databricks-style parameter widgets on
		// any kernel; value-only silent degrade when ipywidgets is absent).
		WIDGETS_SHIM_CODE,
		// The %restart_python line magic (managed restart via the control comm).
		RESTART_MAGIC_CODE,
		// The pdb hook that reports where the debugger stopped (see debugHook.ts).
		DEBUGGER_HOOK_CODE
	);
	// Add the project root to sys.path so a notebook in any subfolder can import
	// project modules (and the `.py` module the export writes at the root). Gated by
	// the per-workspace setting (default ON) and re-read here so a restart /
	// autorestart re-applies the current choice. Idempotent — never inserts a
	// duplicate (see projectRoot.ts).
	//
	// "The project root" is the root this kernel's PROCESS was started at: the
	// notebook's declared `metadata.cellar.root` when it has one, else the workspace
	// (unchanged, the default). Read off the session rather than the document so it
	// can never disagree with the process's real cwd — see `codeRoot`.
	if (addProjectRootToPath()) parts.push(projectRootAddCode(nbKernel.codeRoot));
	await runSilent(kernel, parts.join('\n\n'), { locked, ackTimeoutMs });
	await verifyKernelCwd(nbKernel, kernel, { locked, timeoutMs: ackTimeoutMs });
}

/**
 * Run `code` silently and return what it printed to stdout (trimmed).
 *
 * The sibling of `runSilent` for the steps whose ANSWER matters rather than only
 * their effect. Same exec-lock discipline — two `requestExecute` in flight on one
 * kernel wedge a run's `future.done` — and the same best-effort stance on the
 * lock; unlike `runSilent` it does NOT swallow failures, because a probe that
 * could not run must not read as a probe that agreed.
 *
 * `timeoutMs` bounds the wait and returns `null` when it elapses — for a caller
 * that sits IN FRONT OF a user run and therefore must not be able to hang it (see
 * `ensureMojoMagic`). It bounds BOTH waits, not only the kernel's reply: the exec
 * lock is taken through `beginExecLock` so the wait FOR OUR TURN is raced against
 * the same bound. Bounding only `future.done` left the whole point unmet — a
 * predecessor that holds the lock for minutes (a Databricks `CONNECT_CODE` on a
 * cold cluster) parked the caller here, in front of a run that has already emitted
 * `run:start` and is registered with no abort path yet, which is exactly the wedge
 * the bound exists to prevent. Giving up hands the chain on only once the
 * PREDECESSOR finishes (`execute()`'s rule), so no successor can put a second
 * `requestExecute` on the wire beside it. The default 0 keeps the unbounded
 * behaviour for the startup callers, whose kernel is freshly built and whose
 * answer nothing is waiting on.
 *
 * It is ONE WALL-CLOCK BUDGET for the whole call, started before the lock wait and
 * reused for the reply — never a fresh `delay(timeoutMs)` per race, which spent the
 * bound TWICE and made the real worst case ~2x what the knob advertises (a
 * predecessor holding the lock for nearly the whole window followed by a silent
 * kernel). That window is precisely the un-abortable state this exists to close, so
 * the advertised bound and the reachable one have to be the same number.
 */
async function runCapture(
	kernel: KernelConnection,
	code: string,
	{ timeoutMs = 0, locked = false }: { timeoutMs?: number; locked?: boolean } = {}
): Promise<string | null> {
	// The single budget: started HERE, before anything can wait, and awaited by both
	// races below so the two together can never exceed `timeoutMs`.
	const budget = timeoutMs > 0 ? delay(timeoutMs).then(() => false as const) : null;
	// `locked`: the caller already holds the exec lock (see `runSilent`).
	const nbKernel = locked ? undefined : nbKernelForConnection(kernel);
	const lock = nbKernel ? beginExecLock(nbKernel) : null;
	if (lock) {
		if (budget) {
			const ourTurn = await Promise.race([lock.ready.then(() => true as const), budget]);
			if (!ourTurn) {
				void lock.ready.then(lock.release, lock.release);
				return null;
			}
		} else {
			await lock.ready;
		}
	}
	try {
		const future = kernel.requestExecute({ code, silent: true, store_history: false, stop_on_error: false, allow_stdin: false });
		let out = '';
		future.onIOPub = (msg) => {
			const content = msg.content as { name?: string; text?: string };
			if (msg.header.msg_type === 'stream' && content?.name === 'stdout') out += content.text ?? '';
		};
		// A bounded caller gets a settled answer OR null, and never a held lock: on
		// timeout the future is DISPOSED here rather than merely abandoned, which is
		// what lets the `finally` release the per-kernel exec lock. Abandoning it
		// instead would leave the lock held for as long as the kernel stays silent, so
		// the very next `execute()` would park behind it - i.e. the caller's bound
		// would buy nothing. Disposing drops a reply that may still arrive, which is
		// the right trade for a SILENT probe and is what `execute()`'s own watchdog
		// abort already does. `timeoutMs = 0` (the default) keeps the original
		// unbounded behaviour for the startup callers, whose kernel is freshly built.
		if (budget) {
			const settled = await Promise.race([future.done.then(() => true as const), budget]);
			if (!settled) {
				future.dispose();
				return null;
			}
		} else {
			await future.done;
		}
		return out.trim();
	} finally {
		lock?.release();
	}
}

/** `setTimeout` as a promise, unref'd so a pending bound can never hold the process open. */
function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		if (typeof t.unref === 'function') t.unref();
	});
}

/**
 * For a root OUTSIDE the workspace, prove the kernel really is running there —
 * and FAIL THE START if it is not.
 *
 * The feature's core promise ("a declared root never silently degrades") is
 * enforced against the filesystem by `resolveRootDir`, but reaching an external
 * worktree at all depends on jupyter's `to_os_path` NOT containment-checking the
 * kernel-start `path`, i.e. on an ABSENCE in an upstream library. If that ever
 * changes, `cwd_for_path` walks up and the kernel starts in the workspace — every
 * import then silently resolves from the wrong branch, which is exactly the bug
 * this feature exists to remove. One comparison at startup turns that from a
 * silent wrong answer into a loud refusal.
 *
 * Realpath on BOTH sides deliberately: the workspace (and so a `../sibling`
 * resolved from it) is a lexical path, while Python reports the resolved one —
 * on macOS `/tmp/ws` vs `/private/tmp/ws`. Comparing raw would fail every
 * `mkdtemp` workspace.
 *
 * Scoped to `worktree` roots: a workspace-internal root reaches the kernel the
 * way it always has, and this leaves that path byte-for-byte as it was. A probe
 * that cannot answer (no output, a kernel that raised) is NOT treated as a
 * mismatch — refusing on an unverifiable reading would fail starts for a reason
 * nothing observed.
 */
/** The realpath'd cwd, printed on one line, asked in each kernel's own language. */
const CWD_PROBE_CODE: Record<KernelLanguage, string> = {
	python: 'import os as _c_os\nprint(_c_os.path.realpath(_c_os.getcwd()))\ndel _c_os',
	rust: 'println!("{}", std::env::current_dir().and_then(std::fs::canonicalize).map(|p| p.display().to_string()).unwrap_or_default());'
};

async function verifyKernelCwd(
	nbKernel: NotebookKernel,
	kernel: KernelConnection,
	{ locked = false, timeoutMs = 0 }: { locked?: boolean; timeoutMs?: number } = {}
): Promise<void> {
	if (nbKernel.codeRootKind !== 'worktree') return;
	const expected = realpathOrSelf(nbKernel.codeRoot);
	let actual = '';
	try {
		actual =
			(await runCapture(kernel, CWD_PROBE_CODE[nbKernel.kernelLanguage], { locked, timeoutMs })) ?? '';
	} catch {
		// The probe itself failed to run; see the header — silence is not disagreement.
		return;
	}
	if (!actual || actual === expected) return;
	throw new Error(
		`Kernel for ${nbKernel.nbPath} started in ${JSON.stringify(actual)}, but its declared code root is ${JSON.stringify(expected)}. ` +
			`Refusing the start rather than running this notebook against the wrong checkout — imports would silently resolve from there. ` +
			`Check that the root directory still exists, or clear the notebook's root to run at the workspace root.`
	);
}

/**
 * Return a connection to a just-started kernel whose SHELL channel is PROVEN to answer,
 * replacing the connection when it does not.
 *
 * The failure this exists for, reproduced under CPU contention and in CI: the
 * websocket opens, iopub traffic flows, and yet the `kernel_info_request` @jupyterlab
 * sends on connect gets no reply - and neither does anything sent after it on that
 * connection. @jupyterlab's own answer is a single 3s failsafe that flushes the queued
 * messages anyway (its source carries a FIXME saying a retry would be better), so the
 * startup injection was sent into a dead shell pipe and its `future.done` never
 * settled. Nothing bounds that await - no run is registered yet, so the idle watchdog
 * cannot see it - and the user's run sat in `getKernel` until the client gave up.
 *
 * So nothing is sent until the connection has answered `kernel.info` (resolved by that
 * very reply). One that does not answer within `handshakeTimeoutMs()` of opening is
 * disposed - which closes only the socket, never the kernel - and replaced by
 * `mgr.connectTo`, which mints a NEW client id and therefore brand-new server-side
 * ZMQ sockets, rather than `reconnect()`, which would reuse the same identities. It is
 * safe precisely because it runs before anything else is attached to the connection.
 * After `HANDSHAKE_ATTEMPTS` it shuts the kernel down and throws, so the start fails
 * with a reason instead of hanging. A connection that exposes no `info` promise has nothing to verify and is
 * returned as is.
 */
async function awaitShellHandshake(
	mgr: KernelManager,
	first: KernelConnection,
	nbPath: string
): Promise<KernelConnection> {
	let kernel = first;
	for (let attempt = 1; ; attempt++) {
		if (!(kernel.info && typeof (kernel.info as Promise<unknown>).then === 'function')) return kernel;
		const answered = await shellAnswers(kernel, handshakeTimeoutMs());
		if (answered) return kernel;
		if (attempt >= HANDSHAKE_ATTEMPTS) {
			// Refuse the start rather than park the run forever, and never leave the
			// Python process behind: the map entry is dropped by the caller's
			// `startPromise.catch`, so nothing else would ever reap it.
			try {
				await kernel.shutdown();
			} catch {
				/* the process may already be gone; the refusal below is what matters */
			}
			kernel.dispose();
			throw new Error(
				`the kernel for ${nbPath} started, but it did not answer on its shell channel over ${HANDSHAKE_ATTEMPTS} fresh connections ` +
					`(no kernel_info_reply within ${handshakeTimeoutMs()}ms of each connection opening). Run the cell again to start a new kernel.`
			);
		}
		logWarn(
			'kernel',
			`kernel for ${nbPath}: connection opened but its shell never answered kernel_info; replacing the connection (attempt ${attempt + 1} of ${HANDSHAKE_ATTEMPTS})`
		);
		const model = { id: kernel.id, name: kernel.name };
		kernel.dispose();
		kernel = mgr.connectTo({ model });
	}
}

/**
 * Whether `kernel`'s shell answers: waits for the websocket to open, then races the
 * connect-time `kernel_info_reply` against `timeoutMs`. A connection that gives up
 * (`disconnected`) or is disposed answers false. The bound starts only once the socket
 * is open, so a slow kernel BOOT (the server holds the websocket until the kernel is
 * alive) is never mistaken for a dead shell.
 *
 * `reply` is the promise that connect-time reply settles. For a FRESH connection that
 * is `kernel.info`; after a RESTART it cannot be, because `kernel.info` is a one-shot
 * that the connection's FIRST reply already resolved, so it reads "answered" forever -
 * `restartKernel` passes `watchConnectHandshake`'s promise instead.
 *
 * `resend`, when given, re-asks every `KERNEL_INFO_RESEND_MS` until an answer lands.
 * The restart path needs it because ONE unanswered request is not proof of a silent
 * shell there: MEASURED, about 1 restart in 15 under a busy poller loses the reconnect's
 * request outright - the kernel never logs it, while every later message is answered
 * (it goes out before jupyter_server's link to the new process is up; @jupyterlab's own
 * source carries a FIXME saying it should retry). Waiting on that one request refused
 * restarts of healthy kernels. A healthy reply arrives well inside the first interval,
 * so re-asking costs the healthy path nothing.
 */
async function shellAnswers(
	kernel: KernelConnection,
	timeoutMs: number,
	reply: Promise<unknown> = kernel.info,
	resend?: () => void
): Promise<boolean> {
	const opened = await new Promise<boolean>((resolve) => {
		const status = kernel.connectionStatus;
		if (status === 'connected' || status === undefined) return resolve(true);
		if (status === 'disconnected' || kernel.isDisposed) return resolve(false);
		const onChange = (_sender: unknown, next: string) => {
			if (next === 'connecting') return;
			kernel.connectionStatusChanged.disconnect(onChange);
			resolve(next === 'connected');
		};
		kernel.connectionStatusChanged.connect(onChange);
	});
	if (!opened) return false;
	// A reply that reports an error is still a reply: the shell is alive.
	const timer = resend ? setInterval(resend, KERNEL_INFO_RESEND_MS) : undefined;
	timer?.unref?.();
	try {
		return await Promise.race([reply.then(() => true, () => true), delay(timeoutMs).then(() => false)]);
	} finally {
		if (timer) clearInterval(timer);
	}
}

/** How often `shellAnswers` re-asks a post-restart shell that has not answered yet. */
const KERNEL_INFO_RESEND_MS = 250;

/**
 * Watch `kernel` for a REPLY to a request sent from now on. A request counts when it
 * is sent with type `requestType`, or when its id is handed to `track`; a reply counts
 * when it is received with type `replyType` (any type when omitted) and its PARENT is
 * one of those requests. `answered` resolves on the first such reply; `dispose`
 * detaches. Keying on the parent id is what keeps a late message from the kernel being
 * replaced from ever vouching for its successor. A connection that exposes no
 * `anyMessage` signal has nothing to watch and yields `answered: null` - the same
 * stance `awaitShellHandshake` takes on a missing `info`.
 */
function watchReplies(
	kernel: KernelConnection,
	{ requestType, replyType }: { requestType?: string; replyType?: string } = {}
): { answered: Promise<true> | null; track: (msgId: string) => void; dispose: () => void } {
	if (!kernel.anyMessage || typeof kernel.anyMessage.connect !== 'function')
		return { answered: null, track: () => {}, dispose: () => {} };
	const sent = new Set<string>();
	let resolve!: (v: true) => void;
	const answered = new Promise<true>((r) => (resolve = r));
	const onMessage = (_sender: unknown, { msg, direction }: Kernel.IAnyMessageArgs) => {
		if (direction === 'send') {
			if (requestType && msg.header.msg_type === requestType) sent.add(msg.header.msg_id);
		} else if (
			(!replyType || msg.header.msg_type === replyType) &&
			sent.has((msg.parent_header as { msg_id?: string } | undefined)?.msg_id ?? '')
		)
			resolve(true);
	};
	kernel.anyMessage.connect(onMessage);
	return {
		answered,
		track: (msgId) => void sent.add(msgId),
		dispose: () => {
			try {
				kernel.anyMessage.disconnect(onMessage);
			} catch {
				/* the connection is already gone */
			}
		}
	};
}

/**
 * Watch `kernel` for the `kernel_info_reply` to a `kernel_info_request` sent from now
 * on - i.e. the one @jupyterlab sends each time its socket (re)connects, which a
 * `restart()` does. Reading the reply @jupyterlab already asks for costs the healthy
 * path nothing: no extra message goes on the wire, and nothing we send could reach the
 * kernel sooner anyway, because @jupyterlab itself holds every other message until that
 * same reply arrives.
 */
function watchConnectHandshake(kernel: KernelConnection) {
	return watchReplies(kernel, { requestType: 'kernel_info_request', replyType: 'kernel_info_reply' });
}

/** `realpathSync` where possible, else the path itself. */
function realpathOrSelf(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

/**
 * Apply the "add workspace root to sys.path" setting to every LIVE kernel now, so
 * toggling it takes effect without a restart: ON inserts the root into each
 * running namespace's `sys.path`, OFF removes it. Kernels still starting are
 * skipped (their `connection` is null) — they pick up the current setting from
 * `initKernel` once up. The store must be updated BEFORE this is called so a
 * kernel finishing start mid-apply reads the new value. Idempotent.
 */
export async function applyProjectRootToLiveKernels(enabled: boolean): Promise<void> {
	// Per kernel, not once for the workspace: a kernel started for a notebook that
	// declares a code root has THAT directory on its `sys.path`, so toggling the
	// setting off must remove the path it actually inserted. `codeRoot` is the
	// workspace root for every notebook that declares none, so the single-root case
	// is unchanged.
	const live = [...kernels.values()].filter((k) => k.connection !== null && k.kernelLanguage === 'python');
	await Promise.all(
		live.map((k) =>
			runSilent(
				k.connection as KernelConnection,
				enabled ? projectRootAddCode(k.codeRoot) : projectRootRemoveCode(k.codeRoot)
			)
		)
	);
}

/**
 * Start (or reuse) the kernel for notebook `nbPath`. Lazy: the kernel does not
 * exist until a notebook's first run. If the Map already holds an entry, its
 * cached start promise is returned; otherwise a fresh kernel process is started,
 * initialized (matplotlib + dataframe formatter + widget wiring), and cached.
 */
/** The kernelspec each kernel language is started under. */
const KERNELSPEC_NAME: Record<KernelLanguage, string> = { python: 'python3', rust: RUST_KERNEL_NAME };

function getKernel(nbPath: string): Promise<KernelConnection> {
	const existing = kernels.get(nbPath);
	if (existing) return existing.startPromise;

	// The notebook's declared code root, resolved BEFORE anything is registered: an
	// unusable declaration (missing directory, a file, outside the workspace) throws
	// here, so no half-built entry is left in the Map and the run reports the real
	// cause. Refusing is deliberate — jupyter would silently walk a bad path up to
	// `root_dir` and run the notebook against the workspace it declined. Null (no
	// declaration) is the default and sends no `path` at all, exactly as before.
	const root = notebookRoot(nbPath);
	// Which kernel this notebook runs on, read once and fixed for the process's life.
	const kernelLanguage = notebookKernelLanguage(getNotebookLanguage(nbPath));

	const nbKernel: NotebookKernel = {
		nbPath,
		startPromise: undefined as unknown as Promise<KernelConnection>,
		connection: null,
		sessionId: 0,
		execsThisSession: 0,
		codeRoot: root?.dir ?? workspaceRoot(),
		codeRootKind: root?.kind ?? null,
		kernelLanguage,
		databricksRuntime: null,
		mojoSetup: null,
		userRuns: 0,
		statusHandler: null,
		widgetComms: new Map(),
		activeRuns: new Set(),
		refreshInFlight: null,
		execChain: Promise.resolve(),
		stuckProbe: null,
		pendingInput: null,
		debugListener: null
	};

	nbKernel.startPromise = (async () => {
		const mgr = await getManager();
		// A notebook with no declared root sends the SAME request it always did (no
		// `path` field), so the kernel keeps inheriting the sidecar's cwd = the
		// workspace. A declared root rides along as `path`: jupyter_server resolves it
		// under its `root_dir` (the workspace) via `cwd_for_path` and spawns the kernel
		// process there.
		//
		// The cast is required, not sloppiness: @jupyterlab types `IKernelOptions` as
		// `Partial<Pick<IModel,'name'>>` — it models no `path` — while the REST layer
		// simply `JSON.stringify`s whatever it is given, and the Jupyter server reads
		// `model.get("path")`. Going through `mgr.startNew` (rather than a raw fetch)
		// keeps the connection registered with the shared manager, which is what the
		// idle-cull reconciliation and `runningChanged` depend on.
		//
		// `apiPath`, never `dir`: an ABSOLUTE path is not "the same thing more
		// precisely" here, it is actively wrong — `to_os_path` strips the leading
		// slash and joins it onto `root_dir`, so `/Users/x/repo` becomes
		// `<ws>/Users/x/repo`, which does not exist, and `cwd_for_path` then walks
		// UP and starts the kernel somewhere else entirely. The `..`-relative form
		// escapes cleanly and is returned verbatim (see server/notebookRoot.ts).
		//
		// A Rust kernel's spec is written (or refused) right here, before the start
		// that reads it: a missing Evcxr throws `RustKernelMissing`, which the run
		// renders as an install instruction, and installing it later needs no restart.
		// A Python kernel's spec is rewritten here when its kernel.json has gone, so
		// a deleted spec costs nothing instead of failing every start until restart.
		if (kernelLanguage === 'rust') ensureRustKernelspec();
		else ensurePythonKernelspec();
		const name = KERNELSPEC_NAME[kernelLanguage];
		const startOptions = (root ? { name, path: root.apiPath } : { name }) as KernelAPI.IKernelOptions;
		// Nothing may be sent until the shell has answered - see `awaitShellHandshake`.
		const kernel = await awaitShellHandshake(mgr, await mgr.startNew(startOptions), nbPath);
		// A teardown that landed while the process was starting (a language switch that
		// crosses kernels, a code-root change, a delete) removed this entry while
		// `connection` was still null, so it had nothing to shut down. Nothing else
		// holds this process now, so it is shut down here rather than left running
		// unregistered for the life of the sidecar.
		if (kernels.get(nbPath) !== nbKernel) {
			try {
				await kernel.shutdown();
			} catch {
				/* the process may already be gone */
			}
			throw new Error(`kernel for ${nbPath} was torn down while it was starting`);
		}
		nbKernel.connection = kernel;
		// Run every comm on the kernel's MAIN shell, not a per-comm-target subshell
		// (@jupyterlab/services' default under ipykernel 7). Cellar serializes runs
		// anyway, so it gains nothing from subshells — and a comm subshell is actively
		// harmful here: opening one issues a `create_subshell_request` whose future
		// `restart()` cancels, and @jupyterlab rejects that future WITHOUT an awaiter,
		// crashing the Node process (an unhandled rejection). `%restart_python` opens a
		// comm and then restarts, so it would hit this every time; a widget open racing
		// a restart hits the same latent trap. Disabling subshells removes it entirely
		// and matches classic-Jupyter comm behavior. Must be set before any comm opens.
		try {
			kernel.commsOverSubshells = CommsOverSubshells.Disabled;
		} catch {
			// Older @jupyterlab/services without the property: nothing to disable.
		}
		beginSession(nbKernel);
		// ipywidgets and `%restart_python` are ipykernel features; no other kernel
		// opens these comms, so nothing is registered for one.
		if (kernelLanguage === 'python') {
			// Register before any user code runs so a widget `comm_open` is never missed.
			registerWidgetComm(nbKernel, kernel);
			registerWidgetOutputCapture(kernel);
			// The control channel `%restart_python` signals the server on.
			registerControlComm(nbKernel, kernel);
		}
		// A kernel that dies is restarted by jupyter_server behind our back, which
		// clears the namespace without any Cellar call. Catch that too, so a cell
		// stamped before the crash never reads as "ran this session" after it.
		// Our own restart() reports 'restarting', not 'autorestarting', so this
		// cannot double-bump restartKernel().
		//
		// The identity guard is load-bearing: a late emission from an OUTGOING
		// kernel must not bump the epoch of the one that replaced it, which would
		// wrongly demote cells that legitimately ran in the new session.
		//
		// Re-injecting the startup code keeps parity with restartKernel(): an
		// autorestart clears the namespace AND the matplotlib backend.
		nbKernel.statusHandler = (_sender, status) => {
			if (nbKernel.connection !== kernel) return;
			// Fan a flip out only when it can matter to a user:
			//   - a lifecycle transition (restarting / autorestarting / dead / …)
			//     always broadcasts;
			//   - a plain busy/idle flip broadcasts only while a USER run is in flight,
			//     so two notebooks running at once still show their own busy cards
			//     independently — but a flip caused solely by an internal probe
			//     (inspect/variables) or a startup injection (userRuns === 0) is
			//     suppressed, never flickering a card nor fanning out to every tab.
			// The broadcast is coalesced so a run's flurry of flips collapses to one.
			const isBusyIdle = status === 'idle' || status === 'busy';
			if (!isBusyIdle || nbKernel.userRuns > 0) scheduleKernelStatus();
			if (status !== 'autorestarting') return;
			logWarn('kernel', `kernel for ${nbPath} died and was autorestarted; namespace cleared`);
			recordKernelLoss(nbPath, { kind: 'died', at: Date.now() });
			beginSession(nbKernel);
			// The active run's reply will never arrive (the process died and was replaced),
			// so force-abort it — otherwise its queue slot never frees. Then drop pending
			// (submitted against the namespace that is now gone; see clearRunQueue).
			abortActiveRuns(nbKernel, 'kernel_autorestart');
			clearRunQueue(nbPath, 'kernel_autorestart');
			// Re-inject the startup code, THEN best-effort re-establish a Databricks
			// session if this notebook had one (both after the namespace is fresh).
			// Detached so a jupyter-driven autorestart is never blocked by either.
			void initKernel(nbKernel, kernel)
				.then(() => reconnectDatabricksAfterRestart(nbPath))
				// An autorestart is jupyter's doing, not a start we can refuse, so a
				// failure here (including the code-root cwd verification disagreeing
				// about the replacement process) is LOGGED rather than swallowed — it
				// is the only trace of a namespace that came back rooted elsewhere.
				.catch((err: unknown) => logWarn('kernel', `post-autorestart init for ${nbPath} failed: ${err instanceof Error ? err.message : String(err)}`));
		};
		kernel.statusChanged.connect(nbKernel.statusHandler);
		try {
			await initKernel(nbKernel, kernel);
		} catch (err) {
			// The one thing in `initKernel` that may legitimately refuse is the code-root
			// cwd verification, and a refused start must not leave its Python process
			// behind: the map entry is dropped by the `startPromise.catch` below, so
			// nothing would ever reap it. Best-effort, then rethrow the real reason.
			//
			// The listener comes off FIRST, as every other teardown path does
			// (`teardownKernel`): `nbKernel.connection` still points at this kernel and
			// the map entry outlives the shutdown, so a status flip emitted while the
			// process goes away would otherwise fan a `kernel:status` snapshot out to
			// every tab for a kernel that is already refused.
			try {
				if (nbKernel.statusHandler) kernel.statusChanged.disconnect(nbKernel.statusHandler);
			} catch {
				/* already disconnected, or the connection is gone */
			}
			nbKernel.statusHandler = null;
			try {
				await kernel.shutdown();
			} catch {
				/* the process may already be gone; the refusal below is what matters */
			}
			throw err;
		}
		logInfo('kernel', `kernel for ${nbPath} started (session ${nbKernel.sessionId})`);
		// The kernel is up: refresh its card from "starting" to its live status, and
		// begin sampling its resident memory (the poller self-stops when no kernel
		// remains, and is a no-op if already running for another notebook).
		publishKernelStatus();
		ensureMemoryPolling();
		return kernel;
	})();

	kernels.set(nbPath, nbKernel);
	// Surface the booting kernel's card ("starting") the instant its first run is
	// requested, before the connection resolves.
	publishKernelStatus();

	// If startup fails, drop the entry so a later run can retry.
	nbKernel.startPromise.catch((err: unknown) => {
		const message = err instanceof Error ? err.message : String(err);
		logError('kernel', `kernel for ${nbPath} failed to start: ${message}`);
		if (kernels.get(nbPath) === nbKernel) kernels.delete(nbPath);
		// The card that just appeared as "starting" must drop when the boot fails.
		publishKernelStatus();
	});
	return nbKernel.startPromise;
}

/**
 * Free every kernel at or under a workspace path that a sidebar file-management
 * op just deleted — the notebook itself, or (when a folder was deleted) any
 * notebook nested under it. Deleting a notebook must free its Python process, not
 * just its document (`dropDocs` handles the doc). Idempotent: a path with no live
 * kernel is a no-op, matching `dropDocs`. Returns how many kernels were shut down.
 *
 * A chat run under the deleted path is aborted FIRST, before the no-kernel early
 * return below: it holds no kernel, so the victim scan cannot see it, and the
 * caller has already `dropDocs`'d the document - leaving the run streaming into
 * a notebook that no longer exists, at the user's expense and with its next
 * flush reaching a document `loadDoc` will refuse.
 */
export async function shutdownKernelsUnder(deletedPath: string): Promise<number> {
	const deletedAbs = resolveNotebookPath(deletedPath);
	abortChatRunsUnder(deletedAbs, sep);
	// A deleted notebook's loss notice must not greet a new notebook at that path.
	forgetKernelLossesUnder(deletedAbs, sep);
	const prefix = deletedAbs + sep;
	const victims = [...kernels.values()].filter(
		(k) => k.nbPath === deletedAbs || k.nbPath.startsWith(prefix)
	);
	if (victims.length === 0) return 0;
	await Promise.all(victims.map((k) => teardownKernel(k, 'notebook_deleted')));
	publishKernelStatus();
	return victims.length;
}

// Per-notebook restart chain. An overlapping restart waits for the previous one to
// settle (lock released) before issuing its own `restart()`; otherwise it would time
// out waiting on a lock a healthy predecessor still holds and tear that kernel down.
const restartTails = new Map<string, Promise<void>>();

/**
 * Restart notebook `nbPath`'s kernel process (clears ITS namespace) while KEEPING
 * the same connection. Other notebooks' kernels are untouched. Cellar's backend,
 * MCP server, and document are untouched — this is what makes the agent interface
 * kernel-restart-proof. Restarting a notebook that never started is a no-op.
 */
export async function restartKernel(nbPath?: string | null): Promise<RestartResult> {
	const abs = resolveNb(nbPath);
	const prior = restartTails.get(abs);
	const run = prior ? prior.then(() => restartKernelNow(abs)) : restartKernelNow(abs);
	const tail = run.then(
		() => {},
		() => {}
	);
	restartTails.set(abs, tail);
	void tail.then(() => {
		if (restartTails.get(abs) === tail) restartTails.delete(abs);
	});
	return run;
}

type RestartResult = { status: string; id: string | null; session_id: number | null };

async function restartKernelNow(abs: string): Promise<RestartResult> {
	// Drop this notebook's pending runs BEFORE the restart is issued, so nothing can
	// dequeue into the kernel that is about to lose its namespace. A live chat run
	// (which holds no kernel) is aborted too, before the no-kernel early return.
	clearRunQueue(abs, 'kernel_restart');
	abortChatRuns(abs);
	const nbKernel = kernels.get(abs);
	if (!nbKernel) return { status: 'not_started', id: null, session_id: null };
	// Force-abort the ACTIVE run too: `clearRunQueue` drops only pending, so a run
	// stuck awaiting a reply this restart will destroy would keep its slot forever.
	// Its owner's `finally` then frees the slot — this is what makes a manual restart
	// actually rescue a wedged run.
	abortActiveRuns(nbKernel, 'kernel_restart');
	const kernel = await nbKernel.startPromise;
	// CLAIM this kernel's exec lock for the WHOLE restart window, from before the
	// restart is issued until the startup injection has run on the new process. The
	// claim is synchronous, so every execute that arrives from here on - a Variables
	// probe, an agent's run, a completion's `onRunEnd` refresh - queues BEHIND it and
	// reaches the NEW kernel, after its injection.
	//
	// Without it, a restart could hang for as long as ~90s (the idle watchdog's
	// three-strike conviction of the stuck probe), and it did under load: an internal
	// execute that took the lock mid-restart was put on the wire to the DYING kernel -
	// @jupyterlab holds messages while its session reads "restarting", but the old
	// kernel's own `shutdown_reply` overwrites that sentinel, so anything sent after it
	// goes straight out - no reply ever came, and the post-restart injection waited
	// behind it on the lock. The shell of the NEW kernel was answering all along.
	//
	// Everything already holding the lock lets go promptly: `abortActiveRuns` just
	// aborted every run, and `restart()` disposes every other in-flight future
	// (`_clearKernelState`), which settles the silent injections and probes holding it.
	const lock = beginExecLock(nbKernel);
	const handshake = watchConnectHandshake(kernel);
	let restarted = false;
	try {
		try {
			await kernel.restart();
			restarted = true;
		} finally {
			// Once the REST restart is issued the kernel process is restarted and the
			// namespace is cleared, even if the websocket reconnect afterwards rejects.
			// The epoch must be bumped on BOTH paths: it is monotonic and opaque, so an
			// extra bump is harmless, while a missing one leaves cells falsely reading
			// as `ok_session` against a namespace that no longer exists.
			beginSession(nbKernel);
		}
		// Before anything is sent to the new process, prove it can be reached: our turn
		// on the lock, and a shell that answers - the fresh-start guard's question
		// (`shellAnswers`), asked of the reconnect's own kernel_info reply. ONE budget
		// covers both. A shell that never answers used to leave the injection's
		// `future.done` - which nothing bounds - pending forever.
		const deadline = Date.now() + handshakeTimeoutMs();
		const ourTurn = await Promise.race([lock.ready.then(() => true), delay(handshakeTimeoutMs()).then(() => false)]);
		if (!ourTurn) {
			throw new Error(
				`the kernel for ${abs} restarted, but a request sent to it before the restart still held it ${handshakeTimeoutMs()}ms later, so it was shut down. Run a cell to start a new kernel.`
			);
		}
		const resend = () => void kernel.requestKernelInfo().catch(() => {});
		if (
			handshake.answered &&
			!(await shellAnswers(kernel, Math.max(0, deadline - Date.now()), handshake.answered, resend))
		) {
			throw new Error(
				`the kernel for ${abs} restarted, but it did not answer on its shell channel ` +
					`(no kernel_info_reply within ${handshakeTimeoutMs()}ms of reconnecting, asked every ${KERNEL_INFO_RESEND_MS}ms), so it was shut down. Run a cell to start a new kernel.`
			);
		}
		// restart() clears the namespace and the inline-backend config, so re-inject -
		// under the lock this restart already holds. The handshake answering is not the
		// end of it: MEASURED under load, the injection sent right after an answered
		// handshake can still go unacknowledged, and nothing else bounds its
		// `future.done` - so the injection's acknowledgement gets the same window.
		try {
			await initKernel(nbKernel, kernel, { locked: true, ackTimeoutMs: handshakeTimeoutMs() });
		} catch (err) {
			if (!(err instanceof StartupCodeUnanswered)) throw err;
			throw new Error(
				`the kernel for ${abs} restarted and answered on its shell channel, but ${err.message}, so it was shut down. Run a cell to start a new kernel.`
			);
		}
	} catch (err) {
		// A restart that did not come back usable - its shell never answered, or the
		// code-root cwd verification refused the new process - must not leave a kernel
		// behind. `getKernel` handles a refused start the same way, and here the reason
		// is stronger: this entry is ALREADY in the map with a resolved `startPromise`,
		// and `getKernel` short-circuits on an existing entry without re-verifying, so a
		// failure that merely propagated left every later run executing against a kernel
		// that was just refused - or, for a silent shell, parking behind it for good.
		// A `restart()` that itself rejected is left to propagate exactly as before.
		if (restarted) {
			await teardownKernel(nbKernel, 'kernel_restart_failed');
			// `teardownKernel` publishes only the per-notebook `kernel:shutdown`; the
			// sidebar's Kernels cards come from the separate `kernel:status` snapshot, so
			// every other teardown caller publishes it too. Without it a refused restart
			// left a card on screen - with Interrupt/Restart/Shut down enabled - for a
			// kernel that no longer exists.
			publishKernelStatus();
		}
		throw err;
	} finally {
		handshake.dispose();
		// Hand the chain on only once our own turn has come (the `execute()` rule), so a
		// restart that gave up waiting can never put a successor on the wire beside the
		// request it was waiting behind.
		void lock.ready.then(lock.release, lock.release);
	}
	publishKernelStatus();
	// If this notebook had a live Databricks session, rebuild it against the same
	// profile+cluster now the namespace is fresh. Detached (void) so it never blocks
	// the restart from returning; failures degrade to the honest ask-user state.
	void reconnectDatabricksAfterRestart(abs);
	return { status: kernel.status, id: kernel.id, session_id: nbKernel.sessionId };
}

/**
 * Tear a single notebook's kernel down: disconnect its handler, shut the process
 * down, drop its pending queue and widgets, and remove it from the Map. Used by
 * the explicit shutdown control, a per-notebook rebind, and idle-cull
 * reconciliation. Bumps the epoch so any cell stamped before teardown reads as
 * not-this-session, and publishes a per-notebook `kernel:shutdown` event so an
 * open tab refetches its run-status (its cells now read "not run this session").
 *
 * Idempotent: the Map entry is removed synchronously up front, so a concurrent
 * teardown (e.g. a cull poll racing an explicit shutdown) is a no-op the second
 * time. `alreadyGone` skips the REST shutdown call for a kernel the sidecar has
 * already removed (idle cull), disposing our local connection instead.
 */
async function teardownKernel(
	nbKernel: NotebookKernel,
	reason = 'kernel_rebind',
	{ alreadyGone = false }: { alreadyGone?: boolean } = {}
): Promise<void> {
	const { nbPath } = nbKernel;
	if (kernels.get(nbPath) !== nbKernel) return; // already torn down
	kernels.delete(nbPath);
	// The process is going away; abort any run awaiting its reply so its slot frees,
	// then drop pending runs (submitted against a namespace that is about to vanish).
	// Chat runs hold no kernel but are stopped by the same door.
	abortActiveRuns(nbKernel, reason);
	clearRunQueue(nbPath, reason);
	abortChatRuns(nbPath);
	const conn = nbKernel.connection;
	if (conn) {
		try {
			if (nbKernel.statusHandler) conn.statusChanged.disconnect(nbKernel.statusHandler);
		} catch {}
		if (alreadyGone) {
			// The server already removed the kernel; just dispose our dead connection.
			try {
				conn.dispose?.();
			} catch {}
		} else {
			try {
				await conn.shutdown();
			} catch {}
		}
	}
	// The old namespace is gone; bump so its epoch can never read as current, and
	// drop this kernel's widgets from the store. The session that died is captured
	// first so the event can NAME it.
	const deadSession = nbKernel.sessionId;
	beginSession(nbKernel);
	nbKernel.connection = null;
	nbKernel.statusHandler = null;
	// Invalidate this notebook's run-status in every open tab: with no live kernel
	// its cells must read "not run this session". `session_id` is the namespace that
	// died, so a tab's Variables panel clears rows read from exactly that session and
	// never rows a newer kernel of the same notebook produced.
	publish({ type: 'kernel:shutdown', nb: nbPath, reason, session_id: deadSession });
}

/**
 * Rung 1 of the reconnect ladder: refresh a notebook's kernel WebSocket WITHOUT
 * killing the process or clearing its namespace.
 *
 * The bug this closes (`cellar-dead-connection-refresh-x8`): after the watchdog
 * convicts a `disconnected` socket (@jupyterlab's 7 reconnect retries spent), the
 * dead `KernelConnection` stays in the `kernels` map. The kernel PROCESS is still in
 * the server's running list, so `reconcileCulledKernels` won't remove it, and
 * `getKernel` hands that same dead socket to the next run - whose messages sit in
 * @jupyterlab's `_pendingMessages` awaiting a reconnect that can never come. Every
 * later run then silently queues, goes quiet, is convicted again: the notebook is
 * broken until a manual restart.
 *
 * A plain `teardownKernel` is the WRONG fix: a `disconnected` socket does NOT prove
 * the process is dead. On a healthy kernel the user's cell is very likely STILL
 * EXECUTING (the multi-hour Spark job the watchdog exists to protect), and tearing
 * the process down would destroy exactly that work. So this primitive repairs only
 * the TRANSPORT, built on `@jupyterlab/services`' `KernelConnection.reconnect()`
 * (*"refreshes the connection to an existing kernel … does not restart the kernel"*):
 * it rebuilds the websocket to the SAME kernel id and re-flushes pending messages,
 * leaving the namespace and any running cell intact.
 *
 * The one case where the process really is gone is gated out with the watchdog's
 * existing "gone-from-server ⇒ proven dead" rule (`probeKernelLiveness` → `'dead'`):
 * if the server no longer has the kernel, a socket reconnect would hang or reject, so
 * we fall through to `teardownKernel` (rung 3) and let the next run lazily restart.
 *
 * On a successful refresh there is NO epoch bump (the session never changed), so
 * `connectionStatus()` / `ran_this_session` stay correct and a live Databricks
 * `spark`/`w` remains valid. Idempotent + single-flight per notebook, so the two
 * triggers (the watchdog conviction and the run-dispatch defensive check) converge on
 * ONE reconnect - there is deliberately no second reconnect code path.
 *
 * Returns `{refreshed, reason}`:
 *   - `refreshed:true,  reason:'reconnected'`     - socket rebuilt, run again;
 *   - `refreshed:false, reason:'no_kernel'`       - notebook has no kernel (never boot one);
 *   - `refreshed:false, reason:'kernel_gone'`     - process proven dead → torn down (rung 3);
 *   - `refreshed:false, reason:'reconnect_timeout'|'reconnect_failed'` - transport still
 *     down; a later run's defensive check will retry.
 */
export async function refreshKernelConnection(
	nbPath?: string | null
): Promise<{ refreshed: boolean; reason: string }> {
	const abs = resolveNb(nbPath);
	const nbKernel = kernels.get(abs);
	if (!nbKernel) return { refreshed: false, reason: 'no_kernel' };
	// Single-flight: a burst of triggers reconnects once (mirrors `livenessInFlight`).
	if (nbKernel.refreshInFlight) return nbKernel.refreshInFlight;
	const attempt = (async (): Promise<{ refreshed: boolean; reason: string }> => {
		const conn = nbKernel.connection;
		if (!conn) return { refreshed: false, reason: 'no_kernel' };
		// Gate on the server-model liveness check - the SAME "proven dead" rule the
		// watchdog uses. Only a `dead` verdict (the server no longer has the kernel, or
		// reports the process dead) means the process is gone; a `disconnected` socket
		// with a present model is 'suspect', NOT 'dead', so it proceeds to the socket
		// refresh. This is what keeps us from reconnecting to a corpse.
		const probe = await probeKernelLiveness(conn);
		if (kernels.get(abs) !== nbKernel) return { refreshed: false, reason: 'no_kernel' }; // torn down while probing
		if (probe.verdict === 'dead') {
			// The process is genuinely gone: a socket reconnect would hang. Fall through
			// to rung 3 - tear the dead entry down so the next run lazily starts fresh.
			await teardownKernel(nbKernel, 'kernel_gone');
			publishKernelStatus();
			return { refreshed: false, reason: 'kernel_gone' };
		}
		// The server still HAS the kernel (or the probe was merely inconclusive, which
		// killing may never act on): refresh only the transport. Bound the handshake so
		// a stalled reconnect can never leave this pending forever.
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<typeof PROBE_TIMED_OUT>((resolve) => {
			timer = setTimeout(() => resolve(PROBE_TIMED_OUT), reconnectTimeoutMs());
			timer.unref?.();
		});
		try {
			const reconnectP = conn.reconnect();
			// `.then(onOk, onErr)` never rejects, so the race settles cleanly; a late
			// rejection after a timeout win is swallowed below so it never surfaces.
			const outcome = await Promise.race([
				reconnectP.then(
					() => 'reconnected' as const,
					() => 'reconnect_failed' as const
				),
				timedOut
			]);
			if (outcome === PROBE_TIMED_OUT) {
				reconnectP.catch(() => {}); // still pending in the background - don't leak
				logWarn('kernel', `socket refresh for ${abs} timed out; will retry on next run`);
				return { refreshed: false, reason: 'reconnect_timeout' };
			}
			if (outcome === 'reconnected') {
				logInfo('kernel', `refreshed kernel socket for ${abs} (namespace preserved)`);
				return { refreshed: true, reason: 'reconnected' };
			}
			logWarn('kernel', `socket refresh for ${abs} failed; will retry on next run`);
			return { refreshed: false, reason: 'reconnect_failed' };
		} finally {
			clearTimeout(timer);
		}
	})();
	nbKernel.refreshInFlight = attempt;
	try {
		return await attempt;
	} finally {
		if (nbKernel.refreshInFlight === attempt) nbKernel.refreshInFlight = null;
	}
}

/**
 * Rebind onto a freshly-written kernelspec (e.g. after the Settings venv control
 * points the `python3` spec at a different interpreter). A plain `restart()`
 * reuses the kernel's original launch argv, so it would NOT switch interpreters —
 * we must tear the kernel down so the NEXT start re-reads the kernelspec from disk
 * and launches the newly-bound python.
 *
 * With one shared `python3` kernelspec across all notebooks, a venv change affects
 * every kernel — so `rebindKernel()` with NO argument tears down every live kernel
 * (they lazily re-start on their next run under the new interpreter). Passing an
 * `nbPath` rebinds just that one notebook. The connection, MCP session, and
 * documents are untouched.
 */
export async function rebindKernel(nbPath?: string | null) {
	if (nbPath) {
		const nbKernel = kernels.get(resolveNb(nbPath));
		if (!nbKernel) return { status: 'not_started', id: null, session_id: null, rebound: 0 };
		await teardownKernel(nbKernel);
		publishKernelStatus();
		return { status: 'not_started', id: null, session_id: null, rebound: 1 };
	}
	// No arg: a venv change rewrote the shared kernelspec → every kernel must rebind.
	const all = [...kernels.values()];
	await Promise.all(all.map((k) => teardownKernel(k)));
	// Dispose the shared manager so the next start reconnects cleanly under the new
	// spec; it is recreated lazily by getManager().
	try {
		manager?.dispose();
	} catch {}
	manager = null;
	publishKernelStatus();
	return { status: 'not_started', id: null, session_id: null, rebound: all.length };
}

/**
 * Interrupt notebook `nbPath`'s running kernel and STOP its runs. Other notebooks
 * are untouched.
 *
 * "Stop means stop" is a promise, and signalling the kernel alone does not keep it.
 * SIGINT is a REQUEST: python raises KeyboardInterrupt at the next bytecode
 * boundary, which an ordinary cell obeys in milliseconds — but the run only ends
 * when the kernel sends its `execute_reply`, and there are ordinary ways for that
 * never to happen. The old implementation signalled, returned `ok`, and never
 * checked, so in exactly those cases the cell went on reading "running" forever
 * while the tool reported success — the worst of both.
 *
 * So this escalates, in three steps:
 *   1. drop the PENDING queue (stop must not mean "stop this cell and start the
 *      next one"; jupyter aborts its own queued execute requests anyway);
 *   2. send the interrupt - BEST-EFFORT and BOUNDED (`signalInterrupt`) - and give the
 *      kernel `interruptGraceMs()` to actually end the run: the graceful path, and the
 *      one that fires for almost every cell. A signal that cannot be delivered is a
 *      reason to escalate SOONER, never a reason to skip the escalation: gating step 3
 *      behind it would put the whole promise back behind an operation that can fail or
 *      hang, which is the defect class this function exists to close. That rule binds
 *      EVERY step on the way there, so REACHING the kernel is bounded too
 *      (`awaitKernelStart`): a cached `startPromise` is an unbounded `fetch` plus
 *      unbounded startup injections, and awaiting it outright put the same promise
 *      back behind the same shape one line earlier;
 *   3. if the run is still going, FORCE-SETTLE it (`abortActiveRuns`), which frees
 *      the queue slot through the run owner's own `finally` — the single release
 *      path a restart already uses — so the notebook is usable again.
 *
 * Step 3 is honest rather than silent: the aborted run's output says the kernel did
 * not respond and may still be executing (see `abortMessage`), and the result's
 * `stopped` field reports WHICH of them happened — `kernel` (it surrendered),
 * `forced` (it was asked and did not, so Cellar stopped waiting), `forced_no_signal`
 * (the same, except the interrupt was never delivered - the POST failed or was
 * abandoned), `chat` (a chat run, which holds no kernel, was aborted), `idle`
 * (nothing of ours had reached the kernel - including a run stopped before it sent)
 * or `no_kernel` — so a caller, the MCP tool included, can say so instead of
 * claiming a stop, or a request, it did not observe.
 * What it does NOT do is restart the kernel: that would destroy a namespace the user
 * never asked to lose, and the message names it as the guaranteed escape.
 */
export async function interruptKernel(nbPath?: string | null) {
	const abs = resolveNb(nbPath);
	clearRunQueue(abs, 'kernel_interrupt');
	// A chat run holds no kernel, so nothing below can reach it: abort its child
	// here, BEFORE the no-kernel early return - "stop" must stop a chat cell too.
	// It settles through its own abort, not through `activeRuns`, so it is counted
	// separately: reporting a stopped chat run as `idle` would understate what the
	// call actually did, which is the same over/under-claiming this fix exists to end.
	const chatAborted = abortChatRuns(abs) > 0;
	const nbKernel = kernels.get(abs);
	if (!nbKernel) {
		return { status: 'not_started', id: null, stopped: chatAborted ? ('chat' as const) : ('no_kernel' as const) };
	}
	// The snapshot this interrupt owns, taken in TWO reads that are both load-bearing.
	//
	// The first is BEFORE the signal, and before the start wait - i.e. before anything
	// that can block or fail. Before the signal because that is awaited, so a cell that
	// surrenders promptly (the overwhelming majority) can already be out of
	// `activeRuns` by the time it returns, and a set read afterwards would report that
	// clean stop as `idle` ("nothing was running"). Before the start wait because THAT
	// can time out, and a set read only afterwards would be lost entirely on a kernel
	// whose start never resolves - the whole point of bounding it.
	//
	// The second FOLDS IN whatever registered while we reached the kernel. A run
	// registers its abort handle at `execute()`'s very entry - before it waits on the
	// kernel START, so a run parked there is already in the first read - but its owner
	// claims the queue's `running` slot and emits `run:start` (so the cell reads
	// RUNNING) a few microtasks before that entry runs. Such a run WAS live when the
	// user asked, so reading only at entry would leave it un-aborted and report
	// `idle` over a cell still showing RUNNING.
	//
	// Every watched run that has not sent its code yet is marked at each read, so it
	// refuses to send when its start or exec lock resolves inside the grace window.
	const watched = [...nbKernel.activeRuns];
	for (const run of watched) if (!run.sent) run.interruptRequested = true;
	const kernel = await awaitKernelStart(nbKernel);
	for (const run of nbKernel.activeRuns) {
		if (watched.includes(run)) continue;
		watched.push(run);
		if (!run.sent) run.interruptRequested = true;
	}
	// Only a run whose code was already on the wire when the signal went out can be
	// surrendered by the kernel.
	const sentAtSignal = watched.filter((run) => run.sent);
	// A run that waits for input is stopped with EOF (Ctrl-D) first, not the signal:
	// ipykernel's pdb catches SIGINT, leaves the debugger and runs the REST of the
	// cell, while EOF makes pdb quit and `input()` raise. Every watched run is marked,
	// so a request it makes from now on gets EOF too (see `execute()`). When the run
	// ends inside the grace window no signal is sent: a late SIGINT could hit
	// whatever runs next. When it does not end, the signal and its own escalation
	// follow as for any run.
	for (const run of sentAtSignal) run.interrupting = true;
	const waiting = nbKernel.pendingInput;
	let endedByEof = false;
	if (kernel && waiting && sentAtSignal.includes(waiting.run) && waiting.reply(EOF_REPLY, { echo: false })) {
		const deadline = Date.now() + interruptGraceMs();
		while (watched.some((run) => nbKernel.activeRuns.has(run)) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, INTERRUPT_POLL_MS));
		}
		endedByEof = !watched.some((run) => nbKernel.activeRuns.has(run));
	}
	// No kernel in hand means nothing was asked, so the escalation runs at once under
	// the undelivered reason - the same honest verdict a signal that could not be
	// delivered earns, and for the same reason: the request was never made. A run
	// that EOF already ended is settled as delivered: the kernel answered.
	const signalled = endedByEof ? true : kernel ? await signalInterrupt(kernel) : false;
	const settled = await settleAfterInterrupt(nbKernel, watched, sentAtSignal, signalled);
	// A chat run really was stopped, so `idle` (nothing was running) would be false.
	const stopped = settled === 'idle' && chatAborted ? ('chat' as const) : settled;
	publishKernelStatus();
	// Report the connection this notebook HAS, which is a fact even while the start is
	// still in flight (`getKernel` binds it before the injections run) - and `starting`
	// when it has not got that far, the same convention `listKernels` uses for a
	// booting kernel's card. Never blocks: reading the resolved kernel is what the
	// bound above exists to avoid.
	const conn = kernel ?? nbKernel.connection;
	return { status: conn?.status ?? ('starting' as const), id: conn?.id ?? null, stopped };
}

/**
 * Answer the stdin request notebook `nbPath`'s running cell waits on (`input()`,
 * `getpass()`, a pdb prompt) with `value`. `id` must name that request: an answer
 * typed for a prompt that has since gone (answered in another tab, or its run
 * ended) is refused rather than fed to whatever asks next.
 *
 * Only the UI calls this. An agent run never has a request to answer, because
 * `executeCellRun` runs it without stdin.
 */
export function answerInput(nbPath: string | null | undefined, id: string, value: string): boolean {
	const pending = kernels.get(resolveNb(nbPath))?.pendingInput;
	if (!pending || pending.id !== id) return false;
	return pending.reply(value);
}

/**
 * Wait for a notebook's kernel to finish starting, BOUNDED and BEST-EFFORT: resolves
 * the connection when the start settles in time, `null` when it does not or when it
 * FAILED, and NEVER throws.
 *
 * Both halves matter, and they are the two ways `startPromise` breaks the promise.
 * It can HANG - `mgr.startNew` is an unbounded `fetch` and `initKernel`'s injections
 * are an unbounded `await future.done` - so awaiting it outright made the whole
 * escalation, the route and the MCP tool reachable only when the sidecar was healthy.
 * And it can REJECT (a sidecar that refused the start), which propagated straight out
 * of `interruptKernel`, skipping the escalation entirely. Neither may decide whether
 * "stop" is honoured: the caller escalates on a verdict instead of being handed an
 * exception, or nothing at all.
 *
 * The wait is ABANDONED, not cancelled - deliberately unlike `signalInterrupt`, whose
 * hung POST holds a socket for nothing. A start is work that should still finish (a
 * later run awaits the same promise), and there is no signal threaded into `startNew`
 * to cancel it with. `getKernel` already attaches its own `.catch`, so abandoning the
 * race can never surface an unhandled rejection.
 */
async function awaitKernelStart(nbKernel: NotebookKernel): Promise<KernelConnection | null> {
	const timeoutMs = interruptStartTimeoutMs();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timedOut = new Promise<null>((resolve) => {
			timer = setTimeout(() => {
				logWarn(
					'kernel',
					`interrupt on ${nbKernel.nbPath}: the kernel was still starting after ${timeoutMs}ms; escalating without signalling it`
				);
				resolve(null);
			}, timeoutMs);
			// Like every other timer here, this must never keep the Node process alive.
			timer.unref?.();
		});
		return await Promise.race([nbKernel.startPromise, timedOut]);
	} catch (err) {
		logWarn(
			'kernel',
			`interrupt on ${nbKernel.nbPath}: the kernel never started (${(err as Error)?.message ?? err}); escalating without signalling it`
		);
		return null;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Ask the kernel to interrupt, BOUNDED and BEST-EFFORT: resolves `true` when the
 * request was delivered and `false` when it could not be, and NEVER throws.
 *
 * Both halves are load-bearing. @jupyterlab's `KernelConnection.interrupt()` rejects
 * outright for a kernel it believes is dead and for any failed REST POST, and that
 * POST is unbounded, so `await`ing it directly made the entire force-settle
 * escalation reachable only when the sidecar was healthy - precisely the "the promise
 * is gated behind an operation that can fail or hang" shape being fixed. Here the
 * request goes through `KernelAPI` with an `AbortSignal` threaded via `makeSettings`
 * and raced against `interruptSignalTimeoutMs()`, so a black-holed sidecar has its
 * socket CANCELLED rather than held, and every failure is reported as a verdict the
 * caller escalates on instead of an exception that skips the escalation.
 *
 * A kernel the connection already knows is dead is reported undelivered WITHOUT a
 * POST: that is what @jupyterlab's own guard establishes, and it is true - you cannot
 * deliver a signal to a dead kernel.
 */
async function signalInterrupt(kernel: KernelConnection): Promise<boolean> {
	if (kernel.status === 'dead') {
		logWarn('kernel', `interrupt not delivered to ${kernel.id}: the kernel is dead; escalating without it`);
		return false;
	}
	const controller = new AbortController();
	const timeoutMs = interruptSignalTimeoutMs();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timedOut = new Promise<false>((resolve) => {
			timer = setTimeout(() => {
				controller.abort();
				logWarn(
					'kernel',
					`interrupt to ${kernel.id} was not answered within ${timeoutMs}ms; cancelled it and escalating without it`
				);
				resolve(false);
			}, timeoutMs);
			// Like every other timer here, this must never keep the Node process alive.
			timer.unref?.();
		});
		return await Promise.race([
			KernelAPI.interruptKernel(kernel.id, makeSettings(controller.signal)).then(() => true),
			timedOut
		]);
	} catch (err) {
		logWarn(
			'kernel',
			`interrupt to ${kernel.id} failed (${(err as Error)?.message ?? err}); escalating without it`
		);
		return false;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Wait out the interrupt grace window, then force-settle whatever is still running.
 *
 * Polls rather than awaiting the runs themselves: `activeRuns` holds abort handles,
 * not promises, and a run parked on the exec lock is registered before it has a
 * future to await at all. The poll is a cheap membership test over the SNAPSHOT
 * below, bounded by the grace window, and it returns THE MOMENT the last watched
 * run leaves the set, so the overwhelming majority of interrupts — every ordinary
 * python cell — pay one tick, not 5s.
 *
 * `watched` is the caller's snapshot, taken before the signal: this interrupt owns
 * the runs that were live when the user asked, and nothing else. A run that STARTS
 * after that is deliberately not this interrupt's to kill - force-aborting it would
 * destroy work the user never asked to stop and would also report `forced` for an
 * interrupt whose own run surrendered perfectly. The internal exec-lock holder (a
 * Databricks CONNECT_CODE execute) IS in that snapshot and must stay there: settling
 * it is what unwedges a notebook parked behind it.
 *
 * Leaving the set is NOT by itself a kernel surrender, so the verdict also reads
 * `ActiveRun.aborted`: a concurrent interrupt, restart or watchdog conviction can
 * empty the snapshot without the kernel having answered, and reporting that as
 * `kernel` would be exactly the stop-we-did-not-observe this path exists to refuse.
 *
 * `signalled` says whether the request actually reached the kernel - false when the
 * POST failed or was abandoned, and equally when the kernel was still starting so
 * there was nothing to POST to. When it did NOT there is no surrender to wait for -
 * nothing was asked - so the grace window is skipped and the escalation runs at once,
 * under its own reason and its own verdict. The `!pending()` check still runs first,
 * so a run that ended on its own in the meantime is reported for what it is rather
 * than force-aborted.
 *
 * `idle` = nothing was running (an interrupt with no live run is not a failure), or
 * nothing it watched had reached the kernel when the signal went out (a run whose
 * kernel start FAILED while it waited, or one stopped before it sent).
 * `kernel` = the kernel ended the run itself, the graceful path.
 * `forced` = it was asked and did not, so Cellar stopped waiting; the caller must not
 * report that as the kernel having stopped.
 * `forced_no_signal` = the same stop, except the interrupt was never delivered, so the
 * caller must not report the kernel as having been asked at all.
 */
async function settleAfterInterrupt(
	nbKernel: NotebookKernel,
	watched: readonly ActiveRun[],
	sentAtSignal: readonly ActiveRun[],
	signalled: boolean
): Promise<'idle' | 'kernel' | 'forced' | 'forced_no_signal'> {
	if (watched.length === 0) return 'idle';
	const pending = () => watched.some((run) => nbKernel.activeRuns.has(run));
	const graceMs = signalled ? interruptGraceMs() : 0;
	const deadline = Date.now() + graceMs;
	while (pending() && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, INTERRUPT_POLL_MS));
	}
	// Only a run whose code was on the wire when the signal went out can still be
	// executing, so only such a run may yield `forced`/`forced_no_signal`. A run that
	// had not sent - refused at its send gate, or still parked when it was aborted -
	// ran nothing, so the verdict is whatever the sent runs establish.
	const verdict = (): 'idle' | 'kernel' | 'forced' => {
		if (sentAtSignal.some((run) => run.aborted)) return 'forced';
		return sentAtSignal.length > 0 ? 'kernel' : 'idle';
	};
	if (!pending()) return verdict();
	const sentStillRunning = sentAtSignal.some((run) => nbKernel.activeRuns.has(run));
	logWarn(
		'kernel',
		signalled
			? `interrupt on ${nbKernel.nbPath}: kernel did not end the run within ${graceMs}ms; force-settling it`
			: `interrupt on ${nbKernel.nbPath}: the signal could not be delivered; force-settling the run without it`
	);
	abortActiveRuns(nbKernel, signalled ? INTERRUPT_ABORT_REASON : INTERRUPT_UNDELIVERED_REASON, watched);
	if (!sentStillRunning) return verdict();
	return signalled ? 'forced' : 'forced_no_signal';
}

/**
 * Silently clear the user-defined DATA variables from notebook `nbPath`'s kernel
 * namespace — the "wipe variables to free memory" action — WITHOUT restarting.
 *
 * This is deliberately a scalpel, not a restart: the kernel process and its
 * session stay alive and the epoch is NOT bumped (so a subsequent cell runs
 * instantly, and any live Databricks session — whose liveness `databricks.ts`
 * reconciles against the epoch — stays connected). What it removes is exactly the
 * data variables the Variables inspector lists; it PRESERVES imports, user-defined
 * functions and classes, and every name in `preserve` (the caller passes
 * `['spark','w']` when a Databricks session is live, since deleting `spark` while
 * keeping the epoch would leave `connectionStatus()` falsely reporting connected).
 * It also flushes IPython's output cache (`_`, `__`, `Out[...]`), which otherwise
 * pins the last results in memory and would defeat the point of freeing state.
 *
 * Runs through `execute(..., {internal:true})` like every other Cellar probe, so
 * it bypasses the run queue but still serializes on the per-kernel exec lock
 * (`NotebookKernel.execChain`) behind any running cell (no two `requestExecute` are
 * ever on the wire at once), and does not inflate `execs_this_session`. Never forces
 * a start: a notebook whose kernel is not running has nothing to wipe. Returns the
 * names actually deleted so the caller can invalidate the run-status of the cells
 * that defined them.
 *
 * Other notebooks' kernels are untouched (this resolves and probes ONE kernel).
 */
export async function wipeKernelVariables(
	nbPath?: string | null,
	{ preserve = [] }: { preserve?: string[] } = {}
): Promise<{
	status: string;
	cleared: string[];
	session_id: SessionId | null;
	probe_failed?: boolean;
	/** Set when the kernel is not Python, so the Python wipe probe was never sent. */
	unsupported?: boolean;
}> {
	const abs = resolveNb(nbPath);
	const nbKernel = kernels.get(abs);
	// No kernel → nothing in memory to clear. Never boot one just to wipe it.
	if (!nbKernel || !nbKernel.connection) return { status: 'not_started', cleared: [], session_id: null };
	// The wipe probe is Python source. A Rust kernel would compile it as Rust and
	// fail, so nothing is sent and nothing is reported cleared. Restart clears it.
	if (nbKernel.kernelLanguage !== 'python')
		return { status: nbKernel.connection.status, cleared: [], session_id: nbKernel.sessionId, unsupported: true };
	const code = wipeProbeCode(preserve);
	let stdout = '';
	let session: SessionId | null = null;
	await execute(
		abs,
		code,
		(ev) => {
			if (ev.type === 'kernel') session = ev.session;
			else if (ev.type === 'output' && ev.output.output_type === 'stream' && ev.output.name === 'stdout') {
				stdout += Array.isArray(ev.output.text) ? ev.output.text.join('') : ev.output.text;
			}
		},
		{ internal: true }
	);
	// The probe deleted the names kernel-side regardless of whether we can parse its
	// printed summary; the parse only recovers WHICH names for staleness reflection.
	const line = stdout.trim().split('\n').filter(Boolean).at(-1);
	let cleared: string[] = [];
	let probe_failed = false;
	try {
		const parsed = line ? (JSON.parse(line) as { cleared?: unknown }) : null;
		if (parsed && Array.isArray(parsed.cleared)) cleared = parsed.cleared.map(String);
		else probe_failed = true;
	} catch {
		probe_failed = true;
	}
	// No epoch bump, no restart, no reconnect: the session the wipe ran in is still live.
	return { status: nbKernel.connection.status, cleared, session_id: session, ...(probe_failed ? { probe_failed: true } : {}) };
}

/**
 * Python for the wipe probe: classify the user namespace exactly as inspect.ts's
 * PROBE does (so "what the Variables inspector shows" and "what a wipe removes"
 * cannot disagree), delete the data variables, flush the output cache, and print
 * `{"cleared":[...]}`. Every name it binds is underscore-prefixed and deleted, so
 * the probe leaves no trace in the namespace. `preserve` is injected as a JSON
 * literal (valid Python) — imports/functions/classes are skipped structurally.
 */
function wipeProbeCode(preserve: string[]): string {
	return `
import json as _cellar_wj, inspect as _cellar_wi
def _cellar_wipe(_preserve):
    try:
        _ip = get_ipython(); _ns = _ip.user_ns; _hidden = set(_ip.user_ns_hidden)
    except Exception:
        _ip = None; _ns = globals(); _hidden = set()
    _skip = {'typing', 'abc', 'IPython.core.magic'}
    _keep = set(_preserve) | {'In', 'Out', 'exit', 'quit', 'get_ipython'}
    _cleared = []
    for _k, _v in list(_ns.items()):
        if _k.startswith('_') or _k in _hidden or _k in _keep:
            continue
        try:
            if (_cellar_wi.ismodule(_v) or _cellar_wi.isfunction(_v)
                    or _cellar_wi.isbuiltin(_v) or _cellar_wi.isroutine(_v)
                    or _cellar_wi.isclass(_v)):
                continue
        except Exception:
            continue
        if getattr(type(_v), '__module__', '') in _skip:
            continue
        _cleared.append(_k)
    for _k in _cleared:
        try:
            del _ns[_k]
        except Exception:
            pass
    # Flush the output cache (_, __, Out[...]) so wiped values are not pinned by history.
    try:
        if _ip is not None:
            _ip.displayhook.flush()
    except Exception:
        pass
    return _cleared
print(_cellar_wj.dumps({'cleared': _cellar_wipe(${JSON.stringify(preserve)})}))
del _cellar_wipe, _cellar_wj, _cellar_wi
`;
}

/** Current status of notebook `nbPath`'s kernel, without forcing a start. */
export function kernelStatus(nbPath?: string | null) {
	const nbKernel = kernels.get(resolveNb(nbPath));
	if (!nbKernel || !nbKernel.connection) return { status: 'not_started', id: null };
	return { status: nbKernel.connection.status, id: nbKernel.connection.id };
}

/**
 * Live kernel-session snapshot for notebook `nbPath`, without forcing a start.
 * `session_id` is the current epoch (null when its kernel is not running); a cell
 * whose recorded run epoch equals it genuinely executed against the namespace that
 * exists now. Everything else — however good its saved outputs look — did not.
 */
export function kernelSession(nbPath?: string | null) {
	const nbKernel = kernels.get(resolveNb(nbPath));
	if (!nbKernel || !nbKernel.connection) {
		return { started: false, session_id: null, status: 'not_started', execs_this_session: 0 };
	}
	return {
		started: true,
		session_id: nbKernel.sessionId,
		status: nbKernel.connection.status,
		execs_this_session: nbKernel.execsThisSession
	};
}

/**
 * What the LIVE kernel session of notebook `nbPath` was actually started with for
 * the Databricks runtime - never the stored preference.
 *
 * `DATABRICKS_RUNTIME_VERSION` is read at IMPORT time, so it is fixed for a session
 * the moment `initKernel` decides it: a preference toggled afterwards, a connect
 * that binds a notebook a running kernel started unbound, or an env override all
 * make the preference and the running namespace disagree. The sidebar's Runtime
 * card reports THIS, so it can never claim a runtime the kernel does not advertise
 * (and the divergence itself becomes the "restart to apply" signal). Never starts a
 * kernel: `started:false` means there is no session to describe yet.
 */
/**
 * Which kernel `nbPath`'s LIVE process is, or null when it has none. Read off
 * the process, never the document: it answers "what is running", which is what a
 * Python probe must check before it sends Python, and what a language change
 * compares against to decide whether the kernel has to be freed.
 */
export function liveKernelLanguage(nbPath?: string | null): KernelLanguage | null {
	return kernels.get(resolveNb(nbPath))?.kernelLanguage ?? null;
}

export function liveDatabricksRuntime(nbPath?: string | null): {
	started: boolean;
	version: string | null;
} {
	const nbKernel = kernels.get(resolveNb(nbPath));
	if (!nbKernel || !nbKernel.connection) return { started: false, version: null };
	return { started: true, version: nbKernel.databricksRuntime };
}

/**
 * Make the `%%mojo` cell magic available in `nbPath`'s kernel, and report whether
 * it took. Called once per SESSION by `run.ts`, immediately before a mojo cell's
 * run (see `mojo.ts` for why this is lazy rather than an `initKernel` injection).
 *
 * Runs through `runCapture` - a SILENT, INTERNAL execute holding the same exec
 * lock every other execute takes - so it never appears in the notebook, never
 * counts toward `execs_this_session`, and can never put a second `requestExecute`
 * on the wire beside the run it precedes.
 *
 * STARTS the kernel if none is running, deliberately: the caller is about to run a
 * cell in it anyway, so the alternative (report "not ready" for a kernel that has
 * simply not booted) would tell the user their toolchain is missing when it is not.
 *
 * ONLY a ready result is remembered (see `NotebookKernel.mojoSetup`). A probe that
 * ANSWERED is reported as it answered - a `ready: false` there is an OBSERVED
 * absence, and reporting it is what replaces IPython's opaque `UsageError: Cell
 * magic function %%mojo not found` with an actionable install instruction. A probe
 * that could not run AT ALL - it timed out, or it threw - observed nothing about
 * the toolchain, so it is NO VERDICT (`null`) and never an absence.
 */
export async function ensureMojoMagic(nbPath?: string | null): Promise<MojoSetup | null> {
	const abs = resolveNb(nbPath);
	const kernel = await getKernel(abs);
	const nbKernel = kernels.get(abs);
	if (nbKernel?.mojoSetup?.ready) return nbKernel.mojoSetup;
	// The probe is Python. A kernel of another language observed nothing about the
	// toolchain, so it is NO VERDICT rather than an absence.
	if (nbKernel && nbKernel.kernelLanguage !== 'python') return null;
	// Sampled BEFORE the probe, not around the await: an autorestart landing mid-probe
	// bumps the live epoch, and stamping the NEW one would claim this probe ran in a
	// namespace it never touched. Reading the old one instead makes the run read as
	// not-this-session, which is the conservative direction `lastRun` already takes.
	const session = nbKernel?.sessionId ?? null;
	// BOUNDED, because `runCapture` awaits `future.done` with no watchdog of its own:
	// this runs as `execute()`'s `prepare` hook, BEFORE the idle watchdog that exists
	// to free exactly that queue slot is armed, so unbounded, a silent kernel would
	// hang the run until someone pressed stop (the run IS registered by then, so an
	// interrupt or restart reaches it - but nothing else would). Bounding it
	// costs nothing real: the probe is one round-trip, and `import mojo.notebook`
	// measured 3-25 ms against real max 26.5.0 (it pulls in argparse/tempfile and
	// IPython's magic decorator, not the MAX engine).
	//
	// `runCapture` DISPOSES the timed-out future rather than abandoning it, so the
	// per-kernel exec lock is released and the `execute()` this run falls through to
	// is not parked behind a probe nobody is waiting for any more. That bound covers
	// the wait for the lock ITSELF as well as the kernel's reply, so a predecessor
	// holding it for minutes cannot park this probe either.
	//
	// A probe that THREW takes the same NO-VERDICT exit as one that timed out, and
	// deliberately so: both observed nothing about the toolchain, so neither may
	// claim it is absent nor send the user after a 534 MB install they may already
	// have. The run falls through to `execute()`, which owns the watchdog and
	// reports honestly. A probe INTERRUPTED mid-import reaches that same exit from
	// the other side - it reports its own no-verdict on the marker line.
	let out: string | null;
	try {
		out = await runCapture(kernel, MOJO_SETUP_CODE, { timeoutMs: mojoSetupTimeoutMs() });
	} catch {
		return null;
	}
	// NO VERDICT, never "the toolchain is missing". That is also the right answer for
	// the one legitimate slow case - a Databricks `CONNECT_CODE` holding the exec
	// lock for minutes on a cold cluster - which now reaches this exit rather than
	// parking un-abortably in front of the run.
	if (out === null) return null;
	// The probe's OWN no-verdict: it ran, but what stopped it (a Stop the user
	// pressed while this cell held the queue slot, above all) says nothing about the
	// toolchain, so it takes the same exit as a timeout rather than reporting an
	// absence nobody observed. See `MOJO_SETUP_CODE`'s exception split.
	const parsed = parseMojoSetup(out);
	if (parsed === null) return null;
	const setup: MojoSetup = { ...parsed, session };
	// Memoized only while it still describes the LIVE session: `beginSession` clears
	// the memo, and a write racing a restart would put a dead namespace's verdict back.
	// Only a READY verdict is kept - a failure must be re-probed, because the whole
	// point of the instruction is that the user installs `max` and runs the cell again.
	if (setup.ready && nbKernel && nbKernel.sessionId === session) nbKernel.mojoSetup = setup;
	return setup;
}

/** The epoch a run should be stamped with for notebook `nbPath`, or null when its kernel is not running. */
export function currentSessionId(nbPath?: string | null): SessionId | null {
	const nbKernel = kernels.get(resolveNb(nbPath));
	return nbKernel && nbKernel.connection ? nbKernel.sessionId : null;
}

// --- Editor introspection over Jupyter's SHELL channel ----------------------
// `complete_request` (Tab completion that knows the live namespace) and
// `inspect_request` (the Shift+Tab documentation tooltip). See
// `$lib/kernelIntrospect` for WHY these are real shell requests rather than an
// `execute()` probe - the short version is that both queue behind a running cell
// (measured), but only a probe would additionally hold this kernel's `execChain`
// lock and so park the user's NEXT run behind a tooltip.
//
// Three rules bind both, and each is load-bearing:
//
//  1. NEITHER MAY START A KERNEL. They read `kernels` directly and never call
//     `getKernel`: a keystroke must not boot a Python process, and "there is no
//     kernel" is a perfectly good answer for an editor to fall back from.
//  2. NEITHER MAY SEND TO A KERNEL THAT CANNOT ANSWER NOW. A busy kernel would
//     queue the request behind the running cell for that cell's whole life
//     (measured: 7.55s behind an 8s sleep), and a DISCONNECTED socket parks the
//     message in @jupyterlab's `_pendingMessages` until a reconnect that may
//     never come. Both are refusals with their own names, not waits.
//  3. THE WAIT IS BOUNDED ANYWAY. Guard 2 is a check-then-send, so the kernel can
//     legitimately go busy in between; and `requestComplete`/`requestInspect`
//     hand back only a promise, so there is no future to dispose. The timeout is
//     what turns that race into a refusal instead of a hang.
//
// A restart mid-request rejects the underlying future ("Canceled future for ...
// before replies were done") rather than leaving it pending; both callers await
// inside a try/catch, so that rejection is handled and can never surface as the
// unhandled rejection that `commsOverSubshells = Disabled` exists to prevent.

/** Sentinel for the timeout leg of a shell-reply race - never equal to a real reply. */
const TIMED_OUT: unique symbol = Symbol('cellar.introspect.timeout');

/**
 * How long to wait for a shell reply before giving up (`CELLAR_KERNEL_INTROSPECT_TIMEOUT_MS`,
 * default 3000).
 *
 * ONE knob for both requests deliberately: they ask the same question of the same
 * channel, and both are only ever sent to a kernel this module has just checked is
 * idle and connected - measured at 3-180 ms against a real ipykernel. The bound is
 * generous enough that a large namespace or a slow first Jedi call still answers,
 * and short enough that the race in rule 3 costs a tooltip rather than a hang.
 */
function introspectTimeoutMs(): number {
	return envMs('CELLAR_KERNEL_INTROSPECT_TIMEOUT_MS', 3000);
}

/**
 * SAFETY NET on the wait for CELLAR'S OWN internal work
 * (`CELLAR_KERNEL_INTROSPECT_IDLE_WAIT_MS`, default 3000) - **not** the mechanism.
 *
 * A USER cell run never waits - see `waitForIntrospectable`. This exists for the
 * internal probes, which are what makes the kernel briefly busy at exactly the
 * moment a user reaches for completion: `onRunEnd` refreshes the variable inspector,
 * which is an `execute({internal:true})` on the same shell channel. Measured in a
 * real browser, that probe lands right on top of "run a cell, then type a name it
 * defined" - the CORE case for kernel-aware completion - and refusing there is a
 * DEAD END rather than a delay, because CodeMirror does not re-run a completion
 * source on its own.
 *
 * It used to be 500ms and it used to be the WHOLE mechanism: a wall-clock guess at
 * how long that probe takes. That guess is what broke, and it broke SILENTLY - on a
 * machine measured 2.3-3x slower than the one it was chosen on, the probe outlived
 * the window, the completion was refused as `busy`, and the user simply got no
 * kernel names. Deterministic: `tests/e2e/kernel-introspection.spec.ts:217` failed
 * 5 of 5 Linux CI runs, and `CELLAR_KERNEL_INTROSPECT_IDLE_WAIT_MS=1` reproduces it
 * on any machine.
 *
 * The wait itself was never a sleep and still is not: `waitForIntrospectable` polls
 * the REAL condition (the kernel actually being free) every
 * `INTROSPECT_IDLE_POLL_MS`, so it returns as soon as that is true. The defect was
 * only ever this BOUND - and specifically that it was a guess at how long the probe
 * takes, on a machine that turned out not to be every machine.
 *
 * So it is no longer that kind of number. It is a UX bound on ONE KEYSTROKE: the
 * longest a completion may go without answering before it says why. Do NOT re-derive
 * it from a measurement of the probe; if it ever needs raising, raise it against
 * what a user will sit through. A bound is genuinely required rather than merely
 * cautious, because the same kernel is held by work that is legitimately long - a
 * cold-cluster Databricks `CONNECT_CODE` holds it for MINUTES - and a keystroke may
 * not wait on that.
 *
 * WAITING ON THE ACTUAL IN-FLIGHT WORK WAS TRIED AND REVERTED, so do not re-derive
 * it: the exec lock gives a synchronous "is Cellar busy on this kernel" signal, but
 * it reads ZERO in the window between a run ending and the `onRunEnd` probe starting
 * - which is exactly the moment this wait exists for - so giving up on it made the
 * headline case fail LOCALLY as well. The wait cannot see work that has not begun.
 *
 * And hitting the bound is now a distinct, SURFACED outcome (`busy_timeout`) rather
 * than silence: see $lib/kernelCompletion.
 */
function introspectIdleWaitMs(): number {
	return envMs('CELLAR_KERNEL_INTROSPECT_IDLE_WAIT_MS', 3000);
}

/** How often to re-read the kernel while waiting out an internal probe. */
const INTROSPECT_IDLE_POLL_MS = 20;


/**
 * Is a USER cell run holding notebook `nbPath`'s kernel?
 *
 * Read from the run queue rather than from jupyter's status, and the two are NOT
 * interchangeable. The queue is the EARLIER signal for a real run - a run claims
 * the kernel synchronously at dequeue while the idle->busy flip lands a beat later,
 * so reading only the status leaves a window in which a request is sent into the
 * back of a cell that has already started. And it is the NARROWER one: jupyter
 * reports `busy` for Cellar's own internal probes too, which are not a user's work
 * and are over in milliseconds (see `waitForIntrospectable`).
 */
function userRunHoldsKernel(abs: string): boolean {
	return queueStateFor(abs).running != null;
}

/**
 * `introspectTarget`, but willing to wait out CELLAR'S OWN brief internal work.
 *
 * The asymmetry is the point, and it is what makes "never blocks while a cell is
 * running" and "works right after a run" both true:
 *
 *   - a USER run holding the kernel refuses IMMEDIATELY and is never waited for.
 *     That request would sit in the kernel behind the cell for the cell's whole
 *     life (measured: 7.55s behind an 8s sleep), which is the thing this feature
 *     must never do.
 *   - a kernel merely reporting `busy` with NO run in the queue is Cellar's own
 *     doing - the variable-inspector probe that fires on `run:end`, a Databricks
 *     ping, a startup injection. Refusing there is a DEAD END, because CodeMirror
 *     does not re-run a completion source by itself, so the user sees no kernel
 *     names until they type another character. Waiting a beat costs nothing and
 *     covers the single most common moment to want them: just after a run.
 *
 * The queue is re-read every poll, so a real run STARTING during the wait converts
 * it into the immediate refusal rather than being waited out.
 */
async function waitForIntrospectable(
	abs: string
): Promise<{ ok: true; kernel: KernelConnection } | { ok: false; reason: IntrospectRefusal }> {
	let verdict = introspectTarget(abs);
	if (verdict.ok || verdict.reason !== 'busy' || userRunHoldsKernel(abs)) return verdict;
	// Poll the REAL condition - the kernel actually being free again - and give up
	// only when the bound below says a keystroke has waited long enough. The queue is
	// re-read each pass, so a user run STARTING during the wait converts this into the
	// immediate refusal rather than being waited out.
	const deadline = Date.now() + introspectIdleWaitMs();
	while (Date.now() < deadline) {
		await delay(INTROSPECT_IDLE_POLL_MS);
		if (userRunHoldsKernel(abs)) return { ok: false, reason: 'busy' };
		verdict = introspectTarget(abs);
		if (verdict.ok || verdict.reason !== 'busy') return verdict;
	}
	// The bound fired. That is NOT the same fact as "a cell is running", and calling
	// it `busy` is what made this failure silent: the completion path swallows
	// expected refusals, so the user got no kernel names and no way to tell that from
	// "nothing matched". See $lib/kernelCompletion.
	return { ok: false, reason: 'busy_timeout' };
}

/**
 * Whether notebook `nbPath`'s kernel can be asked a shell question RIGHT NOW, and
 * if not, which fact stops it. Returns the live connection when it can.
 *
 * Every branch names a distinct state rather than collapsing into one failure,
 * because the tooltip shows the reason and a wrong one sends the user to fix
 * something that is not wrong.
 *
 * This is the INSTANTANEOUS reading. `busy` here covers both a user run (from the
 * queue) and Cellar's own internal work (from jupyter's status), which callers must
 * tell apart - `waitForIntrospectable` is the one that does, and is what every
 * caller uses.
 */
function introspectTarget(
	abs: string
): { ok: true; kernel: KernelConnection } | { ok: false; reason: IntrospectRefusal } {
	const nbKernel = kernels.get(abs);
	// No `getKernel` here, on purpose: see rule 1 above.
	if (!nbKernel || !nbKernel.connection) return { ok: false, reason: 'no_kernel' };
	// A Rust (Evcxr) kernel is never asked: the editor's completion and docs are
	// Python-scoped, so its answer would be read as Python.
	if (nbKernel.kernelLanguage !== 'python') return { ok: false, reason: 'not_python' };
	const kernel = nbKernel.connection;
	if (userRunHoldsKernel(abs)) return { ok: false, reason: 'busy' };
	switch (kernel.status) {
		case 'idle':
			break;
		case 'busy':
			return { ok: false, reason: 'busy' };
		case 'restarting':
		case 'autorestarting':
			return { ok: false, reason: 'restarting' };
		case 'dead':
			return { ok: false, reason: 'dead' };
		default:
			// starting / terminating / unknown: not a state that can answer, and none of
			// them is a restart or a death, so neither of those words may be used.
			return { ok: false, reason: 'not_ready' };
	}
	// A disconnected (or still-connecting) socket does not fail the send - it QUEUES
	// it in `_pendingMessages`, so the promise would simply never settle. That is the
	// one wedge shape a timeout alone would only paper over.
	if (kernel.connectionStatus !== 'connected') return { ok: false, reason: 'not_connected' };
	return { ok: true, kernel };
}

/**
 * Send one shell request and bound the wait. `timeout` and `failed` stay distinct:
 * the first means the kernel was asked and said nothing, the second that the ask
 * itself did not survive (a dead-kernel throw, a restart cancelling the future).
 */
async function awaitShellReply<T>(
	send: () => Promise<T>
): Promise<{ ok: true; reply: T } | { ok: false; reason: IntrospectRefusal }> {
	const timedOut: Promise<typeof TIMED_OUT> = delay(introspectTimeoutMs()).then(() => TIMED_OUT);
	let reply: T | typeof TIMED_OUT;
	try {
		// `send()` is called inside the try because `requestComplete`/`requestInspect`
		// reach `_sendMessage`, which THROWS synchronously for a kernel it believes is
		// dead - a rejection here, since both are async, but only if we are inside.
		reply = await Promise.race([send(), timedOut]);
	} catch {
		return { ok: false, reason: 'failed' };
	}
	if (reply === TIMED_OUT) return { ok: false, reason: 'timeout' };
	return { ok: true, reply };
}

/**
 * Ask notebook `nbPath`'s LIVE kernel to complete `code` at `cursorPos`.
 *
 * The reply's `cursor_start`/`cursor_end` are returned verbatim as the
 * replacement range - the protocol's own answer to "what does this completion
 * replace", which is exactly what a file-only completer has to guess at. Types
 * come from IPython's `_jupyter_types_experimental` metadata when it is there;
 * a kernel that sends none yields `type: null` per match rather than an invented
 * one (see `completionType`, where a null type is what keeps CodeMirror's
 * cross-source dedupe working).
 */
export async function completeInKernel(
	nbPath: string | null | undefined,
	code: string,
	cursorPos: number
): Promise<CompleteOutcome> {
	const abs = resolveNb(nbPath);
	const target = await waitForIntrospectable(abs);
	if (!target.ok) return target;
	const got = await awaitShellReply(() =>
		target.kernel.requestComplete({ code, cursor_pos: cursorPos })
	);
	if (!got.ok) return got;
	const content = got.reply.content;
	if (content.status !== 'ok') return { ok: false, reason: 'failed' };
	const texts = Array.isArray(content.matches) ? content.matches.filter((m): m is string => typeof m === 'string') : [];
	const types = experimentalTypes(content.metadata);
	return {
		ok: true,
		matches: texts.map((text) => ({ text, type: types.get(text) ?? null })),
		cursorStart: typeof content.cursor_start === 'number' ? content.cursor_start : cursorPos,
		cursorEnd: typeof content.cursor_end === 'number' ? content.cursor_end : cursorPos
	};
}

/**
 * IPython's per-match type metadata as `text -> type`, keyed by TEXT rather than
 * by index: the list is an experimental, optional field whose length is not
 * promised to match `matches`, so pairing by position could label one candidate
 * with another's type. An absent or malformed field yields an empty map, which is
 * the honest "this kernel offered no types".
 */
function experimentalTypes(metadata: unknown): Map<string, string> {
	const out = new Map<string, string>();
	const raw = (metadata as { _jupyter_types_experimental?: unknown } | undefined)?._jupyter_types_experimental;
	if (!Array.isArray(raw)) return out;
	for (const entry of raw) {
		const e = entry as { text?: unknown; type?: unknown };
		if (typeof e?.text === 'string' && typeof e?.type === 'string' && !out.has(e.text)) out.set(e.text, e.type);
	}
	return out;
}

/**
 * Ask notebook `nbPath`'s LIVE kernel about the object at `cursorPos` in `code`.
 *
 * The whole cell source is submitted, not a hand-extracted name: IPython's own
 * `token_at_cursor` is what finds the callable, and it is the thing that makes
 * Shift+Tab work from INSIDE a call's arguments - verified against a real kernel
 * for `myfunc(1, `, `x = myfunc(1, 2, `, `print(len(` and a multi-line cell.
 * Extracting the name here would be a second, worse copy of that rule.
 *
 * `detail` is the protocol's own escalation: 0 is the signature + docstring, 1
 * adds the source. `found: false` is a real answer (there is no such object),
 * NOT a refusal, so the tooltip can say so instead of blaming the kernel.
 */
export async function inspectInKernel(
	nbPath: string | null | undefined,
	code: string,
	cursorPos: number,
	detail: 0 | 1
): Promise<InspectOutcome> {
	const abs = resolveNb(nbPath);
	const target = await waitForIntrospectable(abs);
	if (!target.ok) return target;
	const got = await awaitShellReply(() =>
		target.kernel.requestInspect({ code, cursor_pos: cursorPos, detail_level: detail })
	);
	if (!got.ok) return got;
	const content = got.reply.content;
	if (content.status !== 'ok') return { ok: false, reason: 'failed' };
	// ANSI-stripped here rather than in the browser: IPython colours the section
	// headers (`Signature:`, `Docstring:`, `File:`) with SGR codes, Cellar renders
	// every other kernel text the same way (`stripAnsi`, shared with tracebacks and
	// copy-output), and nothing downstream will ever want the escapes back.
	const text = stripAnsi(asText((content.data as Record<string, unknown> | undefined)?.['text/plain']));
	return { ok: true, found: !!content.found, text, detail };
}

/**
 * CLAIM this kernel's place in the execute queue, WITHOUT waiting for it.
 *
 * Returns `ready` (resolves when it is our turn) and `release` (hands the chain to
 * the next caller). It appends to `nbKernel.execChain` so callers line up FIFO. The
 * read of the current tail and the install of the new one are synchronous (no
 * `await` between them), so JS's single-threaded turn makes the swap atomic — two
 * callers that arrive "at once" still serialize, the second chaining behind the
 * first's release rather than both proceeding off the same predecessor. This is what
 * keeps a queued cell run and an internal inspector probe from ever having two
 * executes in flight on one kernel — the collision that wedges a run's
 * `future.done`. See `NotebookKernel.execChain`.
 *
 * THE SPLIT IS LOAD-BEARING, and replacing it with a single `await acquire()` is the
 * bug it was written to fix. The chain node is installed SYNCHRONOUSLY, so a caller
 * that walks away from an `await` it cannot cancel leaves that node in place with
 * `release` unreachable — every later execute on the kernel then waits forever. By
 * handing `release` back BEFORE the wait, a caller may race `ready` against its own
 * abort and STILL hand the chain on (see `execute()`), which is what makes a run
 * abortable while it is parked here rather than only once it holds the kernel.
 */
function beginExecLock(nbKernel: NotebookKernel): { ready: Promise<void>; release: () => void } {
	const prev = nbKernel.execChain;
	let release!: () => void;
	nbKernel.execChain = new Promise<void>((resolve) => {
		release = resolve;
	});
	// A predecessor's chain never rejects (release only ever resolves), but guard
	// anyway so one caller's odd state can never poison the whole kernel's chain.
	return { ready: prev.catch(() => {}), release };
}

/**
 * `beginExecLock` for a caller that has nothing to cancel: wait for our turn and
 * resolve to the `release` it must invoke in a `finally`. Used by the silent
 * startup/re-injection execs, which carry no abort handle of their own.
 */
async function acquireExecLock(nbKernel: NotebookKernel): Promise<() => void> {
	const { ready, release } = beginExecLock(nbKernel);
	await ready;
	return release;
}

/**
 * Execute one chunk of code against notebook `nbPath`'s kernel (lazy-starting it
 * if needed). Each IOPub message is delivered live via onEvent as it arrives.
 * Resolves with the execute reply when done.
 *
 * The `kernel` and `done` events both carry the kernel-session epoch this run
 * *started* in. Callers stamp that epoch on the cell rather than reading the
 * epoch afterwards: if the kernel restarted mid-run the namespace is gone, and
 * the stale stamp correctly reads as "did not run this session".
 *
 * `internal: true` marks a Cellar-issued probe (see inspect.ts) so it does not
 * inflate `execs_this_session`, which counts cell executions the agent can see.
 */
export async function execute(
	nbPath: string,
	code: string,
	onEvent: (event: RunStreamEvent) => void,
	{ internal = false, prepare, timeoutMs, onTimeout, allowStdin = false }: ExecuteOptions = {}
): Promise<KernelMessage.IExecuteReplyMsg['content']> {
	// A Cellar probe never asks for input: nobody could answer it.
	const stdin = allowStdin && !internal;
	const abs = resolveNb(nbPath);
	// `getKernel` creates and registers this notebook's Map entry SYNCHRONOUSLY (or
	// returns the existing one), so the entry exists the moment this call returns,
	// even while the kernel PROCESS is still starting. That is what lets the abort
	// handle below be registered before the first await. A synchronous throw here (an
	// unusable code root) happens before anything is registered.
	const firstStart = getKernel(abs);
	let nbKernel = kernels.get(abs)!;

	// --- Abort handle, live from BEFORE the first await -----------------------
	// A run must be abortable for its WHOLE lifetime, not only once it holds the
	// kernel. Its owner has already claimed the run queue's `running` slot and emitted
	// `run:start` (so the cell reads RUNNING), and it is no longer in the queue's
	// `pending` (so `clearRunQueue` cannot see it) - so until it is in `activeRuns`,
	// `abortActiveRuns` cannot see it either and NOTHING can settle it. Two awaits
	// open that window, and both are closed by registering here:
	//   - the kernel START (`getKernel`): a process spawn plus `initKernel`'s
	//     injections, seconds for a local kernel and unbounded against a black-holed
	//     sidecar. The cell read RUNNING, the user pressed stop, and nothing stopped;
	//   - the EXEC LOCK (`execChain`, below). That one is reachable in one ordinary
	//     sequence, and it is why the original bug read as Spark-specific: a
	//     Databricks session failure fires `autoReconnect` → `CONNECT_CODE` as an
	//     INTERNAL execute, which legitimately holds the lock for MINUTES while a cold
	//     cluster starts; the user, seeing their session break, re-runs their cell,
	//     and it parks behind that connect.
	// Every await before the request is sent is raced against `abortRace`, and every
	// early exit drops the handle - a handle left behind would make
	// `settleAfterInterrupt` see a run that can never end.
	let settled = false;
	let aborted = false;
	// Whether this run's code was put on the wire. An interrupt that stops a run
	// BEFORE that may not say the kernel "may still be executing this code" - the
	// code was never sent - so `abortMessage` is told which side of the send it is.
	let sent = false;
	// Set only for the window of this run's own defensive socket refresh (below). A
	// `kernel_gone` teardown in that window is the refresh proving the process dead,
	// and this run FOLLOWS it onto a fresh kernel - exactly what it did before it was
	// registered this early - rather than dying with the entry it was waiting on.
	let followRefresh: (() => void) | null = null;
	let abortReject: ((err: Error) => void) | null = null;
	const abortRace = new Promise<never>((_, reject) => {
		abortReject = reject;
	});
	// Swallow the race's own late rejection: after the run settles normally the
	// promise never rejects, and while it is live the `await`s below handle it — this
	// only marks it handled so a post-settle no-op can never surface unhandled.
	abortRace.catch(() => {});
	let abortReason: string | null = null;
	const triggerAbort = (err: Error) => {
		if (settled || aborted) return;
		aborted = true;
		if (err instanceof KernelExecuteAborted) abortReason = err.reason;
		run.aborted = true;
		abortReject?.(err);
	};
	const run: ActiveRun = {
		abort: (reason) => {
			if (followRefresh && reason === 'kernel_gone') {
				followRefresh();
				return;
			}
			triggerAbort(new KernelExecuteAborted(abortMessage(reason, { sent }), reason));
		}
	};
	nbKernel.activeRuns.add(run);
	/** This run is over before it reached the kernel: drop its abort handle. */
	const dropBeforeSend = () => {
		settled = true;
		nbKernel.activeRuns.delete(run);
	};

	let kernel: KernelConnection;
	try {
		kernel = await Promise.race([firstStart, abortRace]);
		// Rung-1 defensive refresh (closes x8's "every later run hangs"). A cached
		// connection whose socket the watchdog already convicted ('disconnected',
		// @jupyterlab's retries spent) would wedge this run in `_pendingMessages`
		// forever. Heal the transport before handing it a run - or, if the process is
		// gone, follow it to a fresh kernel. Only ever fires on a genuinely dead socket
		// (rare), so a healthy run pays nothing; single-flight coalesces with the
		// watchdog's own refresh.
		if (kernel.connectionStatus === 'disconnected') {
			const followed = new Promise<void>((resolve) => {
				followRefresh = resolve;
			});
			const refresh = refreshKernelConnection(abs);
			// Still running in the background if this run is aborted or follows early.
			refresh.catch(() => {});
			try {
				await Promise.race([refresh, followed, abortRace]);
			} finally {
				followRefresh = null;
			}
			// Re-resolve: a `kernel_gone` teardown dropped the old entry, so `getKernel`
			// starts a fresh process under a NEW entry, and the handle moves with it.
			const nextStart = getKernel(abs);
			const next = kernels.get(abs)!;
			if (next !== nbKernel) {
				nbKernel.activeRuns.delete(run);
				nbKernel = next;
				nbKernel.activeRuns.add(run);
			}
			kernel = await Promise.race([nextStart, abortRace]);
		}
		// Pre-send work against the started kernel (the Mojo pre-flight), inside the
		// same abort window. Abandoned, not cancelled, if this run is aborted: it is
		// bounded on its own (see `ensureMojoMagic`), and marking it handled keeps its
		// late outcome from surfacing unhandled.
		if (prepare) {
			const prepared = prepare();
			prepared.catch(() => {});
			await Promise.race([prepared, abortRace]);
		}
	} catch (err) {
		dropBeforeSend();
		throw err;
	}

	// A Cellar probe is stuck in this kernel. Parking behind it would leave this run
	// reading "running" over code that is not the user's, for as long as the probe
	// lasts, so it is refused now and says why.
	if (nbKernel.stuckProbe) {
		dropBeforeSend();
		throw new KernelExecuteAborted(abortMessage(PROBE_STUCK_REASON, { sent: false }), PROBE_STUCK_REASON);
	}

	// CLAIM our place in the execute queue, then wait for it — racing the wait
	// against our own abort. Two `requestExecute` on one kernel make @jupyterlab
	// mis-pair the interleaved idle/reply and wedge a run's `future.done` forever
	// (see NotebookKernel.execChain), so the ordering itself is not negotiable; what
	// this buys is that waiting for it is CANCELLABLE.
	const { ready: execReady, release: releaseExec } = beginExecLock(nbKernel);
	try {
		await Promise.race([execReady, abortRace]);
	} catch (err) {
		// Aborted while parked: this run is over before it ever reached the kernel.
		// Hand the chain on only once our PREDECESSOR has really finished. Releasing
		// now would let our successor put its `requestExecute` on the wire alongside
		// the predecessor's — the exact collision the lock exists to prevent. The
		// caller does not wait for that: it gets its rejection immediately, so the
		// queue slot frees and the cell stops reading "running" at once.
		void execReady.then(releaseExec, releaseExec);
		dropBeforeSend();
		throw err;
	}
	// An interrupt watched this run before it sent: the user asked to stop it, so
	// its code must not reach the kernel now that its turn has come.
	if (run.interruptRequested) {
		releaseExec();
		dropBeforeSend();
		throw new KernelExecuteAborted(abortMessage(INTERRUPT_ABORT_REASON, { sent: false }), INTERRUPT_ABORT_REASON);
	}
	// Read AFTER the wait so it reflects the state at the moment this run actually
	// reaches the kernel (a restart during the wait bumps the epoch), not the moment
	// it queued.
	const session = nbKernel.sessionId;

	let future: Kernel.IShellFuture<KernelMessage.IExecuteRequestMsg, KernelMessage.IExecuteReplyMsg>;
	try {
		if (!internal) {
			nbKernel.execsThisSession += 1;
			// A USER run: its busy/idle flips must reach the sidebar (see statusHandler).
			nbKernel.userRuns += 1;
		}
		// A caller-supplied `onEvent` can throw synchronously; the `requestExecute` send
		// can reject (e.g. the kernel is dead). Either way nothing will settle this run,
		// so both must release the exec lock now or every later execute on this kernel
		// would wedge behind a run that never ran (a permanent deadlock). Cover the whole
		// post-acquire body so no early throw can escape without releasing.
		onEvent({ type: 'kernel', id: kernel.id, session });
		// `allow_stdin` is explicit both ways. @jupyterlab defaults it to true, and a
		// request nobody answers blocks the kernel for good: that was the pdb bug.
		future = kernel.requestExecute({ code, stop_on_error: false, allow_stdin: stdin });
		sent = true;
		run.sent = true;
	} catch (err) {
		// Drop the abort handle: this run is over, and a handle left behind would make
		// `settleAfterInterrupt` see a run that can never end, so every LATER interrupt
		// on this kernel would report `forced` and force-abort runs that were fine.
		settled = true;
		nbKernel.activeRuns.delete(run);
		// Undo the just-applied user-run bookkeeping too.
		if (!internal) {
			nbKernel.userRuns -= 1;
			scheduleKernelStatus();
		}
		releaseExec();
		throw err;
	}

	// --- Idle watchdog + force-abort -----------------------------------------
	// `await future.done` is unbounded: a stalled websocket, an undelivered
	// `execute_reply`, or a dropped autorestart would leave it pending forever, so
	// the run's queue slot never frees and the notebook can never run again. Guard it
	// two ways, both resolving through the SAME race below (never a second release):
	//   (1) a PROBE-BACKED idle watchdog - if the kernel goes silent (no iopub, no
	//       status flip, no reply) for `idleMs`, the run is NOT aborted: the kernel is
	//       probed out-of-band (`probeKernelLiveness`) and only PROVEN death aborts.
	//       Silence is what a Spark query looks like, so silence alone may never kill;
	//   (2) a force-abort handle in `nbKernel.activeRuns`, so restart/autorestart/
	//       teardown can settle THIS run (see `abortActiveRuns`).
	// Either trigger rejects the race; `execute()` then disposes the future and
	// throws `KernelExecuteAborted`, and the caller's `finally` releases the slot.
	const idleMs = kernelIdleTimeoutMs();
	let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
	let suspectStrikes = 0;
	// The in-flight probe's controller, so the run's teardown can cancel a hung request
	// instead of leaving it holding a socket for the rest of the probe timeout.
	let probeController: AbortController | undefined;
	const armWatchdog = () => {
		if (settled || aborted) return;
		// A disabled watchdog (CELLAR_KERNEL_IDLE_TIMEOUT_MS=0) never arms a timer, so it
		// never probes and never aborts: the run relies solely on the force-abort path
		// (restart/autorestart/teardown) and the kernel's own reply, i.e. the pre-watchdog
		// world. `resetWatchdog` funnels here too, so kernel traffic is likewise a no-op.
		if (idleMs === WATCHDOG_DISABLED) return;
		if (watchdogTimer) clearTimeout(watchdogTimer);
		// A timer-fired rejection has no awaiter and would crash the app (the comm-subshell
		// trap this repo already hit), so make that structurally impossible here rather
		// than relying on `probeKernelLiveness` catching everything forever.
		watchdogTimer = setTimeout(() => void onIdleWindowExpired().catch(() => {}), idleMs);
		// The watchdog must never keep the Node process alive on its own.
		watchdogTimer.unref?.();
	};
	/**
	 * The idle window elapsed. This is NOT grounds to abort - it only means the kernel
	 * has been quiet, which is exactly what a healthy blocking cell looks like. Ask the
	 * kernel itself, out of band, and let the verdict decide:
	 *   alive   → healthy, re-arm; repeats forever, so a 3-hour job survives;
	 *   dead    → proven gone: abort now, freeing the queue slot (the watchdog's job);
	 *   suspect → ambiguous: abort only on `SUSPECT_STRIKES` consecutive readings;
	 *   unknown → the probe proved nothing (it failed or timed out with a socket we still
	 *             have, or the socket is mid-reconnect): re-arm, NEVER abort.
	 * The inconclusive stance is deliberate and matches the instance reaper's
	 * (`pidReapDecision`): killing REQUIRES a positive match, because the costs are not
	 * symmetric - a false abort destroys the user's real work (a cluster job that has
	 * run for an hour, unrecoverable), while a false re-arm only delays recovery of a
	 * notebook that is already broken, and the manual "Restart kernel" control remains
	 * the instant, always-available escape from that.
	 */
	const onIdleWindowExpired = async () => {
		if (settled || aborted) return;
		// `probeController` is a single shared slot but probes can overlap (drive the
		// window below the probe timeout). Capture this probe's own controller and only
		// clear the shared slot when it still holds THIS instance, so an overlapping probe
		// or the run's teardown always aborts the currently-live controller, never a
		// settled one and never nothing.
		const mine = new AbortController();
		probeController = mine;
		let result: ProbeResult;
		try {
			result = await probeKernelLiveness(kernel, mine);
		} finally {
			if (probeController === mine) probeController = undefined;
		}
		const { verdict, message } = result;
		// The run may have finished while the probe was in flight; if so it is settled
		// through the normal path and must not be touched (nor the watchdog re-armed).
		if (settled || aborted) return;
		if (verdict === 'alive' || verdict === 'unknown') {
			suspectStrikes = 0;
			armWatchdog();
			return;
		}
		if (verdict === 'suspect') {
			suspectStrikes += 1;
			if (suspectStrikes < SUSPECT_STRIKES) {
				armWatchdog();
				return;
			}
		}
		logWarn('kernel', `aborting run on ${abs}: ${message}`);
		// If the socket itself died ('disconnected'), heal the TRANSPORT (rung 1) so the
		// NEXT run gets a live socket instead of wedging in @jupyterlab's `_pendingMessages`
		// - the x8 bug. This run is already lost, so fire-and-forget; single-flight
		// coalesces with the run-dispatch defensive check, so the two triggers reconnect
		// once. On any other verdict (proven process death, or a lost reply on a still-live
		// socket) a socket refresh is not the repair, so recovery stays a manual restart.
		const socketDead = kernel.connectionStatus === 'disconnected';
		if (socketDead) void refreshKernelConnection(abs).catch(() => {});
		const recover = socketDead
			? 'The kernel connection is being refreshed; re-run the cell.'
			: 'Restart the kernel to recover.';
		triggerAbort(new KernelExecuteAborted(`${message} ${recover}`, 'idle_watchdog'));
	};
	/** Kernel traffic: the run is provably alive, so re-arm and forget any strikes. */
	const resetWatchdog = () => {
		suspectStrikes = 0;
		armWatchdog();
	};
	resetWatchdog(); // arm before any traffic can arrive

	// --- Time limit for a Cellar probe ----------------------------------------
	// Only an internal probe that asks for one gets it: user code may run for hours.
	// Past the limit the kernel is interrupted. That is safe here because this run
	// holds the exec lock, so the probe is the only code on the wire, and an idle
	// ipykernel ignores a SIGINT that lands after it finished. The lock is not handed
	// on until that signal has landed, so it can never reach the next run. A probe that surrenders
	// ends through its normal reply. One that does not is left running, since the
	// kernel really is still executing it, but the kernel is marked `stuckProbe` and
	// every run parked behind it is refused, so none of them reads as hanging.
	let internalTimer: ReturnType<typeof setTimeout> | undefined;
	let markedStuck = false;
	let internalSignal: Promise<boolean> | undefined;
	const onInternalTimeout = async () => {
		if (settled || aborted) return;
		logWarn('kernel', `a Cellar probe on ${abs} ran past ${timeoutMs}ms; interrupting it`);
		onTimeout?.('interrupting');
		internalSignal = signalInterrupt(kernel);
		const signalled = await internalSignal;
		const deadline = Date.now() + (signalled ? interruptGraceMs() : 0);
		while (!settled && !aborted && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, INTERRUPT_POLL_MS));
		}
		if (settled || aborted) return;
		markStuck();
	};
	const markStuck = () => {
		logWarn('kernel', `a Cellar probe on ${abs} did not stop when interrupted; refusing new runs until it ends`);
		const stuckId = future.msg.header.msg_id;
		nbKernel.stuckProbe = stuckId;
		markedStuck = true;
		const onStuckIopub = (_sender: unknown, msg: KernelMessage.IIOPubMessage) => {
			if (nbKernel.stuckProbe === stuckId) {
				const parentId = (msg.parent_header as { msg_id?: string } | undefined)?.msg_id;
				const idle = msg.header.msg_type === 'status' && (msg.content as { execution_state?: string }).execution_state === 'idle';
				if (!idle || parentId !== stuckId) return;
				nbKernel.stuckProbe = null;
			}
			kernel.iopubMessage.disconnect(onStuckIopub);
		};
		kernel.iopubMessage.connect(onStuckIopub);
		abortActiveRuns(
			nbKernel,
			PROBE_STUCK_REASON,
			[...nbKernel.activeRuns].filter((r) => r !== run && !r.sent)
		);
		onTimeout?.('stuck');
	};
	if (internal && timeoutMs != null && timeoutMs > 0) {
		// A timer-fired rejection has no awaiter, so it is swallowed here (see armWatchdog).
		internalTimer = setTimeout(() => void onInternalTimeout().catch(() => {}), timeoutMs);
		internalTimer.unref?.();
	}
	// A reply or stdin request on any channel is kernel activity: reset the watchdog.
	future.onReply = () => resetWatchdog();

	// --- stdin: input(), getpass(), pdb ----------------------------------------
	// The kernel blocks in `input()` until an `input_reply` answers its request. The
	// request is held on the kernel (`pendingInput`) for `answerInput`, and told to
	// the caller (`input_request`), which shows it in the UI. It ends when it is
	// answered, or when the run ends while it waits (an interrupt, a restart, the
	// watchdog): `clearInput` below, then `input_done`, so the input box goes away.
	// A run that an interrupt watched gets EOF for every request at once instead,
	// so a pdb that prompts again cannot hold the stop (see `interruptKernel`).
	let myInput: PendingInput | null = null;
	const clearInput = () => {
		if (!myInput) return;
		const id = myInput.id;
		if (nbKernel.pendingInput === myInput) nbKernel.pendingInput = null;
		myInput = null;
		onEvent({ type: 'input_done', id });
	};
	future.onStdin = (msg: KernelMessage.IStdinMessage) => {
		resetWatchdog();
		if (msg.header.msg_type !== 'input_request' || settled || aborted) return;
		const content = msg.content as { prompt?: unknown; password?: unknown };
		const prompt = typeof content.prompt === 'string' ? content.prompt : '';
		const password = content.password === true;
		const header = msg.header as KernelMessage.IInputReplyMsg['parent_header'];
		const send = (value: string) => future.sendInputReply({ status: 'ok', value }, header);
		clearInput();
		if (run.interrupting) {
			send(EOF_REPLY);
			return;
		}
		const request: PendingInput = {
			id: msg.header.msg_id,
			run,
			reply: (value, { echo = true } = {}) => {
				if (myInput !== request || settled || aborted) return false;
				// The echo goes first, so the transcript reads prompt, answer, then what
				// the kernel prints in response. Never for the EOF an interrupt sends.
				if (echo) onEvent({ type: 'output', output: { output_type: 'stream', name: 'stdout', text: inputEcho(prompt, value, password) } });
				clearInput();
				send(value);
				resetWatchdog();
				return true;
			}
		};
		myInput = request;
		nbKernel.pendingInput = request;
		onEvent({ type: 'input_request', id: request.id, prompt, password });
	};
	// Where pdb stopped, from the debugger hook. Only a run that can answer stdin
	// can be in the debugger, so only such a run listens.
	let inDebugger = false;
	const onDebug = (state: DebugStateView | null) => {
		if (settled || aborted || (!state && !inDebugger)) return;
		inDebugger = state !== null;
		onEvent({ type: 'debug', state });
	};
	if (stdin) nbKernel.debugListener = onDebug;

	// Output events carry a real nbformat output object under `output`, so the
	// caller can both stream them live to the browser AND accumulate them into
	// the cell's `outputs` for persistence — one shape, no divergence.
	// IOPub content is a dynamic Jupyter wire payload; narrow per msg_type.
	future.onIOPub = (msg: KernelMessage.IIOPubMessage) => {
		// Any iopub message (output, status flip, clear) is activity: keep the run alive.
		resetWatchdog();
		const t = msg.header.msg_type;
		const c = msg.content as Record<string, unknown>;
		// An output captured by an active Output widget (interact's result area) is
		// routed into that widget by registerWidgetOutputCapture; it must NOT also
		// land as a cell output, or the interact cell would double-render its result.
		// `outputCommForMsg` is truthy only while an Output is capturing this run's
		// msg_id (set/cleared by the widget's `msg_id` trait), so a normal cell run
		// is never affected.
		if (t === 'stream' || t === 'display_data' || t === 'execute_result' || t === 'error') {
			const parentId = (msg.parent_header as { msg_id?: string } | undefined)?.msg_id;
			if (outputCommForMsg(parentId)) return;
		}
		switch (t) {
			case 'status':
				onEvent({ type: 'status', execution_state: c.execution_state as string });
				break;
			case 'stream':
				onEvent({ type: 'output', output: { output_type: 'stream', name: c.name as string, text: c.text as string | string[] } });
				break;
			case 'execute_result':
				onEvent({
					type: 'output',
					output: {
						output_type: 'execute_result',
						data: c.data as Record<string, unknown>,
						metadata: (c.metadata ?? {}) as Record<string, unknown>,
						execution_count: c.execution_count as number | null
					}
				});
				break;
			case 'display_data':
				onEvent({
					type: 'output',
					output: { output_type: 'display_data', data: c.data as Record<string, unknown>, metadata: (c.metadata ?? {}) as Record<string, unknown> }
				});
				break;
			case 'error':
				onEvent({
					type: 'output',
					output: { output_type: 'error', ename: c.ename as string, evalue: c.evalue as string, traceback: c.traceback as string[] }
				});
				break;
			default:
				break;
		}
	};

	try {
		const reply = await Promise.race([future.done, abortRace]);
		// `func?` / `func??`. IPython answers those itself and returns the answer as a
		// `page` PAYLOAD on this reply, emitting no iopub output at all - so without
		// this the cell runs green and shows nothing. Translated here, beside the iopub
		// switch above, because it is the same job (a Jupyter wire message becoming an
		// nbformat output) and this is the one seam every run path shares. Emitted
		// BEFORE `done` so a caller accumulating outputs (run.ts) has it in hand when it
		// finalizes, and after every iopub frame, which is the order the kernel sent
		// them in. See execPayload.ts for why this is an output and not a tooltip.
		for (const output of pagePayloadOutputs(reply.content)) onEvent({ type: 'output', output });
		onEvent({ type: 'done', status: reply.content.status, execution_count: (reply.content as { execution_count?: number | null }).execution_count ?? null, session });
		return reply.content;
	} finally {
		settled = true;
		if (watchdogTimer) clearTimeout(watchdogTimer);
		if (internalTimer) clearTimeout(internalTimer);
		if (markedStuck && !aborted) nbKernel.stuckProbe = null;
		if (
			internal &&
			timeoutMs != null &&
			timeoutMs > 0 &&
			!markedStuck &&
			(abortReason === INTERRUPT_ABORT_REASON || abortReason === INTERRUPT_UNDELIVERED_REASON)
		) {
			markStuck();
		}
		// A probe still in flight can no longer change anything (its verdict is discarded
		// by the settled/aborted guard), so cancel its request rather than let a hung GET
		// hold a socket for the rest of the probe timeout.
		probeController?.abort();
		// The run is over, so no stdin request of it can be answered any more.
		if (nbKernel.debugListener === onDebug) nbKernel.debugListener = null;
		try {
			clearInput();
			if (inDebugger) onEvent({ type: 'debug', state: null });
		} catch {
			/* a caller's handler must not keep the exec lock held */
		}
		nbKernel.activeRuns.delete(run);
		if (!internal) {
			nbKernel.userRuns -= 1;
			// Reflect the now-idle kernel promptly, without depending on the idle
			// `statusChanged` flip's timing (it can land after userRuns hit 0 and be
			// suppressed). Coalesced + deduped, so this is at most one extra broadcast.
			scheduleKernelStatus();
		}
		// On an abort (watchdog trip or restart) the future is still live, awaiting a
		// reply that may never arrive: dispose it so its handlers detach. A future that
		// completed normally has already disposed itself, so only dispose when aborted.
		if (aborted) {
			try {
				future.dispose();
			} catch {}
		}
		// Hand this kernel's execute lock to the next run — even on abort, so a wedged
		// run the watchdog kills can never block every later execute behind it.
		if (internalSignal) void internalSignal.then(releaseExec, releaseExec);
		else releaseExec();
	}
}

/**
 * Read-only snapshot of notebook `nbPath`'s kernel for the sidebar's Kernels
 * section. Does NOT start a kernel — reports `started: false` until that
 * notebook's first execute().
 *
 * `session_id` is the epoch (see above). It is what lets a client notice that a
 * restart replaced the namespace - the kernel id survives a `restart()`, so it
 * cannot answer that question. The Databricks section re-checks its `spark`
 * session on every change to it.
 */
export function getKernelInfo(nbPath?: string | null) {
	const nbKernel = kernels.get(resolveNb(nbPath));
	if (!nbKernel || !nbKernel.connection) {
		return { started: false, id: null, name: 'python3', status: 'not started', session_id: null, memoryRss: null };
	}
	return {
		started: true,
		id: nbKernel.connection.id,
		name: nbKernel.connection.name || 'python3',
		status: nbKernel.connection.status, // 'idle' | 'busy' | 'starting' | 'dead' | …
		session_id: nbKernel.sessionId,
		memoryRss: kernelMemory.get(nbKernel.connection.id) ?? null
	};
}
