/**
 * Cellar — MCP agent-interface service layer.
 *
 * Transport-independent implementations of the core agent tools (spec §4).
 * Built on the shared in-process notebook document + kernel, so it exposes
 * *live* state and stays decoupled from kernel lifecycle. Every function is
 * UUID-addressed and honors per-cell hide/show: a cell with
 * `metadata.cellar.hidden_from_agent === true` never appears in any map, read,
 * search, section, or execution result.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
	listCells,
	getCell,
	getNotebook,
	addCell,
	setSource,
	setCellType,
	deleteCells,
	clearOutputsForCells,
	deleteWouldEmptyNotebook,
	moveCellTo,
	setVisibility,
	getHeaderNumbering,
	setHeaderNumbering as setHeaderNumberingDoc,
	setHideAllCode as setHideAllCodeDoc,
	setNotebookLanguage as setNotebookLanguageDoc,
	setHideInput as setHideInputDoc,
	setExportTarget as setExportTargetDoc,
	InvalidExportTargetError,
	setCellExports as setCellExportsDoc,
	setCellExportMain as setCellExportMainDoc,
	exportTargetInfoFor,
	exportTargetInfo,
	isPyTextNotebook,
	lastExportError,
	exportHazardsFor,
	getActiveNotebookPath,
	resolveNotebookPath,
	workspaceRelative,
	createNotebook as createNotebookDoc,
	notebookExists,
	getNotebookRoot,
	getNotebookLanguage,
	isNotebookUnavailable,
	NotebookUnavailableError
} from '../notebook';
import { reasonWithoutServerPath } from '../../serverMessage';
import { setNotebookRootAndRestart, listWorkspaceRoots } from '../notebook-root-actions';
import { resolveRootDir } from '../notebookRoot';
import { ROOTS_DIR, normalizeRootPath, textNotebookRootError } from '../../notebookRoot';
import { restartKernel, interruptKernel, kernelStatus, kernelSession, currentSessionId } from '../kernel';
import { kernelState, listVariables as _listVariables, inspectVariable as _inspectVariable } from '../inspect';
import { agentStatus as databricksStatus, agentRuntimeBlock, connectionStatus as databricksConnection, forAgent as databricksCatalog, previewTable, reconnectSession as databricksReconnect, connectCluster as databricksConnect, setRuntimeAdvertisement as databricksSetRuntime, listClustersForAgent as databricksClusters } from '../databricks';
import { publish } from '../events';
import { enqueueRun, queuesByNotebook, queuePosition, queueStateFor } from '../run-queue';
import { executeCellRun, clearOutputsForQueue } from '../run';
import { consolidateDestroysOutputs, consolidateImports, routeImports, runImportsCell } from '../imports-cell';
import { buildTree, resolveInWorkspace, workspaceRoot } from '../fstree';
import { isPyPath, isPyNotebookFile } from '../jupytext';
import { buildNotebookHtml, exportFilename } from '../export-html';
import { generatedModuleExists, foreignModuleAt } from '../export-py';
import { getNotebookStaleness, analyzeDataflow } from '../dataflow';
import { STALE_STATE, staleIdsInOrder } from '../../staleness';
import type { StalenessEntry, StalenessMap } from '../../staleness';
import { resolveSymbol, resolveImpact } from '../../symbolGraph';
import { isPyUnsupportedType, isSqlCell, nbCellType, isRawCell, isChatCell, languageTagFor, logicalCellType, textNotebookCellTypeError, textNotebookTypeMessage, InvalidNotebookLanguageError, TextNotebookLanguageError } from '../../cellLanguage';
import { isCodeHidden, hideInputExplicit } from '../../hideInput';
import {
	isExportCell,
	canExportCell,
	exportCellCount,
	exportDirectiveOwnsCell,
	exportEligibilityLanguage,
	exportLanguageOf,
	exportMarkedTwice,
	exportOtherModuleName,
	exportTargetLanguage,
	notebookHoldsExport
} from '../../exportRole';
import { isExportMainCell } from '../../rustExport';
import { hazardReport } from '../../exportHazard';
import { isHiddenFromAgent } from '../../agentVisibility';
import { computeHeadingNumbers, outlineHeadings } from '../../headings';
import { buildImageBlocks, canInlineImage, imagePlaceholder, isInlinableImageMime, MAX_FULL_OUTPUT_IMAGE_BLOCKS } from './image';
import type { ImageBlocks, ImageBlockPayload, ImageOutputRef, OmittedImage } from './image';
import {
	autoCheckpointBeforeAgentAction,
	checkpointBeforeDestructiveAgentAction,
	createCheckpoint,
	type CheckpointMeta
} from '../checkpoints';
import { computeHandles, resolveCellId } from './cellHandle';
import { forgetSessionActivity } from './userActivity';
import type { CellView, CellOutput, NotebookView, SessionId, LogicalCellType, QueueState, RunningView } from '../types';

// Output tiering caps (chars). Reads summarize; get_full_output is medium by
// default and only returns everything on explicit size=full.
const READ_CAP = 800;
const MEDIUM_CAP = 4000;

const asText = (s: unknown): string => (Array.isArray(s) ? s.join('') : ((s as string) ?? ''));
const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');
const stripAnsi = (s: string): string => (typeof s === 'string' ? s.replace(ANSI, '') : s);

const isHidden = isHiddenFromAgent;
const visibleCells = (nb?: string | null): CellView[] => listCells(nb).filter((c) => !isHidden(c));

// --- short cell-id handles --------------------------------------------------
//
// Every cell id emitted to the agent is a SHORT HANDLE (the shortest unique >=8
// char prefix of the full UUID — see cellHandle.ts), not the 36-char UUID that is
// stored in the .ipynb. Handles are computed over ALL of a notebook's cells (not
// just the visible ones a response shows), so a handle is unique within the whole
// document and `resolveRef` — which accepts a handle, any longer prefix, or the
// full UUID — always maps it back to exactly the cell it named.

/** Full-id → short-handle mapper for one notebook's current cells. */
function handleFn(nb?: string | null): (id: string) => string {
	const map = computeHandles(listCells(nb));
	return (id: string) => map.get(id) ?? id;
}

/** The short handle for one full cell id in `nb` (falls back to the id itself). */
export function handleFor(nb: string | null | undefined, fullId: string): string {
	return handleFn(nb)(fullId);
}

/**
 * Resolve a caller-supplied cell ref (short handle / longer prefix / full id) to a
 * full cell id, best-effort. The MCP boundary (server.ts) already resolves refs and
 * turns an ambiguous or unknown ref into an actionable tool error, so on the agent
 * path this only ever sees a full id (an instant exact match). It exists so the
 * service stays symmetric — the ids it EMITS (handles) can be fed straight back into
 * the ids it ACCEPTS — for direct callers and internally-reused handles. An
 * unresolvable ref is returned unchanged, preserving each function's existing
 * "unknown id → null/false" contract (the lookup then simply misses).
 */
function asFullId(nb: string | null | undefined, ref: string): string {
	try {
		return resolveCellId(listCells(nb), ref);
	} catch {
		return ref;
	}
}

/**
 * Resolve an agent-supplied cell reference (a short handle, any longer prefix, or
 * a full UUID) to the one full cell id it names, or throw an actionable error
 * (ambiguous prefix / not found). Applied at the tool boundary (server.ts) so all
 * downstream service + notebook code keeps working with full ids.
 */
export function resolveRef(nb: string | null | undefined, ref: string): string {
	return resolveCellId(listCells(nb), ref);
}

// --- per-MCP-session working notebook ---------------------------------------
//
// The captain runs many agents against ONE Cellar, each on its own notebook.
// Before this, every agent tool resolved to the single global "active" notebook
// (getActiveNotebookPath) — which is also the user's focused tab — so two agents
// could not work two notebooks, and the user switching tabs redirected every
// agent. The server model underneath is already per-notebook (docs keyed by
// absolute path; every op accepts an `nb` target); only the MCP tools hard-wired
// to "active".
//
// The fix: each MCP session (one per connected `cellar mcp` stdio bridge, keyed
// by its Streamable-HTTP `Mcp-Session-Id`, surfaced to every tool call as
// `extra.sessionId`) may PIN its own working notebook here. Targeting resolves
// as: explicit per-call `notebook` > this session's pin > the global active
// notebook (the backward-compatible fallback for a lone agent that never pins).
// A session's pin is wholly decoupled from the user's focus: switching the user's
// tab never touches it, and an agent pinning/editing its notebook never steals
// the user's focus (open/create surface it focus:false).
const sessionNotebooks = new Map<string, string>(); // mcp sessionId -> absolute notebook path

/** Whether this MCP session has pinned a working notebook. */
function isPinned(sessionId?: string | null): boolean {
	return !!(sessionId && sessionNotebooks.has(sessionId));
}

/**
 * Drop ALL per-session state for an ended MCP session (its transport closed, or
 * the idle reaper reclaimed it). Session-keyed state today is the pinned working
 * notebook here, plus the user-activity digest cursor in `userActivity.ts`; this
 * is the single place the session lifecycle (server.ts) calls to release it, so
 * anything else keyed by `sessionId` added later must be cleared here too.
 *
 * Deliberately SHARED-RESOURCE-SAFE: it forgets only this session's pin. The
 * notebook document and its per-notebook kernel are shared across sessions and
 * the UI, so this never closes a doc or touches a kernel — a reaped agent
 * session leaves every open notebook and every live kernel exactly as they were.
 * Idempotent: forgetting an unknown/already-forgotten session is a no-op.
 */
export function forgetSession(sessionId: string): void {
	sessionNotebooks.delete(sessionId);
	forgetSessionActivity(sessionId);
}

/**
 * The absolute notebook path a tool call targets. Precedence:
 *   1. an explicit per-call `notebook` (a one-off cross-notebook operation),
 *   2. this session's pinned working notebook,
 *   3. the global active notebook (the user's focused tab) — the fallback for a
 *      single agent that never declared a working notebook.
 * Explicit + pinned targets are resolved to the same canonical absolute id the
 * `docs` Map and every notebook op key on.
 */
export function targetFor(sessionId?: string | null, explicit?: string | null): string {
	if (explicit != null && String(explicit).trim()) return resolveNotebookPath(explicit);
	if (sessionId) {
		const pin = sessionNotebooks.get(sessionId);
		if (pin) return pin;
	}
	return getActiveNotebookPath();
}

/**
 * Pin THIS MCP session's working notebook without stealing the user's focus.
 * Open-or-create: opens the notebook, creating it when it does not exist (the
 * merged replacement for the old open_notebook + create_notebook tools). Pass
 * `createIfMissing:false` for open-only semantics (throws when the notebook does
 * not exist) — the one case the old open_notebook covered that a plain open-or-
 * create does not. Records the session→notebook binding and surfaces it as an
 * AVAILABLE tab (focus:false) so an open UI shows it without yanking the user off
 * their current tab. This is how an agent declares "I am working here"; every
 * subsequent read/write/run from this session defaults to it, regardless of which
 * tab the user later focuses.
 */
export function useNotebook(sessionId: string | undefined, name?: string, createIfMissing = true) {
	let rel = (name ?? '').trim();
	if (!rel) {
		// No name: default to an untitled notebook when creating (the old
		// create_notebook affordance); open-only has nothing to open.
		if (!createIfMissing) throw new Error('use_notebook requires a notebook name to open. Use list_notebooks to see existing notebooks.');
		rel = 'untitled';
	}
	rel = notebookNameToPath(rel);
	if (isPyPath(rel)) return usePyNotebook(sessionId, rel);
	const existed = notebookExists(rel);
	if (!existed && !createIfMissing) {
		throw new Error(`Notebook "${rel}" does not exist. Use list_notebooks to see workspace notebooks, or call use_notebook without create_if_missing:false (create is the default) to create it.`);
	}
	// createNotebookDoc opens an existing file or creates a new one; focus:false
	// keeps the user's tab where it is.
	const nb = createNotebookDoc(rel, null, { focus: false });
	return pinnedPayload(sessionId, nb, !existed);
}

/**
 * Resolve the `name` an agent passed into the workspace-relative path to open.
 *
 * A path that already NAMES its format is taken literally — `.ipynb` and, the fix
 * this rule exists for, `.py`: a jupytext / Databricks-source `.py` is a first-class
 * live notebook everywhere else in Cellar, and unconditionally appending `.ipynb`
 * rewrote `analysis.py` into a nonexistent `analysis.py.ipynb`. That was not merely
 * a discovery gap: `use_notebook` was the ONLY way to pin a session's working
 * notebook, so an agent working a `.py` could not pin at all, its target silently
 * followed the USER'S focused tab, and a later `add_and_run`/`edit_cell` could land
 * in whatever notebook the human had switched to. A `.py` that does not exist is
 * therefore an ERROR (see `usePyNotebook`), never a rewrite: an agent that typed a
 * path means that path.
 *
 * Only a path naming a NOTEBOOK FORMAT is taken literally, and that is the whole
 * rule: `.ipynb` and `.py`, nothing else. Everything else gets `.ipynb` appended -
 * the bare-name case (`untitled`, `analysis`) this has always served, AND any other
 * extension, whether or not a file exists there. Resolving `package.json` (or any
 * other real file) literally would pin it as the session's working notebook and let
 * the first `add_cell`/`edit_cell` persist nbformat JSON over the user's file, so
 * mere existence must never make a path notebook-shaped.
 */
function notebookNameToPath(rel: string): string {
	if (/\.ipynb$/i.test(rel) || isPyPath(rel)) return rel;
	return rel + '.ipynb';
}

/**
 * Open-and-pin a `.py` notebook. Split out because the two things `useNotebook`
 * does for an `.ipynb` — create-if-missing, and trusting the extension — are both
 * wrong here:
 *
 *   - Cellar cannot CREATE a `.py` notebook. `jpFormat` (which format to write it
 *     back in) is recorded by `loadDoc` when it PARSES the file, so a doc invented
 *     for a path with no file would persist as nbformat JSON into a `.py` - a
 *     corrupt file, silently. Missing is an error naming the way to get one.
 *   - Being a `.py` does not make a file a notebook. A plain module has no cell
 *     structure; opening one would hand the agent a document whose cells are an
 *     artifact of the converter. `isPyNotebookFile` is the ONE predicate this and
 *     `list_notebooks` share, so what is offered is exactly what is accepted. It
 *     applies the same marker VOCABULARY as the UI's detection route over a bounded
 *     header prefix rather than the whole file, which is NOT a parity claim against
 *     the UI - see `DETECT_PREFIX_BYTES` for where the two can disagree.
 */
function usePyNotebook(sessionId: string | undefined, rel: string) {
	if (!notebookExists(rel)) {
		throw new Error(
			`Notebook "${rel}" does not exist, and Cellar cannot create a .py notebook (its format is read from the file). Use list_notebooks to see workspace notebooks, or create a .ipynb (use_notebook without the .py) and save it as .py from the app.`
		);
	}
	if (!isPyNotebookFile(resolveNotebookPath(rel))) {
		throw new Error(
			`"${rel}" is a plain Python file, not a notebook: it carries no jupytext/Databricks cell marker (a "# Databricks notebook source" header, "# %%", or jupytext front matter), so Cellar opens it as text. Use list_notebooks to see the workspace's notebooks.`
		);
	}
	// Opens the existing file (loadDoc parses it and records its `.py` format) and
	// surfaces it as an available tab; focus:false keeps the user's tab where it is.
	return pinnedPayload(sessionId, createNotebookDoc(rel, null, { focus: false }), false);
}

/** The one `use_notebook` result shape, so the `.ipynb` and `.py` paths cannot drift. */
function pinnedPayload(sessionId: string | undefined, nb: NotebookView, created: boolean) {
	if (sessionId) sessionNotebooks.set(sessionId, nb.path);
	return {
		working_notebook: workspaceRelative(nb.path),
		path: nb.path,
		created,
		pinned: !!sessionId,
		cells: cellCount(nb),
		root: getNotebookRoot(nb.path),
		note: sessionId
			? 'Pinned as this session\'s working notebook. Your reads/writes/runs now default to it; pass notebook:"other.ipynb" for a one-off cross-notebook op.'
			: 'Opened, but this connection exposes no session id, so it could not be pinned; operations still default to the active notebook.'
	};
}

/**
 * Declare (or clear, with '') a notebook's CODE ROOT: the workspace-relative
 * directory its kernel runs in and imports from. Kept apart from `useNotebook`
 * (which stays synchronous) because applying a root frees that notebook's kernel,
 * which is async — `use_notebook`'s handler composes the two, so an agent still
 * declares its notebook and its root in one call.
 *
 * Throws (naming the path and the fix) when the root is not a usable directory
 * inside the workspace; nothing is written and no kernel is freed.
 */
export async function setNotebookRoot(root: string | null, nb?: string | null) {
	const change = await setNotebookRootAndRestart(root, nb);
	return {
		root: change.root,
		root_changed: change.changed,
		...(change.changed
			? { kernel_restarted: change.kernel_restarted, namespace_cleared: change.namespace_cleared }
			: {}),
		// Agent wiring into an adopted worktree is REPORTED, never thrown (see
		// worktree-agent-config.ts rule 4) — so it has to reach a caller, or the
		// guarantee is unobservable and a `skipped` write, an EACCES, or an exclude
		// that could not be arranged (which leaves the user's checkout dirty) are all
		// discarded silently. Conditional, so an ordinary root change is unchanged.
		...(change.agent_config ? { agent_config: change.agent_config } : {})
	};
}

/**
 * Refuse a root `use_notebook` could not apply BEFORE anything else happens.
 *
 * `use_notebook` OPENS-OR-CREATES its notebook and pins the session to it, both
 * of which are already done by the time `setNotebookRoot` could throw — so a
 * mistyped root used to leave a freshly created `untitled.ipynb` pinned behind
 * its own error. Both refusals the write path can raise are therefore raised here
 * first, each through that path's OWN rule (never a second validation rule or a
 * second message), so a refused root creates and pins nothing:
 *
 *   - a `.py` notebook cannot HOLD a root (it stores no notebook metadata, so the
 *     declaration would be gone on the next reload). Checked from the resolved
 *     NAME, which is what decides the format here: `useNotebook` dispatches a
 *     `.py` path to `usePyNotebook`, which opens only a real `.py` notebook, and
 *     an `.ipynb` never carries a `jpFormat` - so this and the write path's
 *     `isTextNotebook` agree, without loading a document to find out. Clearing
 *     ('' / null) stays allowed: it can only remove state, never strand it.
 *   - anything that is not a usable directory inside the workspace.
 */
export function assertRootUsable(root: string | null | undefined, name?: string): void {
	const rel = (name ?? '').trim();
	const declared = normalizeRootPath(root);
	if (declared && rel && isPyPath(notebookNameToPath(rel))) throw textNotebookRootError(declared);
	resolveRootDir(root);
}

/**
 * Apply a code root to the session's ALREADY-PINNED working notebook — the
 * `use_notebook(root)`-without-a-name case.
 *
 * Re-rooting the notebook you are working in must not silently repoint your
 * session at a new notebook, which is what falling through to `useNotebook`'s
 * `untitled` default did. With nothing pinned there is no notebook the root could
 * belong to, so that is an error naming the ambiguity rather than an invented
 * notebook.
 */
export async function setRootOnWorkingNotebook(sessionId: string | undefined, root: string | null) {
	if (!isPinned(sessionId)) {
		throw new Error(
			'use_notebook: `root` without `name` re-roots THIS session\'s working notebook, but this session has not pinned one yet. Call use_notebook(name) first, or pass name and root together to say which notebook the root belongs to.'
		);
	}
	const abs = targetFor(sessionId);
	return {
		working_notebook: workspaceRelative(abs),
		path: abs,
		created: false,
		pinned: true,
		cells: cellCount(getNotebook(abs)),
		...(await setNotebookRoot(root, abs))
	};
}

/**
 * MCP `list_roots`. The workspace's code roots: every directory under the
 * conventional `roots/`, plus any root a live notebook declares elsewhere. Each
 * entry names the branch/commit checked out there (a root is normally a git
 * worktree, so that is what identifies the code under review) and which notebooks
 * currently point at it.
 *
 * A workspace that has never adopted roots returns an empty list — nothing to
 * declare, and every notebook runs at the workspace root exactly as before.
 */
