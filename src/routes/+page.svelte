<script lang="ts">
	import { onMount, tick, flushSync, untrack } from 'svelte';
	import { fade } from 'svelte/transition';
	import Navbar from '$lib/Navbar.svelte';
	import Sidebar from '$lib/Sidebar.svelte';
	import LiveNotebook from '$lib/LiveNotebook.svelte';
	import FileTab from '$lib/FileTab.svelte';
	import SettingsJsonTab from '$lib/SettingsJsonTab.svelte';
	import ImageTab from '$lib/ImageTab.svelte';
	import { isImagePath } from '$lib/imagePath';
	import Settings from '$lib/Settings.svelte';
	import CommandPalette from '$lib/CommandPalette.svelte';
	import FindBar from '$lib/FindBar.svelte';
	import type { Match } from '$lib/search';
	import { buildCommands } from '$lib/commands';
	import { shortcuts, chordFromEvent } from '$lib/shortcuts.svelte';
	import LogsPanel from '$lib/LogsPanel.svelte';
	import { subscribeEvents, originId } from '$lib/events-client';
	import type { ClientEvent } from '$lib/events-client';
	import { hydrateUiState, getUi, setUi } from '$lib/uiState';
	import { HIDDEN_SECTIONS_KEY, reconcileHiddenSections, setSectionHidden } from '$lib/sidebarSections';
	import { hydrateUserSettings } from '$lib/userSettings';
	import { resolveVirtualize, VIRTUALIZE_PREF_KEY } from '$lib/virtualizePref';
	import { SHOW_CODE_ROOT_KEY, THEME_KEY, type SettingsScope } from '$lib/settingsJson';
	import { onRemoteSettingsChange, startSettingsSync } from '$lib/settingsSync';
	import { relativeTimeLong } from '$lib/relativeTime';
	import { toWorkspaceRel } from '$lib/workspacePath';
	import { createNoticeChannel } from '$lib/notice.svelte';
	import type { PageData } from './$types';
	import type { Cell, NotebookReadFailure } from '$lib/server/types';
	import type {
		UICell,
		FoldRegistryHandle,
		NumberingRegistryHandle,
		NotebookApiHandle,
		FileTabApiHandle,
		NotebookRef
	} from '$lib/types';
	import type { SearchCache } from '$lib/search';
	import type { SearchHighlightState } from '$lib/searchHighlight';
	import type { Folding } from '$lib/headings';
	import { kernelCardName } from '$lib/kernelBadge';
	import { exportShellNotice } from '$lib/exportNotice';
	import { reasonWithoutServerPath } from '$lib/serverMessage';
	import { notebookHasPythonNamespace, type NotebookLanguage } from '$lib/cellLanguage';
	import { notebookUsesImportsCell } from '$lib/importsRole';
	import type { KernelInfo, KernelListEntry, KernelCard } from '$lib/kernelBadge';
	import {
		namespaceOf,
		rowsSurviveBusyReply,
		namespaceSurvives,
		anyNamespaceDied,
		shutdownEnds,
		type VarsNamespace
	} from '$lib/variablesNamespace';
	import { isBlameUnavailable, activeBlameFor, type BlameReport } from '$lib/blame';
	import { reorderTabs as reorderTabList } from '$lib/tabReorder';
	import { tabDomId, tabPanelDomId } from '$lib/tabIds';

	/**
	 * Kind of an open tab: the canonical notebook, an opened `.ipynb`/`.py`, a
	 * rendered image, a text file, or a settings.json (`SettingsJsonTab`).
	 */
	type TabKind = 'notebook' | 'ipynb' | 'image' | 'file' | 'settings';
	/** An open tab in the shell. Structurally a superset of what Navbar renders. */
	interface Tab {
		id: string;
		kind: TabKind;
		title: string;
		path: string;
		closable: boolean;
		dirty: boolean;
		preview: boolean;
		/** Muted text after the title, telling two same-named tabs apart (VS Code's description). */
		detail?: string;
		/**
		 * The order this tab was OPENED in, which is what the hidden panes below are
		 * rendered in - deliberately not the strip order, which the user reorders by
		 * dragging. Pane order is invisible (every pane but the active one is
		 * `hidden`), and keeping it fixed is what makes a reorder free: Svelte's
		 * keyed `{#each}` MOVES a reordered pane's DOM node, and moving an
		 * `<iframe>` RELOADS it - so deriving pane order from the strip would blank
		 * and re-fetch every rich `text/html` output and every `.html` preview in
		 * every open tab, as a side effect of dragging a tab.
		 */
		seq: number;
	}
	/** A tab-impacting workspace change reported up from the sidebar file tree. */
	interface FsChange {
		type: 'rename' | 'move' | 'delete';
		from?: string;
		path: string;
	}
	/** A kernel-namespace variable row (from the inspector probe). */
	interface VariableInfo {
		name: string;
		type?: string;
		shape?: string;
		preview?: string;
	}

	const isPyPath = (p: string) => /\.py$/i.test(p);

	let { data }: { data: PageData } = $props();

	// Seed the per-project UI-preference cache from SSR before any child reads a
	// preference (this runs during init, ahead of every onMount). Port-independent:
	// this is what survives the dynamic app port that empties `localStorage`.
	hydrateUiState(data.uiState);
	hydrateUserSettings(data.userSettings);

	const EMPTY_FOLDS = new Set<string>(); // no notebook active → the Outline folds nothing
	const EMPTY_QUEUED: Record<string, number> = {}; // no notebook active → nothing queued
	const EMPTY_NUMBERS: Record<string, string> = {}; // no notebook active → no heading numbers
	const EMPTY_LEVELS: number[] = []; // no notebook active → no numbered levels

	const workspace = data.notebook.workspace;
	const notebookPath = data.notebook.path;
	const notebookName = notebookPath.split('/').pop() ?? notebookPath;

	// Workspace-relative path of the canonical (default) notebook. Opening it from
	// the file tree routes to the live notebook tab (id 'notebook'). The absolute →
	// relative rule itself lives in `$lib/workspacePath` and is shared with the
	// foreign-run gate below, so the two cannot drift; a path it cannot derive
	// falls back to the bare name here.
	const canonicalNotebookRel = toWorkspaceRel(workspace, notebookPath) ?? notebookName;

	// Why the canonical notebook could not be read, else null. SSR seeds the shell
	// from that notebook, so an unreadable one used to take the whole page down -
	// see `readDefaultNotebook`. It renders instead, but the empty state must not
	// then imply there is simply no notebook: the file explorer beside it is the
	// remedy, and the user has to be told which file to act on and why.
	//
	// A one-shot fact from the SSR payload, deliberately not re-probed: the only
	// read that could answer runs through `loadDoc`, which serves a CACHED document
	// and materialises a starter one for this very path, so it cannot observe the
	// file - and on a delete it would resurrect the entry `dropDocs` just cleared.
	// The message names a reload instead, which makes the remedy it advises
	// complete and keeps it true for as long as it is on screen.
	const canonicalNotebookError: string | null = data.notebookError ?? null;

	// WHICH refusal it was, so the guidance below is DERIVED from the failure. Only
	// `empty` may advise deleting the file: a blank one holds nothing, while an
	// `unparseable` one holds the user's own bytes - the very bytes the strict
	// reader refuses to overwrite - so telling them to delete it would destroy by
	// hand exactly what refusing protects. Anything unrecognised (an absent reason,
	// an older payload) falls through to the non-destructive branch by
	// construction, since only the exact `empty` match reaches the delete advice.
	const canonicalNotebookErrorReason: NotebookReadFailure | null = data.notebookErrorReason ?? null;

	// Live cells per open notebook (path → the notebook's reactive cell array),
	// reported up by each LiveNotebook so the sidebar (outline / search) can read
	// whichever notebook is active. Seeded with the default notebook's SSR cells
	// so the sidebar reflects it even before its tab is mounted.
	let notebooksCells = $state<Record<string, Cell[]>>({ [canonicalNotebookRel]: data.notebook.cells });
	function handleCellsChange(path: string, cells: UICell[]) {
		notebooksCells[path] = cells;
	}

	// Collapsible-heading state per open notebook, reported up by each LiveNotebook
	// (which owns it and persists it). The sidebar Outline renders its chevrons from
	// exactly this state and toggles it through the notebook's own `toggleFold`, so
	// outline and notebook are one fold state, not two that must be kept in step.
	// Assign into the key, never rebuild the map: a spread would *read* this state
	// inside the reporting effect that writes it, and Svelte would loop forever.
	let notebooksFolds = $state<Record<string, { foldedIds: Set<string>; folding: Folding }>>({}); // path → { foldedIds, folding }
	function handleFoldsChange(path: string, foldedIds: Set<string>, folding: Folding) {
		notebooksFolds[path] = { foldedIds, folding };
	}

	// Display-only heading auto-numbering per open notebook, reported up by each
	// LiveNotebook (which owns the setting + derives the numbers). The sidebar
	// Outline shows the same numbers the cells render, and its per-level toggle
	// drives the numbers through the notebook's own setter. Assign into the key
	// (never rebuild the map) for the same loop-avoidance reason as `notebooksFolds`.
	let notebooksNumbering = $state<Record<string, { numbers: Record<string, string>; levels: number[] }>>({});
	function handleNumberingChange(path: string, numbers: Record<string, string>, levels: number[]) {
		notebooksNumbering[path] = { numbers, levels };
	}
	// path → whether that notebook's notebook-wide "hide all code" (report view) is
	// on, published up from each LiveNotebook so the navbar's toggle reflects the
	// active notebook. Assign into the key (never rebuild the map), like above.
	let notebooksHideAll = $state<Record<string, boolean>>({});
	function handleHideAllCodeChange(path: string, hidden: boolean) {
		notebooksHideAll[path] = hidden;
	}
	// path → that notebook's LANGUAGE, published up from each LiveNotebook. The
	// shell owns two of the Python-only affordances (the sidebar's variable
	// inspector and the palette's Consolidate imports), so it needs the same fact
	// the notebook decides its own from. Assign into the key, like above.
	let notebooksLanguage = $state<Record<string, NotebookLanguage>>({});
	function handleLanguageChange(path: string, language: NotebookLanguage) {
		notebooksLanguage[path] = language;
	}
	// Imperative, not reactive: path → the notebook's numbering setter. The Outline's
	// per-level checkboxes drive numbering through this, same shape as `foldTogglers`.
	const numberingTogglers = new Map<string, NumberingRegistryHandle>();
	function registerNumbering(path: string, api: NumberingRegistryHandle | null) {
		if (api) numberingTogglers.set(path, api);
		else numberingTogglers.delete(path);
	}
	function toggleActiveNumberingLevel(level: number, on: boolean) {
		if (activeNotebookPath) numberingTogglers.get(activeNotebookPath)?.setLevel(level, on);
	}

	// Live run/queue state per open notebook, reported up by each LiveNotebook from
	// the cross-notebook `queue:changed` snapshot. The sidebar Outline maps it onto
	// heading sections (running spinner / queued badge). Assign into the key (never
	// rebuild the map) for the same loop-avoidance reason as `notebooksFolds`.
	let notebooksRunState = $state<Record<string, { runningId: string | null; queued: Record<string, number> }>>({});
	function handleRunStateChange(path: string, runningId: string | null, queued: Record<string, number>) {
		notebooksRunState[path] = { runningId, queued };
	}
	// How many cells each open notebook has selected. The footer reports the ACTIVE
	// notebook's, because that is the one place a multi-cell selection stays legible:
	// the selection reaches past the viewport (windowing means most of its members
	// may have no DOM at all), so the per-cell accent rails alone cannot say how big
	// it is, and anything rendered inside the notebook scrolls away with it. Assign
	// into the key rather than rebuilding the map, like `notebooksRunState`.
	let notebooksSelection = $state<Record<string, number>>({});
	function handleSelectionChange(path: string, count: number) {
		notebooksSelection[path] = count;
	}
	// Imperative, not reactive: a plain map of path → the notebook's fold API
	// ({toggle, collapseAll, expandAll}). The Outline drives every fold through this.
	const foldTogglers = new Map<string, FoldRegistryHandle>();
	function registerFolds(path: string, api: FoldRegistryHandle | null) {
		if (api) foldTogglers.set(path, api);
		else foldTogglers.delete(path);
	}
	function toggleActiveFold(key: string) {
		if (activeNotebookPath) foldTogglers.get(activeNotebookPath)?.toggle(key);
	}
	function collapseAllActiveFolds() {
		if (activeNotebookPath) foldTogglers.get(activeNotebookPath)?.collapseAll();
	}
	function expandAllActiveFolds() {
		if (activeNotebookPath) foldTogglers.get(activeNotebookPath)?.expandAll();
	}

	// Imperative handles from each mounted LiveNotebook, same shape as `foldTogglers`.
	// The Databricks data browser reaches the active notebook through this.
	const notebookApis = new Map<string, NotebookApiHandle>();
	function registerNotebookApi(path: string, api: NotebookApiHandle | null) {
		if (api) notebookApis.set(path, api);
		else notebookApis.delete(path);
	}

	// Imperative handles from each mounted FileTab, same shape as `notebookApis`.
	// The shell's Cmd/Ctrl+S reaches the ACTIVE file tab through this, so the save
	// shortcut is owned per TAB and not per view: an editor keymap only fires while
	// `.cm-content` holds focus, which a preview (`display:none` on the editor) and
	// an unfocused tab both break.
	const fileTabApis = new Map<string, FileTabApiHandle>();
	function registerFileTabApi(path: string, api: FileTabApiHandle | null) {
		if (api) fileTabApis.set(path, api);
		else fileTabApis.delete(path);
	}

	// Each mounted LiveNotebook's per-cell search-text cache, keyed by path. Reactive
	// (unlike `notebookApis`) so the sidebar Search re-derives when the active notebook
	// changes; the cache itself is owned by its notebook and self-invalidates on edit/run.
	let searchCaches = $state<Record<string, SearchCache>>({});
	function registerSearchCache(path: string, cache: SearchCache | null) {
		if (cache) searchCaches[path] = cache;
		else delete searchCaches[path];
	}

	/**
	 * Append a code cell to the active notebook and run it - the sidebar's
	 * point-and-click table preview. Focus the notebook's tab first: a hidden pane
	 * is `display:none`, so it has no geometry and the new cell could not be
	 * scrolled into view.
	 */
	async function insertAndRunInActiveNotebook(code: string) {
		const path = activeNotebookPath;
		const api = path ? notebookApis.get(path) : null;
		if (!api || !path) return; // no notebook open (or one still mounting)
		if (path === canonicalNotebookRel) openNotebook();
		else openFilePermanent(path);
		await tick();
		await api.insertAndRunCode(code);
	}

	// Null disables the sidebar's preview affordance rather than minting a tab
	// behind the user's back. `notebookApis` is a plain Map (not reactive), so the
	// gate reads `activeNotebookPath`, which is - the api is looked up at call time.
	const canInsertAndRun = $derived.by(() => (activeNotebookPath ? insertAndRunInActiveNotebook : null));

	// One kernel per notebook → at most one cell of a notebook runs at a time,
	// while different notebooks run in parallel.
	// Serializing them is the SERVER's job (`run-queue.js`): a run requested while
	// that notebook's kernel is busy is queued, not dropped, so this is no longer a gate — it
	// is a count of runs this browser has in flight (a queued one included), used
	// only to keep the kernel badge reading "busy" while they resolve. A count,
	// not a boolean, because several runs can now legitimately overlap here.
	let runsInFlight = $state(0);
	const runBusy = $derived(runsInFlight > 0);
	function onRunStart() {
		runsInFlight += 1;
		// A run implies a live kernel, and the first run is what boots it (`/api/kernel`
		// only reads, never boots). Record that optimistically so the kernel card and
		// navbar badge stay truthful once the runs drain, without waiting on a status
		// round-trip. This also supersedes any `/api/kernel` read still in flight
		// - notably the mount-time one, which legitimately answers "not started".
		markKernelStarted();
	}
	function onRunEnd() {
		runsInFlight = Math.max(0, runsInFlight - 1);
		// A run may have booted the kernel or changed variables → refresh the sidebar
		// in the background; neither is on the critical path for the next run.
		refreshKernel();
		refreshVariables();
	}

	// ---- Shell state ---------------------------------------------------------
	let sidebarOpen = $state(true);
	let settingsOpen = $state(false);
	let paletteOpen = $state(false);
	// The floating find-in-page bar (Search P3 + P5). Opened by intercepting the
	// browser's native Ctrl/Cmd+F (P5, the primary entry point), plus the sidebar
	// Search button and the `open-find` shortcut. `findSeed` holds the text selection
	// captured at open time; the bar seeds its query from it only on the closed->open
	// transition.
	let findOpen = $state(false);
	let findSeed = $state('');
	// Bumped when Ctrl/Cmd+F is pressed while the bar is already open, so the bar
	// re-focuses + re-seeds (native-find behavior) instead of toggling closed.
	let findReseed = $state(0);
	// Shared find-in-page highlight state (Search P4). The find-bar publishes its
	// query/opts/matches/active index here; the active notebook reads it and paints
	// every match in place (active one emphasized + scrolled into view). One object,
	// so the match set is computed once by the bar and reused by the notebook.
	let searchHighlight = $state<SearchHighlightState>({
		open: false,
		notebookPath: null,
		query: '',
		caseSensitive: false,
		wholeWord: false,
		regex: false,
		matches: [],
		activeIndex: 0
	});
	// The bar always searches the active notebook; keep the highlight scoped to it so
	// a background notebook (same cell ids) never lights up.
	$effect(() => {
		searchHighlight.notebookPath = findOpen ? activeNotebookPath : null;
	});
	// The open find bar sits in a band at the bottom of the active notebook's
	// toolbar, pinned or not, so it covers neither a toolbar button nor a cell.
	// `--cellar-find-reserve` on `<main>` is the band's height: `Notebook` pads its
	// toolbar by it, which also grows the pane's `scroll-padding-top`, so a match
	// scrolled into view lands below the band. The bar follows the toolbar as the
	// pane scrolls.
	const FIND_GAP = 6;
	let mainEl = $state<HTMLElement | null>(null);
	let findTop = $state(12);
	let findRight = $state(16);
	let findHeight = $state(0);
	$effect(() => {
		if (!findOpen || !mainEl) return;
		const main = mainEl;
		const height = findHeight;
		const pane = activeTabId ? document.getElementById(tabPanelDomId(activeTabId)) : null;
		let bar: HTMLElement | null = null;
		const place = () => {
			const box = bar?.getBoundingClientRect();
			const area = main.getBoundingClientRect();
			findTop = box?.height ? Math.round(box.bottom - area.top - FIND_GAP - height) : 12;
			findRight = box?.height ? Math.max(0, Math.round(area.right - box.right)) : 16;
		};
		const ro = new ResizeObserver(place);
		const attach = () => {
			const next = pane?.querySelector<HTMLElement>('[data-testid="notebook-toolbar"]') ?? null;
			if (next === bar) return;
			if (bar) ro.unobserve(bar);
			bar = next;
			if (bar) ro.observe(bar, { box: 'border-box' });
			place();
		};
		const mo = new MutationObserver(attach);
		if (pane) mo.observe(pane, { childList: true, subtree: true });
		attach();
		place();
		pane?.addEventListener('scroll', place, { passive: true });
		window.addEventListener('resize', place);
		return () => {
			pane?.removeEventListener('scroll', place);
			window.removeEventListener('resize', place);
			mo.disconnect();
			ro.disconnect();
		};
	});
	$effect(() => {
		const main = mainEl;
		if (!main) return;
		if (findOpen && findHeight) main.style.setProperty('--cellar-find-reserve', `${findHeight + 2 * FIND_GAP}px`);
		else main.style.removeProperty('--cellar-find-reserve');
	});
	// Transient, dismissable status line (jupytext env not ready, convert progress
	// and result, a notebook action the document invariants refused, …). The channel
	// owns the auto-dismiss + repeat-nonce rules, so a `{sticky:true}` caller is the
	// only thing that has to know it is posting progress rather than an outcome.
	const notices = createNoticeChannel();
	const showNotice = notices.show;
	const clearNotice = notices.dismiss;
	let theme = $state('dim');
	// Follow-the-running-cell preference (default on). A viewer preference, not a
	// notebook document property, so it lives in the per-project UI-state store
	// (survives the dynamic port) like theme/sidebar-width — never in the `.ipynb`.
	// `hydrateUiState` has already run (init, above), so this read is synchronous.
	const FOLLOW_KEY = 'cellar-follow-running-cell';
	let followRunningCell = $state(getUi<boolean>(FOLLOW_KEY, true));
	function toggleFollowRunningCell() {
		followRunningCell = !followRunningCell;
		setUi(FOLLOW_KEY, followRunningCell);
	}
	// Cell virtualization (windowed rendering) - ON by default since P5, for every
	// notebook: the windowing (P2), the pinned set (P3) and the jump paths that force
	// a windowed-out target to mount (P4, `scrollToCell` below) are all live. There is
	// no cell-count threshold here on purpose - `planWindow` already degenerates to
	// "mount every cell" whenever they all fit the viewport + overscan, so a small
	// notebook renders exactly as it did before the flip and the shell needs no second,
	// drifting copy of that rule. What remains is the opt-OUT: the persisted viewer
	// preference (the per-project UI-state store, like follow-running-cell), overridden
	// by an explicit `?virtualize=0` / `=1` URL param, which always wins so support and
	// the e2e suite can pin either mode deterministically. Precedence lives in the pure
	// `$lib/virtualizePref`. The param is read once at init; it can't change in-session.
	const virtualizeChoice = resolveVirtualize(
		typeof window !== 'undefined'
			? new URLSearchParams(window.location.search).get('virtualize')
			: null,
		getUi<unknown>(VIRTUALIZE_PREF_KEY, undefined)
	);
	/** A URL param decided it, so both in-app controls are shown locked, not offered. */
	const virtualizeForced = virtualizeChoice.forced;
	// The single source of truth for windowed rendering. TWO surfaces toggle it -
	// the navbar View menu and the Settings pane - and both call `toggleVirtualizeCells`
	// below rather than keeping a copy, so they stay in sync in-session and there is
	// exactly one persisted preference (`VIRTUALIZE_PREF_KEY`).
	let virtualizeCells = $state(virtualizeChoice.enabled);
	function toggleVirtualizeCells() {
		if (virtualizeForced) return; // the URL override owns this session
		virtualizeCells = !virtualizeCells;
		setUi(VIRTUALIZE_PREF_KEY, virtualizeCells);
	}
	// Print safety (Search P5): windowing drops off-screen cells from the DOM, so a
	// print/PDF would capture only the mounted window. `beforeprint` flips this and
	// synchronously flushes (`flushSync`) so EVERY cell mounts before the browser
	// snapshots; `afterprint` restores windowing. Only meaningful when windowing is
	// on - with it off all cells are already mounted, so `printing` changes nothing.
	let printing = $state(false);
	const effectiveVirtualize = $derived(virtualizeCells && !printing);
	// Code root bar visibility - a per-VIEWER display preference about the shell
	// (the windowed-rendering pattern: one `$state` here, persisted once through
	// the UI-state store, threaded to Settings and to every LiveNotebook), never
	// notebook metadata. Default OFF: roots are a specialist workflow, and the bar
	// is standing chrome on every notebook. Turning it off can never hide a root
	// that is actually SET - a notebook with a declared root (or one declared
	// earlier this session) always shows the bar; that rule lives with the bar, in
	// `Notebook.svelte`'s `showRootBar`.
	let showCodeRoot = $state(getUi<unknown>(SHOW_CODE_ROOT_KEY, false) === true);
	function toggleShowCodeRoot() {
		showCodeRoot = !showCodeRoot;
		setUi(SHOW_CODE_ROOT_KEY, showCodeRoot);
	}
	const mcp = data.mcp;
	// Soft cap on live kernels; past it the Kernels sidebar warns (warn-only).
	const maxKernels = data.maxKernels ?? 8;

	// ---- Logs drawer (bottom console) ---------------------------------------
	const LOGS_OPEN_KEY = 'cellar-logs-open';
	const LOGS_HEIGHT_KEY = 'cellar-logs-height';
	const LOGS_MIN = 120;
	const LOGS_MAX = 640;
	let logsOpen = $state(false);
	let logsHeight = $state(220);
	let logsResizing = $state(false);
	// Errors that streamed in while the drawer was closed → a red dot on the toggle.
	let logsUnseenErrors = $state(0);
	function toggleLogs() {
		logsOpen = !logsOpen;
		if (logsOpen) logsUnseenErrors = 0;
		setUi(LOGS_OPEN_KEY, logsOpen ? '1' : '0');
	}
	function startLogsResize(e: PointerEvent) {
		logsResizing = true;
		const startY = e.clientY;
		const startH = logsHeight;
		e.preventDefault();
		function onMove(ev: PointerEvent) {
			// Drag up (smaller clientY) grows the drawer.
			logsHeight = Math.min(LOGS_MAX, Math.max(LOGS_MIN, startH + (startY - ev.clientY)));
		}
		function onUp() {
			logsResizing = false;
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', onUp);
			setUi(LOGS_HEIGHT_KEY, String(logsHeight));
		}
		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onUp);
	}

	// Tabs are restored from per-workspace session memory on mount; a first-ever
	// open starts empty (no tab → empty state). Each tab may be a transient
	// `preview` (VS Code single-click) until promoted (double-click / edit).
	let tabs = $state<Tab[]>([]);
	let activeTabId = $state<string | null>(null);
	let tabsRestored = $state(false);
	// Panes are rendered in OPEN order (`seq`), never strip order - see `Tab.seq`.
	const paneOrder = (kind: TabKind) =>
		tabs.filter((t) => t.kind === kind).sort((a, b) => a.seq - b.seq);
	const fileTabs = $derived(paneOrder('file'));
	const settingsTabs = $derived(paneOrder('settings'));
	const imageTabs = $derived(paneOrder('image'));
	const ipynbTabs = $derived(paneOrder('ipynb'));
	const notebookOpen = $derived(tabs.some((t) => t.kind === 'notebook'));
	const activeTab = $derived(tabs.find((t) => t.id === activeTabId) ?? null);
	// A settings tab's path names no workspace file, so it is never a file path.
	const activeFilePath = $derived(
		activeTab && activeTab.kind !== 'notebook' && activeTab.kind !== 'settings' ? activeTab.path : null
	);
	// Whether the ACTIVE tab is itself a live notebook (canonical or an opened
	// `.ipynb`). Distinct from `activeNotebookPath`, which falls back to the default
	// notebook whenever ANY notebook tab is open - even while a plain file tab holds
	// focus. Shell shortcuts that must not act on a notebook the user isn't looking
	// at gate on this: Ctrl/Cmd+F find falls through to the browser for a file tab
	// (nothing to find across cells), and Cmd/Ctrl+S picks which tab to save.
	const activeTabIsNotebook = $derived(
		activeTab?.kind === 'notebook' || activeTab?.kind === 'ipynb'
	);

	// Which notebook the sidebar (outline / search / Kernels dot) reflects: the
	// active notebook tab, else the default - but only while the default actually
	// has an open tab. `notebooksCells` is seeded with the default notebook's SSR
	// cells, so falling back to it unconditionally would let a *closed* notebook's
	// stale snapshot fill the outline while a plain file tab holds focus. Null
	// means "no notebook is active": the outline and search render empty and the
	// Kernels list dots nothing, so every sidebar section agrees.
	const activeNotebookPath = $derived(
		activeTab?.kind === 'notebook'
			? canonicalNotebookRel
			: activeTab?.kind === 'ipynb'
				? activeTab.path
				: notebookOpen
					? canonicalNotebookRel
					: null
	);
	const activeCells = $derived((activeNotebookPath && notebooksCells[activeNotebookPath]) || []);
	/** The active notebook's multi-cell selection size (1 = an ordinary single selection). */
	const activeSelectionCount = $derived((activeNotebookPath && notebooksSelection[activeNotebookPath]) || 0);
	// The active notebook's search-text cache (registered by its LiveNotebook),
	// handed to the sidebar Search so it runs the shared engine over it.
	const activeSearchCache = $derived(
		(activeNotebookPath && searchCaches[activeNotebookPath]) || undefined
	);
	const activeFolds = $derived((activeNotebookPath && notebooksFolds[activeNotebookPath]) || null);
	const activeNumbering = $derived((activeNotebookPath && notebooksNumbering[activeNotebookPath]) || null);
	const activeHideAllCode = $derived(!!(activeNotebookPath && notebooksHideAll[activeNotebookPath]));
	// The active notebook's LANGUAGE, and the two shell-owned affordances it decides.
	// FAILS OPEN to `python`: with no notebook active, or before its LiveNotebook has
	// reported, nothing is hidden - a Python notebook must be byte-for-byte
	// unaffected, so an unknown language may only ever answer the way it always did.
	//
	// `activeTabIsNotebook` is part of the gate, not belt-and-braces. These two
	// affordances answer about the SERVER's active notebook (the inspector probes
	// its kernel), and that moves only when a LiveNotebook becomes `active` - so
	// while a plain FILE tab holds focus it stays on the LAST-FOCUSED notebook while
	// `activeNotebookPath` has already fallen back to the CANONICAL one. Trusting it
	// there reads a language belonging to a notebook that is not the subject: a Mojo
	// canonical notebook would hide the inspector over a live PYTHON namespace, i.e.
	// fail CLOSED - the one direction this gate may never take. The sibling
	// `foreignRunTouchesActiveNotebook` below makes the same call for the same
	// reason; the two are one rule, not two coincidences.
	const activeNotebookLanguage = $derived<NotebookLanguage>(
		(activeTabIsNotebook && activeNotebookPath && notebooksLanguage[activeNotebookPath]) || 'python'
	);
	// The sidebar's variable inspector reports on the kernel's Python `user_ns`,
	// which a Mojo notebook cannot contribute to at all (every cell is a whole
	// program in a `mojo run` subprocess whose namespace dies with it), so the
	// section is HIDDEN rather than left showing an empty table about something
	// else. It holds no state of its own - it is a live view - so there is nothing
	// to strand, which is what makes hiding the right side of the captain's
	// hide-vs-grey test here.
	const showVariablesSection = $derived(notebookHasPythonNamespace(activeNotebookLanguage));
	// The sidebar sections the user chose to hide. Owned here, not in the Sidebar,
	// because the Sidebar unmounts with the sidebar while the variables probe below
	// must still know the user hid Variables. Read synchronously (hydrated above).
	let hiddenSections = $state(reconcileHiddenSections(getUi<unknown>(HIDDEN_SECTIONS_KEY, null)));
	function setSidebarSectionHidden(key: string, hide: boolean) {
		hiddenSections = setSectionHidden(hiddenSections, key, hide);
		setUi(HIDDEN_SECTIONS_KEY, hiddenSections);
	}
	// Is the Variables section on screen when the sidebar is? Only then is the
	// variables probe (a real kernel `execute`) worth running.
	const variablesWanted = $derived(showVariablesSection && !hiddenSections.includes('vars'));
	// The palette twin of the notebook toolbar's Consolidate imports button; same
	// shared rule, so the two surfaces of one action cannot disagree.
	const offersConsolidateImports = $derived(notebookUsesImportsCell(activeNotebookLanguage));
	const activeRunState = $derived((activeNotebookPath && notebooksRunState[activeNotebookPath]) || null);

	// Per-tab run indicator for the tab strip: 'running' (a cell is executing in that
	// notebook) or 'queued' (a cell is waiting), keyed by tab id. `notebooksRunState`
	// is reported by every mounted LiveNotebook regardless of `active`, so a BACKGROUND
	// notebook (one the user isn't viewing) still lights up its tab. Keyed by tab.path,
	// which equals the run-state key for both the default and opened `.ipynb` tabs.
	const tabRunState = $derived.by<Record<string, 'running' | 'queued'>>(() => {
		const out: Record<string, 'running' | 'queued'> = {};
		for (const t of tabs) {
			if (t.kind !== 'notebook' && t.kind !== 'ipynb') continue;
			const rs = notebooksRunState[t.path];
			if (!rs) continue;
			if (rs.runningId != null) out[t.id] = 'running';
			else if (Object.keys(rs.queued).length > 0) out[t.id] = 'queued';
		}
		return out;
	});

	// The notebook the jump-to-running-cell SHORTCUT acts on. The tab strip's run
	// spinner is a control inside a tab and is deliberately out of the document's
	// Tab order (the roving-tabindex pattern), so the keyboard reaches this through
	// a declared chord instead - and a chord fires with nothing focused, so it has
	// to pick its own target rather than read one off the focus.
	//
	// The VIEWED notebook wins when it is busy (the everyday case: you are watching
	// it run and want to be taken back to the cell), else the first running one,
	// else the first queued one. Null when nothing is busy at all, and the shortcut
	// then leaves the keystroke alone rather than swallowing it.
	const jumpTargetTabId = $derived.by<string | null>(() => {
		if (activeTabId && tabRunState[activeTabId]) return activeTabId;
		return (
			tabs.find((t) => tabRunState[t.id] === 'running')?.id ??
			tabs.find((t) => tabRunState[t.id] === 'queued')?.id ??
			null
		);
	});

	// Git blame shown in the bottom status bar. A FileTab reports its cursor line's
	// record; a LiveNotebook reports its FOCUSED CELL's record (per-cell blame) — both
	// through the same `handleBlame`, keyed by workspace path. The footer reads the
	// active tab's, whether that's a file or a notebook. An untracked/non-git target
	// reports null and the bar hides gracefully.
	// A file whose blame the server refused for its size reports `{unavailable}`
	// instead of null, so the bar says so rather than going blank — blank means
	// untracked, a different fact.
	// Which report is shown is decided by `activeBlameFor` (pure, in `$lib/blame`):
	// by WHICH TAB IS ACTIVE, never by truthiness.
	let blameByPath = $state<Record<string, BlameReport | null>>({});
	function handleBlame(path: string, record: BlameReport | null) {
		blameByPath = { ...blameByPath, [path]: record };
	}
	const activeBlame = $derived(activeBlameFor(activeFilePath, activeNotebookPath, blameByPath));

	// Every OPEN notebook tab, in tab order — the sidebar's Git section renders one
	// row per entry (which commit that notebook's code root is checked out at).
	// Read from the shell's own tab set, the single source of truth for "what is
	// open": the server's `docs` map keeps a document loaded after its tab closes
	// and materializes the canonical notebook on SSR, so it would list notebooks
	// the user is not looking at. Deliberately not `kernelCards` either — that set
	// answers a different question (which kernels exist), so it drops an open
	// notebook that has never run and keeps a closed tab whose kernel is alive.
	const openNotebooks = $derived.by<NotebookRef[]>(() =>
		tabs
			.filter((t) => t.kind === 'notebook' || t.kind === 'ipynb')
			.map((t) => ({
				id: t.id,
				path: t.path,
				name: t.title || t.path,
				active: t.path === activeNotebookPath
			}))
	);

	// One card per notebook's kernel in the Kernels sidebar. Cellar runs one kernel
	// PER notebook (lazy, started on that notebook's first run). The card set is:
	//   1. every LIVE kernel (`kernels`, from the server via `/api/kernel` + the
	//      `kernel:status` SSE snapshot) — a notebook whose tab was CLOSED but whose
	//      kernel is still alive keeps its card (its state is still in memory);
	//   2. the ACTIVE notebook, even with no kernel yet — so a just-opened notebook
	//      shows a "not started" card you can watch start on first run.
	// So shutting down a non-active notebook's kernel drops its card (nothing left
	// to control), while the notebook you are looking at always has a card. A tab is
	// matched by path to carry `open` (which only changes what the row CALLS the
	// action - "Focus" vs "Open") + `active` (dot it); every action a card offers
	// is addressed by its `path`, so it carries no tab id.
	const notebookTabFor = (p: string) =>
		tabs.find((t) => (t.kind === 'notebook' || t.kind === 'ipynb') && t.path === p);
	// What a card CALLS its notebook - the rule (and why it is not the kernel's own
	// name) lives in `$lib/kernelBadge`.
	const cardName = (p: string) => kernelCardName(p, notebookTabFor(p)?.title);
	const kernelCards = $derived.by<KernelCard[]>(() => {
		const byPath = new Map<string, KernelCard>();
		for (const k of kernels) {
			const tab = notebookTabFor(k.path);
			byPath.set(k.path, {
				path: k.path,
				name: cardName(k.path),
				open: !!tab,
				active: k.path === activeNotebookPath,
				hasKernel: true,
				info: {
					started: k.started,
					id: k.id,
					name: k.name,
					status: k.status,
					session_id: k.session_id,
					memoryRss: k.memoryRss
				}
			});
		}
		if (activeNotebookPath && !byPath.has(activeNotebookPath)) {
			const tab = notebookTabFor(activeNotebookPath);
			byPath.set(activeNotebookPath, {
				path: activeNotebookPath,
				name: cardName(activeNotebookPath),
				open: !!tab,
				active: true,
				hasKernel: false,
				info: {
					started: false,
					id: null,
					name: 'python3',
					status: 'not started',
					session_id: null,
					memoryRss: null
				}
			});
		}
		return [...byPath.values()];
	});

	function tabIdFor(path: string) {
		return path === canonicalNotebookRel ? 'notebook' : 'file:' + path;
	}
	// A `.py` is a live notebook only when content-detection says so; the kind is
	// resolved once (server GET) and cached so it survives tab restore without a
	// re-probe. `.ipynb` is always a notebook; everything else opens as text.
	const pyKindCache = new Map<string, TabKind>(); // rel path → 'ipynb' | 'file'
	function baseKindFor(path: string): TabKind {
		if (/\.ipynb$/i.test(path)) return 'ipynb';
		// Check images early so a binary image can never fall through to a text kind.
		if (isImagePath(path)) return 'image';
		if (isPyPath(path)) return pyKindCache.get(path) ?? 'file';
		return 'file';
	}
	async function resolveTabKind(path: string): Promise<TabKind> {
		if (!isPyPath(path)) return baseKindFor(path);
		if (pyKindCache.has(path)) return pyKindCache.get(path)!;
		let kind: TabKind = 'file';
		try {
			const res = await fetch('/api/notebooks/jupytext?path=' + encodeURIComponent(path));
			if (res.ok) {
				const b = await res.json();
				kind = b.notebook && b.ready ? 'ipynb' : 'file';
				if (b.notebook && !b.ready && b.message) {
					showNotice(`Open as notebook needs jupytext: ${b.message}`);
				}
			}
		} catch {}
		pyKindCache.set(path, kind);
		return kind;
	}
	let tabSeq = 0; // monotonic open counter; stamps `Tab.seq` so pane order never moves
	function makeTab(path: string, preview: boolean, kind?: TabKind): Tab {
		const seq = tabSeq++;
		const scope = settingsScopeOf(path);
		if (scope) {
			return { id: path, kind: 'settings', title: 'settings.json', detail: scope === 'user' ? 'User' : 'Project', path, closable: true, dirty: false, preview: false, seq };
		}
		if (path === canonicalNotebookRel) {
			return { id: 'notebook', kind: 'notebook', title: notebookName, path, closable: true, dirty: false, preview, seq };
		}
		return { id: 'file:' + path, kind: kind && kind !== 'settings' ? kind : baseKindFor(path), title: path.split('/').pop() ?? path, path, closable: true, dirty: false, preview, seq };
	}

	/**
	 * Move a tab to insertion slot `insertAt` in the strip (the pointer drop and
	 * the keyboard step both land here). The active tab is untouched by
	 * construction - only the array's order changes, never `activeTabId` - and a
	 * drop back onto the tab's own position returns the SAME array, so it writes
	 * nothing and the session-memory `$effect` never fires.
	 */
	function reorderTabs(id: string, insertAt: number) {
		tabs = reorderTabList(tabs, id, insertAt);
	}

	function selectTab(id: string) {
		// Clicking the tab that is ALREADY active changes no path, so the effect
		// below does not fire - but the click is still a request to see the file,
		// and the person may have collapsed its folder since.
		if (id === activeTabId) {
			const path = activeTabPath;
			if (path) requestReveal(path);
		}
		activeTabId = id;
	}

	// Reveal the active tab's file in the file tree (VS Code's
	// `explorer.autoReveal`). Raised whenever the active tab's PATH changes -
	// a tab click, a keyboard switch, a tree click that opened a file, a closed
	// tab handing focus on, a rename that moved the file - and on a click of the
	// already-active tab. The sidebar owns the tree and the person's on/off
	// setting (`TREE_AUTO_REVEAL_KEY`), so this only ever ASKS. A fresh object
	// every time, so a repeat for the same path still lands.
	let revealRequest = $state<{ path: string; n: number } | null>(null);
	let revealSeq = 0;
	function requestReveal(path: string) {
		revealRequest = { path, n: ++revealSeq };
	}
	// A string, so the effect below re-runs only when the PATH changes - not on
	// every `tabs` rewrite (a dirty flag, a reorder), which re-derives `activeTab`
	// as a new object and would re-open folders the person just collapsed.
	// Null for a settings tab: its path names no file in the tree.
	const activeTabPath = $derived(activeTab && activeTab.kind !== 'settings' ? activeTab.path : null);
	$effect(() => {
		const path = activeTabPath;
		if (path) untrack(() => requestReveal(path));
	});

	// Click on a tab's run/queue indicator: activate that notebook (if it isn't the
	// viewed one) and scroll its running (or queued) cell into view. Reuses the
	// notebook's own reveal/scroll mechanism via its imperative API, so folds are
	// opened and the follow-cell viewport conventions are honored - an explicit
	// jump, so it ignores the `follow` preference the automatic effect obeys.
	async function jumpToRunningCell(tabId: string) {
		const tab = tabs.find((t) => t.id === tabId);
		if (!tab) return;
		if (activeTabId !== tabId) activeTabId = tabId;
		await tick(); // a background notebook's pane has no geometry until it's active
		notebookApis.get(tab.path)?.revealRunning();
	}

	// Single-click a tree file → open in the single shared preview slot. If a tab
	// for it already exists (preview or pinned) just focus it; otherwise reuse the
	// existing preview tab's slot, or append one. A `.py` is content-probed first
	// (async) so it opens as a live notebook or as text, per detection.
	async function openFile(path: string) {
		const id = tabIdFor(path);
		if (tabs.find((t) => t.id === id)) {
			activeTabId = id;
			return;
		}
		const kind = await resolveTabKind(path);
		if (tabs.find((t) => t.id === id)) {
			activeTabId = id;
			return;
		}
		const tab = makeTab(path, true, kind);
		const pv = tabs.findIndex((t) => t.preview);
		if (pv >= 0) {
			const next = [...tabs];
			next[pv] = tab;
			tabs = next;
		} else {
			tabs = [...tabs, tab];
		}
		activeTabId = id;
	}

	// Double-click / edit → open (or promote) as a permanent (pinned) tab.
	async function openFilePermanent(path: string) {
		const id = tabIdFor(path);
		const existing = tabs.find((t) => t.id === id);
		if (existing) {
			if (existing.preview) tabs = tabs.map((t) => (t.id === id ? { ...t, preview: false } : t));
			activeTabId = id;
			return;
		}
		const kind = await resolveTabKind(path);
		if (tabs.find((t) => t.id === id)) {
			activeTabId = id;
			return;
		}
		tabs = [...tabs, makeTab(path, false, kind)];
		activeTabId = id;
	}

	// Surface a notebook as an AVAILABLE tab without stealing the user's focus —
	// the browser side of an agent declaring its working notebook (a
	// `notebook:opened` with focus:false). Opens (or promotes) a permanent tab so
	// the notebook's live edits stream into it, but never changes activeTabId —
	// unless the user has no active tab to lose (empty workspace), in which case
	// there is no focus to steal and showing it is the friendly default.
	async function surfaceFilePermanent(path: string) {
		const id = tabIdFor(path);
		const existing = tabs.find((t) => t.id === id);
		if (existing) {
			if (existing.preview) tabs = tabs.map((t) => (t.id === id ? { ...t, preview: false } : t));
		} else {
			const kind = await resolveTabKind(path);
			if (!tabs.find((t) => t.id === id)) tabs = [...tabs, makeTab(path, false, kind)];
		}
		if (!tabs.some((t) => t.id === activeTabId)) activeTabId = id;
	}

	// A Kernels-sidebar card's row action: show me the notebook this kernel belongs
	// to. It routes to `openFilePermanent`, the SAME path the file tree's
	// double-click uses, rather than a second open implementation - so an already
	// open tab is promoted out of preview and focused (never duplicated), and one
	// that is already active is a no-op: assigning the identical `activeTabId`
	// changes nothing, so nothing reloads.
	//
	// The one thing this adds is a PRE-FLIGHT for the stale card. A kernel card can
	// outlive its file: `POST /api/fs/op` shuts a kernel down only on DELETE, so a
	// RENAME or MOVE rekeys the live document (`rekeyDocs`) and leaves the kernel
	// registered under the old path - a card naming a notebook that can no longer
	// be loaded. Minting a tab for it would leave an error-only tab the user has to
	// close, so we ask the server whether the notebook can load at all first.
	//
	// `GET /api/notebooks` is exactly the right predicate, and the reason it is not
	// a cheap `stat` is that "loadable" is broader than "on disk": a notebook whose
	// file was removed OUTSIDE Cellar still has its live in-memory document (a
	// closed tab does not drop it), and that document is the user's unsaved state -
	// refusing to open it would strand exactly what they need to get back. The cost
	// is one extra load of a notebook the tab is about to load anyway, paid only on
	// a deliberate click on a card with no tab; it also warms the document cache, so
	// the tab's own load is a `docs` hit with no disk read.
	async function openKernelNotebook(path: string) {
		if (tabs.find((t) => t.id === tabIdFor(path))) {
			openFilePermanent(path);
			return;
		}
		// A REFUSAL is a claim the SERVER made about this notebook, and it names a
		// remedy that tears down the very kernel this action exists to give back -
		// so it may only be said when the server actually answered about it.
		const refuse = (why: string) =>
			showNotice(
				`Cannot open ${path}: ${why}. Its kernel is still running - shut it down from the Kernels list if the notebook is gone.`
			);
		// NO VERDICT: claim nothing about the notebook, name no remedy, mint no tab.
		// We still do not know whether it is loadable. (The `unreachable` stance the
		// file-tab and Databricks paths take, applied to every non-answer.)
		const noVerdict = (why: string) => showNotice(`Could not open ${path}: ${why}.`);
		const unreachable = (err: unknown) =>
			noVerdict(`could not reach Cellar (${(err as Error)?.message ?? err})`);
		// Both pre-flight routes answer a verdict ONLY as their own `error(400, …)`
		// shape - a JSON body carrying a string `message`. Anything else (a proxy
		// 502/503, an HTML error page, a 404 from a mismatched route) never reached
		// the handler, so it says nothing about the notebook. One helper for both,
		// so a third pre-flight cannot re-derive the rule differently.
		const verdictReason = async (r: Response): Promise<string | null> => {
			if (r.status !== 400) return null;
			const body = await r.json().catch(() => null);
			return typeof body?.message === 'string' ? body.message : null;
		};

		// THE CANONICAL NOTEBOOK IS THE ONE PATH WHERE "loadable" IS TOO BROAD.
		// `loadDoc` MATERIALISES a starter document for it when the file is missing
		// (that is what lets an empty workspace render a shell at all), so the load
		// below answers 200 for a canonical notebook that has been renamed away -
		// and would mint a tab holding one empty cell under the old name, whose
		// first run writes `notebook.ipynb` back to disk under the very name the
		// user renamed. So this path additionally requires the FILE, asked before
		// the load so the click cannot even leave a starter document behind.
		// The narrowing is real and only here: a canonical notebook whose file was
		// deleted OUTSIDE Cellar is refused too, where a non-canonical one still
		// opens from its live in-memory document.
		if (path === canonicalNotebookRel) {
			let st: Response;
			try {
				st = await fetch(`/api/fs/file/stat?path=${encodeURIComponent(path)}`);
			} catch (err) {
				unreachable(err);
				return;
			}
			if (!st.ok) {
				// The stat's own reason names an absolute path and nothing else, so the
				// verdict is reported as the flat fact rather than forwarded.
				if ((await verdictReason(st)) === null) {
					noVerdict(`Cellar did not answer (HTTP ${st.status})`);
					return;
				}
				refuse('notebook not found');
				return;
			}
		}

		let res: Response;
		try {
			res = await fetch(`/api/notebooks?path=${encodeURIComponent(path)}`);
		} catch (err) {
			unreachable(err);
			return;
		}
		if (!res.ok) {
			const reason = await verdictReason(res);
			if (reason === null) {
				noVerdict(`Cellar did not answer (HTTP ${res.status})`);
				return;
			}
			// The server's own reason, with any ABSOLUTE path stripped out: `loadDoc`
			// throws `'notebook not found: ' + abs`, and every other surface in this UI
			// addresses a notebook workspace-relative (the `refuse` template above
			// already names it that way). Same rule GitNotebooks' `unreadable` follows;
			// here the explanation is worth keeping, so only the path goes.
			refuse(reasonWithoutServerPath(reason) || 'the notebook could not be loaded');
			return;
		}
		// The check answered "this IS a live notebook", so seed the `.py` kind cache
		// with that verdict: `resolveTabKind`'s own jupytext probe READS the file, so
		// a `.py` whose document is in memory but whose file is gone would otherwise
		// fall back to a text tab - a broken tab of a different shape.
		if (isPyPath(path)) pyKindCache.set(path, 'ipynb');
		openFilePermanent(path);
	}

	function promoteTab(id: string) {
		tabs = tabs.map((t) => (t.id === id ? { ...t, preview: false } : t));
	}

	function openNotebook() {
		openFilePermanent(canonicalNotebookRel);
	}

	// Explicitly create (or open) the workspace's default notebook. On a fresh
	// workspace the file isn't on disk yet (startup never writes one); this POST
	// materializes it, then opens its live tab. If it already exists it is opened
	// untouched. We pass our `originId` so the `notebook:opened` broadcast the
	// server emits is dropped as our own echo (we open the tab here directly).
	async function newNotebook() {
		try {
			await fetch('/api/notebooks', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ path: canonicalNotebookRel, create: true, originId })
			});
		} catch {}
		openNotebook();
		fsRefreshSignal++; // a new file on disk → refresh the tree + git decorations
	}

	function closeTab(id: string) {
		const idx = tabs.findIndex((t) => t.id === id);
		tabs = tabs.filter((t) => t.id !== id);
		if (activeTabId === id) {
			activeTabId = (tabs[idx - 1] ?? tabs[0] ?? null)?.id ?? null;
			// If no notebook tab is active now (a file tab, or nothing), no
			// LiveNotebook `active` effect fires to move the server active pointer,
			// so the agent-facing MCP tools would keep defaulting to the just-closed
			// notebook. Reset the active notebook to the canonical default.
			const nextTab = tabs.find((t) => t.id === activeTabId) ?? null;
			if (nextTab?.kind !== 'notebook' && nextTab?.kind !== 'ipynb') {
				fetch('/api/notebooks', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ path: canonicalNotebookRel })
				}).catch(() => {});
			}
		}
	}

	// A file-management op in the sidebar tree changed the workspace. Keep open
	// tabs consistent: close tabs pointing at a deleted path (or anything under a
	// deleted folder), and remap tabs when a file/folder is renamed or moved so no
	// tab is left dangling at a gone path.
	function remapRel(p: string, from: string, to: string): string | null {
		if (p === from) return to;
		if (p.startsWith(from + '/')) return to + p.slice(from.length);
		return null;
	}
	function handleFsChange(change: FsChange) {
		if (change.type === 'delete') {
			const gone = tabs.filter(
				(t) => t.kind !== 'settings' && (t.path === change.path || t.path.startsWith(change.path + '/'))
			);
			for (const t of gone) closeTab(t.id);
			return;
		}
		if (change.type === 'rename' || change.type === 'move') {
			const from = change.from;
			if (from == null) return;
			let nextActive = activeTabId;
			tabs = tabs.map((t) => {
				if (t.kind === 'settings') return t;
				const np = remapRel(t.path, from, change.path);
				if (np == null) return t;
				// Preserve the tab's kind across a rename (a `.py` notebook stays a
				// notebook); seed the cache at the new path so a later re-open matches.
				if (isPyPath(np) && (t.kind === 'ipynb' || t.kind === 'file')) pyKindCache.set(np, t.kind);
				const nt = makeTab(np, t.preview, t.kind === 'notebook' ? undefined : t.kind);
				nt.dirty = t.dirty;
				nt.seq = t.seq; // a rename must not shuffle the hidden panes (see `Tab.seq`)
				if (activeTabId === t.id) nextActive = nt.id;
				return nt;
			});
			activeTabId = nextActive;
		}
	}

	// ---- Settings as JSON -------------------------------------------------------
	// VS Code's "Open Settings (JSON)": one tab per scope, opened from the Settings
	// modal or the command palette. The tab id IS its path, and that path names no
	// file, so the tree, reveal and rename paths above skip it by kind.
	const SETTINGS_TAB_PATHS: Record<SettingsScope, string> = { user: 'settings:user', project: 'settings:project' };
	function settingsScopeOf(path: string): SettingsScope | null {
		if (path === SETTINGS_TAB_PATHS.user) return 'user';
		if (path === SETTINGS_TAB_PATHS.project) return 'project';
		return null;
	}
	function openSettingsJson(scope: SettingsScope) {
		settingsOpen = false;
		const path = SETTINGS_TAB_PATHS[scope];
		if (!tabs.some((t) => t.id === path)) tabs = [...tabs, makeTab(path, false, 'settings')];
		activeTabId = path;
	}
	function onSettingsDirty(path: string, dirty: boolean) {
		tabs = tabs.map((t) => (t.id === path ? { ...t, dirty } : t));
	}

	function onFileDirty(path: string, dirty: boolean) {
		const id = 'file:' + path;
		// Editing a previewed file promotes it to a permanent tab, like VS Code.
		tabs = tabs.map((t) => (t.id === id ? { ...t, dirty, preview: dirty ? false : t.preview } : t));
		// A save (dirty→false) may change git status → refresh decorations.
		if (!dirty) fsRefreshSignal++;
	}

	// ---- Tab session memory (per workspace) ---------------------------------
	const TABS_KEY = 'cellar-tabs:' + workspace;
	/** The persisted tab-session shape. */
	interface SavedTab {
		path: string;
		preview?: boolean;
		kind?: TabKind;
	}
	interface SavedTabs {
		tabs?: SavedTab[];
		activeTabId?: string | null;
	}
	function restoreTabs() {
		const parsed = getUi<SavedTabs | null>(TABS_KEY, null);
		if (parsed == null) {
			// First-ever open of this workspace → empty state, no tabs.
			tabs = [];
			activeTabId = null;
		} else {
			try {
				// Seed the `.py` kind cache from the saved kind so restore is synchronous
				// and a re-open matches — a `.py` opened as a notebook stays one.
				for (const t of parsed.tabs ?? []) {
					if (t.kind && isPyPath(t.path)) pyKindCache.set(t.path, t.kind === 'ipynb' ? 'ipynb' : 'file');
				}
				tabs = (parsed.tabs ?? []).map((t) => makeTab(t.path, !!t.preview, t.kind));
				const ids = new Set(tabs.map((t) => t.id));
				const savedActive = parsed.activeTabId;
				activeTabId = savedActive && ids.has(savedActive) ? savedActive : (tabs[0]?.id ?? null);
			} catch {
				tabs = [];
				activeTabId = null;
			}
		}
		tabsRestored = true;
	}
	$effect(() => {
		if (!tabsRestored) return;
		setUi(TABS_KEY, {
			tabs: tabs.map((t) => ({ path: t.path, preview: t.preview, kind: t.kind })),
			activeTabId
		});
	});

	// ---- Resizable sidebar (persisted width) --------------------------------
	const SIDEBAR_WIDTH_KEY = 'cellar-sidebar-width';
	const SIDEBAR_MIN = 180;
	const SIDEBAR_MAX = 560;
	let sidebarWidth = $state(256);
	let resizing = $state(false);
	function startResize(e: PointerEvent) {
		resizing = true;
		const startX = e.clientX;
		const startW = sidebarWidth;
		e.preventDefault();
		function onMove(ev: PointerEvent) {
			const w = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, startW + (ev.clientX - startX)));
			sidebarWidth = w;
		}
		function onUp() {
			resizing = false;
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', onUp);
			setUi(SIDEBAR_WIDTH_KEY, sidebarWidth);
		}
		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onUp);
	}

	// Bump to make the sidebar re-read the file tree + git status (after saves).
	let fsRefreshSignal = $state(0);
	function refreshFsTree() {
		fsRefreshSignal++;
	}

	// ---- Consolidate imports --------------------------------------------------
	// Sweep the active notebook's module-level imports into one pinned cell at the
	// top and run it. The server does the whole sweep and broadcasts the resulting
	// `cell:*` events with NO originId, so this tab renders it exactly as any other
	// tab does - there is nothing to apply locally.
	// Per-notebook in-flight state, keyed by notebook path (the `actingPaths` idiom
	// the Kernels sidebar uses): the handler is bound per notebook, so the busy flag
	// has to be too - a single boolean disabled every OTHER notebook's button and
	// showed it a spinner for a sweep that was not its own.
	let consolidatingPaths = $state<Set<string>>(new Set());

	// Takes the notebook it acts on, so each notebook's own toolbar button sweeps its
	// OWN notebook rather than whichever tab happens to be focused (the binding
	// `onInterruptKernel` already uses). The palette twin passes nothing and so still
	// means "the active notebook".
	async function consolidateImports(path: string | null = activeNotebookPath) {
		if (!path || consolidatingPaths.has(path)) return;
		consolidatingPaths = new Set(consolidatingPaths).add(path);
		try {
			const res = await fetch('/api/notebooks/imports', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ path })
			});
			// A REFUSAL the server ANSWERED: the route rethrows every
			// `consolidateImports` error as a 400 carrying its own message, so this
			// may say the sweep failed. It names the notebook because the button is
			// bound per notebook and this line is shell-wide - the sweep may belong to
			// a tab the user has since left - and it says nothing about WHICH cells
			// moved, which this side never learns. The server's reason is carried with
			// any absolute path stripped out (`loadDoc` throws one).
			if (!res.ok) {
				const body = await res.json().catch(() => null);
				const reason =
					typeof body?.message === 'string' ? reasonWithoutServerPath(body.message) : '';
				showNotice(`Consolidate imports failed for ${path}${reason ? `: ${reason}` : ''}.`);
			}
		} catch (err) {
			// NO VERDICT: a rejected fetch establishes nothing about whether the sweep
			// ran - the reachable shape is the server persisting the whole sweep and
			// the reply dying on the way back - so it may not assert failure. It says
			// only that the outcome could not be confirmed, and that a retry is safe
			// (the sweep is idempotent). The `noVerdict` stance `openKernelNotebook`
			// takes, applied to the same shape.
			showNotice(
				`Could not confirm Consolidate imports for ${path}: Cellar did not answer (${(err as Error)?.message ?? err}). The sweep may or may not have been applied - running it again is safe.`
			);
		} finally {
			const next = new Set(consolidatingPaths);
			next.delete(path);
			consolidatingPaths = next;
		}
	}

	// ---- nbdev-style export to a .py module -----------------------------------
	// Delegate to the active notebook (it owns the target + the marked cells) and
	// surface the result as a transient notice. An ordinary save does NOT write the
	// module - only an explicit export action does, and this is the loudest of them
	// (see `regenerateExportModule` in server/notebook.ts for the other two).
	async function exportPy() {
		const api = activeNotebookApi();
		if (!api) return;
		// Deliberately NO pre-emptive clear: every branch below (and every failure
		// path inside `LiveNotebook.exportPy`) ends in exactly one message, so there
		// is nothing to clear that this action does not itself replace. Clearing up
		// front instead erased a message the user had not read yet - opening the palette
		// BLURS the target input, so its `change` commit has usually already
		// SETTLED and posted its refusal reason by the time the command runs.
		const r = await api.exportPy();
		// A failure already reported the SERVER's own reason through this same channel
		// (`LiveNotebook.exportPy`). A generic string here would REPLACE it - one
		// nonce-keyed notice - burying exactly the messages those refusals exist for
		// ("it is not a Cellar-generated module", a non-.py or escaping target).
		if (!r) return;
		// Worded by the pure `exportShellNotice`: the own module's line, then what the
		// `#| export <module>` cells did. `LiveNotebook` refreshes the file tree when a
		// module was written (`onModuleWritten`).
		showNotice(exportShellNotice(r));
	}

	// Toggle the active notebook's notebook-wide "hide all code" (report view).
	// Delegates to the notebook's own setter (which persists + broadcasts); the
	// navbar's label reflects `activeHideAllCode`, published back up per notebook.
	function toggleHideAllCode() {
		activeNotebookApi()?.toggleHideAllCode();
	}

	// ---- jupytext: save as .py / convert .py → .ipynb -------------------------
	// The active notebook (the one the sidebar reflects), and whether it is a `.py`
	// text notebook (the only source a "Convert to .ipynb" makes sense for).
	const activeNotebookIsPy = $derived(activeTab?.kind === 'ipynb' && isPyPath(activeTab.path));

	let saveAsPyOpen = $state(false);
	let saveAsPyFormat = $state('databricks');
	let saveAsPyName = $state('');
	let saveAsPyBusy = $state(false);
	let converting = $state(false);

	function openSaveAsPy() {
		if (!activeNotebookPath) return;
		// Default the target to <notebook-basename>.py beside the source.
		const base = activeNotebookPath.replace(/\.(ipynb|py)$/i, '');
		saveAsPyName = base + '.py';
		saveAsPyFormat = 'databricks';
		saveAsPyOpen = true;
	}

	async function doSaveAsPy() {
		if (saveAsPyBusy || !activeNotebookPath) return;
		saveAsPyBusy = true;
		clearNotice();
		try {
			const res = await fetch('/api/notebooks/jupytext', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'export', source: activeNotebookPath, target: saveAsPyName, format: saveAsPyFormat })
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(body?.message || 'export failed');
			saveAsPyOpen = false;
			fsRefreshSignal++; // a new file on disk → refresh the tree + git decorations
			showNotice(`Saved ${body.path} (${body.format}).`);
		} catch (err) {
			showNotice(`Save as .py failed: ${(err as Error)?.message ?? err}`);
		} finally {
			saveAsPyBusy = false;
		}
	}

	// Convert the active `.py` notebook to an `.ipynb` with outputs: the server runs
	// every cell then writes <base>.ipynb, which we then open as a live notebook.
	async function convertToIpynb() {
		if (converting || !activeNotebookIsPy || !activeTab) return;
		const source = activeTab.path;
		const target = source.replace(/\.py$/i, '.ipynb');
		converting = true;
		// Progress, not a result: this runs EVERY cell of the notebook and can take
		// minutes, so it must stay up until the outcome below replaces it. The only
		// other signal is the app-menu spinner, inside a `:focus-within` dropdown the
		// user has usually clicked away from - so a timeout here leaves them with no
		// indication anything is in flight.
		showNotice('Converting: running all cells…', { sticky: true });
		try {
			const res = await fetch('/api/notebooks/jupytext', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'convert', source, target, originId })
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(body?.message || 'convert failed');
			fsRefreshSignal++;
			const r = body.ran ?? {};
			showNotice(`Converted to ${body.path} — ran ${r.ok ?? 0}/${r.total ?? 0} cells${r.errors ? `, ${r.errors} with errors` : ''}.`);
			await openFilePermanent(body.path);
		} catch (err) {
			showNotice(`Convert failed: ${(err as Error)?.message ?? err}`);
		} finally {
			converting = false;
		}
	}

	// Download the active notebook as a single self-contained HTML file. The server
	// route renders the notebook model + its persisted outputs and returns an
	// attachment; a hidden <a download> click saves it next to the user's choosing.
	function exportHtml() {
		if (!activeNotebookPath) return;
		const a = document.createElement('a');
		a.href = '/api/notebooks/export?path=' + encodeURIComponent(activeNotebookPath);
		a.download = '';
		document.body.appendChild(a);
		a.click();
		a.remove();
	}

	// ---- Checkpoints (navbar) ------------------------------------------------
	// Snapshot / undo for the active notebook. The sidebar History panel owns the
	// full list + restore UI; these two navbar entries are the quick paths. The
	// server broadcasts `notebook:restored` on an undo, so every tab refetches.
	async function checkpointNow() {
		if (!activeNotebookPath) return;
		try {
			const res = await fetch('/api/checkpoints', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ path: activeNotebookPath, action: 'create' })
			});
			const body = await res.json().catch(() => ({}));
			showNotice(res.ok ? 'Checkpoint saved.' : `Checkpoint failed: ${body?.message ?? ''}`);
		} catch (err) {
			showNotice(`Checkpoint failed: ${(err as Error)?.message ?? err}`);
		}
	}

	async function undoLastAgentAction() {
		if (!activeNotebookPath) return;
		try {
			const res = await fetch('/api/checkpoints', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ path: activeNotebookPath, action: 'undo-agent', originId })
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok) showNotice(`Undo failed: ${body?.message ?? ''}`);
			else if (body.ok) showNotice('Reverted to the last automatic checkpoint.');
			else showNotice('Nothing to undo - no agent action has been checkpointed yet.');
		} catch (err) {
			showNotice(`Undo failed: ${(err as Error)?.message ?? err}`);
		}
	}

	// ---- Bulk run actions (navbar) -------------------------------------------
	// Delegate to the active notebook's registered API (the same `notebookApis`
	// registry the Databricks preview uses). Run above/below act on that notebook's
	// own selected cell; run-stale re-runs everything its dependency graph marks
	// stale, in order. The notebook must be focused first: a hidden pane has no
	// geometry, so a scrolled-into-view running cell would have nowhere to land.
	function runNotebookAction(name: 'runStale' | 'runAbove' | 'runBelow' | 'formatAll') {
		const path = activeNotebookPath;
		const api = path ? notebookApis.get(path) : null;
		if (!api?.[name] || !path) return;
		if (path === canonicalNotebookRel) openNotebook();
		else openFilePermanent(path);
		api[name]();
	}
	const runStaleActive = () => runNotebookAction('runStale');
	const runAboveActive = () => runNotebookAction('runAbove');
	const runBelowActive = () => runNotebookAction('runBelow');
	const formatAllActive = () => runNotebookAction('formatAll');

	// The sidebar's outline + search rows jump here. Routed through the active
	// notebook's `jumpToCell`, the SAME seam the find bar uses - it awaits
	// `ensureCellMounted`, so a row addressing a cell virtualization has windowed out
	// mounts it before scrolling (a `document.querySelector` would find only a
	// spacer). It also owns the flash, the fold reveal, and the transient mount pin.
	async function scrollToCell(id: string, foldKey: string | null = null) {
		// Open + focus the notebook the outline currently reflects, then scroll. With
		// no active notebook the outline and search are empty, so there is no row to
		// click - but never let a null path mint a tab if one ever gets here.
		const path = activeNotebookPath;
		if (!path) return;
		if (path === canonicalNotebookRel) openNotebook();
		else openFilePermanent(path);
		// A hidden pane has no geometry, so the tab must be live before we scroll in it.
		await tick();
		await notebookApis.get(path)?.jumpToCell(id, { foldKey });
	}

	// ---- Find-in-page (floating find bar, Search P3 + P5) -------------------
	// Open the bar, seeding its query from the current text selection (native find
	// behavior). Capturing the selection here - before focus moves to the find
	// input - is what makes the seed reliable. When the bar is ALREADY open (a
	// repeat Ctrl/Cmd+F), bump the reseed signal so it re-focuses + re-seeds rather
	// than staying put or closing - matching the browser's native find.
	function openFindBar() {
		findSeed = (typeof window !== 'undefined' && window.getSelection?.()?.toString().trim()) || '';
		if (findOpen) findReseed++;
		else findOpen = true;
	}
	function closeFindBar() {
		findOpen = false;
		// Return keyboard focus to the notebook so command-mode keys work again.
		activeNotebookApi()?.focusRoot();
	}
	// Route a match jump to the ACTIVE notebook's `jumpToCell`, which awaits
	// `ensureCellMounted` first - so a match in a cell windowed out by
	// virtualization mounts before it scrolls (the crucial cooperation).
	function jumpToMatch(match: Match) {
		void activeNotebookApi()?.jumpToCell(match.cellId, { match });
	}

	// ---- Kernel + variables (sidebar) ---------------------------------------
	// `kernelInfo` is the ACTIVE notebook's kernel (navbar badge, variable inspector,
	// Databricks panel — all follow the focused notebook). `kernels` is the full
	// per-notebook list driving the Kernels sidebar cards; it stays live via the
	// `kernel:status` SSE snapshot as kernels start / go busy / restart / shut down.
	let kernelInfo = $state<KernelInfo>({
		started: false,
		id: null,
		name: 'python3',
		status: 'not started',
		session_id: null,
		memoryRss: null
	});
	let kernels = $state<KernelListEntry[]>([]);
	let variables = $state<VariableInfo[]>([]);
	let varsLoading = $state(false);
	let varsError = $state('');

	// The active notebook's live RSS, read from the per-notebook `kernels` list (where
	// the memory poller writes, kept live by the `kernel:status` SSE snapshot). Strictly
	// scoped to the active notebook's OWN entry — no fallback to `kernelInfo.memoryRss`,
	// which lags behind tab focus and would briefly leak another notebook's figure next
	// to a "not started" badge. A notebook with no live kernel simply has no entry → null
	// → the navbar hides the figure (the badge already reads "not started").
	const activeKernelMemory = $derived.by<number | null>(() =>
		activeNotebookPath ? (kernels.find((k) => k.path === activeNotebookPath)?.memoryRss ?? null) : null
	);

	const displayKernel = $derived<KernelInfo>({
		...(runBusy ? { ...kernelInfo, started: true, status: 'busy' } : kernelInfo),
		memoryRss: activeKernelMemory
	});

	// Monotonic generation for writes to `kernelInfo`. A fetched status is applied
	// only while it is still the newest word on the kernel's state: any newer read,
	// or a newer local write, supersedes an in-flight response. Without this, a
	// `/api/kernel` read issued before the kernel booted can resolve *after* the run
	// began and clobber the live state back to "not started" - the responses are
	// unordered, so the last one to land, not the last one issued, would win.
	let kernelReqSeq = 0;

	// A run proves the kernel is up; assert it locally and invalidate stale reads.
	function markKernelStarted() {
		kernelReqSeq++;
		kernelInfo = { ...kernelInfo, started: true, status: 'busy' };
	}

	async function refreshKernel() {
		const seq = ++kernelReqSeq;
		try {
			const res = await fetch('/api/kernel');
			if (!res.ok) return;
			const { kernels: list, ...info } = await res.json();
			if (seq !== kernelReqSeq) return; // superseded while in flight → drop it
			kernelInfo = info;
			// A full snapshot, so overwriting an SSE update with an equally-fresh fetch
			// (or vice-versa) is always safe; the newest snapshot wins and self-heals.
			kernels = list ?? [];
		} catch {}
	}

	/**
	 * A Databricks connect/disconnect ran code in the kernel: it may have booted it,
	 * and it binds or unbinds `spark` + `w`. Refresh both sidebar views of the
	 * kernel so the badge and the variable inspector agree with what just happened.
	 */
	function onDatabricksSessionChange() {
		refreshKernel();
		refreshVariables();
	}

	// Monotonic generation for writes to `variables`, the sibling of `kernelReqSeq`
	// (and of `statusSeq`/`uploadSeq`/`diskSeq` elsewhere). Several probes can be in
	// flight at once — a Databricks session change, the mount-time restore and a run
	// all reach here — and the responses are unordered, so without this an OLDER
	// namespace can land last and stick until something else happens to refresh.
	let varsReqSeq = 0;

	/**
	 * The namespace the rows on screen were read from - (notebook, session), as the
	 * probe reported it - or null when they describe none. A plain `let`: nothing
	 * renders it, it only lets a lifecycle broadcast ask "are THESE rows dead?"
	 * (`$lib/variablesNamespace`). Set only where rows are written.
	 */
	let varsNamespace: VarsNamespace | null = null;

	async function refreshVariables() {
		// A Mojo notebook has no Python namespace to report on, and its section is not
		// rendered, so the probe would be a real kernel `execute` (serialized on that
		// kernel's exec lock, between the user's own cells) for a panel nobody can
		// see. The same holds when the user hid the section. Gated on the SAME rules
		// that hide it, so the two can never disagree -
		// and the gate is here rather than at each caller, because every trigger (the
		// mount restore, a run ending, a foreign run, a Databricks session change)
		// would otherwise have to remember it.
		if (!variablesWanted) return;
		const seq = ++varsReqSeq;
		varsLoading = true;
		varsError = '';
		try {
			const res = await fetch('/api/kernel/variables');
			const body = await res.json();
			if (seq !== varsReqSeq) return; // superseded while in flight → drop it
			if (!res.ok) throw new Error(body?.message || 'inspect failed');
			// `busy` means the kernel was running a cell, so the server skipped the probe
			// (an internal probe must never queue behind a run). Keep the variables we
			// already show rather than clearing them; the next idle refresh updates them.
			if (!body.busy) {
				variables = body.variables;
				varsNamespace = namespaceOf(body);
			} else if (!rowsSurviveBusyReply(varsNamespace, body.path)) {
				// Busy, and the rows describe ANOTHER notebook (a tab switch onto a busy
				// kernel). Keeping them would list names this notebook does not have.
				wipeVariablesLocally();
			}
		} catch (err) {
			if (seq !== varsReqSeq) return; // superseded → its error is stale too
			varsError = String((err as Error)?.message ?? err);
		} finally {
			if (seq === varsReqSeq) varsLoading = false;
		}
	}

	/**
	 * Probe once when the gate OPENS - a switch back to Python, tabbing from a
	 * Mojo notebook to a Python one, or showing a hidden section again. Nothing else would: every other trigger is a
	 * run or kernel event that may never come, so the section would return empty
	 * and stay empty until the user ran a cell or pressed Refresh. `varsGateOpen`
	 * starts TRUE so the mount-time probe in `onMount` is never doubled, and it is a
	 * plain `let` rather than `$state` precisely so this effect depends on the gate
	 * alone.
	 */
	let varsGateOpen = true;
	$effect(() => {
		const open = variablesWanted;
		if (open && !varsGateOpen) refreshVariables();
		varsGateOpen = open;
	});

	/**
	 * The active notebook's namespace is gone (a restart / shutdown wiped it), so
	 * drop the rows we show. The generation bump is what makes that stick: it is the
	 * local-write sibling of `markKernelStarted`, superseding any probe already in
	 * flight — one issued a moment before the restart would otherwise land AFTER
	 * this and repopulate the inspector with the dead session's namespace, with
	 * nothing scheduled to correct it.
	 *
	 * The bump issues no replacement request, and `refreshVariables`'s `finally`
	 * deliberately declines to clear the spinner once superseded — so this owns the
	 * in-flight probe's leftovers too, or the Variables header keeps a permanent
	 * spinner (and a stale error) with nothing scheduled to clear them.
	 */
	function wipeVariablesLocally() {
		varsReqSeq++;
		varsNamespace = null;
		variables = [];
		varsLoading = false;
		varsError = '';
	}

	/**
	 * A foreign `run:end` arrives once per CELL, and the variable inspector is a
	 * REAL kernel probe (`/api/kernel/variables` → `inspectVariables`, which
	 * `execute`s python on the ACTIVE notebook's kernel). So an agent's
	 * `run_cells`/`run_all` batch would cost one probe per cell per open tab, each
	 * serializing on that kernel's exec lock and inserting latency between the
	 * agent's own cells. A short trailing debounce collapses a burst into ONE probe
	 * while staying far below what a human reads as lag. The kernel badge is
	 * deliberately NOT debounced — `/api/kernel` only reads state, it never probes.
	 */
	const FOREIGN_VARS_REFRESH_MS = 300;
	let foreignVarsTimer: ReturnType<typeof setTimeout> | null = null;
	function scheduleForeignVariablesRefresh() {
		if (foreignVarsTimer) clearTimeout(foreignVarsTimer);
		foreignVarsTimer = setTimeout(() => {
			foreignVarsTimer = null;
			refreshVariables();
		}, FOREIGN_VARS_REFRESH_MS);
	}

	/**
	 * Does a foreign run's notebook (an ABSOLUTE path, as every bus event carries)
	 * belong to the notebook the inspector reflects (a workspace-RELATIVE path)?
	 *
	 * `inspectVariables` probes the ACTIVE notebook's kernel, so a run elsewhere can
	 * only ever probe the wrong one. The two path shapes differ, so the answer is
	 * derived through the same prefix rule `canonicalNotebookRel` uses — and every
	 * case where it cannot be derived confidently falls back to TRUE: a missed
	 * refresh is the bug this whole path exists to fix, so over-refreshing is the
	 * safe direction and silently skipping is never one.
	 *
	 * `activeTabIsNotebook` is one such case, and it is the load-bearing one: the
	 * SERVER's notion of the active notebook (what the probe really reads) moves
	 * only when a `LiveNotebook` becomes `active`, so a plain FILE tab holding focus
	 * leaves it pointing at the last-focused notebook while `activeNotebookPath`
	 * falls back to the canonical one. The comparison may only be trusted while the
	 * active TAB is itself the notebook it names; otherwise the client cannot know
	 * the probe's subject and must refresh.
	 */
	function foreignRunTouchesActiveNotebook(nb: unknown): boolean {
		if (typeof nb !== 'string' || !nb) return true; // no path on the event → can't tell
		if (!activeTabIsNotebook) return true; // the server's active notebook may differ → can't tell
		if (!activeNotebookPath) return true; // no notebook active → can't tell
		const rel = toWorkspaceRel(workspace, nb);
		if (!rel) return true; // outside the workspace (or a prefix-sharing sibling) → can't tell
		const norm = (p: string) => p.replace(/\\/g, '/');
		return norm(rel) === norm(activeNotebookPath);
	}

	/**
	 * A kernel namespace died - a restart, autorestart, shutdown, cull or venv rebind,
	 * by ANYONE. The page's own kernel controls clear the panel and re-read the badge
	 * themselves; a foreign one (an agent's `restart_kernel`, another tab's Shut down)
	 * reached neither, so the panel went on listing a namespace that no longer existed
	 * and the badge went on reading "idle" over a kernel that was gone. So the SAME
	 * pair is driven from the lifecycle broadcasts every tab receives, whoever acted:
	 *
	 *  - `rowsDead` (the namespace the rows were read from is the one that died) →
	 *    drop them, exactly as the own restart/shutdown does. No re-probe, also
	 *    exactly as the own path: a fresh namespace has nothing of the user's in it.
	 *  - otherwise a probe still in flight may be reading the namespace that just
	 *    went away (its reply names no session yet) → supersede it and re-read once
	 *    things settle, so a dead namespace can never land after the fact.
	 *  - the badge is re-read either way: `kernelInfo` is the ACTIVE notebook's, whose
	 *    kernel may be the one that died. `/api/kernel` only READS state.
	 *
	 * For the page's OWN action this repeats what its handler already did - clearing
	 * rows that are already empty, one extra status read - so it changes nothing there.
	 */
	function onNamespaceDeath(rowsDead: boolean) {
		if (rowsDead) wipeVariablesLocally();
		else if (varsLoading) {
			varsReqSeq++;
			varsLoading = false;
			scheduleForeignVariablesRefresh();
		}
		refreshKernel();
	}

	/**
	 * The last `kernel:status` snapshot this tab received over SSE. Kept apart from
	 * `kernels` on purpose: that one is also written by `refreshKernel`'s fetch, whose
	 * replies are unordered against the event stream, and comparing against a stale
	 * fetch could report a death that never happened. The SSE stream is in server order.
	 */
	let lastSeenKernels: KernelListEntry[] = [];

	// Per-notebook kernel controls. Each targets ONE notebook's kernel (by its
	// workspace-relative `path`) and reuses the exact kernel.js paths the MCP agent
	// interface proved: restart keeps the same session (document intact) while
	// clearing that notebook's namespace — the "wipe from memory" affordance — and
	// shutdown terminates the process and drops the card. Other notebooks' kernels
	// are untouched. The Kernels sidebar owns per-card in-flight/disabled state and
	// awaits these promises. A restart/shutdown of the ACTIVE notebook cleared its
	// namespace, so drop the now-stale inspector rows.
	const kernelJson = { method: 'POST', headers: { 'content-type': 'application/json' } };
	async function interruptKernel(path: string) {
		// Abort this notebook's queued/held run fetches FIRST (synchronous, no network):
		// they hold the streaming connections that would otherwise starve the interrupt
		// request out of the browser's HTTP/1.1 connection pool, so without this the
		// interrupt can't reach the server until the running cell finishes on its own -
		// and the queue drains meanwhile. This also cancels the queued runs; the
		// server's own `clearRunQueue` on interrupt is the backstop for any that raced in.
		notebookApis.get(path)?.cancelQueuedRuns?.();
		try {
			await fetch('/api/kernel/interrupt', { ...kernelJson, body: JSON.stringify({ path }) });
		} catch {}
		refreshKernel();
	}
	async function restartKernel(path: string) {
		try {
			await fetch('/api/kernel/restart', { ...kernelJson, body: JSON.stringify({ path }) });
			if (path === activeNotebookPath) wipeVariablesLocally();
		} catch {}
		refreshKernel();
	}
	async function shutdownKernel(path: string) {
		try {
			await fetch('/api/kernel/shutdown', { ...kernelJson, body: JSON.stringify({ path }) });
			if (path === activeNotebookPath) wipeVariablesLocally();
		} catch {}
		refreshKernel();
	}
	// Wipe a notebook's user variables from its kernel to free memory, keeping the
	// kernel alive (no restart, same session): the process, epoch, imports, defs and
	// any live Databricks session all survive. The active notebook's inspector is
	// refetched so it shows the now-empty namespace (staleness updates via the
	// `kernel:variables-wiped` SSE event the server publishes). No kernel status
	// change (still the same running session), so no refreshKernel() is needed.
	async function wipeKernel(path: string) {
		try {
			const res = await fetch('/api/kernel/wipe', { ...kernelJson, body: JSON.stringify({ path, originId }) });
			// The one refusal this route makes on purpose: a kernel that is not Python.
			if (res.status === 409) {
				const body = await res.json().catch(() => null);
				if (body?.reason === 'unsupported' && typeof body.message === 'string') showNotice(body.message);
				return;
			}
			if (path === activeNotebookPath) refreshVariables();
		} catch {}
	}

	// ---- Theme ---------------------------------------------------------------
	// Setting `data-theme` is the whole toggle: daisyUI restyles the app and, via
	// the `color-scheme` it puts on `<html>`, every `light-dark()` token in
	// `app.css` (git decorations, notebook surfaces, the CodeMirror palette)
	// re-resolves. Nothing is dispatched into any editor - see `editorTheme.js`.
	//
	// `data-color-scheme` mirrors the *resolved* scheme for the few theme values
	// `light-dark()` cannot carry, because they are not colors (the syntax
	// palette's font weights and styles). It is read back off `color-scheme`
	// rather than derived from the theme's name, so a new theme needs no change
	// here.
	// `persist: false` is for a theme that came FROM the store (a settings.json
	// save, another window): writing it back would re-add a key just deleted.
	function applyTheme(t: string, persist = true) {
		// `nord` was the light theme before the color-theory pass; map any persisted
		// value forward so a returning user lands on the new `cellar-light`.
		if (t === 'nord') t = 'cellar-light';
		theme = t;
		if (typeof document !== 'undefined') {
			const root = document.documentElement;
			root.dataset.theme = t;
			root.dataset.colorScheme = getComputedStyle(root).colorScheme === 'light' ? 'light' : 'dark';
		}
		if (persist) setUi(THEME_KEY, t);
	}

	// A settings.json save, another window, or an outside edit changed this
	// project's settings. Re-read the ones the shell seeded at init, with the same
	// defaults init uses. The Settings modal re-reads its own fields.
	onMount(() => {
		startSettingsSync();
		return onRemoteSettingsChange((scope) => {
			if (scope !== 'project') return;
			const t = getUi<unknown>(THEME_KEY, null);
			applyTheme(typeof t === 'string' && t ? t : 'dim', false);
			if (!virtualizeForced) virtualizeCells = resolveVirtualize(null, getUi<unknown>(VIRTUALIZE_PREF_KEY, undefined)).enabled;
			showCodeRoot = getUi<unknown>(SHOW_CODE_ROOT_KEY, false) === true;
		});
	});

	onMount(() => {
		const saved = getUi(THEME_KEY, null);
		applyTheme(saved || document.documentElement.dataset.theme || 'dim');
		// Restore per-workspace tab session + sidebar width.
		restoreTabs();
		const w = Number(getUi(SIDEBAR_WIDTH_KEY, 0));
		if (w) sidebarWidth = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w));
		// Restore the logs drawer (open state + height) from the same
		// port-independent UI-state store as every other layout preference.
		logsOpen = getUi<string>(LOGS_OPEN_KEY, '0') === '1';
		const h = Number(getUi(LOGS_HEIGHT_KEY, 0));
		if (h) logsHeight = Math.min(LOGS_MAX, Math.max(LOGS_MIN, h));
		// Restore live kernel + variables after a reload. The inspect is
		// UNCONDITIONAL: `inspectVariables` short-circuits a not-started kernel
		// server-side (it only READS the status, it never boots one), so gating it on
		// a kernel this page already knows about bought nothing and encoded a false
		// premise — that whoever boots the kernel is us. An agent booting it (before
		// this load, or a moment after) is the case that gate could never see.
		refreshKernel();
		refreshVariables();
	});

	// Surface an agent-created / newly-active notebook live: when the MCP
	// `use_notebook` tool runs, the server broadcasts `notebook:opened` so we
	// open (or focus) a permanent tab for it with no reload. Our own actions carry
	// this tab's `originId` and are skipped. `openFilePermanent` maps the default
	// notebook's relative path to the canonical 'notebook' tab and any other
	// `.ipynb` to a live `ipynb` tab — the same paths a tree double-click uses.
	onMount(() => {
		const unsubscribe = subscribeEvents((ev: ClientEvent) => {
			// Flag errors that arrive while the logs drawer is closed, so the status-bar
			// toggle can show a red dot the user can act on.
			if (ev.type === 'log' && (ev.entry as { level?: string } | undefined)?.level === 'error' && !logsOpen) {
				logsUnseenErrors += 1;
			}
			// The live per-notebook kernel list — a full snapshot published on every
			// kernel start / busy-idle flip / restart / shutdown. Drives the Kernels
			// sidebar cards with no reload (two notebooks running show two busy cards).
			if (ev.type === 'kernel:status') {
				const next = (ev.kernels as KernelListEntry[] | undefined) ?? [];
				const prev = lastSeenKernels;
				lastSeenKernels = next;
				kernels = next;
				// The badge follows its kernel through the stream too. A lifecycle re-read
				// (below) can land while that kernel is still mid-restart ("unknown"), and a
				// restart's settling flip to idle arrives only as a snapshot - so without this
				// the badge froze on the transient status until a reload. Matched by kernel
				// id (a restart keeps it); a vanished kernel is left to that re-read.
				const same = kernelInfo.id ? next.find((k) => k.id === kernelInfo.id) : undefined;
				if (same) {
					kernelReqSeq++;
					kernelInfo = { ...kernelInfo, started: true, status: same.status, session_id: same.session_id };
				}
				// A restart / autorestart shows as a NEW session on the notebook's entry,
				// a shutdown / cull / rebind (or a replaced server) as a MISSING entry.
				const rowsDead = varsNamespace !== null && !namespaceSurvives(varsNamespace, next);
				if (rowsDead || anyNamespaceDied(prev, next)) onNamespaceDeath(rowsDead);
				return;
			}
			// A teardown names the notebook and the session that died. The snapshot above
			// usually says the same a beat later; answering both is harmless.
			if (ev.type === 'kernel:shutdown') {
				const rel = typeof ev.nb === 'string' ? toWorkspaceRel(workspace, ev.nb) : null;
				onNamespaceDeath(varsNamespace !== null && shutdownEnds(varsNamespace, rel, ev.session_id));
				return;
			}
			// A FOREIGN variables-wipe emptied a namespace that is still alive, so the rows
			// are re-read rather than cleared (a wipe keeps imports, functions and a
			// Databricks session). Our own wipe carries our `originId` and re-reads itself.
			// Which notebook the rows describe decides it when they describe one; otherwise
			// the same fail-open rule a foreign run uses.
			if (ev.type === 'kernel:variables-wiped') {
				if (ev.originId === originId) return;
				const nb = (ev as { nb?: unknown }).nb;
				const rel = typeof nb === 'string' ? toWorkspaceRel(workspace, nb) : null;
				const touches =
					varsNamespace && rel
						? rel.replace(/\\/g, '/') === varsNamespace.path.replace(/\\/g, '/')
						: foreignRunTouchesActiveNotebook(nb);
				if (touches) scheduleForeignVariablesRefresh();
				return;
			}
			// A run this tab did NOT initiate (an agent, or another tab) may load a
			// notebook into the kernel for the first time. Our own runs already refresh
			// via `onRunEnd`; this keeps the ACTIVE-notebook badge/inspector live too.
			// Both halves, exactly as `onRunEnd` does: a foreign run changes the kernel
			// AND the namespace, and refreshing only the badge left the inspector empty
			// for the whole session on a page that loaded before the agent booted the
			// kernel (the mount-time inspect is a one-shot with nothing to read yet).
			// The SET matches `onRunEnd`; the inspector half is COALESCED and SCOPED to
			// the active notebook, because a foreign run arrives once per cell of an
			// agent batch and the probe is a real kernel execution. `onRunEnd` is left
			// IMMEDIATE so a single interactive run's result lands as soon as it exists;
			// that is a deliberate choice, NOT a claim that the own path cannot burst -
			// a human bulk run (Run all / above / below / stale) drives `runCodeIds`
			// sequentially and so does still probe once per cell. That cost is known and
			// accepted: many of those probes short-circuit server-side once the next cell
			// has claimed the kernel (`inspectVariables` returns `busy` without executing),
			// though that is a race rather than a guarantee, and debouncing here too would
			// delay the ordinary single-run feedback the immediacy exists for.
			if (ev.type === 'run:end' && ev.originId !== originId) {
				refreshKernel();
				if (foreignRunTouchesActiveNotebook((ev as { nb?: unknown }).nb))
					scheduleForeignVariablesRefresh();
			}
			if (ev.type !== 'notebook:opened') return;
			if (ev.originId && ev.originId === originId) return;
			if (!ev.relPath) return;
			// An agent's open-or-create (and another tab's) may have just written a new
			// .ipynb, so the tree + git decorations are stale exactly as they are after
			// our own create — every new-file path here bumps this for the same reason.
			fsRefreshSignal++; // a new file on disk → refresh the tree + git decorations
			// focus:false is an AGENT declaring its working notebook — surface it as an
			// available tab, but never yank the user off the tab they are on. A human's
			// own open/create (focus:true, or the field absent on older events) focuses.
			if (ev.focus === false) surfaceFilePermanent(ev.relPath as string);
			else openFilePermanent(ev.relPath as string);
		});
		return () => {
			unsubscribe();
			if (foreignVarsTimer) clearTimeout(foreignVarsTimer);
		};
	});

	// ---- Command palette (Cmd/Ctrl+K) ---------------------------------------
	// The palette invokes notebook commands through the active notebook's
	// registered api (`dispatch` runs the same action the keyboard runs) and
	// app/kernel commands through these shell handlers. Notebook commands are
	// disabled while no notebook tab is active; the api is resolved at call time
	// (`notebookApis` is a plain Map, so the reactive gate is `activeNotebookPath`).
	function toggleTheme() {
		applyTheme(theme === 'dim' ? 'cellar-light' : 'dim');
	}
	function activeNotebookApi() {
		return (activeNotebookPath && notebookApis.get(activeNotebookPath)) || null;
	}
	const notebookCommandHandle = $derived(
		activeNotebookPath
			? {
					dispatch: (id: string) => activeNotebookApi()?.dispatch(id),
					runAll: () => activeNotebookApi()?.runAll(),
					clearAll: () => activeNotebookApi()?.clearAll(),
					formatAll: () => void activeNotebookApi()?.formatAll()
				}
			: null
	);
	const paletteCommands = $derived(
		buildCommands({
			notebook: notebookCommandHandle,
			offersConsolidateImports,
			app: {
				toggleTheme,
				toggleSidebar: () => (sidebarOpen = !sidebarOpen),
				openSettings: () => (settingsOpen = true),
				openSettingsJson,
				// The command palette acts on the ACTIVE notebook's kernel (empty path →
				// the server resolves to the active notebook).
				interruptKernel: () => interruptKernel(activeNotebookPath ?? ''),
				restartKernel: () => restartKernel(activeNotebookPath ?? ''),
				newNotebook,
				consolidateImports,
				exportModule: exportPy
			}
		})
	);

	// Open (toggle) the palette on the registry's `command-palette` binding, from
	// anywhere in the app. Handled here, not in LiveNotebook, because the palette is
	// shell-level and must open even with no notebook focused. Capture phase so it
	// beats CodeMirror; it defers to another open modal (e.g. Settings) which owns
	// the keyboard while up.
	onMount(() => {
		const bindsFor = (id: string) => shortcuts.list.find((s) => s.id === id)?.keys ?? [];
		function onKey(e: KeyboardEvent) {
			const chord = chordFromEvent(e);
			if (!chord) return;
			// Cmd/Ctrl+S saves the active TAB instead of Chrome's "Save page as…" —
			// the active notebook, or the active file tab through its registered
			// handle. Shell-level (like the palette) so it fires even with focus
			// inside a CodeMirror editor — capture phase runs before the editor's own
			// keymap. Owning BOTH kinds here is what makes the shortcut view-agnostic:
			// FileTab used to bind it on its editor, which is `display:none` under a
			// rendered preview (the default view for `.html`), so the keystroke
			// reached the browser's save dialog and a dirty document went unsaved. A
			// modal owns the keyboard while up. A keystroke inside the preview's
			// sandboxed iframe never reaches this document at all — the price of the
			// opaque-origin isolation, and the one case no parent handler can serve.
			if (bindsFor('save-notebook').includes(chord)) {
				if (document.querySelector('.modal-open')) return;
				const fileApi = activeTab && !activeTabIsNotebook ? fileTabApis.get(activeTab.path) : null;
				if (!activeTabIsNotebook && !fileApi) return; // image tab / nothing open
				e.preventDefault();
				e.stopPropagation();
				if (activeTabIsNotebook) saveActiveNotebook();
				else fileApi?.requestSave();
				return;
			}
			// Open the find bar (P5: this INTERCEPTS the browser's native Ctrl/Cmd+F -
			// `open-find` is bound to `Mod-f` - and opens cellar Search instead; the
			// `Mod-Shift-f` chord also lands here). Shell-level so it fires with focus
			// inside an editor, and only when a notebook is active - a plain file tab
			// has nothing to find across cells, so Ctrl+F falls through to the browser
			// there. A modal likewise owns the keyboard while up. `preventDefault` is
			// what suppresses native find; `openFindBar` re-seeds when already open
			// (a repeat Ctrl+F) rather than closing.
			if (bindsFor('open-find').includes(chord)) {
				if (!activeTabIsNotebook || document.querySelector('.modal-open')) return;
				e.preventDefault();
				e.stopPropagation();
				openFindBar();
				return;
			}
			// Jump to the running cell, from anywhere. Shell-level for the reason the
			// registry entry gives: the spinner that does this by pointer lives inside
			// a tab and is out of the Tab order, and this must fire with no tab and no
			// notebook focused. It reaches the SAME `jumpToRunningCell` the spinner
			// click does rather than a second implementation, so the tab switch, the
			// `tick` and the notebook's own reveal/scroll conventions are identical.
			// With nothing running there is no target, and the keystroke is not ours:
			// it falls through untouched. A modal owns the keyboard while up.
			if (bindsFor('jump-to-running-cell').includes(chord)) {
				if (document.querySelector('.modal-open')) return;
				const target = jumpTargetTabId;
				if (!target) return;
				e.preventDefault();
				e.stopPropagation();
				jumpToRunningCell(target);
				return;
			}
			if (!bindsFor('command-palette').includes(chord)) return;
			if (!paletteOpen && document.querySelector('.modal-open')) return; // another modal owns the keyboard
			e.preventDefault();
			e.stopPropagation();
			paletteOpen = !paletteOpen;
		}
		window.addEventListener('keydown', onKey, true);
		return () => window.removeEventListener('keydown', onKey, true);
	});

	// Print safety under virtualization (Search P5). Force every cell to mount
	// before the browser snapshots for print/PDF, then restore windowing after.
	// `flushSync` makes the un-windowed render land synchronously inside the
	// `beforeprint` handler, before the print engine reads the DOM.
	onMount(() => {
		function onBeforePrint() {
			printing = true;
			flushSync();
		}
		function onAfterPrint() {
			printing = false;
		}
		window.addEventListener('beforeprint', onBeforePrint);
		window.addEventListener('afterprint', onAfterPrint);
		return () => {
			window.removeEventListener('beforeprint', onBeforePrint);
			window.removeEventListener('afterprint', onAfterPrint);
		};
	});

	// Brief "Saved" confirmation for a Cmd/Ctrl+S save. Fades out on its own.
	let savedToast = $state(false);
	let savedTimer: ReturnType<typeof setTimeout>;
	function showSavedToast() {
		savedToast = true;
		clearTimeout(savedTimer);
		savedTimer = setTimeout(() => (savedToast = false), 1400);
	}
	async function saveActiveNotebook() {
		const api = activeNotebookApi();
		if (!api) return;
		if (await api.save()) showSavedToast();
	}
