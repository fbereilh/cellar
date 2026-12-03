<script lang="ts">
	import { onMount, setContext, tick, untrack } from 'svelte';
	import Databricks from '$lib/Databricks.svelte';
	import ChatPanel from '$lib/ChatPanel.svelte';
	import Environment from '$lib/Environment.svelte';
	import Checkpoints from '$lib/Checkpoints.svelte';
	import GitNotebooks from '$lib/GitNotebooks.svelte';
	import NbdevNotice from '$lib/NbdevNotice.svelte';
	import FileTreeNode from '$lib/FileTreeNode.svelte';
	import TreeEntryInput from '$lib/TreeEntryInput.svelte';
	import { kernelStatusLabel, kernelDotClass, formatMemory } from '$lib/kernelBadge';
	import { isOverKernelCap } from '$lib/kernelCap';
	import { DEFAULT_SECTION_ORDER, SECTION_LABELS, reconcileSectionOrder } from '$lib/sidebarSections';
	import { outlineRows as buildOutlineRows, sectionRunState, headingNumberPrefix } from '$lib/headings';
	import {
		searchNotebook,
		groupByCell,
		dedupeMatchesForDisplay,
		createSearchCache,
		DEFAULT_SEARCH_OPTS
	} from '$lib/search';
	import type { SearchCache } from '$lib/search';
	import { getUi, setUi } from '$lib/uiState';
	import { getUserSettingDefaultOn } from '$lib/userSettings';
	import {
		TREE_AUTO_REVEAL_KEY,
		expandAncestors,
		findTreeNode,
		pruneExpanded,
		remapExpanded,
		setExpanded as withExpanded
	} from '$lib/treeExpansion';
	import { makeIgnoredMatcher } from '$lib/gitIgnored';
	import type { Cell } from '$lib/server/types';
	import type { TreeNode } from '$lib/server/fstree';
	import type { GitStatusLetter } from '$lib/server/git';
	import type { KernelInfo, KernelCard } from '$lib/kernelBadge';
	import type { NbdevState } from '$lib/nbdev';
	import type { CellarFileOps, FileClipboard, NewEntry, FileDescriptor } from '$lib/fileOps';
	import { dropVerdict, parentDirOf, refusalIsWorthReporting, refusalMessage, type DropTargetRow } from '$lib/fileDrag';
	import { pasteSource, pasteTargetDir, uploadChunks } from '$lib/filePaste';
	import type { NotebookRef } from '$lib/types';

	/** A file/dir/root descriptor the context menu + selection act on. */
	type MenuNode = { type: 'file' | 'dir' | 'root'; path: string; name?: string; children?: TreeNode[] };
	/** The workspace tree payload from /api/fs/tree. */
	interface TreeRoot {
		name: string;
		root: string;
		tree: TreeNode[];
	}
	/** A kernel-namespace variable row (from the inspector probe). */
	interface VariableInfo {
		name: string;
		type?: string;
		shape?: string;
		preview?: string;
	}
	/** MCP connection info the shell load resolves. */
	interface McpInfo {
		url?: string | null;
		/** A project `.mcp.json` registers `cellar` right now. */
		projectConfigured?: boolean;
		/** Claude Code is on the allow-list, so every start repairs that entry. */
		projectManaged?: boolean;
		/** …but THIS instance was launched with `--no-mcp-config`, so it repairs nothing. */
		projectRepairPaused?: boolean;
	}
	/** A tab-impacting file-system change reported up to the shell. */
	interface FsChange {
		type: 'rename' | 'move' | 'delete';
		from?: string;
		path: string;
	}

	interface Props {
		cells: Cell[];
		/**
		 * The active notebook's per-cell search-text cache (owned by its LiveNotebook).
		 * Passed into the shared engine so a keystroke reuses each cell's lowercased
		 * text instead of re-folding it. Undefined until a notebook registers one - the
		 * search then falls back to a private cache so it still works.
		 */
		searchCache?: SearchCache;
		foldedIds?: Set<string>;
		foldCounts?: Record<string, number>;
		/** The active notebook's currently-running cell (from its own kernel), or null. */
		runningId?: string | null;
		/** The active notebook's queued cells (id → global queue position). */
		queued?: Record<string, number>;
		onToggleFold?: (key: string) => void;
		onCollapseAllFolds?: () => void;
		onExpandAllFolds?: () => void;
		/** fold key → display-only auto-number for that heading (e.g. "1", "2.3"). */
		headingNumbers?: Record<string, string>;
		/** Heading levels (1-6) currently rendered with an auto-number. */
		numberingLevels?: number[];
		/** Turn the auto-number for a heading level on or off. */
		onToggleNumberingLevel?: (level: number, on: boolean) => void;
		mcp?: McpInfo | null;
		/** The ACTIVE notebook's kernel — for the Databricks panel + variables label. */
		kernelInfo?: KernelInfo | null;
		/** One card per notebook (open tab or live kernel) for the Kernels section. */
		kernelCards?: KernelCard[];
		/**
		 * The shell's OPEN notebook tabs, in tab order — one row per entry in the Git
		 * section. Deliberately not `kernelCards`, which is a different set (it drops
		 * an open-but-unrun notebook that isn't active, and keeps a live kernel whose
		 * tab was closed); this section is about notebooks you have open, whether or
		 * not they have ever run.
		 */
		openNotebooks?: NotebookRef[];
		/** Soft cap on live kernels; past it the section warns (0 = disabled). */
		maxKernels?: number;
		variables?: VariableInfo[];
		/**
		 * Does the ACTIVE notebook have a Python namespace the inspector can report
		 * on? False for a Mojo notebook, whose every cell runs in a `mojo run`
		 * subprocess that contributes nothing to the kernel's `user_ns` - so the whole
		 * Variables SECTION is not rendered, header included, rather than left showing
		 * an empty table about a namespace the notebook cannot reach. Nothing is
		 * stranded by hiding it: the panel is a live view of the kernel and holds no
		 * state of its own.
		 *
		 * Only the RENDER is skipped - the persisted section ORDER is untouched, so the
		 * section returns to exactly its place when the notebook switches back.
		 *
		 * Defaults TRUE so the shell is the only thing that can hide it, and every
		 * other mount behaves exactly as before.
		 */
		showVariablesSection?: boolean;
		/**
		 * The sections the user chose to hide, and the setter the Sections menu
		 * calls. Owned by the shell (see `hiddenSections` in `+page.svelte`). A
		 * hidden section is not rendered, so it loads nothing, and it keeps its
		 * place in the saved order.
		 */
		hiddenSections?: readonly string[];
		onSetSectionHidden?: (key: string, hide: boolean) => void;
		varsLoading?: boolean;
		varsError?: string;
		onRefreshVars?: () => void;
		onRefreshKernel?: () => void;
		/** Per-notebook kernel controls; each takes that notebook's workspace-rel path. */
		onInterruptKernel?: (path: string) => void | Promise<void>;
		onRestartKernel?: (path: string) => void | Promise<void>;
		onShutdownKernel?: (path: string) => void | Promise<void>;
		onWipeKernel?: (path: string) => void | Promise<void>;
		onInsertAndRun?: ((source: string) => void) | null;
		onDatabricksSessionChange?: () => void;
		onOpenFile: (path: string) => void;
		onOpenFilePermanent: (path: string) => void;
		onFocusNotebook?: (id: string) => void;
		/**
		 * Open (or surface) a notebook by workspace-relative path - the Kernels
		 * section's row action. Deliberately path-keyed rather than tab-id keyed
		 * like `onFocusNotebook`: a kernel card exists for a notebook whose tab was
		 * CLOSED (its kernel is still alive and holding its namespace), which has no
		 * tab id to focus, and the whole point of the action is to give that kernel
		 * its notebook back.
		 */
		onOpenNotebook?: (path: string) => void;
		activeFilePath?: string | null;
		/**
		 * Reveal a file in the tree: open every folder above it, select it and
		 * scroll it into view (VS Code's `explorer.autoReveal`). The shell raises a
		 * new request - a fresh object, `n` bumped - whenever the active tab changes
		 * or a tab is clicked, and the sidebar honours it only while the person's
		 * "reveal the active file" setting is on. A prop rather than a method, so a
		 * sidebar that mounts later (it is unmounted while collapsed) still reveals
		 * the file that is active when it opens.
		 */
		revealRequest?: { path: string; n: number } | null;
		fsRefreshSignal?: number;
		onScrollToCell: (cellId: string, key?: string) => void;
		/** Open the floating find-in-page bar (Search P3) over the active notebook. */
		onOpenFindBar?: () => void;
		onFsChange?: (change: FsChange) => void;
		activeNotebookPath?: string | null;
		/** SSR-seeded nbdev project state - see `$lib/nbdev`. */
		nbdev?: NbdevState;
	}

	let {
		cells,
		searchCache,
		// The active notebook's collapsible-heading state, owned by its LiveNotebook.
		// The Outline is a second view of it, never a second copy: a chevron here
		// calls straight into the notebook's `toggleFold`.
		foldedIds = new Set(),
		foldCounts = {},
		// Live run/queue state of the active notebook, mapped onto heading sections
		// below so the Outline shows which section is executing / has queued cells.
		runningId = null,
		queued = {},
		onToggleFold,
		// Collapse/expand every heading section at once (the Outline header buttons).
		// Same shared fold state as `onToggleFold`, driven through the notebook.
		onCollapseAllFolds,
		onExpandAllFolds,
		// Display-only heading auto-numbers + the enabled levels, both owned by the
		// active notebook's LiveNotebook. The Outline shows the same numbers the cells
		// render and toggles the levels through the notebook, so the two never diverge.
		headingNumbers = {},
		numberingLevels = [],
		onToggleNumberingLevel,
		mcp = null,
		kernelInfo,
		kernelCards = [],
		openNotebooks = [],
		maxKernels = 8,
		variables,
		showVariablesSection = true,
		hiddenSections = [],
		onSetSectionHidden,
		varsLoading,
		varsError,
		onRefreshVars,
		onRefreshKernel,
		onInterruptKernel,
		onRestartKernel,
		onShutdownKernel,
		onWipeKernel,
		// Databricks: `spark` lives in the kernel, so a new kernel session epoch means
		// the session is gone. `onInsertAndRun` is null when no notebook is open.
		onInsertAndRun = null,
		onDatabricksSessionChange,
		onOpenFile,
		onOpenFilePermanent,
		onFocusNotebook,
		onOpenNotebook,
		activeFilePath = null,
		revealRequest = null,
		fsRefreshSignal = 0,
		onScrollToCell,
		onOpenFindBar,
		onFsChange,
		nbdev = { kind: 'none' },
		// The active notebook (workspace-relative path, or null). Drives the History
		// (checkpoints) panel, which is per-notebook.
		activeNotebookPath = null
	}: Props = $props();

	// ---- Persisted section collapse state -----------------------------------
	// Which foldable sections are open. All start expanded (agent panel collapsed),
	// then overridden by the persisted state on mount.
	const OPEN_KEY = 'cellar-sidebar-open';
	let open = $state<Record<string, boolean>>({ files: true, git: false, kernels: true, databricks: false, chat: false, environment: false, agent: false, outline: true, history: false, vars: true, search: false });
	function toggle(k: string) {
		open[k] = !open[k];
		persist(OPEN_KEY, open);
	}

	// The Databricks panel mounts the first time its section is opened and stays
	// mounted from then on (see `databricksSection`). A latch, never un-set.
	let databricksMounted = $state(false);
	$effect(() => {
		if (open.databricks) databricksMounted = true;
	});
	// Databricks component handle (bind:this) for the header's refresh button.
	let databricksComp = $state<{ refresh: () => void } | null>(null);

	// Same lazy-mount latch for the Chat panel: its status read spawns `claude
	// auth status` per account slot, which a user who never opens it never pays.
	let chatMounted = $state(false);
	let chatComp = $state<{ refresh: () => void } | null>(null);
	$effect(() => {
		if (open.chat) chatMounted = true;
	});

	// Same lazy-mount latch for the Environment panel: it spawns a python
	// subprocess to list packages, so a user who never opens it never pays for it.
	let environmentMounted = $state(false);
	// Component instance handles (bind:this). Typed structurally by the exported
	// methods the header buttons call.
	let environmentComp = $state<{ refresh: () => void } | null>(null);
	// The History (checkpoints) panel component, for its header's "Checkpoint now" +
	// refresh buttons. Mounted with the section (it's cheap: one metadata GET).
	let checkpointsComp = $state<{ refresh: () => void; checkpointNow: () => void } | null>(null);
	// The Git panel component, for its header's refresh button. Mounted only while
	// the section is open (like History): its data costs `git` subprocesses per code
	// root, which a user who keeps the section closed should not pay for.
	let gitComp = $state<{ refresh: () => void } | null>(null);
	$effect(() => {
		if (open.environment) environmentMounted = true;
	});

	// Live kernel count for the section header (feeds the §3.1 cap warning).
	// Counts only notebooks with a running kernel, not open-but-never-run tabs.
	const kernelCount = $derived(kernelCards.filter((c) => c.hasKernel).length);
	// Past the soft cap, each kernel being a full Python process (100s of MB with
	// pandas/pyspark) adds up — warn (never block). `maxKernels <= 0` disables it.
	const kernelsOverCap = $derived(isOverKernelCap(kernelCount, maxKernels));

	/**
	 * How loud a kernel card's notebook name reads. Three tones, in the order the
	 * row's own states go: an open notebook with a live kernel is ordinary text; an
	 * open one that has never run is the quietest (there is no process behind it);
	 * one whose tab is CLOSED sits between the two - its kernel is alive and its
	 * name is a real click target, so it must not read as disabled.
	 */
	function nameToneFor(card: KernelCard): string {
		if (!card.open) return 'text-base-content/70';
		return card.hasKernel ? '' : 'text-base-content/50';
	}
	// How many live kernels are executing right now — surfaced in the header so a
	// user managing many agents sees at a glance which/how many are working.
	const busyCount = $derived(kernelCards.filter((c) => c.hasKernel && c.info.status === 'busy').length);
	// Bulk-action target sets. The active (focused) notebook's kernel is protected
	// from the bulk shutdowns — you never lose the one you're looking at without an
	// explicit per-row shut down. Restart-all is a namespace wipe (process kept), so
	// it may include the active kernel.
	const liveKernels = $derived(kernelCards.filter((c) => c.hasKernel));
	const idleTargets = $derived(liveKernels.filter((c) => !c.active && c.info.status === 'idle'));
	const otherTargets = $derived(liveKernels.filter((c) => !c.active));
	// Per-card in-flight state so a card's controls disable + spinner while an
	// interrupt/restart/shutdown it fired is still resolving. Keyed by notebook path.
	let actingPaths = $state<Set<string>>(new Set());
	async function runKernelAction(path: string, action?: (p: string) => void | Promise<void>) {
		if (!action || actingPaths.has(path)) return;
		actingPaths = new Set(actingPaths).add(path);
		try {
			await action(path);
		} finally {
			const next = new Set(actingPaths);
			next.delete(path);
			actingPaths = next;
		}
	}
	// "Wipe variables" is destructive to in-memory state (the file is untouched), so
	// it takes a two-step inline confirm — clicking the eraser arms it on that one
	// row, a second click runs it. Only one row can be armed at a time.
	let confirmWipePath = $state<string | null>(null);
	async function runWipe(path: string) {
		confirmWipePath = null;
		await runKernelAction(path, onWipeKernel);
	}

	// A kernel card's human-readable resident memory, or null (hide) when it has no
	// live kernel or the reading is not yet sampled.
	function cardMemory(card: KernelCard): string | null {
		return card.hasKernel ? formatMemory(card.info.memoryRss) : null;
	}

	// ---- Bulk kernel actions (section-header menu) --------------------------
	// A denser Kernels list needs bulk control: shutting down idle kernels is the
	// memory-reclaim workhorse with many notebooks open. Each is a two-step confirm
	// (destructive), and fires the existing per-notebook handler across the target
	// set concurrently so each row shows its own acting spinner.
	let kernelMenuOpen = $state(false);
	// null | 'idle' | 'others' | 'restart' — which bulk action is awaiting confirm.
	let bulkConfirm = $state<string | null>(null);
	let bulkBusy = $state(false);
	function openKernelMenu() {
		kernelMenuOpen = !kernelMenuOpen;
		bulkConfirm = null;
	}
	function closeKernelMenu() {
		kernelMenuOpen = false;
		bulkConfirm = null;
	}
	async function runBulk(cards: KernelCard[], action?: (p: string) => void | Promise<void>) {
		if (!action || bulkBusy) return;
		bulkBusy = true;
		try {
			await Promise.all(cards.map((c) => runKernelAction(c.path, action)));
		} finally {
			bulkBusy = false;
			closeKernelMenu();
		}
	}

	// ---- Persisted section order (drag to reorder) --------------------------
	const ORDER_KEY = 'cellar-sidebar-order';
	let sectionOrder = $state([...DEFAULT_SECTION_ORDER]);

	/**
	 * Is this section rendered at all right now? Only the RENDER is skipped - the
	 * persisted ORDER above is untouched - so a section hidden for the active
	 * notebook comes back in exactly its place when it applies again, and a drag
	 * can never target one that is not on screen.
	 *
	 * The only rule today is the variable inspector on a Mojo notebook; the
	 * DECISION itself lives in `$lib/cellLanguage`'s `notebookHasPythonNamespace`
	 * and reaches here as a prop, so this is wiring rather than a second copy of it.
	 */
	function sectionApplies(key: string): boolean {
		return key === 'vars' ? showVariablesSection : true;
	}
	/** Is this section on screen: it applies AND the user has not hidden it. */
	function sectionShown(key: string): boolean {
		return sectionApplies(key) && !hiddenSections.includes(key);
	}
	const allHidden = $derived(sectionOrder.every((k) => !sectionShown(k)));

	// ---- Sections menu (choose which sections show) -------------------------
	// One menu, two ways in: the Sections button at the foot of the sidebar, and a
	// right-click on any section header (which adds "Hide <section>" on top). The
	// footer button never scrolls away and never hides, so even with every section
	// hidden the way back is on screen.
	let sectionsMenu = $state<{ x: number; y: number; fromBottom: boolean; key: string | null } | null>(null);
	let sectionsMenuEl = $state<HTMLDivElement | null>(null);
	function openSectionsMenuAt(e: MouseEvent, key: string) {
		e.preventDefault();
		sectionsMenu = { x: e.clientX, y: e.clientY, fromBottom: false, key };
	}
	function toggleSectionsMenu(e: MouseEvent) {
		if (sectionsMenu) {
			sectionsMenu = null;
			return;
		}
		const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
		// Opens upward from the footer button: its bottom edge sits just above it.
		sectionsMenu = { x: r.left, y: window.innerHeight - r.top + 4, fromBottom: true, key: null };
	}
	function closeSectionsMenu() {
		sectionsMenu = null;
	}
	function hideSection(key: string) {
		onSetSectionHidden?.(key, true);
		closeSectionsMenu();
	}
	// A right-click low on the screen would push the menu past the window edge, so
	// once it renders, pull it back inside. The footer menu opens upward already.
	$effect(() => {
		const el = sectionsMenuEl;
		const m = sectionsMenu;
		if (!el || !m || m.fromBottom) return;
		const r = el.getBoundingClientRect();
		const x = Math.max(4, Math.min(m.x, window.innerWidth - r.width - 4));
		const y = Math.max(4, Math.min(m.y, window.innerHeight - r.height - 4));
		if (x !== m.x || y !== m.y) sectionsMenu = { ...m, x, y };
	});
	$effect(() => {
		if (!sectionsMenu) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') closeSectionsMenu();
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	});

	// Persisted in the per-project UI-state store (port-independent), not
	// `localStorage` - see `$lib/uiState.js`.
	function persist(key: string, value: unknown) {
		setUi(key, value);
	}
	onMount(() => {
		const savedOpen = getUi<Record<string, boolean> | null>(OPEN_KEY, null);
		if (savedOpen && typeof savedOpen === 'object') open = { ...open, ...savedOpen };
		sectionOrder = reconcileSectionOrder(getUi<string[] | null>(ORDER_KEY, null));
	});

	// Native HTML5 drag-and-drop to reorder sections (no external library).
	let dragKey = $state<string | null>(null);
	let dropKey = $state<string | null>(null);
	let dropAfter = $state(false);
	function onSecDragStart(e: DragEvent, key: string) {
		dragKey = key;
		if (e.dataTransfer) {
			e.dataTransfer.effectAllowed = 'move';
			try {
				e.dataTransfer.setData('text/plain', key);
			} catch {}
		}
	}
	function onSecDragOver(e: DragEvent, key: string) {
		if (dragKey == null) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
		const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
		dropKey = key;
		dropAfter = e.clientY > r.top + r.height / 2;
	}
	function onSecDrop(e: DragEvent, key: string) {
		if (dragKey == null) return;
		e.preventDefault();
		reorderSection(dragKey, key, dropAfter);
		endSecDrag();
	}
	function endSecDrag() {
		dragKey = null;
		dropKey = null;
		dropAfter = false;
	}
	function reorderSection(from: string, to: string, after: boolean) {
		if (from === to) return;
		const arr = sectionOrder.filter((k) => k !== from);
		let idx = arr.indexOf(to);
		if (after) idx++;
		arr.splice(idx, 0, from);
		sectionOrder = arr;
		persist(ORDER_KEY, sectionOrder);
	}

	// ---- File tree ----------------------------------------------------------
	let treeRoot = $state<TreeRoot | null>(null);
	let treeError = $state('');
	// Per-file git status (VS Code-style decorations); {} when not a git repo.
	let gitFiles = $state<Record<string, GitStatusLetter>>({});
	// Git-ignored paths (VS Code-style greying); [] when not a git repo.
	let gitIgnored = $state<string[]>([]);
	// Current branch (or short SHA when detached); '' when not a git repo.
	let gitBranch = $state('');
	let gitDetached = $state(false);
	const ignoredMatcher = $derived(makeIgnoredMatcher(gitIgnored));
	// Loads overlap (a save refresh, then a file op). Only the newest one may
	// apply its answer: an older tree predates what the newer one will show.
	let treeLoad = 0;
	async function loadTree() {
		const load = ++treeLoad;
		try {
			const res = await fetch('/api/fs/tree');
			if (!res.ok) throw new Error('failed to list workspace');
			const next: TreeRoot = await res.json();
			if (load !== treeLoad) return;
			treeRoot = next;
			treeError = '';
			// A deleted folder's entry must not linger and pop a later folder of the
			// same name open; a reveal that arrived before this tree did gets its turn.
			expandedDirs = pruneExpanded(expandedDirs, next.tree);
			const pending = pendingReveal;
			const focus = pendingFocus;
			pendingReveal = null;
			pendingFocus = false;
			if (pending) revealInTree(pending, focus);
		} catch (err) {
			if (load !== treeLoad) return;
			treeError = String((err as Error)?.message ?? err);
		}
	}
	async function loadGit() {
		try {
			const res = await fetch('/api/fs/git');
			if (!res.ok) return;
			const body = await res.json();
			gitFiles = body.isRepo ? body.files : {};
			gitIgnored = body.isRepo ? (body.ignored ?? []) : [];
			gitBranch = body.isRepo ? (body.branch ?? '') : '';
			gitDetached = body.isRepo ? !!body.detached : false;
		} catch {
			gitFiles = {}; // degrade silently in a non-git workspace
			gitIgnored = [];
			gitBranch = '';
			gitDetached = false;
		}
	}
	// A hidden Files section loads nothing: the tree and its git decorations are
	// read only while it can be seen, and read afresh when it is shown again.
	const filesShown = $derived(!hiddenSections.includes('files'));
	function refreshFiles() {
		if (!filesShown) return;
		loadTree();
		loadGit();
	}
	// Starts TRUE so the mount-time load below is never doubled (`varsGateOpen`'s
	// idiom in `+page.svelte`). A plain `let`, so the effect tracks the gate alone.
	let filesWereShown = true;
	$effect(() => {
		const shown = filesShown;
		if (shown && !filesWereShown) refreshFiles();
		filesWereShown = shown;
	});
	// Refresh git decorations on: mount, manual refresh, saves (parent bumps
	// fsRefreshSignal), and window focus — matches how VS Code re-reads status.
	onMount(() => {
		refreshFiles();
		const onFocus = () => {
			if (filesShown) loadGit();
		};
		window.addEventListener('focus', onFocus);
		return () => window.removeEventListener('focus', onFocus);
	});
	let firstSignal = true;
	$effect(() => {
		fsRefreshSignal; // track
		if (firstSignal) {
			firstSignal = false;
			return;
		}
		refreshFiles();
	});

	// ---- Add project root to the kernel's sys.path (default ON) -------------
	// Lets a notebook in any subfolder `import` project modules (and the `.py`
	// module the nbdev-style export writes at the root). Persisted per workspace
	// server-side; the POST also applies it live to running kernels. Key kept in
	// sync with `$lib/server/projectRoot.ts`'s ADD_PROJECT_ROOT_KEY.
	const PROJECT_ROOT_KEY = 'cellar-add-project-root';
	let projectRootOnPath = $state(true);
	onMount(() => {
		projectRootOnPath = getUi<boolean>(PROJECT_ROOT_KEY, true);
	});
	async function toggleProjectRoot() {
		const next = !projectRootOnPath;
		projectRootOnPath = next; // optimistic
		setUi(PROJECT_ROOT_KEY, next); // persist + keep client cache coherent
		try {
			// Apply live to running kernels (server also re-persists — idempotent).
			await fetch('/api/kernel/project-root', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ enabled: next })
			});
		} catch {
			// Setting is already persisted; new/restarted kernels honor it regardless.
		}
	}

	// ---- File management (context menu, clipboard, inline rename/new) -------
	// A VS Code-style file explorer over the workspace tree. All mutations go
	// through the path-guarded /api/fs/op route; the tree + git decorations are
	// refreshed after each op, and tab impact (rename/move/delete) is reported up
	// via onFsChange so no tab is left pointing at a gone/moved file.
	let clipboard = $state<FileClipboard | null>(null);
	// Whether the current `clipboard` entry is confirmed on the SYSTEM clipboard
	// too (its path, as text). It is what lets a paste tell which copy is newer:
	// see `$lib/filePaste`'s `pasteSource`. `clipboardWrite` drops the answer of
	// a write that a later Cut/Copy has overtaken.
	let clipboardOnSystem = $state(false);
	let clipboardWrite = 0;
	let renaming = $state<string | null>(null); // relPath being renamed inline
	let newEntry = $state<NewEntry | null>(null);
	let selectedNode = $state<MenuNode | null>(null);

	// ---- Folder expansion + reveal -------------------------------------------
	// Which folders are open, by workspace-relative path. Owned here rather than
	// by each `FileTreeNode` so a reveal can open a whole ancestor chain; the rows
	// read their own membership through the `cellarFileOps` context. The rules
	// live in `$lib/treeExpansion`. Starts empty: folders start collapsed.
	let expandedDirs = $state<ReadonlySet<string>>(new Set());
	// A reveal that could not land yet because the tree does not hold the path
	// (still loading, or about to reload after the move/rename that produced it).
	// Tried ONCE against the next tree load, then dropped. Plain, not `$state`:
	// nothing renders from it.
	let pendingReveal: string | null = null;
	let filesBodyEl = $state<HTMLElement | null>(null);

	/**
	 * Reveal `path`: open its ancestors, select it, scroll its row into view.
	 * Focus is left where it is - the person clicked a TAB, and moving focus into
	 * the tree would take the keyboard away from the file they just switched to.
	 * Returns false when the tree does not hold the path.
	 */
	function revealInTree(path: string, focus = false): boolean {
		const node = findTreeNode(treeRoot?.tree, path);
		if (!node) return false;
		expandedDirs = expandAncestors(expandedDirs, path);
		selectedNode = { type: node.type, path: node.path, name: node.name };
		void tick().then(() => {
			const row = filesBodyEl?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`);
			row?.scrollIntoView({ block: 'nearest' });
			const active = document.activeElement;
			if (focus && (!active || active === document.body || filesBodyEl?.contains(active))) row?.focus();
		});
		return true;
	}

	/**
	 * Select an entry a file op just created (a paste or a duplicate), and focus
	 * it so the keyboard acts on it next. Focus moves only while it is still in
	 * the Files section or on nothing: a slow op must not pull the keyboard out
	 * of an editor the person moved to meanwhile. The tree reload that will hold
	 * the entry is usually still in flight, so the reveal waits for it when it must.
	 */
	let pendingFocus = false;
	function selectCreated(path: string) {
		pendingReveal = null;
		if (revealInTree(path, true)) return;
		pendingReveal = path;
		pendingFocus = true;
	}

	$effect(() => {
		const req = revealRequest;
		if (!req) return;
		// Untracked: the reveal reads and writes tree state, and the setting read
		// must not turn every later setting change into another reveal.
		untrack(() => {
			pendingReveal = null;
			pendingFocus = false;
			if (!getUserSettingDefaultOn(TREE_AUTO_REVEAL_KEY)) return;
			if (!revealInTree(req.path)) pendingReveal = req.path;
		});
	});
	let ctxMenu = $state<{ x: number; y: number; node: MenuNode } | null>(null);
	let deleteTarget = $state<{ type: string; path: string; name: string } | null>(null);
	let opError = $state('');

	// ---- Move by drag (drop a file/folder onto a folder) --------------------
	// The gesture is native HTML5 drag-and-drop, the idiom the sidebar's own
	// section reorder and the notebook's cell reorder already use - a drop ONTO a
	// target, which is what this is, rather than the tab strip's pointer-driven
	// insertion between wrapped rows. State lives here beside the clipboard
	// because the sidebar owns every file mutation; the rows read it through the
	// existing `cellarFileOps` context, which exists precisely so the recursive
	// tree need not drill props.
	//
	// The drop does NOT move anything by itself: it opens a confirmation, and the
	// move is committed only when that is accepted. A drag is far easier to
	// trigger by accident than cut-then-paste, especially while scrolling a long
	// tree.
	let dragging = $state<FileDescriptor | null>(null); // entry being dragged
	let dragOverPath = $state<string | null>(null); // folder row that ACCEPTS the drop
	let dragOverRoot = $state(false); // the tree's root area accepts the drop
	/**
	 * The last row the pointer was over that REFUSED the drop for a reason worth
	 * saying out loud, reported when the drag ends without a drop.
	 *
	 * It has to be reported from `dragend` rather than from the drop, because the
	 * drop never arrives: `preventDefault` on `dragover` is what MAKES an element
	 * a drop target, and calling it on a refused row would hand that row the
	 * "you may drop here" cursor - a lie about the very thing being refused. So
	 * the cursor stays honest (the native no-drop one, which is the platform's own
	 * clear refusal) and the REASON follows a beat later, rather than the gesture
	 * silently doing nothing.
	 *
	 * Retired as soon as the pointer really moves on, so a drag that ends anywhere
	 * else cannot be reported against a row it merely passed over - but NOT by the
	 * `dragleave` a drag-end fires over the row itself. See `fileDragLeave`.
	 */
	let lastRefusal = $state<{ path: string; message: string } | null>(null);
	// Escape abandons the drag. MEASURED in Chromium: the page gets no `keydown`
	// for it - the drag machinery consumes the key - and the drag ends with no
	// terminal `dragleave` over the row, while `keyup` lands AFTER `dragend`. So a
	// refusal is reported only for a real RELEASE over the refused row (see
	// `releasedOn`), and only after `ESCAPE_GRACE_MS`, during which an Escape in
	// either direction retracts it. A gesture the user called off is not a
	// mistake to report.
	const ESCAPE_GRACE_MS = 250;
	let dragCancelled = false;
	let releasedOn: string | null = null;
	let pendingReport: ReturnType<typeof setTimeout> | null = null;
	function cancelPendingReport() {
		if (pendingReport) clearTimeout(pendingReport);
		pendingReport = null;
	}
	$effect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== 'Escape') return;
			if (dragging) {
				dragCancelled = true;
				lastRefusal = null;
			}
			cancelPendingReport();
		};
		window.addEventListener('keydown', onKey, true);
		window.addEventListener('keyup', onKey, true);
		return () => {
			window.removeEventListener('keydown', onKey, true);
			window.removeEventListener('keyup', onKey, true);
			cancelPendingReport();
		};
	});
	let moveTarget = $state<{
		from: string;
		fromName: string;
		fromType: 'file' | 'dir';
		dest: string;
		destName: string;
	} | null>(null);

	// The folder a "new" / "paste" targets: a dir uses itself, a file its parent,
	// the tree root the workspace root ('').
	const targetDirFor = pasteTargetDir;

	async function runOp(payload: Record<string, unknown>) {
		opError = '';
		try {
			const res = await fetch('/api/fs/op', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(payload)
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(body?.message || 'operation failed');
			refreshFiles();
			return body as { path?: string };
		} catch (err) {
			opError = String((err as Error)?.message ?? err);
			return null;
		}
	}

	function openMenu(e: MouseEvent, node: MenuNode) {
		selectedNode = node;
		ctxMenu = { x: e.clientX, y: e.clientY, node };
	}
	function closeMenu() {
		ctxMenu = null;
	}
	// Escape dismisses the open context menu (click / scroll dismiss via backdrop).
	$effect(() => {
		if (!ctxMenu) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') closeMenu();
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	});
	// Escape dismisses either confirmation. A confirmation you cannot abandon from
	// the keyboard is the wrong shape for a dialog, and cancelling can only ever
	// be the SAFE direction for both of these - one deletes, the other moves.
	// (The context menu above uses the same idiom for the same reason.)
	$effect(() => {
		if (!moveTarget && !deleteTarget) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== 'Escape') return;
			e.stopPropagation();
			moveTarget = null;
			deleteTarget = null;
		};
		window.addEventListener('keydown', onKey, true);
		return () => window.removeEventListener('keydown', onKey, true);
	});

	function onRootContext(e: MouseEvent) {
		e.preventDefault();
		openMenu(e, { type: 'root', path: '', name: treeRoot?.name ?? '' });
	}

	function startNew(kind: 'file' | 'dir', node: MenuNode | null) {
		closeMenu();
		renaming = null;
		newEntry = { parentPath: targetDirFor(node), kind };
	}
	function cancelNew() {
		newEntry = null;
	}
	async function submitNew(name: string) {
		const entry = newEntry;
		newEntry = null;
		if (!entry) return;
		await runOp({ op: 'create', parent: entry.parentPath, name, kind: entry.kind });
	}

	function startRename(node: MenuNode) {
		closeMenu();
		newEntry = null;
		renaming = node.path;
	}
	function cancelRename() {
		renaming = null;
	}
	async function submitRename(path: string, name: string) {
		renaming = null;
		const res = await runOp({ op: 'rename', path, name });
		if (res?.path && res.path !== path) {
			// An open folder stays open (with its open subfolders) under its new name.
			expandedDirs = remapExpanded(expandedDirs, path, res.path);
			onFsChange?.({ type: 'rename', from: path, path: res.path });
		}
	}

	/**
	 * Hold a Cut/Copy. `onSystem` writes its path to the system clipboard too
	 * (the menu route). The keyboard route passes false: the browser's own
	 * `copy`/`cut` event that follows the keystroke writes it instead, see
	 * `onFilesClipboard`.
	 */
	function holdEntry(op: 'cut' | 'copy', node: MenuNode, onSystem: boolean) {
		closeMenu();
		clipboard = { op, path: node.path };
		clipboardOnSystem = false;
		const write = ++clipboardWrite;
		if (!onSystem) return;
		navigator.clipboard
			?.writeText(node.path)
			.then(() => {
				if (write === clipboardWrite) clipboardOnSystem = true;
			})
			.catch(() => {}); // unconfirmed: the explorer's own clipboard keeps first claim
	}
	const cutEntry = (node: MenuNode, onSystem = true) => holdEntry('cut', node, onSystem);
	const copyEntry = (node: MenuNode, onSystem = true) => holdEntry('copy', node, onSystem);

	/**
	 * Whether a clipboard event belongs to the Files section: focus is on one of
	 * its rows, not in an inline rename/new input. Chrome fires `copy`/`cut`/
	 * `paste` at the document body when focus is on a button rather than in
	 * editable content, so the event's own target cannot answer this.
	 */
	function filesHasFocus(): boolean {
		const el = document.activeElement as HTMLElement | null;
		return !!el && !!filesBodyEl?.contains(el) && el.tagName !== 'INPUT';
	}
	$effect(() => {
		const onClip = (e: ClipboardEvent) => {
			if (!filesHasFocus()) return;
			if (e.type === 'paste') onFilesPaste(e);
			else onFilesClipboard(e);
		};
		for (const t of ['copy', 'cut', 'paste'] as const) window.addEventListener(t, onClip);
		return () => {
			for (const t of ['copy', 'cut', 'paste'] as const) window.removeEventListener(t, onClip);
		};
	});

	/** The browser's `copy`/`cut` event after Cmd/Ctrl+C/X on a tree row: put the path on the system clipboard. */
	function onFilesClipboard(e: ClipboardEvent) {
		const held = clipboard;
		if (!held || held.path !== selectedNode?.path || !e.clipboardData) return;
		e.preventDefault();
		e.clipboardData.setData('text/plain', held.path);
		clipboardWrite++;
		clipboardOnSystem = true;
	}

	async function pasteEntry(node: MenuNode) {
		closeMenu();
		if (!clipboard) return;
		const dest = targetDirFor(node);
		const from = clipboard.path;
		if (clipboard.op === 'copy') {
			// A copy stays on the clipboard for repeat pastes.
			const res = await runOp({ op: 'copy', path: from, dest });
			if (res?.path) selectCreated(res.path);
			return;
		}
		const moved = await commitMove(from, dest);
		if (moved) {
			clipboard = null; // a cut is consumed
			selectCreated(moved);
		}
	}

	/** Copy an entry beside itself under the next free name (`utils copy.py`), and select the copy. */
	async function duplicateEntry(node: MenuNode) {
		closeMenu();
		const res = await runOp({ op: 'copy', path: node.path, dest: parentDirOf(node.path) });
		if (res?.path) selectCreated(res.path);
	}

	// ---- Paste from the system clipboard --------------------------------------
	// Files copied in Finder or another app, or a screenshot, arrive on the
	// browser's `paste` event as File objects. They are written through the
	// chunked `/api/fs/upload` route, which picks a free name the same way a
	// Copy/Paste does. A paste event is the only way to read them without a
	// permission prompt, which is why only Cmd/Ctrl+V reaches them and the menu's
	// Paste does not.
	let pasteProgress = $state('');

	async function uploadFile(dir: string, file: File): Promise<string> {
		const id = crypto.randomUUID().replace(/-/g, '');
		const chunks = uploadChunks(file.size);
		try {
			let path = '';
			for (let i = 0; i < chunks.length; i++) {
				const [start, end] = chunks[i];
				const last = i === chunks.length - 1;
				const q = new URLSearchParams({ dir, name: file.name, id, offset: String(start), last: last ? '1' : '0' });
				const res = await fetch(`/api/fs/upload?${q}`, {
					method: 'POST',
					headers: { 'content-type': 'application/octet-stream' },
					body: file.slice(start, end)
				});
				const body = await res.json().catch(() => ({}));
				if (!res.ok) throw new Error(body?.message || `could not paste ${file.name} (HTTP ${res.status})`);
				if (last) path = body.path;
			}
			return path;
		} catch (err) {
			const q = new URLSearchParams({ id });
			void fetch(`/api/fs/upload?${q}`, { method: 'DELETE' }).catch(() => {});
			throw err;
		}
	}

	async function pasteSystemFiles(node: MenuNode, data: DataTransfer) {
		closeMenu();
		opError = '';
		// A folder copied in Finder arrives as an entry with no readable bytes.
		const folder = Array.from(data.items ?? []).some(
			(item) => item.kind === 'file' && item.webkitGetAsEntry?.()?.isDirectory
		);
		if (folder) {
			opError = 'Folders copied in another app cannot be pasted here. Copy the files inside it instead.';
			return;
		}
		const files = Array.from(data.files);
		const dir = targetDirFor(node);
		let last = '';
		try {
			for (const [i, file] of files.entries()) {
				pasteProgress = files.length > 1 ? `Pasting ${file.name} (${i + 1} of ${files.length})…` : `Pasting ${file.name}…`;
				last = await uploadFile(dir, file);
			}
		} catch (err) {
			opError = String((err as Error)?.message ?? err);
		} finally {
			pasteProgress = '';
			refreshFiles();
		}
		if (last && !opError) selectCreated(last);
	}

	/** Cmd/Ctrl+V in the Files section. The most recent copy wins, see `pasteSource`. */
	function onFilesPaste(e: ClipboardEvent) {
		e.preventDefault();
		const node: MenuNode = selectedNode ?? { type: 'root', path: '' };
		const data = e.clipboardData;
		const source = pasteSource({
			cellar: clipboard != null,
			cellarOnSystemClipboard: clipboardOnSystem,
			osFiles: (data?.files.length ?? 0) > 0
		});
		if (source === 'cellar') void pasteEntry(node);
		else if (source === 'os' && data) void pasteSystemFiles(node, data);
		else opError = 'Nothing to paste. The clipboard holds no files this browser can read.';
	}

	/**
	 * THE one move commit, shared by cut/paste and by drag-and-drop, so the two
	 * gestures cannot drift about what a move does: the same path-guarded route,
	 * the same `onFsChange` so an open tab follows the file, the same refresh.
	 * The server is what decides the final name (it de-duplicates rather than
	 * clobbering), so the moved path is read back from its answer and returned.
	 */
	async function commitMove(from: string, dest: string): Promise<string | null> {
		const res = await runOp({ op: 'move', path: from, dest });
		if (!res?.path) return null;
		expandedDirs = remapExpanded(expandedDirs, from, res.path);
		onFsChange?.({ type: 'move', from, path: res.path });
		return res.path;
	}

	/** The row (or root area) a drag is over, in the shape the pure rule reads. */
	function dropRowFor(node: FileDescriptor | null): DropTargetRow {
		return node ? { type: node.type, path: node.path } : { type: 'root', path: '' };
	}

	function startFileDrag(node: FileDescriptor) {
		opError = '';
		dragging = node;
		dragOverPath = null;
		dragOverRoot = false;
		lastRefusal = null;
		dragCancelled = false;
		releasedOn = null;
		cancelPendingReport();
	}

	/**
	 * Returns whether the drop is on offer, so the row can set the native
	 * `dropEffect` - a refused target shows the no-drop cursor instead of reading
	 * as droppable. Only an ACCEPTING target is ever highlighted.
	 */
	function fileDragOver(node: FileDescriptor | null): boolean {
		const from = dragging?.path ?? null;
		releasedOn = null;
		const verdict = dropVerdict(from, dropRowFor(node));
		if (!verdict.ok) {
			// Whatever this row was, it is not the accepting one any more.
			if (node) {
				if (dragOverPath === node.path) dragOverPath = null;
			} else if (dragOverRoot) dragOverRoot = false;
			lastRefusal =
				from && !dragCancelled && refusalIsWorthReporting(verdict.reason)
					? { path: node ? node.path : '', message: refusalMessage(verdict.reason, baseName(from)) }
					: null;
			return false;
		}
		dragOverPath = node ? node.path : null;
		dragOverRoot = !node;
		lastRefusal = null;
		return true;
	}

	function fileDragLeave(node: FileDescriptor | null, genuine: boolean) {
		const path = node ? node.path : '';
		if (node) {
			if (dragOverPath === node.path) dragOverPath = null;
		} else {
			dragOverRoot = false;
		}
		// Only a REAL move to another element retires the refusal - see the
		// contract's own note: the browser also fires `dragleave` on the way to
		// `dragend`, and honouring that one discards the reason unreported.
		if (genuine && lastRefusal?.path === path) lastRefusal = null;
		if (!genuine && releasedOn === null) releasedOn = path;
	}

	/**
	 * A drop landed on a target the rule accepts: it ASKS rather than acts. A
	 * refused target is never armed to receive a drop at all (see `lastRefusal`),
	 * so a refusal that somehow reaches here must leave that record standing for
	 * `endFileDrag` to report rather than answering it a second way.
	 */
	function fileDrop(node: FileDescriptor | null) {
		const from = dragging;
		if (!from) return;
		const verdict = dropVerdict(from.path, dropRowFor(node));
		if (!verdict.ok) return;
		lastRefusal = null;
		endFileDrag();
		moveTarget = {
			from: from.path,
			fromName: baseName(from.path),
			fromType: from.type,
			dest: verdict.dest,
			destName: verdict.dest === '' ? (treeRoot?.name ?? 'the workspace root') : baseName(verdict.dest)
		};
	}

	/**
	 * The drag is over - dropped, cancelled, or abandoned. THE one place a refused
	 * drop is reported, so a reason can never be said twice or in two voices.
	 */
	function endFileDrag() {
		const report =
			lastRefusal && !dragCancelled && releasedOn === lastRefusal.path ? lastRefusal.message : null;
		lastRefusal = null;
		releasedOn = null;
		cancelPendingReport();
		if (report) {
			pendingReport = setTimeout(() => {
				pendingReport = null;
				opError = report;
			}, ESCAPE_GRACE_MS);
		}
		dragging = null;
		dragOverPath = null;
		dragOverRoot = false;
	}

	function baseName(p: string): string {
		const i = p.lastIndexOf('/');
		return i >= 0 ? p.slice(i + 1) : p;
	}

	async function doMove() {
		const t = moveTarget;
		moveTarget = null;
		if (!t) return;
		await commitMove(t.from, t.dest);
	}

	function askDelete(node: MenuNode) {
		closeMenu();
		deleteTarget = { type: node.type, path: node.path, name: node.name ?? '' };
	}
	async function doDelete() {
		const t = deleteTarget;
		deleteTarget = null;
		if (!t) return;
		const res = await runOp({ op: 'delete', path: t.path });
		if (res) onFsChange?.({ type: 'delete', path: t.path });
	}

	// Keyboard shortcuts while a tree node is focused/selected (ignored while an
	// inline rename/new input is being typed into).
	function onFilesKeydown(e: KeyboardEvent) {
		if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
		const n = selectedNode;
		if (!n || n.type === 'root') return;
		const meta = e.metaKey || e.ctrlKey;
		if (e.key === 'F2') {
			e.preventDefault();
			startRename(n);
		} else if (e.key === 'Delete' || e.key === 'Backspace') {
			e.preventDefault();
			askDelete(n);
		} else if (meta && (e.key === 'c' || e.key === 'C')) {
			copyEntry(n, false);
		} else if (meta && (e.key === 'x' || e.key === 'X')) {
			cutEntry(n, false);
		}
		// Cmd/Ctrl+V is the browser's `paste` event, `onFilesPaste`: only that
		// event carries files copied in another app.
	}

	// Shared file-ops surface for the recursive tree nodes (avoids prop-drilling
	// through FileTreeNode). Getters forward reactive $state so nodes stay live.
	setContext<CellarFileOps>('cellarFileOps', {
		get clipboard() {
			return clipboard;
		},
		get renaming() {
			return renaming;
		},
		get newEntry() {
			return newEntry;
		},
		get selectedPath() {
			return selectedNode?.path ?? null;
		},
		get drag() {
			return { path: dragging?.path ?? null, overPath: dragOverPath, overRoot: dragOverRoot };
		},
		openMenu,
		select: (node: FileDescriptor) => (selectedNode = node),
		isExpanded: (path: string) => expandedDirs.has(path),
		setExpanded: (path: string, isOpen: boolean) => (expandedDirs = withExpanded(expandedDirs, path, isOpen)),
		submitRename,
		cancelRename,
		submitNew,
		cancelNew,
		startDrag: startFileDrag,
		dragOver: fileDragOver,
		dragLeave: fileDragLeave,
		drop: fileDrop,
		endDrag: endFileDrag
	});

	// ---- Outline (the notebook's headings, nested by level) ------------------
	// Rows come from the same `headings.js` model the notebook renders from, and
	// carry the same fold keys - so every heading level gets a chevron here exactly
	// as it does in the notebook, a folded heading hides its subtree in both, and
	// the two can never disagree about what is collapsed.
	const outlineRows = $derived(buildOutlineRows(cells, foldedIds, foldCounts));
	// Membership set for the per-level numbering toggle (H1-H6 checkboxes).
	const numberingSet = $derived(new Set(numberingLevels));
	let numberingMenuOpen = $state(false);
	// Which heading section is running / has queued cells, from the live kernel
	// run-queue. Keyed by the same foldKey as the outline rows, so a row looks up
	// its own state directly. `running` wins a row's primary indicator; a queued
	// count can still show alongside (a section may run one cell with more pending).
	const sectionRun = $derived(sectionRunState(cells, runningId, new Set(Object.keys(queued))));

	// ---- Search (over cell content) -----------------------------------------
	// Backed by the shared, cached engine (`$lib/search`): P1 is source-only,
	// substring, case-insensitive, but returns EVERY match so we can show a real
	// total count and a per-cell count. The query is debounced ~120ms so typing
	// mid-word does not re-scan; the per-cell text cache (owned by the notebook,
	// or a private fallback) means a keystroke reuses each cell's lowercased text
	// instead of re-folding it.
	let query = $state('');
	let debouncedQuery = $state('');
	// Scope toggle: 'all' (source + rendered markdown + outputs + cell ids, the
	// default per the captain's Q1 decision - Search covers what the user sees, and
	// a cell's id is the handle its toolbar shows) or 'source' (raw code/markdown
	// source only, P1 behavior - so it matches no ids, exactly as it matches no
	// outputs).
	let searchScope = $state<'all' | 'source'>('all');
	const searchOpts = $derived({ ...DEFAULT_SEARCH_OPTS, scope: searchScope });
	// A private cache used until the active notebook registers its own (or when a
	// plain file tab is focused and there is no live notebook cache).
	const fallbackSearchCache = createSearchCache();
	$effect(() => {
		const q = query.trim();
		// Clear instantly when emptied (find-in-page feel); otherwise debounce.
		if (!q) {
			debouncedQuery = '';
			return;
		}
		const t = setTimeout(() => (debouncedQuery = q), 120);
		return () => clearTimeout(t);
	});
	const searchMatches = $derived(
		debouncedQuery
			? searchNotebook(cells, debouncedQuery, searchOpts, searchCache ?? fallbackSearchCache)
			: []
	);
	// A markdown cell is scanned in both raw source and rendered markdown for later
	// per-surface highlighting, so collapse the coinciding pair to one visible
	// occurrence before COUNTING (the raw match list is left untouched for callers
	// that highlight both surfaces).
	const displayMatches = $derived(dedupeMatchesForDisplay(searchMatches));
	const totalMatches = $derived(displayMatches.length);
	// One row per matching cell (navigation is to the cell), in document order,
	// each carrying its own match count.
	const matchGroups = $derived.by(() => {
		if (!displayMatches.length) return [];
		const typeOf = new Map(cells.map((c) => [c.id, c.cell_type]));
		return groupByCell(displayMatches, (id) => typeOf.get(id) ?? 'code');
	});

	// ---- Connect an agent (zero-config MCP) ---------------------------------
	// The recommended path is zero-config: `cellar` writes a project `.mcp.json`
	// so an agent opened in this repo auto-connects over the `cellar mcp` stdio
	// bridge (the port is discovered at runtime, never hardcoded). The one-time
	// manual registration and the raw Streamable-HTTP endpoint are secondary.
	const addCommand = 'claude mcp add cellar -- cellar mcp';
	// The other half of the story: a harness that does NOT read `.mcp.json`
	// (Codex reads `.codex/config.toml`) is wired up by Cellar's own verb, which
	// adds it to the workspace allow-list and merges into whatever file that
	// harness expects - kept in place from then on. See src/lib/server/harness.js.
	const harnessCommand = 'cellar harness add codex';
	// Config snippet for a generic MCP client pointed straight at the raw HTTP
	// endpoint (MCP Inspector, a custom SDK client). Demoted under "Advanced".
	const mcpSnippet = $derived(
		mcp?.url
			? JSON.stringify({ mcpServers: { cellar: { type: 'http', url: mcp.url } } }, null, 2)
			: ''
	);
	let advancedOpen = $state(false);
	let copied = $state(''); // 'add' | 'harness' | 'url' | 'snippet' | ''
	let copyTimer: ReturnType<typeof setTimeout>;
	async function copy(kind: string, textVal: string | null | undefined) {
		if (!textVal) return;
		try {
			await navigator.clipboard.writeText(textVal);
			copied = kind;
			clearTimeout(copyTimer);
			copyTimer = setTimeout(() => (copied = ''), 1400);
		} catch {}
	}
</script>

<!-- Section drag handle + collapse header, shared by every section. -->
{#snippet header(key: string, testid: string)}
	<button
		class="flex shrink-0 cursor-grab items-center px-1.5 py-2 text-base-content/25 hover:text-base-content/60 active:cursor-grabbing"
		draggable="true"
		oncontextmenu={(e) => openSectionsMenuAt(e, key)}
		ondragstart={(e) => onSecDragStart(e, key)}
		ondragend={endSecDrag}
		title="Drag to reorder section"
		aria-label="Drag to reorder section"
		data-testid="section-drag-{key}"
	>
		<svg class="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6" /><circle cx="15" cy="6" r="1.6" /><circle cx="9" cy="12" r="1.6" /><circle cx="15" cy="12" r="1.6" /><circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="18" r="1.6" /></svg>
	</button>
	<button class="flex flex-1 items-center gap-1.5 py-2 pr-2 text-left text-xs font-semibold uppercase tracking-wide text-base-content/60 hover:text-base-content" onclick={() => toggle(key)} oncontextmenu={(e) => openSectionsMenuAt(e, key)} data-testid={testid}>
		<svg class="h-3 w-3 transition-transform {open[key] ? 'rotate-90' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
		{SECTION_LABELS[key]}
	</button>
{/snippet}

{#snippet refreshBtn(onClick: (() => void) | undefined, title: string, loading = false, testid: string | undefined = undefined)}
	<button class="btn btn-ghost btn-xs btn-square mr-1 text-base-content/40" onclick={onClick} {title} aria-label={title} data-testid={testid}>
		{#if loading}
			<span class="loading loading-spinner loading-xs"></span>
		{:else}
			<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 15-6.7L21 8" /><path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-15 6.7L3 16" /><path d="M3 21v-5h5" /></svg>
		{/if}
	</button>
{/snippet}

<!-- ==== Section bodies ==================================================== -->

{#snippet filesSection()}
	<div class="flex items-center">
		{@render header('files', 'section-files')}
		<button
			class="btn btn-ghost btn-xs btn-square text-base-content/40"
			onclick={() => startNew('file', { type: 'root', path: '' })}
			title="New file"
			aria-label="New file"
			data-testid="files-new-file"
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /><path d="M12 12v6M9 15h6" /></svg>
		</button>
		<button
			class="btn btn-ghost btn-xs btn-square mr-1 text-base-content/40"
			onclick={() => startNew('dir', { type: 'root', path: '' })}
			title="New folder"
			aria-label="New folder"
			data-testid="files-new-folder"
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2z" /><path d="M12 11v6M9 14h6" /></svg>
		</button>
		{@render refreshBtn(refreshFiles, 'Refresh file tree')}
	</div>
	{#if open.files}
		<!-- The tree's ROOT drop area: dropping in the gaps between rows moves an
		     entry out to the workspace root. A row stops its own dragover from
		     bubbling here, so this only ever answers for the space around them. -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="px-2 pb-2 {dragOverRoot ? 'rounded bg-primary/10 ring-1 ring-primary/50' : ''}"
			oncontextmenu={onRootContext}
			onkeydown={onFilesKeydown}
			ondragover={(e) => {
				if (!dragging) return;
				if (!fileDragOver(null)) {
					if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
					return;
				}
				e.preventDefault();
				if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
			}}
			ondragleave={(e) => fileDragLeave(null, e.relatedTarget != null)}
			ondrop={(e) => {
				if (!dragging) return;
				e.preventDefault();
				fileDrop(null);
			}}
			data-testid="files-body"
			bind:this={filesBodyEl}
			data-drop-target={dragOverRoot || undefined}
		>
			{#if treeError}
				<p class="px-2 text-xs text-error">{treeError}</p>
			{:else if treeRoot}
				<div class="flex items-center gap-1.5 px-1 pb-1 text-[11px] text-base-content/40">
					<span class="truncate" title={treeRoot.root}>{treeRoot.name}</span>
					{#if gitBranch}
						<span
							class="flex min-w-0 shrink items-center gap-1 text-base-content/45"
							title={gitDetached ? `detached HEAD @ ${gitBranch}` : `branch: ${gitBranch}`}
							data-testid="git-branch"
						>
							<svg class="h-3 w-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="6" y1="3" x2="6" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" /></svg>
							<span class="truncate">{gitDetached ? `(${gitBranch})` : gitBranch}</span>
						</span>
					{/if}
				</div>
				{#if newEntry?.parentPath === ''}
					<TreeEntryInput depth={0} kind={newEntry.kind} onSubmit={submitNew} onCancel={cancelNew} />
				{/if}
				{#each treeRoot.tree as node (node.path)}
					<FileTreeNode {node} onOpen={onOpenFile} onOpenPermanent={onOpenFilePermanent} {gitFiles} {ignoredMatcher} activePath={activeFilePath} />
				{:else}
					{#if newEntry?.parentPath !== ''}
						<p class="px-2 text-xs text-base-content/40">empty workspace</p>
					{/if}
				{/each}
			{:else}
				<p class="px-2 text-xs text-base-content/40">loading…</p>
			{/if}
			{#if dragging && parentDirOf(dragging.path) !== ''}
				<div
					class="mt-1 rounded border border-dashed px-2 py-2 text-center text-[11px] {dragOverRoot ? 'border-primary/60 text-base-content/70' : 'border-base-300 text-base-content/45'}"
					data-testid="files-root-drop"
				>
					Drop here to move to {treeRoot?.name ?? 'the workspace root'}
				</div>
			{/if}
			{#if pasteProgress}
				<p class="mt-1 px-2 text-xs text-base-content/60" data-testid="files-paste-progress">{pasteProgress}</p>
			{/if}
			{#if opError}
				<p class="mt-1 px-2 text-xs text-error" data-testid="files-op-error">{opError}</p>
			{/if}
		</div>
		<label
			class="mx-2 mb-2 flex cursor-pointer items-center gap-2 border-t border-base-300 px-1 pt-2 text-[11px] text-base-content/60"
			title="Add the notebook's project root to its kernel's Python path (sys.path), so a notebook in any subfolder can import project modules."
		>
			<input
				type="checkbox"
				class="toggle toggle-xs toggle-primary"
				checked={projectRootOnPath}
				onchange={toggleProjectRoot}
				data-testid="project-root-toggle"
			/>
			<span>Project root on Python path</span>
		</label>
	{/if}
{/snippet}

{#snippet gitSection()}
	<div class="flex items-center">
		{@render header('git', 'section-git')}
		<!-- The refresh button is offered only while the panel is mounted: the section
		     is unmounted when collapsed, so there is nothing to refresh (and no stale
		     data to be refreshed) until it is open. -->
		{#if open.git}
			{@render refreshBtn(() => gitComp?.refresh(), 'Refresh git info')}
		{/if}
	</div>
	{#if open.git}
		<GitNotebooks bind:this={gitComp} notebooks={openNotebooks} {onFocusNotebook} {fsRefreshSignal} />
	{/if}
{/snippet}

<!-- One compact kernel row: a single notebook's kernel, dense enough that 10+
     stay scannable. A leading status dot (pulses when busy) + the notebook name
     (opens the notebook - surfacing its tab when it already has one) +
     hover/focus-revealed Interrupt / Restart (=wipe namespace) / Shut down
     (=free the process) icon buttons, each acting only on THIS notebook. A row
     exists for every open notebook (an unrun one reads "not started") and every
     live kernel whose tab was closed. -->
{#snippet kernelRow(card: KernelCard)}
	{@const acting = actingPaths.has(card.path)}
	{@const busy = card.info.status === 'busy'}
	{@const memory = cardMemory(card)}
	<!-- TWO LINES, and every control is ALWAYS VISIBLE - both deliberate, and both
	     answers to the same narrow-sidebar problem.

	     One line could not hold dot + name + closed chip + RSS + four 24px controls:
	     at the 180px minimum the row OVERFLOWED (a horizontal scrollbar under the
	     list, the chip painted over the RSS figure), and even at the 256px default
	     the name got 0-7px. So the name owns line 1 outright, and everything else -
	     the state words, the memory figure, the controls - sits on line 2, indented
	     under the name. Line 2 is `flex-wrap`, so where the meta and the controls do
	     not fit side by side the controls drop to their own line instead of
	     squeezing anything: the card grows a line, it never overflows.

	     The controls are NOT revealed on hover/focus. They used to sit at
	     `opacity-0` at rest - invisible but still hit-testable, so a click on the
	     empty end of a row fired Restart or Shut down. A floating hover-reveal was
	     tried to buy the name room and reverted after three rounds of the same
	     class (clickable while invisible, inert while visible at the transition
	     midpoint, overlap on hover-out, a spacer forcing a horizontal scrollbar).
	     Visibility here is a plain fact of the markup: a control is rendered, and
	     therefore both seen and clickable, or it is not rendered at all. Keep it
	     that way - no opacity, visibility or pointer-events toggling on these. -->
	<div
		class="rounded-md px-2 py-1 hover:bg-base-300/40 {busy ? 'bg-warning/5' : ''}"
		data-testid="kernel-card"
		data-nb-path={card.path}
	>
		<div class="flex items-center gap-2">
			<!-- Status dot — the at-a-glance signal. A busy kernel gets a ping halo so a
			     working notebook stands out across a long list. -->
			<span class="relative flex h-2 w-2 shrink-0" title="{kernelStatusLabel(card.info)}">
				{#if busy}<span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-warning opacity-60"></span>{/if}
				<span class="relative inline-flex h-2 w-2 rounded-full {kernelDotClass(card.info)}"></span>
			</span>
			<!-- THE CLICK TARGET IS THE NAME, NOT THE ROW — deliberately. The row also
			     carries four icon buttons, one of them destructive behind a two-step
			     confirm, so a row-level handler would have to be a `role="button"` div
			     with `stopPropagation` on every control (fragile: a control added later
			     silently inherits the open action), or an outer <button> wrapping them
			     (invalid markup, and a confusing tab order). The name button is `flex-1`,
			     so it spans line 1 beside the status dot.
			     One handler for both states: `onOpenNotebook` surfaces an already-open tab
			     and opens a closed one, so the row never duplicates a notebook and never
			     reloads the one you are already looking at. The accessible name is
			     explicit because the visible text is only a filename; the tooltip carries
			     the full PATH, which is what tells two same-named notebooks apart. -->
			<button
				class="flex min-w-0 flex-1 items-center gap-1.5 text-left text-sm hover:text-primary"
				onclick={() => onOpenNotebook?.(card.path)}
				title="{card.open ? 'Focus' : 'Open'} {card.path} — {card.open
					? kernelStatusLabel(card.info)
					: 'kernel running, tab closed'}"
				aria-label="{card.open ? 'Focus' : 'Open'} notebook {card.name}"
				data-testid="kernel-notebook"
			>
				<span class="min-w-0 truncate {busy ? 'font-medium' : ''} {nameToneFor(card)}">{card.name}</span>
				{#if card.active}<span class="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" title="active notebook"></span>{/if}
			</button>
		</div>
		<!-- Line 2, indented to the name (dot w-2 + gap-2). `min-h-6` holds the line
		     at the controls' height whichever state it is in, so a card does not
		     change height when its kernel starts or a confirm is armed. -->
		<div class="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-0.5 pl-4" data-testid="kernel-card-meta">
			{#if !card.open || memory || !card.hasKernel}
				<div class="flex min-w-0 items-center gap-2 text-[10px] text-base-content/40">
					{#if !card.open}<span class="shrink-0 uppercase tracking-wide text-base-content/35">closed</span>{/if}
					{#if !card.hasKernel}
						<!-- Open but never run: no process to control, just a muted state hint. -->
						<span class="shrink-0 uppercase tracking-wide text-base-content/35" data-testid="kernel-not-started">not started</span>
					{/if}
					{#if memory}
						<span
							class="shrink-0 tabular-nums text-[11px]"
							title="Kernel resident memory (RSS)"
							data-testid="kernel-memory"
						>
							{memory}
						</span>
					{/if}
				</div>
			{/if}
			{#if !card.hasKernel}
				<!-- Nothing to control. -->
			{:else if acting}
				<span class="loading loading-spinner loading-xs ml-auto shrink-0 text-base-content/50" data-testid="kernel-acting"></span>
			{:else if confirmWipePath === card.path}
				<!-- Two-step confirm for "wipe variables": armed on this row only. It wraps
				     onto as many lines as the sidebar width needs rather than overflow. -->
				<div class="ml-auto flex flex-wrap items-center justify-end gap-x-1.5 gap-y-1" data-testid="kernel-wipe-confirm">
					<span class="text-[11px] text-base-content/60">Wipe vars?</span>
					<!-- The two buttons wrap TOGETHER, so a narrow row never strands one alone. -->
					<div class="flex shrink-0 items-center gap-1">
						<button
							class="btn btn-warning btn-xs h-6 min-h-0 px-2"
							onclick={() => runWipe(card.path)}
							data-testid="kernel-wipe-vars-confirm"
						>
							Confirm
						</button>
						<button
							class="btn btn-ghost btn-xs h-6 min-h-0 px-2"
							onclick={() => (confirmWipePath = null)}
							data-testid="kernel-wipe-vars-cancel"
						>
							Cancel
						</button>
					</div>
				</div>
			{:else}
				<div class="ml-auto flex shrink-0 items-center gap-0.5" data-testid="kernel-controls">
					<button
						class="btn btn-ghost btn-xs btn-square h-6 min-h-0 w-6 text-base-content/55 hover:text-base-content"
						onclick={() => runKernelAction(card.path, onInterruptKernel)}
						title="Interrupt this kernel (stop the running cell)"
						aria-label="Interrupt {card.name}'s kernel"
						data-testid="kernel-interrupt"
					>
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" /></svg>
					</button>
					<button
						class="btn btn-ghost btn-xs btn-square h-6 min-h-0 w-6 text-base-content/55 hover:text-base-content"
						onclick={() => (confirmWipePath = card.path)}
						title="Clear this kernel's user variables from memory — keeps imports, functions/classes & any Databricks session; the kernel stays alive (no restart)"
						aria-label="Wipe {card.name}'s kernel variables"
						data-testid="kernel-wipe-vars"
					>
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20H7L3 16a1.5 1.5 0 0 1 0-2.1l8.4-8.4a1.5 1.5 0 0 1 2.1 0l5.9 5.9a1.5 1.5 0 0 1 0 2.1L13 20" /><path d="m7 20 6.5-6.5" /></svg>
					</button>
					<button
						class="btn btn-ghost btn-xs btn-square h-6 min-h-0 w-6 text-base-content/55 hover:text-base-content"
						onclick={() => runKernelAction(card.path, onRestartKernel)}
						title="Restart this kernel — wipe its namespace from memory (keeps the notebook)"
						aria-label="Restart {card.name}'s kernel"
						data-testid="kernel-restart"
					>
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 15-6.7L21 8" /><path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-15 6.7L3 16" /><path d="M3 21v-5h5" /></svg>
					</button>
					<button
						class="btn btn-ghost btn-xs btn-square h-6 min-h-0 w-6 text-error/65 hover:bg-error/10 hover:text-error"
						onclick={() => runKernelAction(card.path, onShutdownKernel)}
						title="Shut down this kernel — free its memory and remove it (starts fresh on next run)"
						aria-label="Shut down {card.name}'s kernel"
						data-testid="kernel-shutdown"
					>
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2v10" /><path d="M18.4 6.6a9 9 0 1 1-12.8 0" /></svg>
					</button>
				</div>
			{/if}
		</div>
	</div>
{/snippet}

<!-- One bulk-menu item: label + target count, opening a two-step inline confirm. -->
{#snippet bulkItem(key: string, label: string, hint: string, count: number, danger: boolean, run: () => void)}
	{#if bulkConfirm === key}
		<div class="rounded px-2 py-1.5 {danger ? 'bg-error/10' : 'bg-base-300/50'}">
			<p class="mb-1.5 text-[11px] leading-snug text-base-content/70">{hint}</p>
			<div class="flex gap-1.5">
				<button
					class="btn btn-xs flex-1 {danger ? 'btn-error' : 'btn-primary'}"
					onclick={run}
					disabled={bulkBusy}
					data-testid="kernel-bulk-{key}-confirm"
				>
					{#if bulkBusy}<span class="loading loading-spinner loading-xs"></span>{:else}Confirm{/if}
				</button>
				<button class="btn btn-ghost btn-xs flex-1" onclick={() => (bulkConfirm = null)} disabled={bulkBusy}>Cancel</button>
			</div>
		</div>
	{:else}
		<button
			class="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-base-300/50 disabled:opacity-40 {danger ? 'text-error/90' : ''}"
			onclick={() => (bulkConfirm = key)}
			disabled={count === 0 || bulkBusy}
			data-testid="kernel-bulk-{key}"
		>
			<span>{label}</span>
			<span class="shrink-0 rounded bg-base-content/10 px-1.5 text-[10px] tabular-nums text-base-content/60">{count}</span>
		</button>
	{/if}
{/snippet}

{#snippet kernelsSection()}
	<div class="flex items-center">
		{@render header('kernels', 'section-kernels')}
		{#if kernelCount > 0}
			<span
				class="badge badge-xs shrink-0 {kernelsOverCap ? 'badge-warning' : 'badge-neutral'}"
				title="{kernelCount} live kernel{kernelCount === 1 ? '' : 's'}{kernelsOverCap ? ` — over the soft cap of ${maxKernels}` : ''}"
				data-testid="kernel-count">{kernelCount}</span>
			{#if busyCount > 0}
				<span
					class="badge badge-xs shrink-0 gap-1 border-warning/40 bg-warning/15 text-warning"
					title="{busyCount} kernel{busyCount === 1 ? '' : 's'} running right now"
					data-testid="kernel-running-count">
					<span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-warning"></span>
					{busyCount}
				</span>
			{/if}
		{/if}
		{#if kernelCount > 0}
			<!-- Bulk-actions menu — valuable with many kernels; each item is a two-step
			     destructive confirm. The active notebook's kernel is protected from the
			     shutdowns (you never lose the one you're looking at without a per-row act). -->
			<div class="relative">
				<button
					class="btn btn-ghost btn-xs btn-square text-base-content/40 hover:text-base-content"
					onclick={openKernelMenu}
					title="Bulk kernel actions"
					aria-label="Bulk kernel actions"
					aria-expanded={kernelMenuOpen}
					data-testid="kernel-bulk-toggle"
				>
					<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" /></svg>
				</button>
				{#if kernelMenuOpen}
					<button
						class="fixed inset-0 z-10 cursor-default"
						aria-label="Close bulk kernel actions menu"
						tabindex="-1"
						onclick={closeKernelMenu}
					></button>
					<div
						class="absolute right-0 top-full z-20 mt-1 w-60 rounded-lg border border-base-300 bg-base-100 p-1.5 shadow-lg"
						data-testid="kernel-bulk-menu"
					>
						<p class="mb-1 px-2 pt-0.5 text-[11px] font-semibold text-base-content/50">Bulk actions</p>
						{@render bulkItem(
							'idle',
							'Shut down idle',
							`Shut down ${idleTargets.length} idle kernel${idleTargets.length === 1 ? '' : 's'} to reclaim memory (keeps the active notebook and any running kernel).`,
							idleTargets.length,
							true,
							() => runBulk(idleTargets, onShutdownKernel)
						)}
						{@render bulkItem(
							'others',
							'Shut down all others',
							`Shut down ${otherTargets.length} kernel${otherTargets.length === 1 ? '' : 's'}, keeping only the active notebook's.`,
							otherTargets.length,
							true,
							() => runBulk(otherTargets, onShutdownKernel)
						)}
						<div class="my-1 border-t border-base-300"></div>
						{@render bulkItem(
							'restart',
							'Restart all',
							`Restart ${liveKernels.length} kernel${liveKernels.length === 1 ? '' : 's'} — wipes every namespace (the notebooks and processes are kept).`,
							liveKernels.length,
							false,
							() => runBulk(liveKernels, onRestartKernel)
						)}
					</div>
				{/if}
			</div>
		{/if}
		{@render refreshBtn(onRefreshKernel, 'Refresh kernel status')}
	</div>
	{#if open.kernels}
		{#if kernelsOverCap}
			<!-- Warn-only past the soft cap: N Python processes with pandas/pyspark add
			     up fast. Never blocks a run — a run still lazily starts its kernel. -->
			<div
				class="mx-3 mb-2 flex items-start gap-1.5 rounded-lg border border-warning/40 bg-warning/10 p-2"
				data-testid="kernel-cap-warning">
				<svg class="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>
				<p class="text-[11px] leading-relaxed text-base-content/70">
					<span class="font-semibold text-base-content/80">{kernelCount} kernels running</span> — high memory use.
					Each is a full Python process; shut down ones you're done with to reclaim memory.
				</p>
			</div>
		{/if}
		<!-- Cellar runs one kernel PER notebook (lazy: started on that notebook's first
		     run). One compact row per notebook — every open tab (an unrun one reads
		     "not started"), plus any live kernel whose tab was closed. Scrolls past a
		     handful so a long list never crowds out the rest of the sidebar. -->
		<div class="max-h-64 space-y-0.5 overflow-y-auto px-2 pb-3" data-testid="kernels-body">
			{#each kernelCards as card (card.path)}
				{@render kernelRow(card)}
			{:else}
				<div class="mx-1 rounded-lg border border-dashed border-base-300 bg-base-100 p-2.5 text-[11px] leading-relaxed text-base-content/40" data-testid="kernel-empty">
					No notebooks open. Open a notebook and run a cell to start a kernel.
				</div>
			{/each}
		</div>
	{/if}
{/snippet}

{#snippet databricksSection()}
	<div class="flex items-center">
		{@render header('databricks', 'section-databricks')}
		{#if databricksMounted}
			{@render refreshBtn(() => databricksComp?.refresh?.(), 'Refresh Databricks status')}
		{/if}
	</div>
	<!-- Mounted lazily on first open, then kept mounted (hidden) so collapsing the
	     section does not throw away the connection state, the cluster list, or a
	     half-expanded catalog tree. Until then it costs nothing: its status probe
	     spawns a python subprocess, which a user who never opens this should not pay. -->
	{#if databricksMounted}
		<div class:hidden={!open.databricks}>
			<Databricks
				bind:this={databricksComp}
				visible={open.databricks}
				notebookPath={activeNotebookPath}
				kernelSessionId={kernelInfo?.session_id ?? null}
				{onInsertAndRun}
				onSessionChange={onDatabricksSessionChange}
				{onRestartKernel}
			/>
		</div>
	{/if}
{/snippet}

{#snippet chatSection()}
	<div class="flex items-center">
		{@render header('chat', 'section-chat')}
		{#if chatMounted}
			{@render refreshBtn(() => chatComp?.refresh?.(), 'Refresh chat account status')}
		{/if}
	</div>
	<!-- Mounted lazily on first open, then kept mounted (hidden) so collapsing the
	     section does not throw away a sign-in attempt in progress. Until then it
	     costs nothing: its status read spawns `claude auth status` per slot. -->
	{#if chatMounted}
		<div class:hidden={!open.chat}>
			<ChatPanel bind:this={chatComp} visible={open.chat} />
		</div>
	{/if}
{/snippet}

{#snippet environmentSection()}
	<div class="flex items-center">
		{@render header('environment', 'section-environment')}
		{@render refreshBtn(() => environmentComp?.refresh?.(), 'Refresh environment')}
	</div>
	<!-- Mounted lazily on first open, then kept mounted (hidden) so collapsing the
	     section does not throw away the loaded package list. Its data comes from a
	     python subprocess, which a user who never opens this should not pay for. -->
	{#if environmentMounted}
		<div class:hidden={!open.environment}>
			<Environment bind:this={environmentComp} />
		</div>
	{/if}
{/snippet}

{#snippet agentSection()}
	<div class="flex items-center">
		{@render header('agent', 'section-agent')}
	</div>
	{#if open.agent}
		<div class="px-3 pb-3" data-testid="agent-body">
			<!-- Lead: zero-config. A project .mcp.json registers `cellar`, so an agent
			     opened in this repo auto-connects with no setup.
			     The self-heal is a SEPARATE fact and only claimed when it is true:
			     `cellar harness remove claude` leaves the entry in place but takes the
			     harness off the allow-list, so the entry keeps working while nothing
			     checks it any more - and `cellar --no-mcp-config` pauses the repair for
			     THIS instance while the harness stays managed. Different causes, different
			     remedies. Promising a repair that will not happen is the
			     assert-more-than-was-verified defect, so each case says only its own. -->
			{#if mcp?.projectConfigured}
				<div class="flex items-start gap-1.5 rounded-lg border border-success/30 bg-success/10 p-2" data-testid="mcp-zeroconfig">
					<svg class="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
					<p class="text-[11px] leading-relaxed text-base-content/70">
						<span class="font-semibold text-base-content/80">Claude Code is wired up here.</span>
						{#if mcp?.projectRepairPaused}
							A <code class="font-mono text-[10px] text-primary">.mcp.json</code> here registers
							<code class="font-mono text-[10px]">cellar</code>, so Claude Code opened in this repo auto-connects.
							This instance was started with <code class="font-mono text-[10px]">--no-mcp-config</code>, so it is
							not checking or repairing that entry - restart without the flag to have it kept in place.
						{:else if mcp?.projectManaged}
							Cellar keeps a <code class="font-mono text-[10px] text-primary">.mcp.json</code> here - checked and
							repaired on every start - so Claude Code opened in this repo auto-connects.
						{:else}
							A <code class="font-mono text-[10px] text-primary">.mcp.json</code> here registers
							<code class="font-mono text-[10px]">cellar</code>, so Claude Code opened in this repo auto-connects.
							Cellar is not maintaining that entry - run
							<code class="font-mono text-[10px] text-primary">cellar harness add claude</code> to have it checked
							and repaired on every start.
						{/if}
					</p>
				</div>
			{:else}
				<div class="flex items-start gap-1.5 rounded-lg border border-base-300 bg-base-100 p-2" data-testid="mcp-zeroconfig">
					<svg class="mt-0.5 h-3.5 w-3.5 shrink-0 text-base-content/40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path d="M12 8h.01" /></svg>
					<p class="text-[11px] leading-relaxed text-base-content/60">
						No project <code class="font-mono text-[10px]">.mcp.json</code> registers
						<code class="font-mono text-[10px]">cellar</code> here. Register the agent once with the command below.
					</p>
				</div>
			{/if}

			<!-- One-time manual registration, from any project. -->
			<p class="pt-2.5 pb-1 text-[10px] uppercase tracking-wide text-base-content/40">Register once (any project)</p>
			<div class="flex items-center gap-1 rounded-lg border border-base-300 bg-base-100 p-1.5">
				<code class="min-w-0 flex-1 truncate px-1 font-mono text-xs text-primary" title={addCommand} data-testid="mcp-add-command">{addCommand}</code>
				<button
					class="btn btn-ghost btn-xs btn-square shrink-0 text-base-content/50 hover:text-base-content"
					onclick={() => copy('add', addCommand)}
					title="Copy command"
					aria-label="Copy command"
					data-testid="mcp-copy-add"
				>
					{#if copied === 'add'}
						<svg class="h-3.5 w-3.5 text-success" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
					{:else}
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
					{/if}
				</button>
			</div>

			<!-- Other harnesses read a DIFFERENT file: Codex reads .codex/config.toml
			     and ignores .mcp.json entirely, so "agent-ready" above is a claim
			     about Claude Code only. `cellar harness` is what covers the rest.
			     Known boundary: this row is STATIC copy - the registry that would
			     name the other harnesses (and say which are already configured) is
			     server-side and this panel carries no state for it, so the row
			     neither tracks a future HARNESSES entry nor hides once Codex is
			     wired up. Deliberate: the plumbing costs more than the row. -->
			<p class="pt-2.5 pb-1 text-[10px] uppercase tracking-wide text-base-content/40">Another harness</p>
			<p class="pb-1.5 text-[11px] leading-relaxed text-base-content/50">
				Codex and friends read their own config file, not
				<code class="font-mono text-[10px]">.mcp.json</code>. Run this in the project to wire one up:
			</p>
			<div class="flex items-center gap-1 rounded-lg border border-base-300 bg-base-100 p-1.5">
				<code class="min-w-0 flex-1 truncate px-1 font-mono text-xs text-primary" title={harnessCommand} data-testid="mcp-harness-command">{harnessCommand}</code>
				<button
					class="btn btn-ghost btn-xs btn-square shrink-0 text-base-content/50 hover:text-base-content"
					onclick={() => copy('harness', harnessCommand)}
					title="Copy command"
					aria-label="Copy command"
					data-testid="mcp-copy-harness"
				>
					{#if copied === 'harness'}
						<svg class="h-3.5 w-3.5 text-success" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
					{:else}
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
					{/if}
				</button>
			</div>

			<!-- Demoted: raw Streamable-HTTP endpoint for a generic MCP client. -->
			{#if mcp?.url}
				<button
					class="mt-2.5 flex w-full items-center gap-1 py-0.5 text-left text-[10px] uppercase tracking-wide text-base-content/40 hover:text-base-content/70"
					onclick={() => (advancedOpen = !advancedOpen)}
					data-testid="mcp-advanced-toggle"
				>
					<svg class="h-2.5 w-2.5 transition-transform {advancedOpen ? 'rotate-90' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
					Advanced · raw endpoint
				</button>
				{#if advancedOpen}
					<div data-testid="mcp-advanced-body">
						<p class="pt-1 pb-1.5 text-[11px] leading-relaxed text-base-content/50">
							For a generic MCP client (MCP Inspector, a custom SDK client) pointed straight at
							this instance's live Streamable-HTTP endpoint. The port changes every launch.
						</p>
						<div class="flex items-center gap-1 rounded-lg border border-base-300 bg-base-100 p-1.5">
							<code class="min-w-0 flex-1 truncate px-1 font-mono text-xs text-primary" title={mcp.url} data-testid="mcp-url">{mcp.url}</code>
							<button
								class="btn btn-ghost btn-xs btn-square shrink-0 text-base-content/50 hover:text-base-content"
								onclick={() => copy('url', mcp.url)}
								title="Copy MCP URL"
								aria-label="Copy MCP URL"
								data-testid="mcp-copy-url"
							>
								{#if copied === 'url'}
									<svg class="h-3.5 w-3.5 text-success" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
								{:else}
									<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
								{/if}
							</button>
						</div>

						<div class="mt-2 flex items-center justify-between">
							<span class="text-[10px] uppercase tracking-wide text-base-content/40">config snippet</span>
							<button class="btn btn-ghost btn-xs h-5 min-h-0 gap-1 px-1.5 text-[11px] font-normal text-base-content/50 hover:text-base-content" onclick={() => copy('snippet', mcpSnippet)} data-testid="mcp-copy-snippet">
								{copied === 'snippet' ? 'copied' : 'copy'}
							</button>
						</div>
						<pre class="mt-1 overflow-x-auto rounded-lg border border-base-300 bg-base-100 p-2 font-mono text-[11px] leading-relaxed text-base-content/70" data-testid="mcp-snippet">{mcpSnippet}</pre>
					</div>
				{/if}
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet outlineSection()}
	<div class="flex items-center">
		{@render header('outline', 'section-outline')}
		{#if open.outline && outlineRows.length}
			<!-- Per-level heading auto-numbering (display-only): a small gear opens
			     H1-H6 checkboxes. The numbers are computed from the heading structure
			     and prepended at render time, so nothing is written to any cell. -->
			<div class="relative">
				<button
					class="btn btn-ghost btn-xs btn-square {numberingLevels.length ? 'text-primary' : 'text-base-content/40'} hover:text-base-content"
					onclick={() => (numberingMenuOpen = !numberingMenuOpen)}
					title="Heading numbering"
					aria-label="Heading numbering"
					aria-expanded={numberingMenuOpen}
					data-testid="outline-numbering-toggle"
				>
					<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h3M4 12h3M4 17h3" /><path d="M11 6h9M11 12h9M11 18h9" /></svg>
				</button>
				{#if numberingMenuOpen}
					<!-- Click-away backdrop -->
					<button
						class="fixed inset-0 z-10 cursor-default"
						aria-label="Close heading numbering menu"
						tabindex="-1"
						onclick={() => (numberingMenuOpen = false)}
					></button>
					<div
						class="absolute right-0 top-full z-20 mt-1 w-44 rounded-lg border border-base-300 bg-base-100 p-2 shadow-lg"
						data-testid="outline-numbering-menu"
					>
						<p class="mb-1 px-1 text-[11px] font-semibold text-base-content/60">Auto-number headings</p>
						{#each [1, 2, 3, 4, 5, 6] as lvl}
							<label class="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-base-300/50">
								<input
									type="checkbox"
									class="checkbox checkbox-xs checkbox-primary"
									checked={numberingSet.has(lvl)}
									onchange={(e) => onToggleNumberingLevel?.(lvl, e.currentTarget.checked)}
									data-testid="numbering-level-{lvl}"
								/>
								<span class="text-base-content/40">{'#'.repeat(lvl)}</span>
								<span>Heading {lvl}</span>
							</label>
						{/each}
					</div>
				{/if}
			</div>
		{/if}
		{#if open.outline && outlineRows.length}
			<button
				class="btn btn-ghost btn-xs btn-square text-base-content/40 hover:text-base-content"
				onclick={() => onCollapseAllFolds?.()}
				title="Collapse all headings"
				aria-label="Collapse all headings"
				data-testid="outline-collapse-all"
			>
				<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6" /><path d="m18 8-6-6-6 6" /></svg>
			</button>
			<button
				class="btn btn-ghost btn-xs btn-square mr-1 text-base-content/40 hover:text-base-content"
				onclick={() => onExpandAllFolds?.()}
				title="Expand all headings"
				aria-label="Expand all headings"
				data-testid="outline-expand-all"
			>
				<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /><path d="m6 16 6 6 6-6" /></svg>
			</button>
		{/if}
	</div>
	{#if open.outline}
		<div class="px-2 pb-2" data-testid="outline-body">
			{#each outlineRows as item (item.key)}
				<div
					class="flex items-center rounded {item.folded ? 'bg-base-300/50' : ''}"
					style="margin-left: {item.depth * 12}px"
					data-testid="outline-row"
					data-folded={item.folded ? 'true' : undefined}
				>
					<button
						class="flex h-5 w-4 shrink-0 items-center justify-center text-base-content/40 hover:text-base-content"
						onclick={() => onToggleFold?.(item.key)}
						title={item.folded ? 'Expand section' : 'Collapse section'}
						aria-label={item.folded ? 'Expand section' : 'Collapse section'}
						aria-expanded={!item.folded}
						data-testid="outline-toggle"
						data-folded={item.folded ? 'true' : undefined}
					>
						<svg class="h-3 w-3 transition-transform {item.folded ? '' : 'rotate-90'}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
					</button>
					<button
						class="block min-w-0 flex-1 truncate rounded px-1 py-0.5 text-left text-xs hover:bg-base-300/60 {item.folded ? 'text-base-content/60' : 'text-base-content/80'}"
						onclick={() => onScrollToCell(item.cellId, item.key)}
						data-testid="outline-item"
						title={item.title}
					>
						{#if headingNumbers[item.key]}
							<span class="font-medium text-base-content/70" data-testid="outline-number">{headingNumberPrefix(headingNumbers[item.key])}</span>
						{:else}
							<span class="text-base-content/30">{'#'.repeat(item.level)}</span>
						{/if}
						{item.title}
					</button>
					{#if sectionRun.running.has(item.key)}
						<!-- A cell in this section is executing: the warning-hued spinner, tying
						     it to the in-cell running bar. Running wins the primary indicator; a
						     lingering queued count still shows beside it. -->
						<span
							class="mr-1 flex shrink-0 items-center gap-1 whitespace-nowrap text-[10px] text-warning"
							data-testid="outline-running"
							title="Running"
						>
							<span class="loading loading-spinner loading-xs h-3 w-3"></span>
							{#if sectionRun.queued[item.key]}<span class="text-base-content/50">· {sectionRun.queued[item.key]}</span>{/if}
						</span>
					{:else if sectionRun.queued[item.key]}
						<!-- One or more cells in this section are waiting in the kernel queue:
						     the quieter sibling of the running indicator (amber clock + count). -->
						<span
							class="mr-1 flex shrink-0 items-center gap-1 whitespace-nowrap text-[10px] text-base-content/60"
							data-testid="outline-queued"
							data-queued-count={sectionRun.queued[item.key]}
							title={`${sectionRun.queued[item.key]} ${sectionRun.queued[item.key] === 1 ? 'cell' : 'cells'} queued`}
						>
							<svg class="h-3 w-3 text-warning" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
							{sectionRun.queued[item.key]}
						</span>
					{/if}
					{#if item.folded}
						<span
							class="mr-1 shrink-0 whitespace-nowrap text-[10px] text-base-content/45"
							data-testid="outline-folded-count"
							title={item.hiddenCount > 0 ? `${item.hiddenCount} ${item.hiddenCount === 1 ? 'cell' : 'cells'} hidden` : 'section collapsed'}
						>
							…{item.hiddenCount > 0 ? ` ${item.hiddenCount}` : ''}
						</span>
					{/if}
				</div>
			{:else}
				<p class="px-2 text-xs text-base-content/40">no markdown headings</p>
			{/each}
		</div>
	{/if}
{/snippet}

{#snippet checkpointsSection()}
	<div class="flex items-center">
		{@render header('history', 'section-history')}
		<button
			class="btn btn-ghost btn-xs btn-square text-base-content/40 hover:text-base-content"
			onclick={() => checkpointsComp?.checkpointNow()}
			disabled={!activeNotebookPath}
			title="Snapshot the notebook now"
			aria-label="Checkpoint now"
			data-testid="checkpoint-now"
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14" /><path d="M12 5v14" /></svg>
		</button>
		{@render refreshBtn(() => checkpointsComp?.refresh(), 'Refresh checkpoints')}
	</div>
	{#if open.history}
		<Checkpoints bind:this={checkpointsComp} notebookPath={activeNotebookPath} />
	{/if}
{/snippet}

{#snippet varsSection()}
	<div class="flex items-center">
		{@render header('vars', 'section-vars')}
		{@render refreshBtn(onRefreshVars, 'Refresh variables', varsLoading, 'vars-refresh')}
	</div>
	{#if open.vars}
		<div class="px-2 pb-2" data-testid="vars-body">
			{#if varsError}
				<p class="px-2 text-xs text-error">{varsError}</p>
			{:else if variables?.length}
				<div class="overflow-x-auto">
					<table class="w-full text-left text-xs">
						<thead class="text-[10px] uppercase tracking-wide text-base-content/40">
							<tr>
								<th class="px-1 py-1 font-medium">name</th>
								<th class="px-1 py-1 font-medium">type</th>
								<th class="px-1 py-1 font-medium">shape</th>
							</tr>
						</thead>
						<tbody>
							{#each variables as v (v.name)}
								<tr class="border-t border-base-300/50 align-top" data-testid="var-row" title={v.preview}>
									<td class="px-1 py-1 font-mono font-medium text-primary">{v.name}</td>
									<td class="px-1 py-1 font-mono text-base-content/60">{v.type}</td>
									<td class="px-1 py-1 font-mono text-base-content/50">{v.shape}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{:else}
				<p class="px-2 text-xs text-base-content/40">no variables{kernelInfo?.started ? '' : ' (run a cell first)'}</p>
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet searchSection()}
	<div class="flex items-center">
		{@render header('search', 'section-search')}
	</div>
	{#if open.search}
		<div class="px-3 pb-3" data-testid="search-body">
			<div class="flex items-center gap-1.5">
				<label class="input input-sm input-bordered flex grow items-center gap-2">
					<svg class="h-3.5 w-3.5 text-base-content/40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" /></svg>
					<input type="text" class="grow text-xs" placeholder="search cells…" bind:value={query} data-testid="search-input" />
				</label>
				<!-- Open the floating find-in-page bar over the notebook (count + next/prev
				     navigation). The list below stays the "all matching cells" view. -->
				<button
					class="btn btn-sm btn-ghost btn-square shrink-0"
					title="Open the floating find bar (find in page)"
					aria-label="Open find bar"
					onclick={() => onOpenFindBar?.()}
					data-testid="open-find-bar"
				>
					<svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="6" x2="20" y2="6" /><line x1="4" y1="12" x2="14" y2="12" /><line x1="4" y1="18" x2="10" y2="18" /></svg>
				</button>
			</div>
			<div class="mt-1.5 flex items-center gap-1" role="group" aria-label="Search scope" data-testid="search-scope">
				<button
					class="btn btn-xs {searchScope === 'all' ? 'btn-primary' : 'btn-ghost'}"
					aria-pressed={searchScope === 'all'}
					title="Search source, rendered markdown, outputs, and cell ids"
					onclick={() => (searchScope = 'all')}
					data-testid="search-scope-all">All</button
				>
				<button
					class="btn btn-xs {searchScope === 'source' ? 'btn-primary' : 'btn-ghost'}"
					aria-pressed={searchScope === 'source'}
					title="Search code/markdown source only"
					onclick={() => (searchScope = 'source')}
					data-testid="search-scope-source">Source</button
				>
			</div>
			{#if debouncedQuery}
				<p class="px-1 pt-2 text-[11px] text-base-content/40" data-testid="search-count">
					{totalMatches} match{totalMatches === 1 ? '' : 'es'}{matchGroups.length
						? ` in ${matchGroups.length} cell${matchGroups.length === 1 ? '' : 's'}`
						: ''}
				</p>
				<div class="pt-1">
					{#each matchGroups as g (g.cellId)}
						<button class="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left hover:bg-base-300/60" onclick={() => onScrollToCell(g.cellId)} data-testid="search-result">
							<span class="badge badge-xs {g.cellType === 'markdown' ? 'badge-secondary' : g.cellType === 'raw' ? 'badge-ghost' : 'badge-primary'} badge-soft">{g.cellType === 'markdown' ? 'md' : g.cellType === 'raw' ? 'raw' : 'py'}</span>
							<span class="min-w-0 grow truncate font-mono text-xs text-base-content/70">{g.snippet}</span>
							{#if g.count > 1}
								<span class="badge badge-ghost badge-xs shrink-0 tabular-nums" data-testid="search-result-count" title="{g.count} matches in this cell">{g.count}</span>
							{/if}
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet sectionBody(key: string)}
	{#if key === 'files'}{@render filesSection()}
	{:else if key === 'git'}{@render gitSection()}
	{:else if key === 'kernels'}{@render kernelsSection()}
	{:else if key === 'databricks'}{@render databricksSection()}
	{:else if key === 'chat'}{@render chatSection()}
	{:else if key === 'environment'}{@render environmentSection()}
	{:else if key === 'agent'}{@render agentSection()}
	{:else if key === 'outline'}{@render outlineSection()}
	{:else if key === 'history'}{@render checkpointsSection()}
	{:else if key === 'vars'}{@render varsSection()}
	{:else if key === 'search'}{@render searchSection()}
	{/if}
{/snippet}

<aside class="flex h-full w-full flex-col overflow-hidden bg-base-200 text-base-content" data-testid="sidebar">
	<div class="flex-1 overflow-y-auto">
		<!-- Above the sections, not inside one: the nbdev hazard is a fact about the
		     WORKSPACE rather than about any notebook or panel, and a warning behind a
		     collapsed section is a warning nobody reads. Renders nothing at all unless
		     it applies, so a project that is not nbdev's pays no chrome. -->
		<NbdevNotice initial={nbdev} {fsRefreshSignal} />
		{#each sectionOrder as key (key)}
			{#if sectionShown(key)}
				<section
					class="relative border-b border-base-300 {dragKey === key ? 'opacity-40' : ''}"
					ondragover={(e) => onSecDragOver(e, key)}
					ondrop={(e) => onSecDrop(e, key)}
					data-testid="sidebar-section"
					data-section={key}
				>
					{#if dragKey != null && dropKey === key}
						<div class="pointer-events-none absolute left-0 right-0 z-10 h-0.5 bg-primary {dropAfter ? 'bottom-0' : 'top-0'}" data-testid="section-drop-indicator"></div>
					{/if}
					{@render sectionBody(key)}
				</section>
			{/if}
		{/each}
		{#if allHidden}
			<p class="px-4 py-6 text-center text-[11px] leading-relaxed text-base-content/45" data-testid="sidebar-all-hidden">
				Every section is hidden. Choose the ones to show from Sections below.
			</p>
		{/if}
	</div>
	<div class="flex shrink-0 items-center border-t border-base-300 px-1 py-1">
		<button
			class="btn btn-ghost btn-xs h-6 min-h-6 gap-1.5 px-1.5 text-[11px] font-normal {sectionsMenu?.fromBottom ? 'text-base-content' : 'text-base-content/55'} hover:text-base-content"
			onclick={toggleSectionsMenu}
			title="Choose which sections to show"
			aria-expanded={!!sectionsMenu?.fromBottom}
			data-testid="sidebar-sections-button"
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 17 2 2 4-4" /><path d="m3 7 2 2 4-4" /><path d="M13 6h8" /><path d="M13 12h8" /><path d="M13 18h8" /></svg>
			Sections
			{#if hiddenSections.length}
				<span class="text-base-content/40" data-testid="sidebar-hidden-count">· {hiddenSections.length} hidden</span>
			{/if}
		</button>
	</div>
</aside>

<!-- ==== Sections menu (which sections show) ============================== -->
{#if sectionsMenu}
	{@const menuKey = sectionsMenu.key}
	<!-- Backdrop: any click / right-click / scroll dismisses the menu. Escape is
	     the keyboard route out. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<div
		class="fixed inset-0 z-40"
		onclick={closeSectionsMenu}
		oncontextmenu={(e) => { e.preventDefault(); closeSectionsMenu(); }}
		onwheel={closeSectionsMenu}
	></div>
	<div
		bind:this={sectionsMenuEl}
		class="fixed z-50 min-w-48 rounded-md border border-base-300 bg-base-100 py-1 text-xs shadow-lg"
		style="left: {sectionsMenu.x}px; {sectionsMenu.fromBottom ? 'bottom' : 'top'}: {sectionsMenu.y}px"
		data-testid="sidebar-sections-menu"
	>
		{#if menuKey}
			{@render menuItem(`Hide ${SECTION_LABELS[menuKey]}`, 'sections-menu-hide', () => hideSection(menuKey))}
			{@render menuSep()}
		{/if}
		<p class="px-3 pb-0.5 pt-1 text-[11px] font-semibold text-base-content/50">Show sections</p>
		{#each sectionOrder as key (key)}
			<label class="flex cursor-pointer items-center gap-2 px-3 py-1 text-base-content/90 hover:bg-base-300/70">
				<input
					type="checkbox"
					class="checkbox checkbox-xs checkbox-primary"
					checked={!hiddenSections.includes(key)}
					onchange={(e) => onSetSectionHidden?.(key, !e.currentTarget.checked)}
					data-testid="sections-menu-toggle-{key}"
				/>
				<span class="truncate">{SECTION_LABELS[key]}</span>
				{#if !sectionApplies(key)}
					<span class="ml-auto pl-2 text-[10px] text-base-content/40" data-testid="sections-menu-na-{key}">not in this notebook</span>
				{/if}
			</label>
		{/each}
	</div>
{/if}

<!-- ==== File-tree context menu =========================================== -->
{#snippet menuItem(label: string, testid: string, action: () => void, danger = false, disabledReason = '')}
	<!-- A disabled item stays hoverable so its reason shows: `aria-disabled`, not `disabled`. -->
	<button
		class="flex w-full items-center px-3 py-1 text-left {disabledReason ? 'cursor-default text-base-content/35' : `hover:bg-base-300/70 ${danger ? 'text-error' : 'text-base-content/90'}`}"
		onclick={disabledReason ? undefined : action}
		aria-disabled={disabledReason ? 'true' : undefined}
		title={disabledReason || undefined}
		data-testid={testid}
	>
		{label}
	</button>
{/snippet}
{#snippet menuSep()}
	<div class="my-1 border-t border-base-300"></div>
{/snippet}

{#if ctxMenu}
	{@const node = ctxMenu.node}
	{@const pasteDisabled = clipboard ? '' : 'Nothing copied in Files. Press ⌘V or Ctrl+V to paste files copied in another app.'}
	<!-- Backdrop: any click / right-click / scroll dismisses the menu. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="fixed inset-0 z-40"
		onclick={closeMenu}
		oncontextmenu={(e) => { e.preventDefault(); closeMenu(); }}
		onwheel={closeMenu}
	></div>
	<div
		class="fixed z-50 min-w-44 rounded-md border border-base-300 bg-base-100 py-1 text-xs shadow-lg"
		style="left: {ctxMenu.x}px; top: {ctxMenu.y}px"
		data-testid="tree-context-menu"
	>
		{@render menuItem('New File', 'ctx-new-file', () => startNew('file', node))}
		{@render menuItem('New Folder', 'ctx-new-folder', () => startNew('dir', node))}
		{#if node.type !== 'root'}
			{@render menuSep()}
			{@render menuItem('Rename', 'ctx-rename', () => startRename(node))}
			{@render menuItem('Delete', 'ctx-delete', () => askDelete(node), true)}
			{@render menuSep()}
			{@render menuItem('Cut', 'ctx-cut', () => cutEntry(node))}
			{@render menuItem('Copy', 'ctx-copy', () => copyEntry(node))}
		{:else}
			{@render menuSep()}
		{/if}
		{@render menuItem('Paste', 'ctx-paste', () => pasteEntry(node), false, pasteDisabled)}
		{#if node.type !== 'root'}
			{@render menuItem('Duplicate', 'ctx-duplicate', () => duplicateEntry(node))}
		{/if}
	</div>
{/if}

<!-- ==== Move confirmation (drag-and-drop) ================================ -->
<!-- A drag is far easier to trigger by accident than cut-then-paste, especially
     while scrolling a long tree, so the drop ASKS before anything moves. Cancel
     leaves the entry exactly where it was: nothing has been written at this
     point - the drop only opened this. Same daisyUI modal shape as the delete
     confirmation below, deliberately: one dialog idiom in this file. -->
{#if moveTarget}
	<div class="modal modal-open" data-testid="move-modal">
		<div class="modal-box max-w-sm">
			<h3 class="text-sm font-semibold">Move {moveTarget.fromType === 'dir' ? 'folder' : 'file'}</h3>
			<p class="mt-2 text-sm text-base-content/70">
				Move <code class="font-mono text-primary" data-testid="move-from">{moveTarget.fromName}</code>{moveTarget.fromType === 'dir' ? ' and all its contents' : ''}
				into <code class="font-mono text-primary" data-testid="move-dest">{moveTarget.destName}</code>?
			</p>
			<div class="modal-action mt-4">
				<button class="btn btn-sm btn-ghost" onclick={() => (moveTarget = null)} data-testid="move-cancel">Cancel</button>
				<button class="btn btn-sm btn-primary" onclick={doMove} data-testid="move-confirm">Move</button>
			</div>
		</div>
		<!-- The backdrop is a decorative dismiss surface, not a control: Escape is
		     the keyboard route out, and Cancel is the focusable one. -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<!-- svelte-ignore a11y_click_events_have_key_events -->
		<div class="modal-backdrop" onclick={() => (moveTarget = null)}></div>
	</div>
{/if}

<!-- ==== Delete confirmation ============================================== -->
{#if deleteTarget}
	<div class="modal modal-open" data-testid="delete-modal">
		<div class="modal-box max-w-sm">
			<h3 class="text-sm font-semibold">Delete {deleteTarget.type === 'dir' ? 'folder' : 'file'}</h3>
			<p class="mt-2 text-sm text-base-content/70">
				Are you sure you want to delete <code class="font-mono text-primary">{deleteTarget.name}</code>{deleteTarget.type === 'dir' ? ' and all its contents' : ''}? This cannot be undone.
			</p>
			<div class="modal-action mt-4">
				<button class="btn btn-sm btn-ghost" onclick={() => (deleteTarget = null)} data-testid="delete-cancel">Cancel</button>
				<button class="btn btn-sm btn-error" onclick={doDelete} data-testid="delete-confirm">Delete</button>
			</div>
		</div>
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div class="modal-backdrop" onclick={() => (deleteTarget = null)}></div>
	</div>
{/if}