export async function listRoots(sessionId?: string) {
	const roots = await listWorkspaceRoots();
	const workingAbs = targetFor(sessionId);
	return {
		workspace: workspaceRoot(),
		working_notebook: workspaceRelative(workingAbs),
		working_root: getNotebookRoot(workingAbs),
		roots,
		note: roots.length
			? 'A root is a directory (normally a git worktree) that a notebook\'s KERNEL runs in and imports from. Declare one with use_notebook(name, root:"roots/…"); pass root:"" to run at the workspace root again. Changing it frees that notebook\'s kernel (its namespace is cleared). An entry marked external:true lies OUTSIDE the workspace (a sibling worktree of this repo): its kernel runs there, but every file path you read or write stays workspace-relative and cannot reach into it.'
			: `No code roots in this workspace: every notebook runs at the workspace root. Roots are directories under \`${ROOTS_DIR}/\` or any registered worktree of this repo (\`git worktree add ${ROOTS_DIR}/<name> <branch>\`, or a sibling \`git worktree add ../<name> <branch>\`), created by the user.`
	};
}

/**
 * This session's current working-notebook target, and whether it is a genuine
 * pin or the active-notebook fallback — so an agent can confirm where its edits
 * will land, and notice when an unpinned target could move as the user switches
 * tabs.
 */
export function currentNotebook(sessionId?: string) {
	const pinned = isPinned(sessionId);
	const abs = targetFor(sessionId);
	return {
		working_notebook: workspaceRelative(abs),
		path: abs,
		pinned,
		source: pinned ? 'session_pin' : 'active_fallback',
		active_notebook: workspaceRelative(getActiveNotebookPath()),
		...(pinned ? {} : { note: 'No working notebook pinned: defaulting to the user\'s active tab, which moves when they switch tabs. Call use_notebook(name) to pin your own.' })
	};
}

function firstLine(src: string, cap = 80): string {
	const line = (src || '').split('\n').find((l) => l.trim()) ?? '';
	return line.length > cap ? line.slice(0, cap) + '…' : line;
}