</script>

<div class="flex h-screen flex-col overflow-hidden bg-base-200 text-base-content">
	<Navbar
		{tabs}
		{activeTabId}
		{tabRunState}
		{sidebarOpen}
		kernelInfo={displayKernel}
		canSaveAsPy={!!activeNotebookPath}
		canConvertToIpynb={activeNotebookIsPy}
		{converting}
		canExportHtml={!!activeNotebookPath}
		canRunActions={!!activeNotebookPath}
		canCheckpoint={!!activeNotebookPath}
		canHideCode={!!activeNotebookPath}
		hideAllCode={activeHideAllCode}
		followRunningCell={followRunningCell}
		virtualizeCells={virtualizeCells}
		virtualizeForced={virtualizeForced}
		onSelectTab={selectTab}
		onJumpToRunningCell={jumpToRunningCell}
		onCloseTab={closeTab}
		onPromoteTab={promoteTab}
		onReorderTabs={reorderTabs}
		onToggleSidebar={() => (sidebarOpen = !sidebarOpen)}
		onSaveAsPy={openSaveAsPy}
		onConvertToIpynb={convertToIpynb}
		onExportHtml={exportHtml}
		onRunStale={runStaleActive}
		onFormatAll={formatAllActive}
		canFormat={!!activeNotebookPath && activeNotebookLanguage === 'python'}
		onRunAbove={runAboveActive}
		onRunBelow={runBelowActive}
		onCheckpointNow={checkpointNow}
		onUndoAgent={undoLastAgentAction}
		onToggleHideAllCode={toggleHideAllCode}
		onToggleFollowRunningCell={toggleFollowRunningCell}
		onToggleVirtualizeCells={toggleVirtualizeCells}
		onOpenSettings={() => (settingsOpen = true)}
	/>

	<div class="flex min-h-0 flex-1">
		{#if sidebarOpen}
			<div class="shrink-0 border-r border-base-300" style="width: {sidebarWidth}px">
				<Sidebar
					cells={activeCells}
					searchCache={activeSearchCache}
					foldedIds={activeFolds?.foldedIds ?? EMPTY_FOLDS}
					foldCounts={activeFolds?.folding?.counts ?? {}}
					runningId={activeRunState?.runningId ?? null}
					queued={activeRunState?.queued ?? EMPTY_QUEUED}
					onToggleFold={toggleActiveFold}
					onCollapseAllFolds={collapseAllActiveFolds}
					onExpandAllFolds={expandAllActiveFolds}
					headingNumbers={activeNumbering?.numbers ?? EMPTY_NUMBERS}
					numberingLevels={activeNumbering?.levels ?? EMPTY_LEVELS}
					onToggleNumberingLevel={toggleActiveNumberingLevel}
					{mcp}
					kernelInfo={displayKernel}
					{kernelCards}
					{openNotebooks}
					{maxKernels}
					{variables}
					{varsLoading}
					{varsError}
					{activeFilePath}
					{revealRequest}
					{activeNotebookPath}
					{fsRefreshSignal}
					nbdev={data.nbdev}
					{showVariablesSection}
					{hiddenSections}
					onSetSectionHidden={setSidebarSectionHidden}
					onRefreshVars={refreshVariables}
					onRefreshKernel={refreshKernel}
					onInterruptKernel={interruptKernel}
					onRestartKernel={restartKernel}
					onShutdownKernel={shutdownKernel}
					onWipeKernel={wipeKernel}
					onInsertAndRun={canInsertAndRun}
					onDatabricksSessionChange={onDatabricksSessionChange}
					onOpenFile={openFile}
					onOpenFilePermanent={openFilePermanent}
					onFocusNotebook={selectTab}
					onOpenNotebook={openKernelNotebook}
					onScrollToCell={scrollToCell}
					onOpenFindBar={openFindBar}
					onFsChange={handleFsChange}
				/>
			</div>
			<!-- Drag handle to resize the sidebar (persisted width). -->
			<div
				class="relative w-1 shrink-0 cursor-col-resize bg-base-300/40 hover:bg-primary/50 {resizing ? 'bg-primary/60' : ''}"
				onpointerdown={startResize}
				role="separator"
				aria-orientation="vertical"
				aria-label="Resize sidebar"
				data-testid="sidebar-resizer"
			></div>
		{/if}

		<main bind:this={mainEl} class="relative min-w-0 flex-1 overflow-hidden">
			<!-- Floating find-in-page bar over the active notebook pane (Search P3),
			     parked in a band at the bottom of its toolbar (`findTop`).
			     Reads the active notebook's cells + shared search cache; every jump
			     routes to the active notebook's `jumpToCell` (mounts a windowed-out
			     match before scrolling). -->
			<FindBar
				open={findOpen}
				cells={activeCells}
				searchCache={activeSearchCache}
				seed={findSeed}
				reseedSignal={findReseed}
				onClose={closeFindBar}
				onJump={jumpToMatch}
				highlight={searchHighlight}
				top={findTop}
				right={findRight}
				bind:height={findHeight}
			/>
			<!-- Every open notebook stays mounted (editor + run state preserved),
			     just hidden. The default notebook and opened `.ipynb` files use the
			     same live component; each persists to its own file. -->
			<!-- The notebook sets each pane's `scroll-padding-top` to its pinned toolbar's
			     height, so a cell scrolled into view lands below the bar rather than under it. -->
			{#if notebookOpen}
				<div
					class="h-full overflow-y-auto {activeTabId === 'notebook' ? '' : 'hidden'}"
					role="tabpanel"
					id={tabPanelDomId('notebook')}
					aria-labelledby={tabDomId('notebook')}
				>
					<LiveNotebook
						path={canonicalNotebookRel}
						virtualize={effectiveVirtualize}
						showCodeRoot={showCodeRoot}
						active={activeTabId === 'notebook'}
						follow={followRunningCell}
						gitRefresh={fsRefreshSignal}
						onCellsChange={handleCellsChange}
						onFoldsChange={handleFoldsChange}
						onNumberingChange={handleNumberingChange}
						onHideAllCodeChange={handleHideAllCodeChange}
						onLanguageChange={handleLanguageChange}
						onRunStateChange={handleRunStateChange}
						onSelectionChange={handleSelectionChange}
						onNotice={showNotice}
						onModuleWritten={refreshFsTree}
						onExportModule={exportPy}
						onRegisterFolds={registerFolds}
						onRegisterNumbering={registerNumbering}
						onRegisterApi={registerNotebookApi}
						onRegisterSearchCache={registerSearchCache}
						onRunStart={onRunStart}
						onRunEnd={onRunEnd}
						onInterruptKernel={() => interruptKernel(canonicalNotebookRel)}
						onRestartKernel={() => restartKernel(canonicalNotebookRel)}
						onConsolidateImports={() => consolidateImports(canonicalNotebookRel)}
						consolidating={consolidatingPaths.has(canonicalNotebookRel)}
						onBlame={handleBlame}
						searchHighlight={searchHighlight}
					/>
				</div>
			{/if}

			{#each ipynbTabs as tab (tab.id)}
				<div
					class="h-full overflow-y-auto {activeTabId === tab.id ? '' : 'hidden'}"
					role="tabpanel"
					id={tabPanelDomId(tab.id)}
					aria-labelledby={tabDomId(tab.id)}
				>
					<LiveNotebook
						path={tab.path}
						virtualize={effectiveVirtualize}
						showCodeRoot={showCodeRoot}
						active={activeTabId === tab.id}
						follow={followRunningCell}
						gitRefresh={fsRefreshSignal}
						onCellsChange={handleCellsChange}
						onFoldsChange={handleFoldsChange}
						onNumberingChange={handleNumberingChange}
						onHideAllCodeChange={handleHideAllCodeChange}
						onLanguageChange={handleLanguageChange}
						onRunStateChange={handleRunStateChange}
						onSelectionChange={handleSelectionChange}
						onNotice={showNotice}
						onModuleWritten={refreshFsTree}
						onExportModule={exportPy}
						onRegisterFolds={registerFolds}
						onRegisterNumbering={registerNumbering}
						onRegisterApi={registerNotebookApi}
						onRegisterSearchCache={registerSearchCache}
						onRunStart={onRunStart}
						onRunEnd={onRunEnd}
						onInterruptKernel={() => interruptKernel(tab.path)}
						onRestartKernel={() => restartKernel(tab.path)}
						onConsolidateImports={() => consolidateImports(tab.path)}
						consolidating={consolidatingPaths.has(tab.path)}
						onBlame={handleBlame}
						searchHighlight={searchHighlight}
					/>
				</div>
			{/each}

			{#each fileTabs as tab (tab.id)}
				<div
					class="h-full {activeTabId === tab.id ? '' : 'hidden'}"
					role="tabpanel"
					id={tabPanelDomId(tab.id)}
					aria-labelledby={tabDomId(tab.id)}
				>
					<FileTab
						path={tab.path}
						onDirty={onFileDirty}
						gitRefresh={fsRefreshSignal}
						onBlame={handleBlame}
						onRegisterApi={registerFileTabApi}
					/>
				</div>
			{/each}

			{#each settingsTabs as tab (tab.id)}
				{@const scope = settingsScopeOf(tab.path)}
				{#if scope}
					<div
						class="h-full {activeTabId === tab.id ? '' : 'hidden'}"
						role="tabpanel"
						id={tabPanelDomId(tab.id)}
						aria-labelledby={tabDomId(tab.id)}
					>
						<SettingsJsonTab
							{scope}
							tabPath={tab.path}
							onDirty={onSettingsDirty}
							onRegisterApi={registerFileTabApi}
							onOpenSettingsUi={() => (settingsOpen = true)}
						/>
					</div>
				{/if}
			{/each}

			{#each imageTabs as tab (tab.id)}
				<div
					class="h-full {activeTabId === tab.id ? '' : 'hidden'}"
					role="tabpanel"
					id={tabPanelDomId(tab.id)}
					aria-labelledby={tabDomId(tab.id)}
				>
					<ImageTab path={tab.path} />
				</div>
			{/each}

			{#if tabsRestored && !activeTab}
				<!-- Empty state: no tab open (first-ever open, or all tabs closed). -->
				<div class="flex h-full flex-col items-center justify-center gap-4 text-center" data-testid="empty-state">
					<div class="text-5xl opacity-30">🍷</div>
					{#if canonicalNotebookError}
						<!--
							No "New notebook" button here: `newNotebook` always targets the CANONICAL
							path and `createNotebook` opens an existing file rather than overwriting
							it, so over a blank or corrupt `notebook.ipynb` it can only throw. The
							remedy is the explorer, and the reload is what makes it complete - this
							reason is a one-shot SSR fact (see above), so nothing here re-reads the
							file.

							The guidance below is DERIVED from the reason, and the split is a
							data-safety rule rather than copy: only `empty` may advise deleting or
							recreating this file, because it holds nothing. The other two hold the
							user's own bytes - the very bytes the reader refuses to overwrite - so
							they name a way forward that leaves the file alone (a DIFFERENT name via
							the explorer's New file) and send the repair itself outside Cellar.
						-->
						<div class="text-sm text-error" data-testid="canonical-notebook-error">
							Could not open <code class="font-mono">{canonicalNotebookRel}</code>: {canonicalNotebookError}
						</div>
						<p class="max-w-xs text-xs text-base-content/40" data-testid="canonical-notebook-guidance">
							{#if canonicalNotebookErrorReason === 'empty'}
								Open another notebook from the sidebar, or delete this file there, create it
								again, and reload the page.
							{:else if canonicalNotebookErrorReason === 'unparseable'}
								This file has content Cellar cannot parse, so it is left untouched. To work
								now, make a notebook under a different name with the file explorer's New
								file. To get this one back, repair or restore it outside Cellar (a text
								editor, or <code class="font-mono">git checkout</code>), then reload the
								page.
							{:else if canonicalNotebookErrorReason === 'unreadable'}
								Cellar could not read this file at all. To work now, make a notebook under a
								different name with the file explorer's New file. To get this one back, fix
								access to it, then reload the page.
							{:else}
								To work now, make a notebook under a different name with the file explorer's
								New file. To get this one back, repair it, then reload the page.
							{/if}
						</p>
					{:else}
						<div class="text-sm text-base-content/50">No notebook open</div>
						<p class="max-w-xs text-xs text-base-content/40">Open a file from the sidebar, or create a notebook for this workspace.</p>
						<button class="btn btn-sm btn-primary" onclick={newNotebook} data-testid="empty-open-notebook">New notebook</button>
					{/if}
				</div>
			{/if}
		</main>
	</div>

	<!-- Logs drawer: a resizable bottom console streaming server-side log lines. -->
	{#if logsOpen}
		<div
			class="h-1 shrink-0 cursor-row-resize bg-base-300/40 hover:bg-primary/50 {logsResizing ? 'bg-primary/60' : ''}"
			onpointerdown={startLogsResize}
			role="separator"
			aria-orientation="horizontal"
			aria-label="Resize logs"
			data-testid="logs-resizer"
		></div>
		<div class="shrink-0" style="height: {logsHeight}px">
			<LogsPanel open={logsOpen} onClose={toggleLogs} />
		</div>
	{/if}

	<footer class="flex items-center justify-between border-t border-base-300 bg-base-100 px-3 py-1 text-[11px] text-base-content/40">
		<div class="flex items-center gap-3">
			<button
				class="flex items-center gap-1 rounded px-1 hover:bg-base-300/50 hover:text-base-content/70 {logsOpen ? 'text-base-content/70' : ''}"
				onclick={toggleLogs}
				data-testid="logs-toggle"
				title="Toggle logs console"
			>
				<span>Logs</span>
				{#if logsUnseenErrors > 0}
					<span class="inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-error px-1 text-[9px] font-semibold leading-none text-error-content" data-testid="logs-unseen">{logsUnseenErrors > 99 ? '99+' : logsUnseenErrors}</span>
				{/if}
			</button>
			<span class="truncate">workspace: <span class="font-mono">{workspace}</span></span>
		</div>

		<!-- Git blame for the active tab (GitLens-style): a file's cursor line, or a
		     notebook's FOCUSED CELL; who last touched it and when, commit summary +
		     short SHA on hover. Hidden when there's no blame (no focused cell,
		     untracked file/notebook, or non-git) — EXCEPT when the reason is worth
		     saying: a file too big to blame reads as such, not as untracked. -->
		{#if isBlameUnavailable(activeBlame)}
			<span
				class="flex min-w-0 items-center gap-1 truncate text-base-content/55"
				title="This file is past the size limit for line-level git decorations, so blame and change bars are skipped"
				data-testid="blame-status"
			>
				<svg class="h-3 w-3 shrink-0 opacity-70" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><line x1="1.5" y1="12" x2="8" y2="12" /><line x1="16" y1="12" x2="22.5" y2="12" /></svg>
				<span class="truncate">too large for blame</span>
			</span>
		{:else if activeBlame}
			<span
				class="flex min-w-0 items-center gap-1 truncate text-base-content/55"
				title={activeBlame.notCommitted
					? 'Not committed yet'
					: `${activeBlame.shortSha} · ${activeBlame.summary}`}
				data-testid="blame-status"
			>
				<svg class="h-3 w-3 shrink-0 opacity-70" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><line x1="1.5" y1="12" x2="8" y2="12" /><line x1="16" y1="12" x2="22.5" y2="12" /></svg>
				<span class="truncate">
					{#if activeBlame.notCommitted}
						You, uncommitted
					{:else}
						{activeBlame.author}, {relativeTimeLong(activeBlame.authorTime)}
					{/if}
				</span>
			</span>
		{/if}

		<!-- Notebook counts, grouped at the right end: the multi-cell selection size
		     (only while there IS one) beside the cell count it is a fraction of. The
		     footer is where it belongs because a selection can reach far past the
		     viewport - under windowing most of its cells may have no DOM at all -
		     so anything rendered inside the notebook scrolls away from it. -->
		<div class="flex shrink-0 items-center gap-3">
			{#if activeSelectionCount > 1}
				<span class="font-mono text-primary" data-testid="selection-count" aria-live="polite">
					{activeSelectionCount} selected
				</span>
			{/if}
			<span class="font-mono">{activeCells.length} cells</span>
		</div>
	</footer>
</div>

<CommandPalette open={paletteOpen} commands={paletteCommands} onClose={() => (paletteOpen = false)} />

{#if savedToast}
	<div
		class="pointer-events-none fixed bottom-5 right-5 z-[60]"
		transition:fade={{ duration: 180 }}
		data-testid="saved-toast"
	>
		<div
			class="flex items-center gap-2 rounded-lg border border-base-300 bg-base-100 px-3 py-2 text-sm text-base-content shadow-lg"
		>
			<svg class="h-4 w-4 text-success" viewBox="0 0 20 20" fill="none" aria-hidden="true">
				<path
					d="M5 10.5l3.5 3.5L15 6.5"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
				/>
			</svg>
			Saved
		</div>
	</div>
{/if}

<Settings
	open={settingsOpen}
	{activeNotebookPath}
	{theme}
	{virtualizeCells}
	{virtualizeForced}
	{showCodeRoot}
	onClose={() => (settingsOpen = false)}
	onSetTheme={(t) => applyTheme(t)}
	onOpenJson={openSettingsJson}
	onToggleVirtualizeCells={toggleVirtualizeCells}
	onToggleShowCodeRoot={toggleShowCodeRoot}
	onVenvRebound={() => {
		// New interpreter → every live kernel was torn down, so the namespace is empty.
		// Drop the stale rows through the generation-bumping wipe: a probe in flight
		// would otherwise land after this and repopulate the inspector with the DEAD
		// interpreter's namespace, with only refreshKernel() following to correct it.
		wipeVariablesLocally();
		refreshKernel();
	}}
/>

<!-- Save as .py — jupytext/Databricks export with a format picker (Databricks default). -->
{#if saveAsPyOpen}
	<div class="modal modal-open" data-testid="save-as-py-modal">
		<div class="modal-box max-w-md">
			<h3 class="text-base font-semibold">Save notebook as .py</h3>
			<p class="mt-1 text-xs text-base-content/50">A jupytext text notebook — source only, no outputs. Ideal for git and Databricks.</p>

			<label class="mt-4 block text-xs font-medium text-base-content/70" for="save-as-py-format">Format</label>
			<select id="save-as-py-format" class="select select-bordered select-sm mt-1 w-full" bind:value={saveAsPyFormat} data-testid="save-as-py-format">
				<option value="databricks">Databricks source (# COMMAND / # MAGIC)</option>
				<option value="percent">Percent (# %%)</option>
			</select>

			<label class="mt-3 block text-xs font-medium text-base-content/70" for="save-as-py-name">File path</label>
			<input id="save-as-py-name" class="input input-bordered input-sm mt-1 w-full font-mono" bind:value={saveAsPyName} spellcheck="false" data-testid="save-as-py-name" />

			<div class="modal-action mt-5">
				<button class="btn btn-sm btn-ghost" onclick={() => (saveAsPyOpen = false)} disabled={saveAsPyBusy}>Cancel</button>
				<button class="btn btn-sm btn-primary" onclick={doSaveAsPy} disabled={saveAsPyBusy || !saveAsPyName.trim()} data-testid="save-as-py-confirm">
					{#if saveAsPyBusy}<span class="loading loading-spinner loading-xs"></span>{/if}
					Save
				</button>
			</div>
		</div>
		<button class="modal-backdrop" onclick={() => (saveAsPyOpen = false)} aria-label="Close">close</button>
	</div>
{/if}

<!-- Transient status line for app-level actions and refusals (auto-dismissing
     unless the caller marked it progress, and dismissable early either way).
     Keyed on the nonce, not on the text: repeating an action that was refused must
     re-show the toast, and re-rendering the same string would change nothing on
     screen. -->
{#if notices.message}
	{#key notices.seq}
		<div
			class="toast toast-end toast-bottom z-[100]"
			data-testid="app-notice"
			data-seq={notices.seq}
			data-sticky={notices.sticky}
		>
			<div class="alert alert-info cellar-notice max-w-md text-sm shadow-lg">
				<span class="min-w-0 break-words">{notices.message}</span>
				<button class="btn btn-ghost btn-xs btn-square" onclick={clearNotice} aria-label="Dismiss">✕</button>
			</div>
		</div>
	{/key}
{/if}

<style>
	.cellar-notice {
		animation: cellar-notice-in 200ms ease-out;
	}
	@keyframes cellar-notice-in {
		from {
			opacity: 0.3;
			transform: translateY(6px);
		}
		to {
			opacity: 1;
			transform: none;
		}
	}
	:global(.cellar-flash) {
		animation: cellar-flash 1.2s ease-out;
	}
	@keyframes cellar-flash {
		0% {
			box-shadow: 0 0 0 2px var(--color-primary, #7dd3fc);
		}
		100% {
			box-shadow: 0 0 0 2px transparent;
		}
	}
</style>