/** Markdown header info (level 1-6 + title) or null. */
function headerInfo(cell: CellView): { level: number; title: string } | null {
	if (cell.cell_type !== 'markdown') return null;
	const line = (cell.source || '').split('\n').find((l) => l.trim()) ?? '';
	const m = /^(#{1,6})\s+(.*)$/.exec(line.trim());
	return m ? { level: m[1].length, title: m[2].trim() } : null;
}

function hasOutput(cell: CellView): boolean {
	return cell.cell_type === 'code' && (cell.outputs || []).length > 0;
}

/**
 * The per-cell "hide code input" fields for a map leaf, applying the SAME
 * precedence the UI and the HTML export use (`hide_input ?? hide_all_code`, see
 * `$lib/hideInput`). Only a code cell can hide its input, so a markdown cell
 * contributes nothing.
 *
 * Kept compact like the other conditional leaf fields: `code_hidden: true` only
 * when the code is EFFECTIVELY hidden (its editor is not shown to the human), and
 * `hide_input` only when the cell carries an EXPLICIT per-cell override. Their
 * absence means "code shown, following the notebook default" — the common case —
 * so a report_view-on notebook still lets the agent spot the one cell whose code
 * a human deliberately kept visible (it reports `hide_input: false` with no
 * `code_hidden`).
 */
function hideInputFields(cell: CellView, hideAllCode: boolean): Record<string, boolean> {
	if (cell.cell_type !== 'code') return {};
	const explicit = hideInputExplicit(cell);
	return {
		...(isCodeHidden(cell, hideAllCode) ? { code_hidden: true } : {}),
		...(explicit === undefined ? {} : { hide_input: explicit })
	};
}

/**
 * The display-only auto-number each heading currently renders with, keyed by cell
 * id - the exact strings the human reads ("1", "2.3"), or `{}` when no level is
 * numbered. Two things make the lookup line up with the section tree:
 *
 *  - It is computed over ALL cells, not `visibleCells`. A cell hidden from the
 *    agent still renders for the human and still consumes a counter, so numbering
 *    the visible subset would report numbers that are on no screen.
 *  - `computeHeadingNumbers` keys a cell's LEADING heading by its plain cell id
 *    (`foldKey(id, 0) === id`), which is the only heading `headerInfo` reads. A
 *    later heading in the same cell keys as `<id>#<seg>` and is simply absent
 *    here - it is not a section to this layer either (see headerInfo).
 */
function headingNumbers(nb?: string | null, levels?: readonly number[]): Record<string, string> {
	const enabled = levels ?? getHeaderNumbering(nb);
	if (!enabled.length) return {};
	return computeHeadingNumbers(outlineHeadings(listCells(nb)), new Set(enabled));
}

/**
 * The one definition of "ran this session": a recorded run epoch identifies the
 * live namespace only when a kernel is up and the epochs match.
 *
 * @param {number|null|undefined} session epoch a run was stamped with
 * @param {number|null} sid current epoch, or null when no kernel is running
 */
const isLiveSession = (session: SessionId | null | undefined, sid: SessionId | null): boolean =>
	sid != null && session === sid;

/**
 * Did this cell execute against the kernel namespace that is live right now?
 *
 * A cell's `outputs` are persisted in the `.ipynb` and outlive both the kernel
 * and the server process, so they say nothing about the current session. The
 * runtime-only `cellar.lastRun.session` stamp (see notebook.js `setLastRun`)
 * does: it equals the kernel-session epoch the run started in, and a restart /
 * rebind / autorestart bumps that epoch.
 *
 * @param {object} cell
 * @param {number|null} sid current epoch, or null when no kernel is running
 */
function ranThisSession(cell: CellView, sid: SessionId | null): boolean {
	if (cell.cell_type !== 'code') return false;
	return isLiveSession(cell.metadata?.cellar?.lastRun?.session, sid);
}

/**
 * Did the last run attempt fail because no kernel could be reached, AND is the
 * kernel still unreachable? Recorded by the run entry points on the runtime-only
 * lastRun stamp, so it can never be read off disk.
 *
 * The liveness check (`sid == null` — no kernel is running) is what keeps the
 * signal honest. The stamp alone is sticky: only re-running that one cell clears
 * it, so the boot race — MCP serves before the Jupyter sidecar finishes starting,
 * an agent's first `run_cell` is rejected, the sidecar comes up moments later —
 * would leave that cell claiming a LIVE kernel-down failure forever while every
 * other cell runs fine. Deriving it means the marker expires by itself the instant
 * a kernel exists, and the cell falls back to `error_persisted`: its saved
 * CellarError really is leftover from an attempt that executed in no session.
 * Same shape as `ran_this_session`, likewise derived by comparing epochs rather
 * than stored as a boolean.
 *
 * @param {object} cell
 * @param {number|null} sid current epoch, or null when no kernel is running
 */
const kernelUnavailable = (cell: CellView, sid: SessionId | null): boolean =>
	sid == null && cell.metadata?.cellar?.lastRun?.kernel_unavailable === true;

/**
 * A CHAT cell's own status words. A chat run touches no kernel and stamps no
 * session epoch, so the vocabulary below - every word of which answers "does
 * what this cell defined still exist in the kernel?" - has no meaning for it,
 * and answering in that vocabulary is not merely imprecise but actively
 * harmful: a just-answered reply came out as `ok_persisted`, which the doctrine
 * defines as a leftover from a previous session and instructs agents to distrust
 * and RE-RUN. Re-running a chat cell is a billed, nondeterministic model turn
 * that overwrites the reply the user may be reading. A flag beside a misleading
 * label is a trap, so the LABEL changes:
 *
 *   ok_chat_reply          this server process ran it and it answered
 *   error_chat_reply       this server process ran it and the run failed
 *   chat_reply_persisted   a saved reply carrying no run stamp (i.e. after a reload)
 *   unrun                  no reply, and no run this process made
 *
 * Read off the runtime-only `lastRun` stamp, which is stripped on save - so its
 * presence IS "this process ran it", exactly as the epoch is for a kernel cell.
 * `ran_this_session` stays honestly false throughout: no code executed in any
 * kernel session.
 */
function chatRunStatus(cell: CellView): string {
	const lastRun = cell.metadata?.cellar?.lastRun;
	if (lastRun) return lastRun.status === 'ok' ? 'ok_chat_reply' : 'error_chat_reply';
	return (cell.outputs || []).length ? 'chat_reply_persisted' : 'unrun';
}

/**
 * Per-cell run status, with persisted and live-session execution kept strictly
 * apart — conflating them is what lets an agent build on variables that were
 * never defined this session:
 *
 *   n/a                       markdown cell
 *   unrun                     no saved outputs, and it has not run this session
 *   ok_session                ran this session, no error
 *   error_session             ran this session and raised
 *   ok_persisted              saved outputs from a PREVIOUS session; nothing it defines exists now
 *   error_persisted           saved error output from a PREVIOUS session
 *   error_kernel_unavailable  the kernel could not be reached; this failure is LIVE, not leftover
 *   error_refused             Cellar refused the run before any code reached a kernel; LIVE, not leftover
 *
 * A CHAT cell answers in its own vocabulary instead (see `chatRunStatus`): it is
 * an nbformat code cell, so it reaches this function, but it runs no kernel and
 * the words above would all assert something about a namespace it never touched.
 *
 * For a cell that ran this session the recorded run status is authoritative — a
 * cell can run successfully and emit no outputs at all (`lp = load()`), which
 * output inspection alone would misreport as `unrun`. Only an explicit `ok`
 * counts as success; jupyter's `abort` (and anything else) reads as an error, so
 * an agent is never told a run succeeded when it did not.
 *
 * `error_kernel_unavailable` is a status about the RUN ATTEMPT and is orthogonal
 * to `ran_this_session`, which stays false: no code executed in any session. It
 * exists so a failure raised seconds ago by the run the agent just requested is
 * never mislabelled `error_persisted`, which the doctrine tells agents to ignore
 * as leftover. It reports only while the kernel is still unreachable — once one
 * is up, the saved CellarError genuinely is leftover and reads as
 * `error_persisted` (see `kernelUnavailable`).
 */
function runStatus(cell: CellView, sid: SessionId | null): string {
	if (cell.cell_type !== 'code') return 'n/a';
	if (isChatCell(cell)) return chatRunStatus(cell);
	if (ranThisSession(cell, sid)) {
		return cell.metadata?.cellar?.lastRun?.status === 'ok' ? 'ok_session' : 'error_session';
	}
	if (kernelUnavailable(cell, sid)) return 'error_kernel_unavailable';
	// A refusal (no Evcxr for a Rust notebook, a SQL cell in one) has no session to
	// stamp. `lastRun` is runtime-only, so its presence means THIS process made the
	// attempt: the failure is live and must not read as `error_persisted`.
	if (cell.metadata?.cellar?.lastRun?.refused) return 'error_refused';
	const outs = cell.outputs || [];
	if (!outs.length) return 'unrun';
	return outs.some((o) => o.output_type === 'error') ? 'error_persisted' : 'ok_persisted';
}

// Outputs carry `data` only on execute_result/display_data; guard before probing.
// ONE bundle can hold several rasterizations of the same figure (matplotlib with
// `figure_formats = {'png','svg'}` emits both), so an INLINABLE key wins over the
// merely-first one — otherwise the svg would be chosen, the block policy would
// decline it, and the agent would get no picture while a viewable PNG sat in the
// same output. Every surface derives from this one function (the placeholder and
// the image block alike), so `images[i].mime` and `outputs[i].image` can never
// disagree about which mime an output_index carries.
const imageKey = (o: CellOutput): string | undefined => {
	const data = 'data' in o ? o.data : undefined;
	if (!data) return undefined;
	const keys = Object.keys(data).filter((k) => k.startsWith('image/'));
	return keys.find(isInlinableImageMime) ?? keys[0];
};

/**
 * A cell's image outputs, addressed by their index in `outputs`, ready for the
 * one block policy (`image.ts` `buildImageBlocks`). Every tool that SHOWS images
 * collects them here, so what an agent sees never depends on which tool it used.
 */
function imageRefs(outputs: CellOutput[] | undefined): ImageOutputRef[] {
	const refs: ImageOutputRef[] = [];
	(outputs || []).forEach((o, output_index) => {
		const mime = imageKey(o);
		// asText, not String(): nbformat stores a raster as an ARRAY of lines, and
		// String(['ab','cd']) comma-joins it into base64 a strict host validator
		// rejects - which fails the ENTIRE tool result, the exact failure this
		// module's allowlist and ceilings exist to prevent.
		if (mime && 'data' in o) refs.push({ output_index, mime, b64: asText(o.data[mime]) });
	});
	return refs;
}

/**
 * The `images` / `images_omitted` fields a tool result carries when the cell
 * produced figures. `images` holds the base64 raster; the TRANSPORT (server.ts)
 * lifts it out into real MCP image blocks and keeps only the metadata in the JSON
 * text, so the payload is never stringified into the text content twice.
 */
function imageFields({ images, omitted }: ImageBlocks): { images?: ImageBlockPayload[]; images_omitted?: OmittedImage[] } {
	return {
		...(images.length ? { images } : {}),
		...(omitted.length ? { images_omitted: omitted } : {})
	};
}

function outputText(o: CellOutput): string {
	switch (o.output_type) {
		case 'stream':
			return asText(o.text);
		case 'execute_result':
		case 'display_data': {
			const d = o.data || {};
			const img = imageKey(o);
			// An image cell shows an enriched, image-token-free placeholder (mime +
			// dimensions + bytes) even when a text/plain repr exists, so the agent
			// knows an image is there and how big before fetching it with
			// get_full_output. The text/plain repr of a figure is just `<Figure …>`.
			if (img) return imagePlaceholder(img, asText(d[img]));
			if (d['text/plain']) return asText(d['text/plain']);
			return '[rich output]';
		}
		case 'error':
			return stripAnsi((o.traceback || [o.ename + ': ' + o.evalue]).join('\n'));
		default:
			return '';
	}
}

/**
 * Upper bound on how much of ONE cell's concatenated output text `searchCells`
 * scans. It used to stringify EVERY output of every cell in full, so a single
 * query over an output-heavy notebook could serialize megabytes; this bounds the
 * scanned text per cell. A match sitting past the cap inside one giant output is
 * missed — the accepted trade for not serializing the whole document — but WHICH
 * cells are searched is unchanged, and the cap is generous enough that ordinary
 * outputs are scanned whole.
 */
export const SEARCH_SCAN_CAP = 100_000;

/**
 * A cell's output text for the search scan, concatenated but stopped once
 * `SEARCH_SCAN_CAP` characters have accumulated (the last output is sliced to fit
 * exactly). Bounds the work per cell without changing which cells are scanned.
 */
export function scanOutputText(outputs: CellOutput[] | undefined): string {
	let acc = '';
	for (const o of outputs || []) {
		if (acc.length >= SEARCH_SCAN_CAP) break;
		const t = outputText(o);
		const sep = acc ? '\n' : '';
		const room = SEARCH_SCAN_CAP - acc.length - sep.length;
		acc += sep + (t.length > room ? t.slice(0, room) : t);
	}
	return acc;
}

/** Cap text, with a dataframe-aware shape+head summary for pandas reprs. */
function capText(text: string, cap: number): { text: string; truncated: boolean } {
	const df = text.match(/\[(\d+) rows x (\d+) columns\]/);
	if (df) {
		const lines = text.split('\n');
		const head = lines.slice(0, 12).join('\n');
		return {
			text: lines.length > 12 ? head + `\n… (dataframe: ${df[1]} rows × ${df[2]} columns)` : text,
			truncated: lines.length > 12
		};
	}
	if (text.length > cap) return { text: text.slice(0, cap) + `\n… [truncated ${text.length - cap} chars, use get_full_output]`, truncated: true };
	return { text, truncated: false };
}

/**
 * Collapse library-internal middle frames of a Python traceback so the parts that
 * identify the culprit survive a cap: the exception header, EVERY user (notebook)
 * frame, and the FIRST and LAST frames are always kept; a contiguous run of
 * site-packages/stdlib frames between them becomes a `… N library frames elided …`
 * marker. Deliberately conservative — it only acts when it can cleanly parse ≥4
 * frame openers, and returns the text unchanged otherwise, so it never mangles a
 * traceback it doesn't understand. The full, un-elided stack stays reachable via
 * `get_full_output(id, size:'full')` (that path passes cap=Infinity, which skips
 * this entirely).
 */
function elideTraceback(text: string): string {
	const lines = text.split('\n');
	// Frame openers across IPython + classic Python: "Cell In[N], line X",
	// "File <path>:X, in ...", and '  File "<path>", line X, in ...'.
	const isOpener = (l: string) => /^Cell In\[/.test(l) || /^File .+?:\d+/.test(l) || /^\s*File ".+?", line \d+/.test(l);
	const starts: number[] = [];
	for (let i = 0; i < lines.length; i++) if (isOpener(lines[i])) starts.push(i);
	if (starts.length < 4) return text; // too few frames to be worth eliding / to parse confidently
	const head = lines.slice(0, starts[0]);
	// A block runs from its opener to the next opener (the last block also holds the
	// trailing `ename: evalue` line), so always keeping the last block keeps the tail.
	const blocks = starts.map((from, k) => lines.slice(from, k + 1 < starts.length ? starts[k + 1] : lines.length));
	const isLibrary = (opener: string) => /site-packages|dist-packages|[/\\]lib[/\\]python|<frozen /.test(opener);
	const out = [...head];
	let elided = 0;
	const flush = () => {
		if (elided) out.push(`… ${elided} library frame${elided > 1 ? 's' : ''} elided …`);
		elided = 0;
	};
	blocks.forEach((block, i) => {
		const keep = i === 0 || i === blocks.length - 1 || !isLibrary(block[0]);
		if (keep) {
			flush();
			out.push(...block);
		} else {
			elided++;
		}
	});
	flush();
	return out.join('\n');
}

function summarizeOutput(o: CellOutput, cap: number) {
	const base: Record<string, unknown> = { type: o.output_type };
	if (o.output_type === 'error') Object.assign(base, { ename: o.ename, evalue: o.evalue });
	const img = imageKey(o);
	if (img) base.image = img;
	let text = outputText(o);
	// Elide library frames only when capping; the full stack must survive size='full'.
	if (o.output_type === 'error' && cap !== Infinity) text = elideTraceback(text);
	return { ...base, ...capText(text, cap) };
}

const summarizeOutputs = (cell: CellView, cap: number) => (cell.outputs || []).map((o) => summarizeOutput(o, cap));

/**
 * The staleness annotation for a read/run result, from a per-cell verdict
 * (`$lib/staleness.js`). Always carries `stale_state` (not_run / fresh / stale /
 * n/a); a stale cell additionally carries WHY and the upstream cell ids that made
 * it stale, so an agent knows exactly what to re-run before trusting the output.
 */
function staleFields(
	entry: StalenessEntry | undefined | null,
	toHandle: (id: string) => string = (x) => x
): Record<string, unknown> {
	if (!entry) return {};
	const out: Record<string, unknown> = { stale_state: entry.state };
	if (entry.state === STALE_STATE.STALE) {
		out.stale = true;
		out.stale_reason = entry.reason;
		// The upstream cell ids the agent must re-run are handles too, so they can be
		// passed straight back to run_cell / read_cells.
		if (entry.upstream?.length) out.stale_upstream = entry.upstream.map(toHandle);
	}
	return out;
}

/**
 * The `language` field an agent-facing cell projection carries: the `cellar.language`
 * tag for a tagged code cell (`sql`, `chat`), and NOTHING for a plain code,
 * markdown or raw cell - whose type field already says what they are. A plain code
 * cell's LANGUAGE is the NOTEBOOK's (`get_notebook_map`'s `display.language`), so
 * nothing per-cell reports it.
 *
 * Read through `languageTagFor` rather than as a ternary per projection: the two
 * projections that report it (`readForm` and `getNotebookMap`'s `leaf`) each carried
 * their own copy, so a new tagged language landed on the agent surface as an
 * untagged `code` cell in whichever one was not updated - and an agent that cannot
 * see a cell is Mojo will write Python into it.
 */
function languageField(cell: CellView): { language?: string } {
	const tag = languageTagFor(logicalCellType(cell));
	return tag ? { language: tag } : {};
}

function readForm(
	cell: CellView,
	cap = READ_CAP,
	sid: SessionId | null = currentSessionId(),
	staleEntry: StalenessEntry | null = null,
	toHandle: (id: string) => string = (x) => x
) {
	return {
		id: toHandle(cell.id),
		type: cell.cell_type,
		...languageField(cell),
		source: cell.source,
		run_status: runStatus(cell, sid),
		...staleFields(staleEntry, toHandle),
		outputs: summarizeOutputs(cell, cap)
	};
}

// --- lifecycle --------------------------------------------------------------

// Each notebook has its OWN kernel, so every lifecycle op resolves to the
// notebook the caller is targeting (its pinned working notebook, via `targetFor`
// in server.ts). An agent restarting/interrupting its kernel therefore touches
// ONLY its own notebook — never the user's or another agent's namespace.
export const kernel = {
	restart: (nb?: string | null) => restartKernel(nb),
	interrupt: (nb?: string | null) => interruptKernel(nb),
	// `id` is the only field unique to kernelStatus(); both report the same
	// `status`, so let kernelSession() be its single source of truth.
	status: (nb?: string | null) => ({ id: kernelStatus(nb).id, ...kernelSession(nb) })
};

/**
 * List every notebook in the workspace so the agent can discover names to open.
 * Walks the workspace file tree (skipping noise dirs) and marks which notebook
 * is currently active. Paths are workspace-relative (what `use_notebook` accepts).
 *
 * "Notebook" means every `.ipynb`, PLUS a `.py` carrying a jupytext / Databricks
 * cell marker — those are live, kernel-attached notebooks everywhere else in
 * Cellar, and omitting them here left an agent unable to discover the one thing
 * `use_notebook` needs in order to PIN its working notebook (see
 * `notebookNameToPath` for why an unpinnable notebook is a correctness problem,
 * not a nicety). A plain `.py` module is deliberately NOT listed: it has no cell
 * structure, and the marker rule here is the same `isPyNotebookFile` the open path
 * enforces, so everything listed can actually be opened. That sniff costs one
 * bounded read per `.py` in the workspace, which is why it reads a header prefix
 * rather than the file.
 */
export function listNotebooks(sessionId?: string) {
	const activeAbs = getActiveNotebookPath();
	const workingAbs = targetFor(sessionId);
	const paths: string[] = [];
	// Structural view of an fstree node; the walk only needs these fields.
	interface TreeNodeLike {
		type: string;
		name: string;
		path: string;
		children?: TreeNodeLike[];
	}
	const walk = (nodes: TreeNodeLike[]) => {
		for (const n of nodes) {
			if (n.type === 'dir') walk(n.children || []);
			else if (n.type !== 'file') continue;
			else if (/\.ipynb$/i.test(n.name) || (isPyPath(n.name) && isPyNotebookFile(resolveNotebookPath(n.path)))) paths.push(n.path);
		}
	};
	const { root, tree } = buildTree();
	walk(tree as TreeNodeLike[]);
	paths.sort();
	return {
		working_notebook: workspaceRelative(workingAbs),
		notebooks_pinned: isPinned(sessionId),
		workspace: root,
		// `active` = the user's focused tab; `working` = THIS session's target (its
		// pin, or the active notebook when unpinned). They differ whenever an agent
		// pinned a notebook other than the one the user is looking at.
		notebooks: paths.map((rel) => {
			const abs = resolveNotebookPath(rel);
			return { path: rel, active: abs === activeAbs, working: abs === workingAbs };
		})
	};
}

const cellCount = (nb: { cells?: unknown[] }) => (nb.cells ? nb.cells.length : 0);

// --- read -------------------------------------------------------------------

/**
 * Hierarchical section tree derived from markdown headers (spec §4).
 *
 * The `kernel` header reports the live session, so a consumer can see at a
 * glance that the WHOLE map predates the current kernel: with
 * `kernel.started: false` (or `execs_this_session: 0`) every `*_persisted`
 * status is saved output from an earlier session and nothing those cells define
 * exists in the namespace. `kernel_state` remains the live truth.
 *
 * The `display` block reports the notebook-level display-only settings, and every
 * numbered section carries the `number` it renders with (see `headingNumbers`).
 */
export async function getNotebookMap(nb?: string | null) {
	const cells = visibleCells(nb);
	const { sid, cells: stale }: { sid: SessionId | null; cells: StalenessMap } = await getNotebookStaleness(nb);
	// A section node holds nested cell/section entries; a cell leaf is a plain record.
	interface MapSection {
		id: string;
		type: 'markdown';
		level: number;
		title: string;
		number?: string;
		children: unknown[];
	}
	const root: unknown[] = [];
	const stack: { node: MapSection; level: number }[] = [];
	const toHandle = handleFn(nb);
	const view = getNotebook(nb);
	// Which language this notebook's marks are judged by, so `export: true` names the
	// cells that really go into its module - a Python cell under a `.mojo` target
	// contributes nothing and must not be reported as exported. Asked of the shared
	// `exportEligibilityLanguage`, which is the SAME answer `setCellExports` gates
	// marking on (`docExportLanguage`): read off the nullable module language
	// instead, an untargeted MOJO notebook was judged as Python, so a `%%mojo` cell
	// `set_cell_export` had just accepted came back unmarked here - the two agent
	// surfaces disagreeing about one document. Both fields are read off the view
	// `getNotebook` already resolved rather than resolved again: this is the most
	// frequently called agent read tool, and with no target stored
	// `resolveExportTarget` sweeps every cell looking for a `#|default_exp`
	// directive, so a second call doubles it.
	const exportLang = exportEligibilityLanguage(view.language, view.exportLanguage);
	// The number each section renders with, so the agent reads the SAME heading the
	// human does ("1. Setup", not "Setup") and can see the numbering is already
	// being done for it - which is what stops it hardcoding a number into the source.
	const numbers = headingNumbers(nb, view.headerNumbering);
	const leaf = (c: CellView) => ({
		id: toHandle(c.id),
		type: c.cell_type,
		...languageField(c),
		summary: firstLine(c.source),
		run_status: runStatus(c, sid),
		...staleFields(stale[c.id], toHandle),
		has_output: hasOutput(c),
		// `export: true` only when the cell is marked for the `.py` module, so a
		// notebook that exports nothing pays no tokens for it (the same compact
		// conditional shape as hideInputFields). This is the READ side of
		// set_cell_export: it is what lets an agent see which cells the
		// `display.export_target` module is built from before it changes them.
		...(isExportCell(c, exportLang) ? { export: true } : {}),
		...(exportLang === 'rust' && isExportCell(c, exportLang) && isExportMainCell(c) ? { export_main: true } : {}),
		...hideInputFields(c, view.hideAllCode)
	});
	for (const c of cells) {
		const h = headerInfo(c);
		if (h) {
			const node: MapSection = { id: toHandle(c.id), type: 'markdown', level: h.level, title: h.title, ...(numbers[c.id] ? { number: numbers[c.id] } : {}), children: [] };
			while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
			(stack.length ? stack[stack.length - 1].node.children : root).push(node);
			stack.push({ node, level: h.level });
		} else {
			(stack.length ? stack[stack.length - 1].node.children : root).push(leaf(c));
		}
	}
	// The `kernel` header reports THIS notebook's own session epoch, so it lines up
	// with each cell's run_status/ran_this_session (each computed against the same
	// per-notebook epoch), never against whichever notebook the user last focused.
	// The map ships only whether a Databricks session is bound - the actionable
	// "ask the user to connect" note lives on `databricks_status`/`get_kernel_state`,
	// so we don't repeat ~150 chars of boilerplate on every map call. Read the
	// CACHED, epoch-reconciled connection (`connectionStatus`), NOT `agentStatus`:
	// this is a plain structural read that can fire on every edit, and `agentStatus`
	// would run a live `SELECT 1` liveness probe through the kernel each time. The
	// live probe still backs `databricks_status`/`get_kernel_state`, where verifying
	// the session is the point.
	const dbx = databricksConnection(nb);
	// `display` = the notebook-level settings that change how the notebook is
	// presented without touching any cell's source. They ride the map because the
	// map is what an agent reads before it writes: `header_numbering` is why a new
	// header must NOT carry a hand-typed number, `report_view` is why a cell's code
	// may be invisible to the reader even though it is in the document, and
	// `export_target` is the notebook's nbdev-style `#|default_exp` module path (the
	// `.py` file the `export`-marked cells are written to), so an agent marking
	// cells for export can see where they land and set it (see set_export_target).
	// export_target is the one settling that is not purely display: it drives the
	// auto-generated `.py` module, but it lives in the same `cellar` metadata seam.
	// It is reported through `exportTargetFields` - the EXPORTER's own resolution,
	// so a `#|default_exp` directive is visible here too: "where they land" is a
	// claim this block may only make about the target that is actually used.
	return {
		notebook: view.path,
		kernel: kernelSession(nb),
		// The directory this notebook's KERNEL runs in and imports from (null = the
		// workspace root, the default). Not a display setting: it decides which
		// checkout the code you run comes from, so it rides beside `kernel`.
		root: view.root,
		// `runtime` comes from the SAME builder `databricks_status`/`kernel_state`
		// use, so the three surfaces cannot describe one kernel differently, and it
		// is cheap enough for this hot structural read by construction (a Map lookup
		// + an env read - no kernel boot, no probe). It rides here even with no
		// session because that is the case it is FOR: a notebook whose code gates on
		// `IS_DATABRICKS` looks identical either way, and this is the only thing that
		// says which branch it is taking.
		databricks: { connected: dbx.connected === true, runtime: agentRuntimeBlock(nb) },
		display: {
			// Not display at all, and deliberately reported here anyway: `language` is the
			// notebook's ONE python-vs-mojo authority (doctrine clause 12), so it belongs
			// beside `export_target` in the block an agent reads BEFORE it writes - what
			// language to write, and where marked cells land, are the same decision.
			language: view.language,
			header_numbering: view.headerNumbering,
			report_view: view.hideAllCode,
			...exportTargetFields(nb)
		},
		cell_count: cells.length,
		sections: root
	};
}

/**
 * Live kernel namespace, bucketed into imports / functions / classes /
 * variables. Returns `{ started: false }` when no kernel is running rather than
 * forcing a boot.
 *
 * Carries the Databricks connection alongside it, because `spark` and `w` are
 * exactly the kind of namespace fact this tool exists to report - and an agent
 * that knows a live cluster session is bound will use it instead of writing the
 * connection boilerplate this integration replaces. The flag is epoch-checked
 * against the same kernel session the namespace was read from, so a restart that
 * destroyed `spark` reads as disconnected here too.
 */
export async function getKernelState(nb?: string | null) {
	// Read THIS notebook's own namespace + epoch; each notebook has its own kernel,
	// so kernel_state for A must reflect A's session, never the active tab's.
	const [state, stale, dbx] = await Promise.all([kernelState(nb), staleCells(nb), databricksStatus(nb)]);
	return { ...state, databricks: dbx, stale_cells: stale };
}

/**
 * MCP `list_variables` / `inspect_variable`. Thin pass-throughs to the shared
 * kernel introspection (`inspect.js`) - the SAME internal-execute probe plumbing
 * the Variables sidebar and `kernel_state` use, so no user code runs and exec
 * counts are untouched. Read-only; reflect only the live kernel session.
 */
export function getVariables(nb?: string | null) {
	return _listVariables(nb);
}
export function inspectVariable(name: string, nb?: string | null) {
	return _inspectVariable(name, nb);
}

/**
 * The visible cells whose live result is STALE — their inputs changed since they
 * last ran — as `[{ id, reason, upstream }]` in document order. Handed to the
 * agent in kernel_state so it can re-run (or distrust) them before relying on
 * their outputs, the same way the UI's stale indicator warns a human.
 */
async function staleCells(nb?: string | null) {
	const { cells }: { cells: StalenessMap } = await getNotebookStaleness(nb);
	const toHandle = handleFn(nb);
	const out: Array<{ id: string; reason?: string; upstream?: string[] }> = [];
	for (const c of visibleCells(nb)) {
		const e = cells[c.id];
		if (e?.state === STALE_STATE.STALE) {
			out.push({ id: toHandle(c.id), reason: e.reason, ...(e.upstream?.length ? { upstream: e.upstream.map(toHandle) } : {}) });
		}
	}
	return out;
}

/**
 * Agent-facing Databricks tools. The Unity Catalog listings reuse the *same*
 * server-side SDK plumbing as the UI's data browser (`databricks.js`), so the
 * two views can never disagree; `preview` reads through the kernel's `spark`
 * without touching the notebook - an agent peeking at a table must not append a
 * cell to the human's document (the UI's own preview deliberately does, since
 * there the cell IS the deliverable).
 *
 * The read/listing tools throw a `DatabricksError` with code `not_connected` when
 * there is no live session. The agent MAY restore a dead session (`reconnect`,
 * against the cluster the user already chose) and MAY connect a chosen cluster
 * (`connect`, gated on non-browser auth), but never starts compute and never drives
 * the OAuth browser — those stay human-only. Every path reuses the SAME
 * reconnect/connect machinery in `databricks.ts` (no second code path).
 */
export const databricks = {
	status: (nb?: string | null) => databricksStatus(nb),
	reconnect: (nb?: string | null) => databricksReconnect(nb),
	connect: (opts: { clusterId: string; clusterName?: string | null; profile?: string | null; host?: string | null; nb?: string | null }) =>
		databricksConnect(opts),
	setRuntime: (opts: { enable: boolean; version?: string | null; nb?: string | null }) => databricksSetRuntime(opts),
	listClusters: (sel: { profile?: string | null; host?: string | null }, nb?: string | null) => databricksClusters(nb, sel),
	catalogs: (nb?: string | null) => databricksCatalog.catalogs(nb),
	schemas: (catalog: string, nb?: string | null) => databricksCatalog.schemas(catalog, nb),
	tables: (catalog: string, schema: string, nb?: string | null) => databricksCatalog.tables(catalog, schema, nb),
	preview: (name: string, limit?: number, nb?: string | null) => previewTable({ name, limit, nb })
};

export async function readCell(id: string, nb?: string | null) {
	const full = asFullId(nb, id);
	const c = getCell(full, nb);
	if (!c || isHidden(c)) return null;
	const { sid, cells: stale }: { sid: SessionId | null; cells: StalenessMap } = await getNotebookStaleness(nb);
	return readForm(c, READ_CAP, sid, stale[full], handleFn(nb));
}

/**
 * Read many cells against ONE sampled epoch + one staleness pass. Letting
 * `readForm` re-sample per cell would let a restart landing mid-loop classify a
 * single response against two different kernel sessions — some cells `ok_session`,
 * some `ok_persisted` — for the same kernel state.
 */
export async function readCells(ids: string[], nb?: string | null) {
	const { sid, cells: stale }: { sid: SessionId | null; cells: StalenessMap } = await getNotebookStaleness(nb);
	const toHandle = handleFn(nb);
	return ids
		.map((id) => {
			const full = asFullId(nb, id);
			const c = getCell(full, nb);
			if (!c || isHidden(c)) return null;
			return readForm(c, READ_CAP, sid, stale[full], toHandle);
		})
		.filter(Boolean);
}

/** index (0-based over visible cells), position first/last, or next/prev of an id. */
export async function readByLocation({ index, position, relativeTo, direction }: {
	index?: number;
	position?: 'first' | 'last';
	relativeTo?: string;
	direction?: 'prev' | 'next';
}, nb?: string | null) {
	const cells = visibleCells(nb);
	if (!cells.length) return null;
	let target: CellView | null | undefined = null;
	if (typeof index === 'number') target = cells[index];
	else if (position === 'first') target = cells[0];
	else if (position === 'last') target = cells[cells.length - 1];
	else if (relativeTo) {
		const rel = asFullId(nb, relativeTo);
		const i = cells.findIndex((c) => c.id === rel);
		if (i < 0) return null;
		target = direction === 'prev' ? cells[i - 1] : cells[i + 1];
	}
	if (!target) return null;
	const { sid, cells: stale }: { sid: SessionId | null; cells: StalenessMap } = await getNotebookStaleness(nb);
	return readForm(target, READ_CAP, sid, stale[target.id], handleFn(nb));
}

/**
 * Cells under a markdown header (until the next same-or-higher header).
 *
 * Its `header` carries the display-only auto-`number` (when its level is
 * numbered), because this tool presents a heading AS a heading - the one other
 * place besides the section tree where the agent reads what the human reads.
 * `read_cell`/`read_cells`/`search_cells` deliberately do NOT: they hand back a
 * cell's raw source, where the number provably is not, and stamping a rendered
 * number onto raw source is exactly the confusion this feature exists to end.
 */
export async function readSection(headerId: string, nb?: string | null) {
	const cells = visibleCells(nb);
	const idx = cells.findIndex((c) => c.id === asFullId(nb, headerId));
	if (idx < 0) return null;
	const h = headerInfo(cells[idx]);
	if (!h) return null;
	const out = [cells[idx]];
	for (let i = idx + 1; i < cells.length; i++) {
		const hi = headerInfo(cells[i]);
		if (hi && hi.level <= h.level) break;
		out.push(cells[i]);
	}
	// One sampled epoch + staleness pass for the whole section (see readCells).
	const { sid, cells: stale }: { sid: SessionId | null; cells: StalenessMap } = await getNotebookStaleness(nb);
	const toHandle = handleFn(nb);
	const number = headingNumbers(nb)[cells[idx].id];
	return { header: { id: toHandle(cells[idx].id), level: h.level, title: h.title, ...(number ? { number } : {}) }, cells: out.map((c) => readForm(c, READ_CAP, sid, stale[c.id], toHandle)) };
}

/**
 * Search cell sources and saved outputs. Every row carries `ran_this_session`:
 * an output snippet from a cell that has not run this session was deserialized
 * from the `.ipynb` and describes a namespace that no longer exists.
 */
export function searchCells(query: string, where: 'input' | 'output' | 'both' = 'both', nb?: string | null) {
	const q = (query || '').toLowerCase();
	if (!q) return [];
	const sid = currentSessionId(nb);
	const toHandle = handleFn(nb);
	const results: Array<{ id: string; where: string; ran_this_session: boolean; snippet: string }> = [];
	const snippet = (text: string): string | null => {
		const i = text.toLowerCase().indexOf(q);
		if (i < 0) return null;
		const start = Math.max(0, i - 40);
		return (start > 0 ? '…' : '') + text.slice(start, i + q.length + 40).replace(/\n/g, ' ') + '…';
	};
	for (const c of visibleCells(nb)) {
		const live = ranThisSession(c, sid);
		if (where === 'input' || where === 'both') {
			const s = snippet(c.source || '');
			if (s) results.push({ id: toHandle(c.id), where: 'input', ran_this_session: live, snippet: s });
		}
		if (where === 'output' || where === 'both') {
			const otext = scanOutputText(c.outputs); // bounded scan (see SEARCH_SCAN_CAP)
			const s = snippet(otext);
			if (s) results.push({ id: toHandle(c.id), where: 'output', ran_this_session: live, snippet: s });
		}
	}
	return results;
}

/**
 * The set of names live in a notebook's kernel namespace right now, or null when
 * that is unknowable (no kernel, busy mid-run, or the namespace belongs to a
 * session that has since restarted). Drawn from the SAME bucketed `kernel_state`
 * probe every other live-truth read uses, so `find_symbol`'s `live_in_kernel`
 * cannot disagree with `kernel_state`.
 */
async function liveKernelNames(nb?: string | null): Promise<Set<string> | null> {
	// A probe that ran past its time limit leaves the namespace unknowable, not empty.
	const state = await kernelState(nb).catch(() => null);
	if (!state) return null;
	// Only an idle, current-session namespace has readable buckets; {started:false},
	// {busy:true}, and a stale namespace all carry no trustworthy names.
	if (!('variables' in state) || state.stale) return null;
	const names = new Set<string>();
	for (const i of state.imports || []) names.add(i.alias);
	for (const f of state.functions || []) names.add(f.name);
	for (const c of state.classes || []) names.add(c.name);
	for (const v of state.variables || []) names.add(v.name);
	for (const u of state.uninspected || []) names.add(u.name);
	return names;
}

/**
 * Locate a Python name across the notebook by DATAFLOW, not text: the cells that
 * DEFINE it (assignment/import/def/class, document order) and the cells that USE
 * it (each resolved to the definition it binds to), reconciled with the live
 * kernel. Surfaces the symbol→cell graph Cellar already computes for staleness and
 * otherwise discards — the `used_in` (references) side is a capability no other
 * tool provides, and `defined_in` is far more precise than `search_cells`.
 *
 * The graph is built over ALL code cells (a hidden cell still defines names in the
 * kernel), but only agent-visible cells are reported; a hidden definer sets
 * `hidden_definer`. Inherits the definer graph's limits (see `$lib/symbolGraph`): a
 * conditional bind (`if flag: df = load()`) hides that cell's later read of `df`,
 * dynamic names (exec/globals/star-import) are invisible, and a forward reference
 * binds to null.
 */
export async function findSymbol(name: string, nb?: string | null) {
	const cells = listCells(nb); // ALL cells (incl. hidden) so a hidden definer still counts
	// The NOTEBOOK's language decides which cells hold Python at all, exactly as it
	// does for staleness (`getNotebookStaleness`) - it is not a default this caller
	// may leave to `analyzeDataflow`. In a Mojo notebook every plain code cell would
	// otherwise be handed to the `ast`/`symtable` probe, which parses `def main():
	// print(...)` happily and reports `defines: ['main']` with the batch marked ok:
	// this tool would then tell an agent a Mojo `main` is a defined Python symbol.
	const [dataflow, kernelNames] = await Promise.all([
		analyzeDataflow(cells, getNotebookLanguage(nb)),
		liveKernelNames(nb)
	]);
	return resolveSymbol({
		name,
		cells: cells.map((c) => ({
			id: c.id,
			cell_type: c.cell_type,
			hidden: isHidden(c),
			lastRunSession: c.metadata?.cellar?.lastRun?.session ?? null
		})),
		dataflow,
		sid: currentSessionId(nb),
		kernelNames,
		toHandle: handleFn(nb)
	});
}

/**
 * The dependency blast radius of ONE cell, off the SAME definer graph as staleness
 * (`$lib/symbolGraph`): `depends_on` = the cells whose definitions this cell reads
 * (its direct upstream), `dependents` = the transitive downstream cells that would
 * go STALE if this cell is edited, both in document order. Answers "what will
 * run_stale re-run after I touch this" BEFORE the edit — the downstream direction
 * `stale_upstream` (which only appears once a cell is ALREADY stale) never surfaces.
 *
 * It also OVER-reports in one direction, deliberately: asked BEFORE an edit exists,
 * it is the blast radius of the WHOLE cell, so it assumes every name the cell defines
 * may move. `computeStaleness` runs after the edit and knows more - it exempts an edge
 * carrying only module-level import bindings whose statements did not change - so for
 * the imports cell `dependents` is "everything reading any of these imports" while the
 * cells that actually go stale are only those reading an import the edit moved (see
 * `resolveImpact` in `$lib/symbolGraph`).
 *
 * Honest limit (inherited, see the module header): a dependency carried only through
 * a conditional bind (`if flag: df = load()`), a `global`-declared augmented
 * assignment inside a function, or `exec`/`globals()` is invisible to the graph, so
 * a data cell's `dependents` can UNDER-report. `get_notebook_map`'s `stale_state`
 * is NOT a backstop: it is derived
 * from this same static graph plus run timestamps, so it under-reports identically
 * (see `resolveImpact` in `$lib/symbolGraph`). The graph is built over ALL code
 * cells and traversed through hidden ones, but only agent-visible cells are reported.
 */
export async function cellImpact(id: string, nb?: string | null) {
	const cells = listCells(nb); // ALL cells (incl. hidden) so the graph stays complete
	// The notebook's language, for the reason `findSymbol` states: left to the
	// default, a Mojo notebook's cells reach the Python probe and this tool reports
	// fabricated dependents off names no Python cell ever defined.
	const dataflow = await analyzeDataflow(cells, getNotebookLanguage(nb));
	return resolveImpact({
		id: asFullId(nb, id),
		cells: cells.map((c) => ({ id: c.id, cell_type: c.cell_type, hidden: isHidden(c) })),
		dataflow,
		toHandle: handleFn(nb)
	});
}

/**
 * Cells whose saved outputs contain an error. `ran_this_session` separates an
 * error the current kernel really raised from one deserialized out of the
 * `.ipynb` — chasing the latter debugs a previous session. `kernel_unavailable`
 * marks the third case: the run could not reach a kernel at all, so despite
 * `ran_this_session: false` the failure is LIVE and blocking, not leftover.
 */
export function getErrors(nb?: string | null) {
	const sid = currentSessionId(nb);
	const toHandle = handleFn(nb);
	const errs: Array<Record<string, unknown>> = [];
	for (const c of visibleCells(nb)) {
		for (const o of c.outputs || []) {
			if (o.output_type === 'error') {
				errs.push({
					id: toHandle(c.id),
					run_status: runStatus(c, sid),
					...(kernelUnavailable(c, sid) ? { kernel_unavailable: true } : {}),
					ename: o.ename,
					evalue: o.evalue,
					// Multi-error SCAN tool: cap each stack at READ_CAP (not MEDIUM_CAP) and
					// elide library frames - the truncation marker + get_full_output reach the rest.
					traceback: capText(elideTraceback(stripAnsi((o.traceback || []).join('\n'))), READ_CAP).text
				});
			}
		}
	}
	return errs;
}

/**
 * Tiered: medium cap by default; full only on size='full'. Figures ride in
 * `images` (real MCP image blocks once the transport lifts them out) alongside
 * the text summary of every output, which keeps its enriched image placeholder —
 * so the agent sees BOTH the picture and where in the output list it sat.
 * `ran_this_session: false` means these outputs were saved by a PREVIOUS session
 * - they describe a namespace that no longer exists.
 *
 * Default (medium) downscales an oversized raster (a retina/high-DPI figure) to
 * IMG_MAX_EDGE, cutting image tokens ~3x; size:'full' passes the ORIGINAL bytes
 * through untouched, so an agent that needs pixel detail opts in and gets it.
 *
 * `imagesFrom` is the paging seam: this call is the route a run result's `limit`
 * omission names, so the figures past the run's four must be reachable - but it
 * still ships a BOUNDED batch (each image is a synchronous decode+resample on the
 * shared event loop, and a cell that plotted in a loop can hold dozens), so what
 * does not fit reports the output_index to resume from here.
 */
export function getFullOutput(id: string, size: 'medium' | 'full' = 'medium', nb?: string | null, imagesFrom?: number) {
	const c = getCell(asFullId(nb, id), nb);
	if (!c || isHidden(c)) return null;
	const cap = size === 'full' ? Infinity : MEDIUM_CAP;
	const outputs = summarizeOutputs(c, cap);
	const refs = imageRefs(c.outputs).filter((r) => imagesFrom == null || r.output_index >= imagesFrom);
	return {
		id: handleFor(nb, c.id),
		size,
		ran_this_session: ranThisSession(c, currentSessionId(nb)),
		outputs,
		...(imagesFrom != null ? { images_from: imagesFrom } : {}),
		...imageFields(buildImageBlocks(refs, { full: size === 'full', limit: MAX_FULL_OUTPUT_IMAGE_BLOCKS }))
	};
}

// --- write ------------------------------------------------------------------

/**
 * Lift the module-level imports out of code an agent is writing into a cell and
 * merge them into the notebook's imports cell (wherever it is designated).
 *
 * This is a pure DOCUMENT edit; it never runs the kernel. Running the imports
 * cell is the caller's job (`finishImportRouting`) precisely because a write tool
 * may route several cells' worth of code at once: they merge into one cell, so
 * they must produce exactly one run, not one run per cell.
 *
 * Routing is the default for every write tool and opt-out-able per call
 * (`route_imports: false`). Only agent writes are routed: a human typing an
 * import into their own cell is never touched (see `imports-cell.js`).
 *
 * Returns the code with its imports removed and the statements that were new, or
 * `null` when nothing was routed — so a tool that routed nothing says nothing
 * about imports.
 */
function routeOne(
	source: string,
	nb: string,
	{ routeEnabled, cellType = 'code', skipCellId = null }: { routeEnabled?: boolean; cellType?: string; skipCellId?: string | null } = {}
) {
	if (!routeEnabled || cellType !== 'code') return null;
	const routed = routeImports(source ?? '', nb, undefined, { skipCellId });
	// No imports at all (or none we could parse): the source is untouched, so say so.
	if (routed.source === source && !routed.added.length) return null;
	return routed;
}

/**
 * Run the imports cell once for a write that routed something, and build the
 * `imports` report the tool result carries. `added` empty means every routed
 * import was already in the cell — the kernel has them, so there is nothing to
 * run; the lines were still stripped, because a duplicate import helps nobody.
 *
 * `nb` is pinned by the caller at the start of the write, not re-read here: the
 * UI may focus another notebook while the imports cell waits in the run queue,
 * and this run belongs to the notebook the code was written into.
 */
async function finishImportRouting(nb: string, cellId: string | null, added: string[]) {
	const handle = cellId == null ? cellId : handleFor(nb, cellId);
	if (!added.length) return { cell_id: handle, added: [] as string[], note: 'already present in the imports cell; removed from your code' };
	const run = await runImportsCell(nb, 'agent');
	return {
		cell_id: handle,
		added,
		run_status: run?.status ?? 'not_run',
		// A failed imports cell (a missing package) is surfaced, never swallowed:
		// every cell the agent writes next depends on it.
		...(run?.status === 'error' ? { outputs: (run.outputs ?? []).map((o) => summarizeOutput(o, READ_CAP)) } : {}),
		...(run?.note ? { note: run.note } : {})
	};
}

/**
 * Sweep every module-level import in the active notebook into its imports cell
 * and run it. Idempotent; see `imports-cell.js`.
 *
 * A sweep DELETES any cell it empties, and an imports-only cell routinely carries
 * saved output (`import tensorflow` leaves a FutureWarning on stderr), so that
 * delete destroys results exactly as `delete_cells` does. It therefore takes the
 * never-throttled destructive checkpoint - and the same refuse-before-destroying
 * guard - whenever the sweep would really delete such a cell. Under the throttled
 * tier alone a consolidate landing four actions into an agent's batch was covered
 * only by a snapshot up to N actions older than the cell it removed, or by none at
 * all if the cell was created inside that batch.
 *
 * The tier is decided from what THIS sweep would destroy, not from the tool being
 * called (`consolidateDestroysOutputs`, which plans the sweep without touching the
 * document) - the same rule `setType` follows. So the everyday idempotent
 * consolidate, which deletes nothing, stays on the cheap throttled tier and mints
 * no checkpoint of its own.
 */
export async function consolidate(
	nb?: string | null,
	{ allowUnrecoverable = false }: { allowUnrecoverable?: boolean } = {}
) {
	const target = nb ?? getActiveNotebookPath();
	let undo: ReturnType<typeof undoWarning> = {};
	if (consolidateDestroysOutputs(target)) {
		const guard = destructiveCheckpoint(target, allowUnrecoverable);
		if ('refused' in guard) return guard;
		undo = undoWarning(guard.cp);
	} else autoCheckpointBeforeAgentAction(target);
	return { ...(await consolidateImports(target, { actor: 'agent' })), ...undo };
}

/**
 * Snapshot the active notebook to a restorable checkpoint (agent-facing). The
 * agent can call this to deliberately mark a good state; it is a manual save
 * point (trigger `manual`), distinct from the automatic pre-action `agent`
 * snapshots Cellar takes before each agent mutation/run. Keeping it `manual`
 * means "undo last agent action" targets only those automatic pre-action
 * snapshots — never a save point the agent chose to keep.
 */
export function checkpoint(label?: string, nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	return createCheckpoint(target, { trigger: 'manual', label: label || 'Agent checkpoint' });
}

/**
 * Export the working notebook to a self-contained HTML file ON DISK and return
 * its LOCATION, never the HTML body — an inlined document would blow the token
 * budget. Reuses the SAME render as the HTTP export route (`buildNotebookHtml`),
 * so the tool and the download produce identical bytes.
 *
 * `hideCode` maps to the same report-style path as the route's `?hideCode`:
 * omitted follows the notebook's saved `hide_all_code` setting, `true`/`false`
 * force the report view on/off. A report drops code cells that have no output,
 * yielding a clean markdown + outputs document.
 *
 * The output goes alongside the notebook as `<name>.html` by default, or to an
 * explicit workspace-relative `path`. EITHER way it is resolved through
 * `resolveInWorkspace`, so a traversal / absolute-escape attempt is refused and
 * nothing is ever written outside the workspace.
 */
export function exportHtml({
	hideCode,
	path,
	nb
}: {
	hideCode?: boolean;
	path?: string | null;
	nb?: string | null;
} = {}) {
	const target = nb ?? getActiveNotebookPath();
	const { html, hideAllCode } = buildNotebookHtml({ nb: target, hideCode });

	// Default alongside the notebook (`<name>.html` in the notebook's own dir);
	// an explicit path is taken as workspace-relative. Both go through the
	// workspace guard, which throws on any escape.
	const nbAbs = resolveNotebookPath(target);
	const explicit = (path ?? '').trim();
	let outRel: string;
	if (explicit) {
		outRel = /\.html$/i.test(explicit) ? explicit : explicit + '.html';
	} else {
		const nbRel = workspaceRelative(nbAbs);
		const dir = dirname(nbRel);
		const name = exportFilename(nbAbs); // `<name>.html`
		outRel = dir === '.' || dir === '' ? name : `${dir}/${name}`;
	}
	const outAbs = resolveInWorkspace(outRel); // throws on workspace escape

	mkdirSync(dirname(outAbs), { recursive: true });
	writeFileSync(outAbs, html);
	return {
		path: workspaceRelative(outAbs),
		bytes: Buffer.byteLength(html),
		hide_code: hideAllCode
	};
}

/**
 * Add cells, routing their imports first. Every spec routes into the SAME imports
 * cell, so they merge once and the cell runs once — not once per cell.
 *
 * A spec that routing empties (its source was nothing but imports) creates no
 * cell: its imports are in the imports cell, and an empty cell beside them is
 * litter. An explicitly empty source still creates its empty cell.
 *
 * A spec of a type a `.py` TEXT notebook cannot hold ('raw', 'chat')
 * throws `TextNotebookCellTypeError` for the WHOLE batch before anything is
 * written - `addCell` would throw on it anyway (the doc layer owns the rule),
 * but only once routing had already merged the earlier specs' imports into the
 * imports cell and run it, leaving the notebook half-written behind an error.
 * Raised here for the same all-or-nothing reason `setCellExport` resolves its
 * whole batch first, and before the pre-action checkpoint, since a refused
 * call changes nothing. The tool handlers turn it into a refusal naming the
 * cause.
 */
export async function addCells(
	specs: Array<{ cell_type?: string; source?: string }>,
	afterId?: string | null,
	{ routeImports: routeEnabled = true, nb: nbArg }: { routeImports?: boolean; nb?: string | null } = {}
) {
	const nb = nbArg ?? getActiveNotebookPath();
	const refusedSpec = isPyTextNotebook(nb) ? specs.find((s) => isPyUnsupportedType(s.cell_type)) : undefined;
	if (refusedSpec?.cell_type) throw textNotebookCellTypeError(refusedSpec.cell_type as LogicalCellType);
	autoCheckpointBeforeAgentAction(nb);
	const bodies: Array<{ cellType: string; source: string }> = [];
	const added: string[] = [];
	let importsCellId: string | null = null;
	for (const spec of specs) {
		const cellType = spec.cell_type || 'code';
		const routed = routeOne(spec.source ?? '', nb, { routeEnabled, cellType });
		if (routed) {
			added.push(...routed.added);
			importsCellId = routed.importsCellId ?? importsCellId;
			if (!routed.source.trim()) continue; // wholly routed away
		}
		bodies.push({ cellType, source: routed ? routed.source : (spec.source ?? '') });
	}

	let anchor = afterId;
	const created: string[] = [];
	for (const body of bodies) {
		const cell = addCell(anchor, body.cellType as LogicalCellType, nb);
		if (body.source) setSource(cell.id, body.source, nb);
		created.push(cell.id);
		anchor = cell.id;
	}
	const imports = importsCellId ? await finishImportRouting(nb, importsCellId, added) : null;
	// Emit handles (short prefixes) for the created cells; the .ipynb keeps the UUIDs.
	const toHandle = handleFn(nb);
	return { ids: created.map(toHandle), ...(imports ? { imports } : {}) };
}

export async function editCell(id: string, source: string, { routeImports: routeEnabled = true, nb: nbArg }: { routeImports?: boolean; nb?: string | null } = {}) {
	const nb = nbArg ?? getActiveNotebookPath();
	id = asFullId(nb, id);
	const cell = getCell(id, nb);
	if (!cell) return null;
	autoCheckpointBeforeAgentAction(nb);
	// A SQL cell is a `code` cell on disk, but its source is SQL - never route
	// "imports" out of it, and the same holds for a raw cell's verbatim text. Pass
	// the LOGICAL type so routeOne's `!== 'code'` guard skips both. A MOJO
	// notebook's cells are skipped a level up instead - there is no mojo logical
	// type to test, so `routeImports` refuses on the NOTEBOOK's language at its own
	// entry (`imports-cell.ts`).
	const logicalType = logicalCellType(cell);
	const routed = routeOne(source, nb, { routeEnabled, cellType: logicalType, skipCellId: id });
	setSource(id, routed ? routed.source : source, nb);
	const imports = routed ? await finishImportRouting(nb, routed.importsCellId, routed.added) : null;
	return { ok: true, id: handleFor(nb, id), ...(imports ? { imports } : {}) };
}

/**
 * The refusal a destructive tool returns when its pre-action checkpoint could not
 * keep the outputs it is about to destroy. Shared shape so `clear_outputs` and
 * `delete_cells` refuse identically.
 */
export type UnrecoverableRefusal = {
	ok: false;
	refused: 'outputs_unrecoverable';
	reason: string;
};

/**
 * Take the pre-action snapshot for a DESTRUCTIVE agent tool - one that deletes
 * saved outputs - and decide whether the tool may proceed.
 *
 * Two things separate this from `autoCheckpointBeforeAgentAction`, and both were
 * bugs the user met as "the agent wiped my results and I cannot get them back":
 *
 *   - it is NEVER THROTTLED, so every such action is preceded by a snapshot rather
 *     than four out of five being folded into a batch that predates the outputs, and
 *   - it REFUSES BEFORE DESTROYING when that snapshot could not hold the outputs,
 *     instead of reporting the loss afterwards. Since outputs are stored out-of-band
 *     the only way that happens now is a sidecar that could not be written (a full
 *     disk, an unwritable `.cellar/`), which is an error rather than a policy - so
 *     the refusal names the cause and the `allow_unrecoverable` opt-in, which exists
 *     because "clear the outputs" is itself how a user frees a full disk and a flat
 *     refusal would trap them there.
 *
 * Its callers are the output-destroying tools - `clear_outputs`, `delete_cells`,
 * the `set_cell_type` conversions that drop a code cell's outputs, and a
 * `consolidate_imports` sweep that would delete an output-carrying cell - so they
 * all refuse identically rather than one of them destroying silently. A tool added
 * later that deletes saved outputs belongs here too.
 *
 * A caller that WAIVES the refusal is not left silent about the loss it accepted:
 * every one of those tools reports the same fact on its own result through
 * `undoWarning`, from one shape, so which tool destroyed the outputs cannot decide
 * whether the caller is told.
 *
 * A refused call changes NOTHING, which is why the snapshot is ABANDONED rather than
 * taken and then removed: entering it in the store is what triggers FIFO eviction, so
 * a call that is about to refuse would first destroy the oldest snapshot and its
 * outputs on the way to saying "nothing was changed". `createCheckpoint` states the
 * rule; here it is only asked for.
 */
function destructiveCheckpoint(
	nb: string,
	allowUnrecoverable: boolean
): { cp: CheckpointMeta } | UnrecoverableRefusal {
	// `guaranteed`: this is only ever reached for a call that really deletes saved
	// outputs, so the snapshot is uncapped and its index entry lands synchronously.
	const cp = checkpointBeforeDestructiveAgentAction(nb, {
		retention: 'guaranteed',
		abandonIfOutputsLost: !allowUnrecoverable
	});
	if (cp.notTaken && !allowUnrecoverable) {
		return {
			ok: false,
			refused: 'outputs_unrecoverable',
			reason: `nothing was changed: no pre-action checkpoint could be taken (${cp.outputsError ?? 'unknown error'}), so undo could not restore anything this call changes. Repair the workspace's .cellar/checkpoints.json or move it aside, then retry - or pass allow_unrecoverable:true to proceed knowingly.`
		};
	}
	if (cp.outputsTruncated && !allowUnrecoverable) {
		return {
			ok: false,
			refused: 'outputs_unrecoverable',
			reason: `nothing was changed: the pre-action checkpoint could not store this notebook's outputs (${cp.outputsError ?? 'unknown error'}), so undo could not bring them back. Free space or fix permissions on the workspace's .cellar directory, then retry - or pass allow_unrecoverable:true to destroy them knowingly.`
		};
	}
	return { cp };
}

/**
 * MCP `delete_cells`: remove one or several cells in ONE call. A batch is not
 * sugar — an agent pivoting off a dead end deletes eight cells, and one call per
 * cell is eight round-trips, eight persists, and eight SSE fan-outs for what is
 * one edit in the user's head.
 *
 * All-or-nothing on ADDRESSING: every ref is resolved before anything is
 * deleted, so a typo in the fifth handle cannot leave the first four gone (the
 * boundary in server.ts resolves refs and rejects an unknown/ambiguous one, and
 * this re-checks each cell exists). Duplicates collapse. ONE pre-action
 * checkpoint covers the whole batch, so the human's undo restores the notebook
 * as it was before the pivot rather than after seven eighths of it, and
 * `deleteCells` makes the removal ONE document write rather than one per cell.
 *
 * That checkpoint is the DESTRUCTIVE, never-throttled one, and when a cell being
 * deleted really holds outputs it also stores them, so undo brings the cells back
 * WITH their results - a delete destroys outputs just as surely as `clear_outputs`
 * does. See `destructiveCheckpoint` for the refusal, and the seam below for why
 * this is the one caller that answers the tier's two questions separately.
 *
 * `deleteCells` also refuses a batch that would empty the notebook, and that
 * refusal is reported as such: an agent told `{ok:true, count:N}` over a document
 * the server never changed would go on building against cells that are still
 * there. A refused batch takes NO checkpoint either - see below.
 */
export function removeCells(ids: string[], nb?: string | null, { allowUnrecoverable = false }: { allowUnrecoverable?: boolean } = {}) {
	const target = nb ?? getActiveNotebookPath();
	const full: string[] = [];
	const seen = new Set<string>();
	for (const ref of ids) {
		const id = asFullId(target, ref);
		if (seen.has(id)) continue;
		if (!getCell(id, target)) return { ok: false as const, missing: ref };
		seen.add(id);
		full.push(id);
	}
	if (!full.length) return { ok: false as const, missing: null };
	// Look the refusal up BEFORE checkpointing: a checkpoint is a snapshot of the
	// state a mutation is about to leave behind, so minting one for a batch the
	// invariant refuses puts a no-op entry carrying an 'agent' trigger in the
	// human's History for a document that never changed. `deleteCells` below stays
	// the enforcement - this only decides whether to pay for the snapshot.
	if (deleteWouldEmptyNotebook(full, target)) {
		return { ok: false as const, refused: 'would-empty-notebook' as const };
	}
	// Handles are prefixes of the CURRENT cell set, so read them before deleting.
	const toHandle = handleFn(target);
	const deleted = full.map(toHandle);
	// TWO INDEPENDENT QUESTIONS, and delete is the one caller that answers them
	// differently - see `OutputRetention`.
	//
	// (a) May this snapshot be throttled away? NEVER, whatever the cells hold: a
	//     delete destroys the cell's SOURCE, and that source may exist in no other
	//     snapshot at all if the cell was created inside the current throttle batch.
	//     Under the old rule a delete landing mid-batch was covered only by a snapshot
	//     taken up to N actions earlier, which brought the cells back carrying
	//     whatever outputs they had before that batch, or not at all.
	// (b) Must the snapshot PRESERVE its outputs at any cost - uncapped sidecar,
	//     synchronous index flush, and the refusal when either fails? Only when a cell
	//     being deleted really carries outputs. Otherwise the call would stringify and
	//     synchronously write the whole UNRELATED output set of an output-heavy
	//     notebook, on the process that also carries the kernel websockets and the SSE
	//     fan-out, for results it was never going to destroy.
	//
	// `setType` and `consolidate` destroy nothing at all when their own guard is false
	// (a sql retype keeps its outputs; an idempotent consolidate deletes nothing), so
	// for them both answers fall together and they drop to the throttled tier entire.
	// Do not "simplify" this into that shape: it would put the deleted SOURCE back
	// behind the throttle, which is the case this fix was written for.
	//
	// Stated cost of (b): past `MAX_SNAPSHOT_BYTES` an output-less delete's snapshot
	// keeps no outputs, so undoing it restores the deleted cell's source with the
	// notebook's other outputs blank - flagged `outputsTruncated`, and exactly what
	// every throttled run checkpoint already does at that volume.
	let undo: ReturnType<typeof undoWarning> = {};
	if (full.some((id) => getCell(id, target)?.outputs?.length)) {
		const guard = destructiveCheckpoint(target, allowUnrecoverable);
		if ('refused' in guard) return guard;
		undo = undoWarning(guard.cp);
	} else {
		const cp = checkpointBeforeDestructiveAgentAction(target, { retention: 'capped' });
		// No checkpoint at all (an unreadable index): the deleted SOURCE would be
		// unrecoverable, so refuse like the guaranteed tier, or say so when waived.
		if (cp.notTaken) {
			if (!allowUnrecoverable) {
				return {
					ok: false as const,
					refused: 'outputs_unrecoverable' as const,
					reason: `nothing was changed: no pre-action checkpoint could be taken (${cp.outputsError ?? 'unknown error'}), so undo could not restore anything this call changes. Repair the workspace's .cellar/checkpoints.json or move it aside, then retry - or pass allow_unrecoverable:true to proceed knowingly.`
				};
			}
			undo = undoWarning(cp);
		}
	}
	const res = deleteCells(full, target);
	if (!res.ok) return { ok: false as const, refused: res.reason };
	return { ok: true as const, deleted, count: deleted.length, ...undo };
}

/**
 * MCP `clear_outputs`. Drop the saved outputs of the addressed cells - the agent
 * counterpart of the UI's "Clear all outputs", and the only way an agent could
 * previously shed a stale figure or a megabyte traceback was to delete and
 * recreate the cell.
 *
 * ADDRESSING, one unambiguous rule: `ids` names the cells to clear; OMITTING it
 * clears every cell in the notebook. An explicitly EMPTY list is a REFUSAL, not
 * a clear-all - an agent that computed a list which came out empty must never
 * accidentally wipe the whole notebook, and `delete_cells` already refuses an
 * empty batch for the same reason.
 *
 * All-or-nothing on ADDRESSING, like `removeCells`: every ref resolves before
 * anything is cleared, so a typo in the fifth handle cannot leave the first four
 * blank. Duplicates collapse, and `clearOutputsForCells` makes it ONE document
 * write.
 *
 * UNDO IS GUARANTEED, which it was not: this is an output-DESTROYING tool, so it
 * goes through `destructiveCheckpoint`, and both halves of that matter. The batch
 * takes ONE pre-clear checkpoint and it is NEVER THROTTLED - under the shared
 * `autoCheckpointBeforeAgentAction` rule four out of five clears were preceded by
 * no snapshot at all, so where a clear happened to fall in the agent's action
 * sequence decided whether the user's results were recoverable. And the snapshot
 * really holds the outputs whatever their size, because they are stored
 * out-of-band; the old inline `MAX_SNAPSHOT_BYTES` cap dropped them for exactly
 * the output-heavy notebook this tool exists to shed weight from, and the cleared
 * document was persisted straight afterwards, so they were gone for good.
 *
 * The ONE case left - a checkpoint sidecar that could not be WRITTEN - is REFUSED
 * before anything is cleared rather than reported afterwards, so the user learns
 * of it while the outputs are still there. `allow_unrecoverable:true` waives that
 * and is then reported back on `undo`. Never assert more than was verified: an
 * agent must not be told its clear is reversible when it is not.
 *
 * A cell with no outputs is a harmless no-op: it is neither cleared nor listed,
 * and a batch that would change nothing takes no checkpoint and writes nothing.
 * `lastRun` is untouched - this mirrors the UI clear exactly, so `run_status`,
 * `ran_this_session` and staleness are unchanged by clearing (they come from the
 * run stamp, never from `outputs.length`); only `has_output` flips.
 *
 * A cell whose run is IN FLIGHT is SKIPPED, never cleared, and named in
 * `skipped`: this call is a ONE-SHOT REPORT rather than a live view, so reporting
 * a cell as cleared while its run goes on emitting describes a state the very
 * next flush has already moved past. Note this is no longer because the outputs
 * would be written straight back - the shared clear path truncates that run's
 * accumulator first (`truncateActiveRunOutputs`), so the UI's clear of a running
 * cell does stick and only post-clear output is persisted. The two surfaces
 * differ here on purpose. A QUEUED run has produced nothing yet, so clearing a
 * queued cell is honest and is NOT skipped.
 *
 * VISIBILITY. The clear-all form addresses cells the agent never named, so a
 * cell hidden from the agent is cleared but kept OUT of `cleared`/`count`/
 * `skipped` - `hidden_from_agent` is honored in every map, read, search, section
 * and result, and `run_all` draws the same line (it RUNS hidden cells, it just
 * does not report them). An explicit id list is different: those handles came
 * from the agent, so echoing one back discloses nothing it did not already know,
 * which is why `delete_cells` reports them too.
 */
export function clearOutputs(
	ids: string[] | null | undefined,
	nb?: string | null,
	{ allowUnrecoverable = false }: { allowUnrecoverable?: boolean } = {}
) {
	const target = nb ?? getActiveNotebookPath();
	const clearAll = ids == null;
	let full: string[];
	if (clearAll) {
		full = listCells(target).map((c) => c.id);
	} else {
		full = [];
		const seen = new Set<string>();
		for (const ref of ids) {
			const id = asFullId(target, ref);
			if (seen.has(id)) continue;
			if (!getCell(id, target)) return { ok: false as const, missing: ref };
			seen.add(id);
			full.push(id);
		}
		if (!full.length) return { ok: false as const, missing: null };
	}
	// Handles are prefixes of the current cell set, and clearing changes no ids -
	// but read them before mutating, exactly as removeCells does.
	const toHandle = handleFn(target);
	// Only the clear-all form can name a cell the agent never did; see VISIBILITY.
	const reportable = (id: string): boolean => {
		if (!clearAll) return true;
		const c = getCell(id, target);
		return !!c && !isHidden(c);
	};
	// The run queue is the authoritative server-side answer to "is this cell
	// running" - the in-memory outputs are not, since `setOutputsLive` keeps them
	// current mid-stream and a mid-run buffer is indistinguishable from a settled
	// one. Checked BEFORE the has-outputs guard: the skip is about the cell being
	// in the kernel's hands, not about whether its buffer happens to be empty at
	// this instant, and a run that has emitted nothing yet is about to.
	const running = queueStateFor(resolveNotebookPath(target)).running?.cellId ?? null;
	const skippedIds: string[] = [];
	const withOutputs: string[] = [];
	for (const id of full) {
		if (id === running) skippedIds.push(id);
		else if (getCell(id, target)?.outputs?.length) withOutputs.push(id);
	}
	const skipped = skippedIds.filter(reportable).map(toHandle);
	const skippedField = skipped.length ? { skipped } : {};
	// Nothing to clear ⇒ no checkpoint and no write: a checkpoint for a no-op
	// would push the human's real undo target one step further out of reach.
	if (!withOutputs.length) return { ok: true as const, cleared: [], count: 0, ...skippedField };
	const guard = destructiveCheckpoint(target, allowUnrecoverable);
	if ('refused' in guard) return guard;
	const cleared = clearOutputsForCells(withOutputs, target).filter(reportable).map(toHandle);
	return { ok: true as const, cleared, count: cleared.length, ...skippedField, ...undoWarning(guard.cp) };
}

/**
 * The honesty half of EVERY destructive tool: report when the pre-action checkpoint
 * cannot give the destroyed outputs back. Present ONLY in that case, so an ordinary
 * call pays no tokens for it.
 *
 * It is reachable ONLY through `allow_unrecoverable:true` - a caller that asked to
 * proceed knowingly. Every other route to a checkpoint that cannot hold the outputs
 * is refused BEFORE anything is destroyed (`destructiveCheckpoint`), which is the
 * point: this used to be the whole mitigation, and reporting a loss after causing it
 * is not a mitigation. It survives because a caller that WAIVED the refusal still
 * deserves the fact in its own result rather than only in the refusal it waived - so
 * all four destructive tools report it, from this ONE shape, rather than one of them
 * saying it and the other three staying silent about the same loss.
 */
function undoWarning(cp: CheckpointMeta) {
	if (cp.notTaken) {
		return {
			undo: {
				outputs_recoverable: false as const,
				reason: `no pre-action checkpoint could be taken (${cp.outputsError ?? 'unknown error'}) and allow_unrecoverable was set, so undo cannot restore anything this call changed`
			}
		};
	}
	if (!cp.outputsTruncated) return {};
	return {
		undo: {
			outputs_recoverable: false as const,
			reason: `the pre-action checkpoint could not store this notebook's outputs (${cp.outputsError ?? 'unknown error'}) and allow_unrecoverable was set, so undo cannot bring the destroyed outputs back`
		}
	};
}

/** Where a `move_cell` lands: beside another cell (a handle, like every other
 *  tool takes) or at an absolute index. */
export type MoveDest = { position?: number | null; beforeId?: string | null; afterId?: string | null };

/**
 * Resolve a move destination to the index `moveCellTo` wants — which is the
 * index the cell ends up at, i.e. counted in the array AFTER the cell has been
 * lifted out. So an anchor sitting BELOW the moved cell shifts up by one; that
 * off-by-one is the whole reason this is a named function and not inline
 * arithmetic at the call site.
 */
function destIndex(nb: string, cells: CellView[], from: number, dest: MoveDest): number | { error: 'unknown_anchor' | 'same_cell' | 'no_destination' } {
	const anchor = dest.beforeId ?? dest.afterId;
	if (anchor != null) {
		// Accept a handle here too, so the ids this layer EMITS can be fed straight
		// back in (the same symmetry every other id argument has). The MCP boundary
		// has already resolved it; a direct caller need not.
		const full = asFullId(nb, anchor);
		const i = cells.findIndex((c) => c.id === full);
		if (i < 0) return { error: 'unknown_anchor' };
		if (i === from) return { error: 'same_cell' };
		const shifted = i > from ? i - 1 : i;
		return dest.beforeId != null ? shifted : shifted + 1;
	}
	if (typeof dest.position === 'number' && Number.isInteger(dest.position)) return Math.max(0, dest.position);
	return { error: 'no_destination' };
}

/**
 * MCP `move_cell`. The cell to move AND its destination are both addressed by
 * HANDLE (`before_id` / `after_id`) — an absolute `position` still works, but it
 * was the only destination the tool used to accept, which forced an agent to
 * fetch the whole notebook map just to learn an index for a move it could
 * already name ("put this after that"). Reports the resulting `index` so the
 * caller never has to re-read the map to confirm where the cell landed.
 */
export function moveCell(id: string, dest: MoveDest, nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	const full = asFullId(target, id);
	const cells = listCells(target);
	const from = cells.findIndex((c) => c.id === full);
	if (from < 0) return { ok: false as const, error: 'not_found' as const };
	const to = destIndex(target, cells, from, dest);
	if (typeof to !== 'number') return { ok: false as const, error: to.error };
	autoCheckpointBeforeAgentAction(target);
	if (!moveCellTo(full, to, target)) return { ok: false as const, error: 'not_found' as const };
	// The authoritative landing spot, read back from the document rather than
	// assumed from the requested index (which `moveCellTo` clamps).
	return { ok: true as const, id: handleFor(target, full), index: listCells(target).findIndex((c) => c.id === full) };
}

/**
 * MCP `set_cell_type`. A `.py` TEXT notebook REFUSES the types it cannot hold
 * ('raw', 'chat') - the doc layer's rule (`assertCanHoldType`), looked
 * up here through the SAME `isPyTextNotebook` predicate the export tools use
 * so the agent gets a refusal NAMING the cause rather than a throw, and so
 * nothing is written: checked BEFORE the pre-action checkpoint, because a
 * refused call changes nothing and a snapshot for it would spend the throttle
 * slot the next real mutation is owed (`removeCells`' precedent). Every other
 * conversion is unaffected on a `.py` notebook, and an `.ipynb` never reaches
 * the check.
 */
export function setType(
	id: string,
	type: LogicalCellType,
	nb?: string | null,
	{ allowUnrecoverable = false }: { allowUnrecoverable?: boolean } = {}
) {
	const target = nb ?? getActiveNotebookPath();
	id = asFullId(target, id);
	const cell = getCell(id, target);
	if (!cell) return { ok: false as const, missing: true as const };
	if (isPyUnsupportedType(type) && isPyTextNotebook(target))
		return { ok: false as const, refused: textNotebookTypeMessage(type) };
	// Converting a code cell to markdown/raw DROPS that cell's outputs (`applyCellType`),
	// so this conversion is output-destroying and takes the never-throttled snapshot -
	// AND the same refuse-before-destroying guard - as `clear_outputs` and
	// `delete_cells`, for the same reason: an output this tool deletes is one nothing
	// but a re-run can recreate, so it may not be destroyed behind a checkpoint that
	// could not keep it. Every other conversion changes no outputs, so it stays on the
	// throttled tier where a run's or an edit's snapshot belongs. Decided from the
	// CURRENT cell, not from the requested type alone: converting a markdown cell
	// (which holds none) destroys nothing whatever it becomes.
	let undo: ReturnType<typeof undoWarning> = {};
	if (dropsOutputs(cell, type)) {
		const guard = destructiveCheckpoint(target, allowUnrecoverable);
		if ('refused' in guard) return guard;
		undo = undoWarning(guard.cp);
	} else autoCheckpointBeforeAgentAction(target);
	setCellType(id, type, target);
	return { ok: true as const, ...undo };
}

/**
 * Would this conversion destroy saved outputs? Only a cell that HAS outputs and is
 * leaving `code` for a type that cannot hold them - `applyCellType`'s own rule
 * (`cell_type !== 'code'` ⇒ outputs cleared), read through `nbCellType` so a
 * logical type that stays nbformat `code` (sql) is correctly not destructive.
 */
function dropsOutputs(cell: CellView | null, type: LogicalCellType): boolean {
	return !!cell?.outputs?.length && cell.cell_type === 'code' && nbCellType(type) !== 'code';
}

export function setCellVisibility(id: string, hidden: boolean, nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	return setVisibility(asFullId(target, id), hidden, target);
}

/**
 * MCP `set_header_numbering`. Notebook-level and display-only: it records WHICH
 * heading levels render with an auto-number and never writes a number into any
 * cell's source. An empty list clears the setting. Returns the SANITIZED levels
 * (unique, 1-6, ascending - so a caller sees what actually took effect, not what
 * it asked for) plus how many headings now carry a number, which is the cheap
 * confirmation that the levels it picked match the headings it has; the numbers
 * themselves are one get_notebook_map away.
 *
 * Like `setCellVisibility` and unlike the content mutations, this takes no
 * pre-action checkpoint: it changes how the notebook is displayed, not what is in
 * it, so there is no cell state an undo would need to bring back.
 */
export function setHeaderNumbering(levels: readonly number[] | null | undefined, nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	const clean = setHeaderNumberingDoc(levels, target);
	return { levels: clean, numbered_headings: Object.keys(headingNumbers(target, clean)).length };
}

/**
 * MCP `set_report_view`. The notebook-level "hide all code inputs" default: code
 * cells render output-only, for a clean report a human reads without the code.
 * Display-only - no source is touched and every cell still runs. A per-cell
 * `cellar.hide_input` overrides it in either direction (see `setHideInput`), so a
 * cell may still show its code under report view.
 */
export function setReportView(enabled: boolean, nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	return { report_view: setHideAllCodeDoc(enabled, target) };
}

/**
 * MCP `set_notebook_language`. The notebook's ONE python-vs-mojo authority: it
 * decides what every plain `code` cell in it IS - how it runs, whether it has
 * Python dataflow, and which module language the export writes.
 *
 * It touches NO cell (there is no per-cell language tag to rewrite), so markdown,
 * raw, SQL and chat cells are unaffected by construction. The stored export
 * target's extension FOLLOWS it, which is what keeps the two from disagreeing -
 * see `setNotebookLanguage`, which owns both halves and the `.py`-notebook
 * refusal.
 *
 * The result reports the target back BECAUSE it may have moved: an agent holding
 * `utils.py` needs to know it is now `utils.mojo` before it names it again.
 *
 * A REFUSAL and a FAILED WRITE are told apart BY TYPE, never by matching message
 * text - the `setExportTarget` split, for the identical reason. The doc layer
 * VALIDATES before it mutates (an unknown language, or `mojo` on a `.py` text
 * notebook - both typed), so its one other throw is the `persist`: a disk failure
 * over a language the live document already HOLDS and that `run.ts` is already
 * compiling every plain code cell as. Reported as a refusal, the agent is told the
 * call failed and goes on writing Python into a notebook now executing Mojo, so
 * the persist case is its OWN outcome carrying what IS true - the language that
 * took, and the export target it moved to.
 *
 * OPENING the document is a THIRD outcome and is checked FIRST, because it happens
 * BEFORE anything is applied (`isNotebookUnavailable`: the notebook is gone,
 * unreadable or unparseable - what an agent's pinned session meets when the file
 * is deleted or renamed outside Cellar). Folded into `writeFailed` it claimed a
 * language that never took. It is also why that branch may not re-enter the doc
 * layer: `getNotebookLanguage`/`exportTargetFields` both call `docFor`, so on this
 * very path they throw AGAIN and the tool escapes its own result union entirely -
 * `setExportTarget`'s catch deliberately returns without asking the document
 * anything, and this one now does the same.
 */
/**
 * The `unavailable` message a caller reads, decided HERE because this is the last
 * place that still holds the error OBJECT - everything downstream sees a string.
 *
 * `isNotebookUnavailable` covers TWO classes and only ONE carries a path:
 * `NotebookUnavailableError` is `notebook not found: <abs>`, so it is stripped;
 * `NotebookReadError` is path-free by construction (the leak is fixed AT THE READ)
 * and its detail is the FILE'S OWN CONTENT, which the blunt stripper eats - a
 * corrupt notebook reporting `Unexpected token '/', "{"a": / }" is not valid JSON`
 * came back with the very `/` identifying the corruption removed. Stripping
 * downstream is recorded as tried and WITHDRAWN for that reason, so the decision
 * may not be left to a handler that has only the text.
 */
export function unavailableReason(err: unknown): string {
	const msg = String((err as Error)?.message ?? err);
	return err instanceof NotebookUnavailableError ? reasonWithoutServerPath(msg) : msg;
}

export function setNotebookLanguage(language: string, nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	try {
		return { language: setNotebookLanguageDoc(language, target), ...exportTargetFields(target) };
	} catch (err) {
		if (isNotebookUnavailable(err))
			return { ok: false as const, unavailable: unavailableReason(err) };
		if (err instanceof TextNotebookLanguageError)
			return { ok: false as const, refused: 'py-notebook' as const };
		if (err instanceof InvalidNotebookLanguageError)
			return { ok: false as const, invalid: err.message };
		return {
			ok: false as const,
			writeFailed: String((err as Error)?.message ?? err),
			language: getNotebookLanguage(target),
			...exportTargetFields(target)
		};
	}
}

/**
 * MCP `set_export_target`. The notebook-level nbdev-style `#|default_exp` target:
 * the `.py` module the cells marked `cellar.export` are written to. Setting it
 * (or clearing it with null/'') persists in the allowlisted `cellar` namespace so
 * it round-trips through clean-on-save, and the call regenerates the module -
 * naming the module's file is one of the three EXPLICIT export actions, exactly
 * like the UI's target input, which shares this doc-layer setter. Returns the
 * resulting `export_target` (the RESOLVED workspace-relative path, or null when
 * cleared); `get_notebook_map`'s `display` block reports the same value.
 *
 * `base` names what the path is measured FROM - `workspace` (the default, and
 * the only shape that existed before bases; an omitted `base` means it, so a
 * pre-base caller is byte-identical), `notebook` (the notebook's own folder) or
 * `git` (the notebook's enclosing repository). The doc layer validates it and
 * refuses an unknown value or a `git` base with no repository as `invalid`
 * (typed, so it takes the same branch as a bad path); a non-workspace base rides
 * back as `export_base` + `export_path` beside the resolved `export_target`, so
 * the workspace reply shape is unchanged and pays nothing.
 *
 * Unlike the pure display setters this one DOES have a side effect (it drives the
 * generated `.py`), but it changes no cell source, so like them it takes no
 * pre-action checkpoint — there is no cell state an undo would need to bring back.
 *
 * A `.py` TEXT notebook is refused through the SAME `isPyTextNotebook` predicate
 * as its pair `setCellExport`, and that symmetry is the point: such a document is
 * written through jupytext, which stores no cellar metadata, and the export
 * skips it entirely — so a target set here survives neither a reload nor a
 * regeneration. Accepting it while the other half refuses would leave an agent
 * following the export flow holding a target it was told is set, for a module
 * that can never be built.
 *
 * A path that ESCAPES the workspace is refused (`invalid`) rather than stored:
 * `setExportTargetDoc` validates through the exporter's own `resolveInWorkspace`,
 * because the regeneration is best-effort, so such a target would otherwise sit in
 * the metadata generating nothing on every later export while this call reported it
 * set. A path naming no module Cellar can generate (anything but `.py`, `.mojo` or `.rs`)
 * is refused the same way and for a sharper
 * reason: the exporter WRITES to it, so an ordinary source file named here would be
 * overwritten the moment a cell is marked. Only a refusal of the PATH is reported as
 * `invalid` (told apart by `InvalidExportTargetError`, thrown where the path is
 * checked): the doc layer validates before it mutates, so a failed notebook WRITE
 * comes back as `writeFailed`, because the target was accepted and the live document
 * holds it - answering "fix the path" there names a problem that did not occur.
 * It shares `moduleFailure` with `setCellExport` for the same reason - this
 * call regenerates too, so a write that THREW must not read as one that landed.
 * Only that half: "no cell is marked" is the normal state right after naming a
 * target, so warning about it here would restate the caller's own step.
 *
 * It reports through the SAME `exportTargetFields` as `setCellExport` and the map,
 * which is what keeps the description's "the same value get_notebook_map's display
 * block reports" literally true. It therefore reports the EFFECTIVE target, not
 * merely what was stored: clearing the setting on a notebook that also carries a
 * `#|default_exp` directive answers with that directive's path (flagged
 * `export_target_source`) rather than a null that would read as "nothing is
 * targeted any more" - a directive lives in a cell, so no notebook-level setter
 * can clear it.
 */
/**
 * The FIRST question both export write tools ask of a notebook, answered so that
 * OPENING it cannot escape their result union.
 *
 * `isPyTextNotebook` reaches `docFor`, which throws for a notebook that is gone,
 * unreadable or unparseable - what a pinned agent session meets when the file is
 * deleted or renamed outside Cellar. Called bare, that throw left the tool
 * entirely and reached the agent as `notebook not found: <abs>`, an absolute
 * server path in a result whose union claims to be exhaustive.
 *
 * It is the same THREE-outcome split the language pair already makes, through the
 * same shared `isNotebookUnavailable`: opening FAILED (nothing was applied - never
 * `writeFailed`, which claims the change took and points at a save that was never
 * the problem), the document cannot HOLD the setting (`py-notebook`), or the call
 * may proceed. Returning null is the last of those.
 *
 * One call is enough for the whole tool: `docFor` CACHES, so every later read of
 * the same notebook in that call is a hit and cannot throw this again.
 */
function exportWriteGuard(nb: string) {
	try {
		return notebookHoldsExport(isPyTextNotebook(nb)) ? null : { ok: false as const, refused: 'py-notebook' as const };
	} catch (err) {
		if (isNotebookUnavailable(err))
			return { ok: false as const, unavailable: unavailableReason(err) };
		throw err;
	}
}

export function setExportTarget(
	target: string | null | undefined,
	nb?: string | null,
	base?: string | null
) {
	const nbTarget = nb ?? getActiveNotebookPath();
	const guard = exportWriteGuard(nbTarget);
	if (guard) return guard;
	try {
		setExportTargetDoc(target ?? null, nbTarget, undefined, base ?? null);
	} catch (err) {
		// A path that escapes the workspace is refused where it is SET, not stored to
		// generate nothing on every later export (see `setExportTarget` in notebook.ts).
		if (err instanceof InvalidExportTargetError)
			return { ok: false as const, invalid: err.message };
		// Opening the document is its own outcome and is checked before the write one:
		// nothing was applied there, so `writeFailed` would claim the target took.
		if (isNotebookUnavailable(err))
			return { ok: false as const, unavailable: unavailableReason(err) };
		// NOT a refusal: the doc layer validates before it mutates, so the only other
		// throw is the notebook write (EACCES, ENOSPC, a read-only checkout). The target
		// was accepted and the live document HOLDS it - reporting that as an invalid path
		// sends the caller to fix one that was never wrong, over a change that did take.
		return { ok: false as const, writeFailed: String((err as Error)?.message ?? err) };
	}
	const where = exportTargetFields(nbTarget);
	// Three mutually exclusive things can be true of the module this persist just
	// tried to regenerate, and each rules out the ones after it: the write FAILED, a
	// file Cellar did not generate OCCUPIES the target so the clobber guard declined,
	// or a module really is there and cannot be IMPORTED. All three go through the
	// same helpers `set_cell_export` uses - the two tools are a pair and must
	// describe one document identically, never with a second copy of the sentence.
	const failed = moduleFailure(nbTarget, where.export_target);
	if ('module' in failed) return { ...where, ...failed };
	const foreign = moduleForeign(nbTarget, where.export_target);
	if ('module' in foreign) return { ...where, ...foreign };
	return { ...where, ...moduleHazard(nbTarget, where.export_target) };
}

/**
 * MCP `set_cell_export`. The per-cell half of the nbdev export flow and the pair
 * of `setExportTarget`: mark (or unmark) code cells with `cellar.export`, the
 * `#|export` flag `export-py.ts` reads to decide WHICH cells become the `.py`
 * module. Without it an agent could name the target but never choose its
 * contents - the flag was settable only in the UI.
 *
 * Batch + handle-addressed like `removeCells`/`clearOutputs`, and ALL-OR-NOTHING
 * on addressing: every ref resolves (and every marked cell is checked to BE a
 * code cell) before anything is written, so a bad handle - or a markdown cell -
 * in the fifth slot cannot leave the first four rewritten. Duplicates collapse,
 * and `setCellExports` makes the whole batch ONE document write AND ONE module
 * regeneration, rather than one of each per cell.
 *
 * Only a code cell whose LANGUAGE matches the export target's can be marked,
 * tested with `canExportCell` (`isExportCell`'s own eligibility half, shared with
 * the doc-layer setter so the two cannot drift) and never a bare nbformat
 * `cell_type`: a SQL cell is an nbformat `code` cell tagged `cellar.language`, so
 * that test admits one and its raw SQL is then concatenated into a generated
 * module git tracks. A `.mojo` target admits the notebook's Mojo cells and a `.py`
 * target its Python ones - one rule, both languages. A mismatch is refused by id
 * (`notCode`) rather than no-op'd, so an agent building a module is never told a
 * cell is in it when it is not. UNMARKING is allowed on any cell - it asks for a
 * state an ineligible cell is already in, and it is how a stale flag on a
 * hand-edited `.ipynb` is cleared.
 *
 * A `.py` TEXT notebook (jupytext/Databricks source) is refused UP FRONT
 * (`refused:'py-notebook'`), like `exportPy`: it carries no cellar cell metadata,
 * so the flag can never be stored and no module can ever be regenerated. Refusing
 * loses nothing an agent could have had, and unlike reporting success it claims
 * nothing false and spends no blocking jupytext rewrite.
 *
 * `cells` reports the RESULTING state - every ADDRESSED cell that now carries
 * the REQUESTED value - not a change count, so a repeated mark reports the same
 * list rather than an empty one an agent would read as a failure. It is named for
 * what it holds rather than for one direction of the call: `exported` actively
 * misnamed it on `export:false`, where the list is the cells now OUT of the
 * module, never the ones in it (the tool description says so too). A cell already at that
 * value is not rewritten, so an idempotent call persists nothing and regenerates
 * nothing (zero git diff, no `.py` mtime churn).
 *
 * `export_target` answers "do these marks land anywhere", so it is the EFFECTIVE
 * target (`exportTargetFields`), a `#|default_exp` directive included - never the
 * notebook metadata alone, which reported null over a notebook whose marks really
 * do build a module.
 *
 * The regeneration is reported HONESTLY rather than promised, via `moduleWarning`,
 * which covers BOTH ways it can fail to happen - nothing marked, and a write that
 * THREW. `exportNotebookToPy` writes nothing when NO cell is marked, so unmarking
 * the last one leaves the previously generated module - a git-tracked,
 * nbdev-committed file - on disk exactly as it was. Deleting or truncating it here
 * is deliberately NOT done (that behavior is shared with the UI toggle, and
 * removing a committed module is destructive), so the RESULT states it instead. Do
 * not re-add an unconditional regeneration claim to the description: those are the
 * cases where it is false.
 *
 * VISIBILITY follows the READ tools, not `delete_cells`: a cell hidden from the
 * agent reads as NOT FOUND here, exactly as `readCell` treats it. Marking copies
 * a cell's SOURCE into a `.py` the agent can then open, so unlike deleting or
 * retyping a cell - which disclose nothing - this would be a route around
 * `hidden_from_agent`. No read tool ever emits a hidden cell's handle, so this
 * refuses nothing an agent could legitimately be holding.
 *
 * Like the other metadata setters (`setCellVisibility`, `setHideInput`,
 * `setExportTarget`) it takes no pre-action checkpoint: no cell source is
 * touched, and the generated `.py` is derived from these flags, so there is no
 * cell state an undo would need to bring back.
 */
export function setCellExport(ids: string[], exported: boolean, nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	const guard = exportWriteGuard(target);
	if (guard) return guard;
	// Eligibility is a MATCH against the module's language, not a fixed "is this
	// Python" - see `exportRole`'s `canExportCell` - and WHICH language that is is
	// the NOTEBOOK's, which `ExportTargetLanguageInfo.eligibility` answers so this
	// call site cannot choose. Defaulting the nullable `language` instead answered
	// `python` for a Mojo notebook with no target yet, so this tool refused a
	// `%%mojo` cell the row toggle, `PATCH /api/cells/[id]` and `get_notebook_map`
	// all treat as eligible - one document, four surfaces, one of them disagreeing.
	//
	// `targetLang` stays NULLABLE and is read only by the refusal's WORDING, beside
	// whether a target is CONFIGURED at all: there are three states, and the refusal
	// must be able to say which one it saw rather than naming a `.py` module the
	// notebook does not have.
	const targetInfo = exportTargetInfoFor(target);
	const targetLang = targetInfo.language;
	const lang = targetInfo.eligibility;
	const full: string[] = [];
	const seen = new Set<string>();
	for (const ref of ids) {
		const id = asFullId(target, ref);
		if (seen.has(id)) continue;
		const cell = getCell(id, target);
		if (!cell || isHidden(cell)) return { ok: false as const, missing: ref };
		// Checked for the WHOLE batch before the first write - see all-or-nothing.
		// The refusal carries the LANGUAGE THIS CELL WOULD CONTRIBUTE, because the one
		// eligibility test refuses two different facts and `server.ts` may not word one
		// as the other: a markdown/SQL/raw cell contributes NO module source at all
		// (`null` - the pre-existing refusal, and the common one), while a code cell
		// with a language contributes source in the WRONG one. Reporting the first as a
		// language mismatch asserts a comparison that was never made - a markdown cell
		// does not "not match" Python, it has nothing to match with - and sends an agent
		// looking for a target extension to change when no target could ever admit it.
		//
		// `targetLanguage` is likewise the NULLABLE fact, never the `python` eligibility
		// fallback: with no target configured there is nothing to mismatch AGAINST, and
		// naming a `.py` module there is the same assert-more-than-was-observed defect
		// with the sign flipped (the browser's `exportStrandedExplanation` carries a null
		// branch for exactly this). `targetConfigured` rides beside it because a null
		// language has TWO causes and they name different remedies: no target at all, or
		// a target that IS set and names no module Cellar can build.
		if (exported && !canExportCell(cell, lang))
			return {
				ok: false as const,
				notCode: ref,
				cellLanguage: exportLanguageOf(cell),
				targetLanguage: targetLang,
				targetConfigured: targetInfo.configured
			};
		// A cell whose SOURCE carries nbdev's `#| export` cannot be UNMARKED here:
		// Cellar never writes a directive, so clearing the metadata half would leave
		// the cell exported while the result claimed it was not. Reported by name, and
		// all-or-nothing like its siblings - a batch that cannot fully take must not
		// half-apply. MARKING a cell with a BARE `#| export` is fine: it is already
		// exported, so the call is satisfied and `setCellExportsDoc` simply writes
		// nothing for it.
		//
		// `exportDirectiveOwnsCell` is the ELIGIBILITY-gated rule `isExportCell` itself
		// applies, so an INELIGIBLE cell (markdown/SQL/raw) whose source merely opens
		// with `#| export` is not reported as directive-owned: the exporter ignores it,
		// so it is not exported and unmarking it still clears a stale flag.
		//
		// `alsoFlagged` rides along because the REMEDY differs: with Cellar's own flag
		// set too the cell is marked twice and removing the line alone does not stop
		// the export, so the tool's sentence may not promise that it does. Answered by
		// the shared `exportMarkedTwice` rather than re-derived in `server.ts`, so the
		// agent surface and the two human ones cannot say different things.
		if (!exported && exportDirectiveOwnsCell(cell, lang))
			return { ok: false as const, exportDirective: ref, alsoFlagged: exportMarkedTwice(cell, lang) };
		// A valued `#| export <module>` line sends the cell to that module and never
		// to this notebook's own, so a MARK cannot be satisfied: `export_target` would
		// name a module the cell does not land in.
		const otherModule = exported ? exportOtherModuleName(cell, lang) : null;
		if (otherModule !== null) return { ok: false as const, otherModule: ref, module: otherModule };
		seen.add(id);
		full.push(id);
	}
	if (!full.length) return { ok: false as const, missing: null };
	const wrote = setCellExportsDoc(full, exported, target).length > 0;
	const toHandle = handleFn(target);
	const marked = full.map(toHandle);
	const where = exportTargetFields(target);
	return {
		ok: true as const,
		cells: marked,
		count: marked.length,
		...where,
		...moduleWarning(target, where, wrote)
	};
}

/**
 * Mark (or unmark) the MAIN cell of a Rust notebook's `.rs` module - the one
 * exported cell whose top-level statements become the generated `fn main()`.
 * One per notebook, so marking clears every other; marking also marks the cell
 * for export. The doc layer owns every rule (`setCellExportMain`); this wrapper
 * only addresses the cell the way `setCellExport` does and reports where the
 * module lands. A hidden cell is reported missing, as everywhere else.
 */
export function setExportMain(ref: string, main: boolean, nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	const guard = exportWriteGuard(target);
	if (guard) return guard;
	const id = asFullId(target, ref);
	const cell = getCell(id, target);
	if (!cell || isHidden(cell)) return { ok: false as const, missing: ref };
	const r = setCellExportMainDoc(id, main, target);
	if (!r.ok) return { ok: false as const, refused: r.reason };
	const where = exportTargetFields(target);
	return {
		ok: true as const,
		cell: handleFn(target)(id),
		main,
		...where,
		...moduleWarning(target, where, r.changed)
	};
}

/** What every export tool reports about WHERE the marks land. */
interface ExportTargetFields {
	/** The RESOLVED workspace-relative module, or null (unset, or unresolvable). */
	export_target: string | null;
	/** The stored base, present only when it is not the `workspace` default. */
	export_base?: string;
	/** The STORED spelling, measured from `export_base`. Present with it. */
	export_path?: string;
	/** Why a CONFIGURED target cannot resolve - the other reading of a null target. */
	export_target_error?: string;
	/** Marks a target that came from a cell directive rather than the setting. */
	export_target_source?: 'default_exp';
}

/**
 * The arguments that would re-set THIS target, in the namespace `set_export_target`
 * reads them - never the resolved path, which is a different namespace once a base
 * is in play. Passing the resolved path back under a `notebook`/`git` base resolves
 * it a second time against that base and names a DIFFERENT file; passing it with no
 * base silently rewrites the notebook's persisted base to `workspace` and drops
 * `export_base` from the committed `.ipynb`. So an instruction must name the pair.
 */
function setExportTargetArgs(where: ExportTargetFields): string {
	const stored = where.export_path ?? where.export_target;
	return where.export_base && where.export_base !== 'workspace'
		? `path "${stored}" and base "${where.export_base}"`
		: `path "${stored}"`;
}

/**
 * WHERE the marks land, reported the way the EXPORTER resolves it
 * (`exportTargetInfo` = `resolveExportTarget`): the notebook-level
 * `export_target` resolved through its `export_base`, else a `#|default_exp`
 * directive in a cell.
 *
 * Reading the notebook metadata alone was wrong in both directions on a
 * directive-targeted notebook (the nbdev-native spelling): the marks really do
 * generate a module, yet the result said `export_target:null` - "my marks land
 * nowhere" - and, because `moduleWarning` short-circuits on a null target,
 * unmarking the last cell there warned nothing, which is precisely the case the
 * warning exists for.
 *
 * `export_target` is always the RESOLVED workspace-relative path (what the
 * module IS, wherever the marks are measured from), so every consumer that only
 * asks "where do the marks land" is untouched by bases. The stored spelling
 * rides beside it as `export_base` + `export_path` ONLY for a non-workspace
 * base, so a legacy notebook's reply is byte-identical (the `module`/`undo`
 * conditional shape). A target that is CONFIGURED but cannot resolve (a `git`
 * base outside any repository, a path resolving outside the workspace, an
 * unknown hand-edited base) reports `export_target:null` - honest: no module is
 * being written - plus `export_target_error` with the stored form, so the state
 * is never mistaken for "nothing configured".
 *
 * `export_target_source` is present ONLY for the directive case, so an ordinary
 * call pays no tokens for it - and it is what keeps the reported target from
 * being read as the notebook SETTING: a directive lives in a cell, so
 * `set_export_target(null)` cannot clear it.
 */
function exportTargetFields(nb?: string | null): ExportTargetFields {
	const info = exportTargetInfo(nb);
	if (!info) return { export_target: null as string | null };
	const sourceFlag =
		info.source === 'default_exp' ? { export_target_source: 'default_exp' as const } : {};
	if (!info.ok)
		return {
			export_target: null as string | null,
			export_base: info.base,
			export_path: info.path,
			export_target_error: info.error,
			...sourceFlag
		};
	return {
		export_target: info.target as string | null,
		...(info.base !== 'workspace' ? { export_base: info.base, export_path: info.path } : {}),
		...sourceFlag
	};
}

/**
 * The generated module is NOT on disk as this notebook's marks describe it: the
 * last export attempt threw. The regeneration these two tools drive is best-effort
 * by design (a bad target must not cost the user the notebook write the same call
 * just made), so a target whose parent is a file, an EACCES or an ENOSPC left the
 * module unwritten while the result claimed nothing at all - and since `module` is
 * CONDITIONAL, its absence is precisely what says the module was regenerated, with
 * no MCP export tool through which the agent could ever learn otherwise.
 *
 * A STATE, not an attribution: `lastExportError` is doc state refreshed by every
 * EXPLICIT export, and an idempotent call (every cell already at the requested
 * value) neither persists nor regenerates, so the failure it reports may belong to
 * an earlier one. The agent-facing `reason` is worded for exactly that - it says
 * what is on disk, never that this call caused it. Since an ordinary save no longer
 * exports, the record now describes the last time the module was actually asked
 * for, which is strictly more useful here than the last keystroke was.
 *
 * Read back from the doc, i.e. from the attempt the call ACTUALLY made, rather
 * than by re-running the export here - that would be a second export path, and a
 * second chance to disagree with the first.
 *
 * Shared by BOTH export write tools, since both regenerate: one field, one place
 * an agent reads what happened to the module.
 */
function moduleFailure(target: string, exportTarget: string | null) {
	const failure = lastExportError(target);
	if (!failure) return {};
	return {
		module: {
			regenerated: false as const,
			reason: `the module could not be written${exportTarget ? ` to ${exportTarget}` : ''}: ${failure}`,
			warning: undefined
		}
	};
}

/**
 * A file Cellar did NOT generate occupies the target, so the clobber guard
 * declined and nothing was written (`ExportResult.reason === 'foreign-module'`).
 *
 * Shared by BOTH export write tools, like `moduleFailure` and `moduleHazard` and
 * for a sharper version of the same reason: that refusal is an OUTCOME rather than
 * a throw, so it sets no `lastExportError` and `moduleFailure` cannot see it. A
 * tool that does not ask this question emits no `module` field at all, which under
 * the conditional contract says the module WAS regenerated - the silent success
 * this whole field exists to prevent, so both tools must ask, through one helper
 * that describes the one document identically.
 *
 * Gated on a cell being marked, because that is what makes it a REFUSAL: with
 * nothing marked `exportNotebookToPy` returns `no-cells` before it ever reaches the
 * write, so a foreign file at the target was never declined and saying it was
 * "left untouched" would describe an attempt that did not happen.
 *
 * Asked BEFORE `moduleHazard`, which would otherwise claim `<target> was written`
 * about a write that never landed.
 */
function moduleForeign(target: string, exportTarget: string | null) {
	if (
		!exportTarget ||
		!exportCellCount(
			listCells(target),
			exportEligibilityLanguage(getNotebookLanguage(target), exportTargetLanguage(exportTarget))
		) ||
		!foreignModuleAt(exportTarget)
	)
		return {};
	return {
		module: {
			regenerated: false as const,
			reason: `${exportTarget} was not generated by Cellar, so it was left untouched and no module describes these marks - Cellar never overwrites a file it did not write; re-call set_export_target with a path it owns, or delete that file`,
			warning: undefined
		}
	};
}

/**
 * The module IS on disk as the marks describe it, and CANNOT BE IMPORTED: a marked
 * cell holds a construct that makes the assembled module uncompilable
 * (`$lib/exportHazard`). Empty whenever nothing is detected.
 *
 * Reported under `warning`, never `reason`, because the two say opposite things
 * about the same file - `reason` explains a module that was NOT written, this
 * explains one that WAS and is broken - and an agent acting on the wrong one would
 * either re-export a file that is already there or stop believing it exists.
 *
 * Shared by BOTH export write tools, like `moduleFailure` and for the same reason:
 * both REGENERATE the module, so both can produce this file, and one place to read
 * what happened to it beats two that can drift. The "nothing is marked" case is
 * the one that stays `setCellExport`-only (see `moduleWarning`); a hazard is a
 * surprise on either path, never a restatement of what the caller just did.
 *
 * "WAS WRITTEN" IS A CLAIM, so this is only ever reached where a write really
 * happened: `setExportTarget` always regenerates, and `moduleWarning` calls it
 * only on its `wrote` branch. A call that wrote nothing says so instead - the
 * hazards are computed from the MARKS, which are no longer necessarily what is on
 * disk now that an ordinary save does not export, so asserting them ABOUT that
 * file would describe a module this call never wrote.
 *
 * Needs no exists gate of its own: with nothing marked there are no hazards, so
 * it is silent in exactly the case where no module was written.
 */
function moduleHazard(target: string, exportTarget: string | null) {
	if (!exportTarget) return {};
	const hazards = exportHazardsFor(target);
	if (!hazards.length) return {};
	return {
		// `reason: undefined` is declared, not omitted, so the two variants stay a
		// DISCRIMINATED union that every reader can still probe by key without
		// narrowing first - the discriminant is `regenerated`, and the keys say
		// which question was answered. `regenerated: true` is the same claim
		// `moduleWarning`'s empty return makes: the file matches the marks.
		module: {
			regenerated: true as const,
			reason: undefined,
			// EVERY hazard, not just the first: a `.mojo` export can carry two at once
			// (code dropped, and a kept `main` no Python cell can import), and they are
			// different facts - reporting one would leave the other with no agent surface.
			// Joined through the SHARED `hazardReport`, the same rule the shell's
			// manual-export notice uses, so the two cannot spell one set differently.
			//
			// The set is NOT narrowed by `humanExportHazards` here, and that is the point
			// of this surface: `mojo-main-kept` reaches no human surface at all, so this
			// is the only place it is still reported (`$lib/exportHazard`'s header).
			warning: `${exportTarget} was written, but ${hazardReport(hazards)}`
		}
	};
}

/**
 * The honesty half of `setCellExport`: report when the call left the generated
 * module UNREGENERATED, through the one `module` field. Present ONLY then, so an
 * ordinary call pays no tokens for it - the `undo` field on `clearOutputs` is the
 * same conditional shape for the same reason.
 *
 * Three ways it can happen, ordered by urgency: the write THREW (`moduleFailure`),
 * or NOTHING IS MARKED - `exportNotebookToPy` returns early with `no-cells`, so it
 * neither rewrites nor removes the file, and unmarking the last marked cell leaves
 * the previously exported symbols on disk where an `import` still resolves them -
 * or the call WROTE NOTHING, which is what `wrote` is for.
 *
 * THAT THIRD CASE IS REPORTED WHETHER OR NOT A MODULE IS ON DISK, and only the
 * reason differs. An ABSENT `module` field says the file matches the marks, and
 * that held solely because every save re-exported. It no longer does, so a
 * re-mark of an already-marked cell - which persists nothing and regenerates
 * nothing - would otherwise vouch for a module assembled from sources the user has
 * since edited. The two spellings state what is KNOWN and nothing beyond it: with
 * no module of ours there, that there is none; with one there, that it is whatever
 * the last export left and may predate the current cell sources. Neither asserts
 * the file IS stale - this call cannot see that - and neither is folded into
 * `moduleFailure`, which means something else entirely (nothing was written
 * BECAUSE the write threw). Both name the one call an agent has that always
 * regenerates, which is also what INSTRUCTIONS clause 5 tells it.
 *
 * `lastExportError` cannot stand in for any of it: it is doc state this process
 * may never have written, so on a freshly opened doc - after a restart, with the
 * module since deleted or replaced outside Cellar - the record is null. A call
 * that really did write is already covered: it either succeeded, so the module is
 * there and holds these marks, or it threw, which `moduleFailure` reports - so
 * only the no-write path consults the disk, and it decides from what is actually
 * there rather than from a record nobody wrote.
 *
 * A FOURTH case is reported through the same field but says the opposite thing, so
 * it carries its own key (`warning`, never `reason`): the module IS on disk as the
 * marks describe it and CANNOT BE IMPORTED, because a marked cell holds a construct
 * that makes the assembled module uncompilable (`$lib/exportHazard`). Without it an
 * agent marking such a cell got a clean result for a module whose every symbol is
 * unreachable, and would only find out at the eventual `import`. It is a POSITIVE
 * finding about a construct that was DETECTED - the class of module that fails
 * `compile` is wider - so an absent `warning` means "none of the checks fired",
 * never "this module compiles"; `$lib/exportHazard` states the measured boundary.
 *
 * That second case - and ONLY that case - is deliberately NOT reported by
 * `setExportTarget`, which shares `moduleFailure` and `moduleHazard` but not this:
 * naming a target before marking anything is the normal first step of the export
 * flow, so "no cell is marked" there states back what the caller just did rather
 * than a surprise. Here it IS the surprise - this tool's whole subject is which
 * cells are in the module. Do not read the narrow exclusion as covering the
 * hazard, which BOTH write tools report.
 *
 * The reason may only state what was VERIFIED, which is what takes the
 * `generatedModuleExists` check: the gate is "a target, and nothing marked", which
 * is ALSO true when nothing was ever marked and no module was ever generated (a
 * target just set, or repointed to a fresh path). Saying the file was "left on
 * disk" there invents a file and invites the agent to delete nothing - the
 * assert-more-than-was-verified defect this field exists to retire, with the sign
 * flipped. Nor may it say the marks were dropped "any more": the gate cannot see a
 * transition, only the resulting state.
 *
 * PROVENANCE is half of that: the setter only requires a `.py` path inside the
 * workspace, so a target may name a HAND-WRITTEN module. Inviting a manual delete
 * of one is advice that destroys the user's own work - and the file the sibling
 * clobber guard exists to protect - so the "left on disk" wording is reserved for
 * a file Cellar really generated; anything else reads as no module of ours.
 */
function moduleWarning(target: string, where: ExportTargetFields, wrote: boolean) {
	const exportTarget = where.export_target;
	const failed = moduleFailure(target, exportTarget);
	if ('module' in failed) return failed;
	if (!exportTarget) return {};
	if (
		exportCellCount(
			listCells(target),
			exportEligibilityLanguage(getNotebookLanguage(target), exportTargetLanguage(exportTarget))
		)
	) {
		// Asked FIRST, because every branch below describes a module a later export
		// could write, and here none ever can: a file Cellar did not generate occupies
		// the target, so the clobber guard declines it and re-calling `set_export_target`
		// - the remedy those branches name - re-enters the same refusal forever. The
		// remedy is to move the target or remove that file.
		const foreign = moduleForeign(target, exportTarget);
		if ('module' in foreign) return foreign;
		// A call that really WROTE assembled the module from the sources these marks
		// name, so the file matches them and the remaining question is whether it can
		// be IMPORTED. A call that wrote NOTHING knows only that: since an ordinary
		// save no longer exports, whatever is on disk may predate the current cell
		// sources, and an absent `module` field would claim the opposite.
		if (wrote) return moduleHazard(target, exportTarget);
		const remedy = (verb: string) =>
			`re-call set_export_target with ${setExportTargetArgs(where)} to ${verb} it (that call always regenerates; editing a cell does not)`;
		return {
			module: {
				regenerated: false as const,
				reason: generatedModuleExists(exportTarget)
					? `this call wrote nothing (the addressed cells already carried the requested value), so ${exportTarget} is whatever the last export left there and may predate the current cell sources - ${remedy('rewrite')}`
					: `no Cellar-generated module is on disk at ${exportTarget} and this call wrote none (the addressed cells already carried the requested value) - ${remedy('write')}`,
				warning: undefined
			}
		};
	}
	return {
		module: {
			regenerated: false as const,
			reason: generatedModuleExists(exportTarget)
				? `no cell is marked for export, so ${exportTarget} was left on disk exactly as it was - remove it by hand if it should be gone`
				: `no cell is marked for export, so no module was generated at ${exportTarget}`,
			warning: undefined
		}
	};
}

/**
 * MCP `set_hide_input`. The per-cell override of report view: force one code
 * cell's input hidden or shown regardless of the notebook-wide default, or clear
 * the override so the cell follows it again. Tri-state — `true` = force hidden,
 * `false` = force shown, `null` = clear the per-cell choice. Display-only: the
 * source is untouched and the cell still runs.
 *
 * Only a code cell can carry it (a markdown cell has no code to hide); a bad id
 * or non-code target returns `{ ok: false }`. On success it reports the resulting
 * per-cell `hide_input` (the explicit value, or `null` when cleared), the
 * effective `code_hidden` (applying `hide_input ?? report_view`), and the
 * notebook-wide `report_view` default — so the caller sees both halves of the
 * precedence at once, matching what `get_notebook_map` surfaces.
 *
 * Like the notebook-level display setters (and unlike the content mutations) it
 * takes no pre-action checkpoint: it changes how a cell is displayed, not what is
 * in it, so there is no cell state an undo would need to bring back.
 */
export function setHideInput(id: string, hidden: boolean | null | undefined, nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	const full = asFullId(target, id);
	if (!setHideInputDoc(full, hidden, target)) return { ok: false as const };
	const cell = getCell(full, target);
	const reportView = getNotebook(target).hideAllCode;
	const explicit = cell ? hideInputExplicit(cell) : undefined;
	return {
		ok: true as const,
		hide_input: explicit ?? null,
		code_hidden: cell ? isCodeHidden(cell, reportView) : false,
		report_view: reportView
	};
}

// --- execute ----------------------------------------------------------------

/**
 * The running cell as an agent sees it. The stdin request and the pdb state stay
 * behind: the debugger's locals are the user's data (a hidden cell's included),
 * and an agent cannot answer the prompt anyway. It learns only THAT the cell waits
 * for the user, which is why its own run behind it does not start.
 */
function agentRunningView(running: RunningView, h: (id: string) => string): Record<string, unknown> {
	const { input, debug: _debug, ...rest } = running;
	return { ...rest, cellId: h(running.cellId), ...(input ? { waiting_for_input: true } : {}) };
}

/**
 * The run queue across every notebook, as a per-notebook map
 * `{ [relPath]: {running, queue} }`. Each notebook has its own kernel and its own
 * FIFO, so an agent's run only ever waits behind ITS OWN notebook's cells — this
 * map lets the agent see that (and see whether another notebook is busy) rather
 * than a single global queue. `working` names the caller's pinned notebook so the
 * agent can find its own slice; a notebook with no active/pending run is absent
 * (its queue is empty). Reads only; never boots a kernel.
 */
export function getRunQueue(sessionId?: string) {
	const workingAbs = targetFor(sessionId);
	const byAbs = queuesByNotebook();
	const notebooks: Record<string, { running: Record<string, unknown> | null; queue: QueueState['queue'] }> = {};
	for (const [abs, state] of Object.entries(byAbs)) {
		// Each entry's cellId is emitted as that notebook's short handle so the agent
		// can pass it straight back to run_cell / read_cells.
		const h = handleFn(abs);
		notebooks[workspaceRelative(abs)] = {
			running: state.running ? agentRunningView(state.running, h) : null,
			queue: state.queue.map((e) => ({ ...e, cellId: h(e.cellId) }))
		};
	}
	return { working: workspaceRelative(workingAbs), notebooks };
}

/**
 * Run one cell by id. A markdown cell doesn't execute on the kernel; running it
 * RENDERS it (flips every open tab to its rendered view via `cell:rendered`) and
 * returns `status:'rendered'`; no queue, no persist (rendered-ness is view-only).
 *
 * Broadcasts the run lifecycle (`run:start` / `run:output` per streamed chunk /
 * `run:end`) over the event bus tagged `actor:'agent'`, so an already-open
 * browser shows this agent-driven run — running indicator + streaming outputs —
 * with no reload. `runCells`/`runAll`/`runRange` all funnel through here, so
 * every MCP run path broadcasts.
 *
 * QUEUEING. One kernel per notebook means one run at a time WITHIN a notebook
 * (different notebooks execute in parallel), so an agent's run requested while a
 * user's (or another agent call's) cell of that SAME notebook is executing takes
 * a ticket in that notebook's FIFO instead of being dropped or racing into the
 * kernel. Two shapes tell the agent what happened, and neither ever claims a run
 * finished when it did not:
 *
 *   - The cell is already queued (or already running) → returns immediately with
 *     `status: "queued"` (or `"running"`) and its `queue_position`. A pending run
 *     has its source refreshed; nothing is ever enqueued twice.
 *   - It had to wait its turn → the call BLOCKS until the kernel frees, then runs
 *     and returns the real outputs, annotated `queued: true` + the
 *     `queue_position` it was accepted at + `waited_ms`.
 *
 * Waiting (rather than returning `queued` and making the agent poll) is what
 * keeps `run_cells` / `run_all` / `run_range` meaning "these cells ran, here is
 * what they printed": they drive this function sequentially and depend on its
 * outputs. `run_queue` shows the pending list at any time; `interrupt_kernel` /
 * `restart_kernel` drop it, and a dropped run returns `status: "cancelled"`.
 */
export async function runCell(
	id: string,
	nbArg?: string | null,
	opts: { skipStaleness?: boolean; skipImages?: boolean } = {}
): Promise<Record<string, unknown> | null> {
	const nbAtCall = nbArg ?? getActiveNotebookPath();
	// Accept a short handle / prefix as well as a full id; `id` is the full UUID from
	// here on (queue keys, event tags, and setOutputs are all UUID-keyed).
	id = asFullId(nbAtCall, id);
	const c = getCell(id, nbAtCall);
	if (!c) return null;
	// The agent addresses cells by short handle; every result echoes the handle, not
	// the stored full UUID.
	const outId = handleFor(nbAtCall, id);
	// A raw cell is verbatim text for a downstream tool - it has no rendered form
	// either, so unlike markdown there is nothing to do but say so. Named
	// specifically, or an agent is left guessing why its call did nothing. Checked
	// BEFORE the pre-action checkpoint, because this call changes nothing at all and
	// a snapshot for it would spend the throttle slot the next real mutation is
	// owed (the same rule `setType` states for its own refusal). Markdown keeps its
	// place below it: rendering publishes `cell:rendered`, so it is a real action.
	if (isRawCell(c)) {
		return {
			id: outId,
			status: 'skipped',
			note: 'raw cell - Cellar never executes raw cells (verbatim text for a downstream tool).'
		};
	}
	// Snapshot before this agent run so it can be undone (throttled: one checkpoint
	// per N agent actions, not one per cell). Captures the pre-run outputs.
	autoCheckpointBeforeAgentAction(nbAtCall);
	if (c.cell_type === 'markdown') {
		// Markdown doesn't execute on the kernel; "running" it RENDERS it (the same
		// state the UI's Shift+Enter produces). No queue, no persist: rendered-ness
		// is a view concern, so the .ipynb stays clean. Broadcast `cell:rendered` so
		// every open tab flips this cell to its rendered view (no originId: an agent
		// run has none, so every tab renders it).
		publish({ type: 'cell:rendered', nb: nbAtCall, cellId: id });
		return { id: outId, status: 'rendered', note: 'markdown cell rendered (no kernel execution)' };
	}
	if (c.cell_type !== 'code') return { id: outId, status: 'skipped', note: 'not a code cell' };
	// Pin the notebook now: the UI may focus another one while we wait in the
	// queue, and this run must land in the document it was requested against.
	const nb = nbAtCall;

	const ticket = enqueueRun({ nb, cellId: id, actor: 'agent', source: c.source || '' });
	if (ticket.duplicate) {
		// This cell is already in the kernel's hands. Say which — "queued" and
		// "running" are both "accepted, not finished", and neither is an error.
		const position = queuePosition(nb, id);
		return position
			? { id: outId, status: 'queued', queue_position: position, note: `already queued at position ${position}; its source was refreshed to the current one. It will run when the kernel frees.` }
			: { id: outId, status: 'running', queue_position: 0, note: 'already executing in the kernel right now; not enqueued again.' };
	}
	// A fresh (non-duplicate) ticket now HOLDS a slot in this notebook's kernel FIFO
	// (it is either the active run or a pending entry). From here every exit path —
	// success, a handled cancel, or an UNEXPECTED throw in the pre-wait gap below
	// (e.g. `clearOutputsForQueue` faulting, or a bad-arg/null-deref before the
	// guarded await) — MUST reach `ticket.done()`, or the slot is never released and
	// every later run on THIS notebook waits behind it forever (a wedged queue). One
	// outer `finally` is the whole guarantee; `release` is idempotent per entry (a
	// second `done()` is a no-op, and it only advances the queue when this entry is
	// the active one, so it can never over-release or free a slot early).
	try {
		// Clear this cell's stale output the moment it is queued (an agent run carries
		// no originId, so every open tab empties it right away), rather than leaving the
		// prior output under the "queued · N" badge until the kernel frees.
		clearOutputsForQueue({ nb, cellId: id });
		const queuedAt = ticket.queued ? Date.now() : 0;
		const acceptedPosition = ticket.position;
		try {
			await ticket.wait();
		} catch (err) {
			// A restart / interrupt / rebind dropped this pending run before any kernel
			// touched it: nothing executed, nothing to persist, no lastRun stamp. The
			// entry was already spliced out of the queue by the cancel, so the outer
			// `finally`'s `done()` is a harmless no-op here.
			const reason = (err as { reason?: string })?.reason ?? 'cancelled';
			return { id: outId, status: 'cancelled', reason, ran_this_session: false, note: 'the queued run was dropped before it started (the kernel was interrupted or restarted).' };
		}
		const queuedInfo = queuedAt ? { queued: true, queue_position: acceptedPosition, waited_ms: Date.now() - queuedAt } : {};

		// Re-read the cell: it may have been edited (or deleted) while queued.
		const cell = getCell(id, nb);
		if (!cell) return { id: outId, status: 'cancelled', reason: 'cell_removed', ran_this_session: false, ...queuedInfo };
		// One shared execution core with the UI route and the imports cell (`run.js`):
		// execute, persist, stamp the kernel-session epoch, broadcast the lifecycle.
		const { outputs, status, session, kernelDown } = await executeCellRun({
			nb,
			cellId: id,
			actor: 'agent',
			source: ticket.source() ?? cell.source ?? ''
		});
		const hiddenNote = isHidden(cell) ? { hidden: true } : {};
		// The run may have made downstream cells stale (this one just re-ran) or
		// cleared this cell's own staleness — surface its fresh verdict so a follow-up
		// read is not needed just to see whether the run settled it. In a BATCH this is
		// skipped: `runCells` computes staleness ONCE over the post-batch notebook state
		// instead of once per cell (O(N^2)→O(N)), so a mid-batch per-cell pass would be
		// both redundant and superseded by the final snapshot.
		const staleAnnotation = opts.skipStaleness
			? {}
			: staleFields((await getNotebookStaleness(nb)).cells[id], handleFn(nb));
		// A figure this run just produced ships as a real image the agent can SEE
		// (bounded: downscaled, and capped per result — see image.ts). Without it an
		// agent authoring plots is blind to its own charts and has to savefig to a
		// scratch file just to look at what it drew. Skipped in a BATCH, whose
		// records are deliberately compact (`toBatchRecord`): decoding and
		// resampling every cell's figures only to discard them is pure CPU, and N
		// cells' worth of rasters would be a five-figure token bill besides.
		// Skipped for a cell hidden from the agent too: a picture is qualitatively
		// more revealing than the outputs text (which a hidden cell has always
		// returned, and still does - this must not widen what hidden_from_agent
		// discloses), and `getFullOutput` refuses a hidden cell outright, so gating
		// here is what keeps the two tools agreeing on what the flag withholds.
		// Whether a hidden cell may RUN is unchanged; only the raster stays behind.
		const images = opts.skipImages || isHidden(cell) ? { images: [], omitted: [] } : buildImageBlocks(imageRefs(outputs));
		return { id: outId, status, ran_this_session: isLiveSession(session, currentSessionId(nb)), ...(kernelDown ? { kernel_unavailable: true } : {}), ...staleAnnotation, ...queuedInfo, ...hiddenNote, ...stdinNote(outputs), outputs: outputs.map((o) => summarizeOutput(o, READ_CAP)), ...imageFields(images) };
	} finally {
		// Hand the kernel to the next queued run only once this one has persisted and
		// broadcast, so the wire order stays run:end → run:start. Running on EVERY exit
		// path (the pre-wait gap included) is what closes the slot leak.
		ticket.done();
	}
}

/**
 * An agent run has no stdin (`executeCellRun` runs it with `allowStdin` off), so a
 * cell that asks for input - `input()`, `getpass()`, `pdb.set_trace()`,
 * `breakpoint()` - fails at once with `StdinNotImplementedError` instead of
 * blocking the kernel on a prompt nobody can answer. Say what that error means,
 * since ipykernel's own text speaks of a "frontend".
 */
export const STDIN_REFUSED_NOTE =
	'this cell asked for user input (input(), getpass, pdb or breakpoint()). An agent run cannot answer input, so the kernel refused it. Ask the user to run the cell in Cellar: an input box appears under it there.';

function stdinNote(outputs: CellOutput[]): { note?: string } {
	const refused = outputs.some((o) => o.output_type === 'error' && o.ename === 'StdinNotImplementedError');
	return refused ? { note: STDIN_REFUSED_NOTE } : {};
}

/**
 * Create a cell and (if it's code) run it in one call — the common
 * write-and-execute flow, without a separate add_cell + run_cell round-trip.
 * Composes addCells + runCell (no reimplementation), so structural sync
 * (`cell:added`) and the run lifecycle (`run:start`/`run:output`/`run:end`,
 * `actor:'agent'`) both fire and the new cell surfaces + streams live in an
 * open UI exactly like run_cell. Returns run_cell's result shape (id / status /
 * summarized outputs) — the created cell's id is that same `id`. Code that
 * raises returns the error as its result (never throws); a markdown cell is
 * created AND rendered (markdown doesn't execute on the kernel, so running it
 * renders it), returning `status:'rendered'` to mirror run_cell; this is the
 * intended way to add markdown, so it shows rendered rather than raw source.
 *
 * Import routing (the default) happens BEFORE the cell is created, so the imports
 * cell has already run by the time this cell executes and the code that needed
 * `pd` finds it. Source that is nothing BUT imports creates no cell at all: its
 * imports are in the imports cell, and an empty cell beside them is litter.
 */
export async function addAndRun({ source, cellType = 'code', afterId, routeImports: routeEnabled = true, nb: nbArg }: {
	source?: string;
	cellType?: LogicalCellType;
	afterId?: string | null;
	routeImports?: boolean;
	nb?: string | null;
} = {}) {
	const nb = nbArg ?? getActiveNotebookPath();
	const routed = routeOne(source ?? '', nb, { routeEnabled, cellType });
	const body = routed ? routed.source : (source ?? '');
	// Run the imports cell BEFORE the new cell, so the code that needs `pd` finds it.
	const imports = routed ? await finishImportRouting(nb, routed.importsCellId, routed.added) : null;

	if (routed && imports && !body.trim()) {
		// The submitted code was nothing but imports. They now live in the imports
		// cell; an empty cell beside it would be litter, so report that cell instead.
		// `imports.cell_id` is a short handle (emitted) — look the cell up by the FULL
		// id `routeOne` returned, not the handle.
		const cell = routed.importsCellId ? getCell(routed.importsCellId, nb) : null;
		return {
			id: imports.cell_id,
			status: ('run_status' in imports ? imports.run_status : undefined) ?? 'skipped',
			routed_to_imports: true,
			note: "the submitted code was only imports; they were merged into the notebook's imports cell and no new cell was created.",
			ran_this_session: cell ? ranThisSession(cell, currentSessionId(nb)) : false,
			imports,
			outputs: cell ? summarizeOutputs(cell, READ_CAP) : []
		};
	}
	// Routing already happened (once), so the add must not route a second time. A
	// `raw` cell on a `.py` notebook throws here (`addCells`), before any cell is
	// created, and the tool handler reports that refusal.
	const { ids } = await addCells([{ cell_type: cellType, source: body }], afterId, { routeImports: false, nb });
	// addCells emits a handle; runCell accepts it (resolves it back to the full id).
	const result = await runCell(ids[0], nb);
	return { id: ids[0], ...result, ...(imports ? { imports } : {}) };
}

/**
 * The stale annotation an agent must act on, derived from the batch's SINGLE
 * post-batch staleness snapshot (`getNotebookStaleness`, run once in `runCells`),
 * NOT from a per-cell runCell pass — that pass is skipped in a batch: only the
 * final whole-notebook snapshot is the correct end-state view. Mirrors the
 * omit-when-default pattern: a cell that just ran is fresh, so its (default)
 * `stale_state` carries no signal in a batch — we keep only
 * `stale`/`stale_reason`/`stale_upstream`, present just when the cell is STILL
 * stale after the batch (an upstream it needs was not run).
 */
function pickStale(entry: StalenessEntry | undefined | null, toHandle: (id: string) => string): Record<string, unknown> {
	const f = staleFields(entry, toHandle);
	if (f.stale !== true) return {};
	// Drop the always-present `stale_state`; keep only the stale-when-true fields.
	return {
		stale: true,
		...(f.stale_reason != null ? { stale_reason: f.stale_reason } : {}),
		...(f.stale_upstream != null ? { stale_upstream: f.stale_upstream } : {})
	};
}

/**
 * Collapse ONE runCell result into a compact batch-run record. A batch echoing
 * every OK cell's full output is the single biggest recurring token cost (a
 * ~20-cell run_all ran ~2.5-5k tokens), so an OK cell keeps only its status
 * line — id, run_status, non-default staleness — and `has_output` flags that its
 * full output is one `get_full_output(id)` call away (unchanged, always
 * reachable). An ERRORED cell keeps its `ename`/`evalue` + the SAME
 * elided-and-READ_CAP-capped traceback the single-cell path returns (already
 * summarized on `r.outputs`; the full stack stays reachable via
 * `get_full_output(id, size:'full')`), so a batch failure is actionable without a
 * second call. Non-executed results (rendered / skipped / queued / running /
 * cancelled) carry no outputs array and are already terse — pass them through.
 *
 * `run_status` is the canonical enum for the cell as it stands right after its run
 * (runStatus is the single source of truth; never re-derive the epoch rule), not
 * runCell's raw jupyter `status` field.
 */
function toBatchRecord(
	r: Record<string, unknown>,
	cell: CellView | null,
	nb: string,
	staleMap: StalenessMap,
	toHandle: (id: string) => string
): Record<string, unknown> {
	const outputs = r.outputs;
	if (!Array.isArray(outputs)) return r;
	const run_status = cell ? runStatus(cell, currentSessionId(nb)) : String(r.status);
	// Stale state comes from the batch's single post-batch snapshot, keyed by the
	// cell's FULL id (the snapshot is), not from the (skipped) per-run pass.
	const stale = pickStale(cell ? staleMap[cell.id] : null, toHandle);
	const errOut = outputs.find((o) => (o as { type?: string }).type === 'error') as
		| { ename?: unknown; evalue?: unknown; text?: unknown; truncated?: unknown }
		| undefined;
	if (errOut) {
		return {
			id: r.id,
			run_status,
			ename: errOut.ename,
			evalue: errOut.evalue,
			traceback: errOut.text,
			...(errOut.truncated ? { truncated: true } : {}),
			...stale
		};
	}
	// has_image says a FIGURE is waiting behind get_full_output, which has_output
	// alone cannot: a batch never inlines images (see runCell's skipImages), so
	// without this an agent that just ran 20 plotting cells has no way to know any
	// of them drew anything except by fetching each one.
	// It promises a figure get_full_output can actually SHOW, so the test is the
	// block policy's own (`canInlineImage`, header-only — no decode on the batch
	// path): an output the policy would decline, whether for its mime (svg) or its
	// size, must not send the agent on a round trip that returns the same
	// placeholder it already has. Falls back to the mime alone only when the cell
	// itself is gone, where there is no raster left to judge.
	const hasImage = cell
		? imageRefs(cell.outputs).some((r) => canInlineImage(r.mime, r.b64))
		: outputs.some((o) => isInlinableImageMime((o as { image?: unknown }).image));
	return { id: r.id, run_status, ...(outputs.length ? { has_output: true } : {}), ...(hasImage ? { has_image: true } : {}), ...stale };
}

/**
 * Why a batch leaves a chat cell alone. One sentence, shared by every batch
 * record and by the three tool descriptions, so the agent-facing reason cannot
 * drift from the rule.
 */
const CHAT_BATCH_SKIP_NOTE =
	'chat cell - batch runs skip chat cells: a chat run is a billed model turn that holds this notebook\'s queue slot until it answers. Run it deliberately with run_cell.';

/**
 * Run cells one at a time, in order, each waiting its turn in the kernel queue.
 * Stops at the first run a restart/interrupt cancelled: the rest of the sequence
 * was written against a namespace that no longer exists, so running it would
 * execute cell N+1 without cell N's definitions.
 *
 * Returns a compact batch summary `{ ran, errored, results }`: `ran`/`errored`
 * are how many cells executed / raised, and `results` is one COMPACT record per
 * cell (see `toBatchRecord`) — OK cells as a status line, errored cells with
 * their traceback in full. Any OK cell's full output is still one
 * `get_full_output(id)` call away.
 *
 * A chat cell is SKIPPED here rather than run (see `CHAT_BATCH_SKIP_NOTE`), and
 * says so in its own record: a batch that quietly dropped it would read as one
 * that ran it. The rule lives in this one function, so `run_all`, `run_cells`
 * and `run_range` inherit it rather than each re-deriving it - and `run_stale`
 * inherits it for free (a chat cell's staleness is `n/a`, so it never reaches
 * the stale id list at all).
 */
export async function runCells(ids: string[], nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	// Run the whole batch first, deferring staleness: each runCell SKIPS its own
	// per-cell staleness pass, so a batch drives O(N) executions and exactly ONE
	// whole-notebook staleness computation at the end — not N of them (O(N^2)+ of
	// redundant JS recompute over the definer graph on a large notebook). The
	// post-batch snapshot is the correct end-state view for every cell that ran.
	const runs: Array<{ r: Record<string, unknown>; cell: CellView | null }> = [];
	for (const id of ids) {
		const full = asFullId(target, id);
		const cell = getCell(full, target);
		// A CHAT cell is skipped by every batch, and named rather than silently
		// dropped. It is an nbformat code cell, so the `cell_type === 'code'`
		// selectors of run_all/run_range pick it up - and running one is not a
		// kernel execution but a real, BILLED model turn that holds this notebook's
		// single queue slot for as long as the reply takes (up to the chat
		// timeout). A routine agent sweep over a notebook must never spend the
		// user's Claude quota or wedge their queue for minutes per cell as a side
		// effect of "re-run everything". An EXPLICIT `run_cell` on a chat cell is a
		// deliberate act and still runs it; only the batch paths refuse.
		if (cell && isChatCell(cell)) {
			runs.push({ r: { id: handleFor(target, full), status: 'skipped', note: CHAT_BATCH_SKIP_NOTE }, cell });
			continue;
		}
		const r = await runCell(full, target, { skipStaleness: true, skipImages: true });
		const after = getCell(full, target);
		if (r) runs.push({ r, cell: after ?? null });
		// An interrupt/restart cancelled this queued run: the namespace the rest of
		// the sequence was written against is gone, so stop. Staleness is still
		// computed once below over exactly what actually ran.
		if (r?.status === 'cancelled') break;
	}
	// ONE staleness pass for the entire batch, over the real post-batch notebook
	// state (including an early stop): correct by construction, since it reads the
	// live doc rather than replaying per-cell verdicts.
	const { cells: stale }: { cells: StalenessMap } = await getNotebookStaleness(target);
	const toHandle = handleFn(target);
	const results: Array<Record<string, unknown>> = [];
	let ran = 0;
	let errored = 0;
	for (const { r, cell } of runs) {
		if (cell && isHidden(cell)) continue;
		results.push(toBatchRecord(r, cell, target, stale, toHandle));
		const outs = r.outputs;
		if (Array.isArray(outs)) {
			ran++;
			if (outs.some((o) => (o as { type?: string }).type === 'error')) errored++;
		}
	}
	return { ran, errored, results };
}

/** Run every code cell in document order; hidden cells run but are omitted from
 *  results, and chat cells are skipped (named in `results` - see `runCells`). */
export async function runAll(nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	const ids = listCells(target).filter((c) => c.cell_type === 'code').map((c) => c.id);
	return runCells(ids, target);
}

/**
 * Run every STALE code cell, in document order — which is dependency
 * (topological) order for the preceding-definer graph, so a cell always runs
 * after the upstreams that made it stale. This is the agent-side counterpart of
 * the UI's "Run all stale" action: one call to bring the whole notebook back in
 * sync with its current code. Hidden cells run but are omitted from results
 * (same as run_all). Returns runCells' `{ ran, errored, results }` — the per-cell
 * records already name every cell that ran, so the old duplicate `ran:[ids]`
 * echo is gone.
 */
export async function runStale(nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	const { cells: stale }: { cells: StalenessMap } = await getNotebookStaleness(target);
	const ids = staleIdsInOrder(listCells(target), stale);
	return runCells(ids, target);
}

/** Run code cells in the inclusive document range from→to; a chat cell in it is
 *  skipped and named, like every other batch path (see `runCells`). */
export async function runRange(fromId: string, toId: string, nb?: string | null) {
	const target = nb ?? getActiveNotebookPath();
	const all = listCells(target);
	const from = asFullId(target, fromId);
	const to = asFullId(target, toId);
	const i = all.findIndex((c) => c.id === from);
	const j = all.findIndex((c) => c.id === to);
	if (i < 0 || j < 0) return { ran: 0, errored: 0, results: [] as Array<Record<string, unknown>> };
	const [lo, hi] = i <= j ? [i, j] : [j, i];
	const ids = all.slice(lo, hi + 1).filter((c) => c.cell_type === 'code').map((c) => c.id);
	return runCells(ids, target);
}
