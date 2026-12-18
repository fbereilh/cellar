<script lang="ts">
	import { scrollParent, stickyTopInset } from '$lib/scrollPane';
	import { onMount, tick, untrack } from 'svelte';
	import Notebook from '$lib/Notebook.svelte';
	import { subscribeEvents, originId } from '$lib/events-client';
	import { cellIdOfKey, computeFolding, computeHeadingNumbers, foldSignature, headerLevel, outlineHeadings, withHeadingLevel } from '$lib/headings';
	import { notebookCellChanges, NO_CELL_CHANGES } from '$lib/gitdiff';
	import { cellClipboard, clipboardCellFrom, clipboardCellType } from '$lib/cellClipboard';
	import { clampMoveIndex, isImportsCell, IMPORTS_ROLE } from '$lib/importsRole';
	import {
		isChatCell,
		isPythonCodeCell,
		isLogicalCellType,
		isNotebookLanguage,
		languageTagFor,
		logicalTypeFor,
		nbCellType,
		NOTEBOOK_LANGUAGE_LABELS,
		offersCellType,
		textNotebookTypeForReason,
		textNotebookTypeMessage,
		type NotebookLanguage
	} from '$lib/cellLanguage';
	import type {
		CompleteOutcome,
		InspectOutcome,
		KernelIntrospectHandle
	} from '$lib/kernelIntrospect';
	import {
		applyGesture,
		extendSelection,
		moveSelectionPlan,
		orderedSelection,
		reseatHiddenPrimary,
		selectionAfterRemoval,
		stepFromUnwalkableHead
	} from '$lib/cellSelection';
	import {
		exportCellCount,
		exportDirectiveOwnsCell,
		exportLanguageOf,
		exportModuleLanguage as exportModuleLanguageOf,
		exportMarkedTwice,
		exportOtherModuleName,
		exportStrandedSummary,
		exportTargetLanguage,
		isExportCell,
		notebookHoldsExport,
		TEXT_NOTEBOOK_EXPORT_MARK_MESSAGE,
		moduleExtension,
		type OtherModuleView
	} from '$lib/exportRole';
	import { mojoMainDroppedIds } from '$lib/mojoExport';
	import { rustExportDrops, rustMainMarked } from '$lib/rustExport';
	import { isExportBase } from '$lib/exportTarget';
	import type { ExportHazard } from '$lib/exportHazard';
	import type { ExportPyResult } from '$lib/types';
	import { splitInheritedCellar } from '$lib/splitCell';
	import { inheritedCodeType, inheritedCodeTypeAfter } from '$lib/cellInherit';
	import { agentConfigNotice, type WorkspaceRootOption } from '$lib/notebookRoot';
	import { isKernelLoss, type KernelLoss } from '$lib/kernelLoss';
	import { createSearchCache } from '$lib/search';
	import type { SearchCache } from '$lib/search';
	import { buildCellHighlights, type SearchHighlightState } from '$lib/searchHighlight';
	import { shortcuts, chordFromEvent, SEQUENCE_TIMEOUT_MS } from '$lib/shortcuts.svelte';
	import {
		EXTRACT_TESTID,
		flashExtracted,
		readCodeBlock,
		targetCodeBlock,
		type ExtractedCodeBlock
	} from '$lib/codeBlockExtract';
	import { applyWidgetEvent, isWidgetEvent } from '$lib/widgetStore.svelte';
	import type { ShortcutMode, EffectiveShortcut } from '$lib/shortcuts.svelte';
	import { getUi, setUi } from '$lib/uiState';
	import {
		collapsedKeyFor,
		sanitizeCollapsed,
		withCollapse,
		withoutCells,
		retainCells,
		type CollapsedRecord
	} from '$lib/cellCollapse';
	import type { CellView, CellOutput, CellType, LogicalCellType, Actor, RunningView, QueueEntryView, LastRun, CellarNamespace, PublishedEvent } from '$lib/server/types';
	import type { DebugStateView, InputRequestView } from '$lib/debugger';
	import type { CellActivation, UICell, KeyMode, FoldRegistryHandle, JumpOptions, NumberingRegistryHandle, NotebookApiHandle, CellRegisterApi } from '$lib/types';
	import type { BlameLine } from '$lib/server/git';
	import type { ClientEvent } from '$lib/events-client';
	import type { Folding } from '$lib/headings';
	import type { StalenessMap } from '$lib/staleness';
	import { chatSkipNotice, runTargets, runTargetsAbove, type RunTargets } from '$lib/runTargets';
	import { getUserSettingFlag, getUserSettingText } from '$lib/userSettings';
	import {
		FORMAT_ON_RUN_KEY,
		FORMATTER_KEY,
		formatterLabel,
		normalizeFormatter,
		type FormatCellResult
	} from '$lib/formatSettings';
	import type { ClipboardCell } from '$lib/cellClipboard';

	interface Props {
		/** Workspace path addressing this notebook (the REST API resolves it server-side). */
		path: string;
		active?: boolean;
		/** User preference: follow the running cell (scroll it into view) while THIS
		 *  notebook is the viewed one. Default on; the shell persists the toggle. */
		follow?: boolean;
		/** The shell's `fsRefreshSignal`: a bump re-fetches the git HEAD baseline. */
		gitRefresh?: number;
		/** Windowed (virtualized) cell rendering; forwarded to Notebook. The shell
		 *  turns it ON by default (P5) and suppresses it while printing - see
		 *  `$lib/virtualizePref`. The prop itself keeps defaulting to false so a
		 *  standalone mount (tests, any future embedder) renders every cell. */
		virtualize?: boolean;
		/** The Settings "Show code root bar" preference (per viewer, persisted by the
		 *  shell through the UI-state store). OFF hides the root bar only while this
		 *  notebook has no declared root - a declared one always shows it. */
		showCodeRoot?: boolean;
		onCellsChange?: (path: string, cells: UICell[]) => void;
		/** (path, foldedIds, folding): the sidebar Outline renders from this. */
		onFoldsChange?: (path: string, foldedIds: Set<string>, folding: Folding) => void;
		/** (path, numbers, levels): the sidebar Outline's heading auto-numbers + the enabled levels. */
		onNumberingChange?: (path: string, numbers: Record<string, string>, levels: number[]) => void;
		/** (path, hidden): the notebook-wide "hide all code" state, for the navbar toggle. */
		onHideAllCodeChange?: (path: string, hidden: boolean) => void;
		/**
		 * (path, language): this notebook's LANGUAGE, so the shell can hide the
		 * Python-only affordances it owns rather than this notebook does - the
		 * sidebar's variable inspector and the palette's Consolidate imports. The
		 * notebook-local ones (the staleness chip, the imports-role menu item, the
		 * toolbar's Consolidate button) are decided from `notebookLanguage` in place
		 * and need none of this.
		 */
		onLanguageChange?: (path: string, language: NotebookLanguage) => void;
		/** (path, handle|null): lets the Outline toggle this notebook's numbering levels. */
		onRegisterNumbering?: (path: string, handle: NumberingRegistryHandle | null) => void;
		/** (path, runningId, queued): the sidebar Outline's per-section run/queue badges. */
		onRunStateChange?: (path: string, runningId: string | null, queued: Record<string, number>) => void;
		/** (path, count): how many cells are selected here - the shell footer reports it. */
		onSelectionChange?: (path: string, count: number) => void;
		/**
		 * A short, user-facing explanation of something the notebook REFUSED to do, for
		 * the shell's transient status line (the same one the export/jupytext actions
		 * use). A refusal the user asked for by keystroke has no other surface: there is
		 * no request to fail and no affordance to disable, so without this it reads as
		 * the keyboard being broken.
		 */
		onNotice?: (message: string) => void;
		/** An export wrote this notebook's module file: the shell refreshes the
		 *  file tree and git decorations. */
		onModuleWritten?: () => void;
		/** The shell's export of the active notebook, which posts the result on its
		 *  notice line. The toolbar Export button runs it. */
		onExportModule?: () => Promise<void> | void;
		/** (path, handle|null): lets the Outline drive this notebook's folds. */
		onRegisterFolds?: (path: string, handle: FoldRegistryHandle | null) => void;
		/** (path, api|null): lets the sidebar drop a cell in here. */
		onRegisterApi?: (path: string, api: NotebookApiHandle | null) => void;
		/**
		 * (path, cache|null): publishes this notebook's per-cell search-text cache
		 * up so the sidebar Search (and, later, the find-bar) run the shared engine
		 * over it. The cache is owned here because this component owns `cells` and
		 * their lifecycle; entries self-invalidate on content change (see search.ts).
		 */
		onRegisterSearchCache?: (path: string, cache: SearchCache | null) => void;
		onRunStart?: (path: string, id: string) => void;
		onRunEnd?: () => void;
		/** Interrupt this notebook's kernel (same handler the Kernels sidebar uses). */
		onInterruptKernel?: () => void;
		/** Restart this notebook's kernel (same handler the Kernels sidebar and the
		 *  palette use); resolves once the request settles. */
		onRestartKernel?: () => Promise<void> | void;
		/**
		 * Consolidate THIS notebook's imports (the shell owns the request, and binds
		 * it to this notebook's path the way `onInterruptKernel` is bound).
		 */
		onConsolidateImports?: () => void;
		/** True while a consolidate request is in flight — the toolbar's busy state. */
		consolidating?: boolean;
		/** (path, record|null): the focused cell's git blame, for the shell footer. */
		onBlame?: (path: string, record: BlameLine | null) => void;
		/**
		 * The shell's shared find-in-page highlight state (Search P4). This notebook
		 * paints highlights only when the bar is open AND it is the searched notebook
		 * (`notebookPath === path`); cell ids repeat across the several mounted
		 * notebooks, so the path gate is what keeps a background notebook dark.
		 */
		searchHighlight?: SearchHighlightState | null;
	}

	/** A structural document event as this component reads it (see events.js). */
	type StructuralEvent =
		| { type: 'cell:added'; cell?: CellView; afterId?: string | null; index?: number }
		| { type: 'cell:role'; cellId: string; role?: string | null }
		| { type: 'cell:export'; cellId: string; exported: boolean }
		| { type: 'cell:export-main'; cellId: string; main: boolean }
		| { type: 'cell:hide-input'; cellId: string; hidden: boolean | null }
		| { type: 'cell:visibility'; cellId: string; hidden: boolean }
		| { type: 'cell:deleted'; cellId: string }
		| { type: 'cell:moved'; cellId: string; toIndex: number }
		| { type: 'cell:type'; cellId: string; cell_type: CellType; language?: string | null }
		| { type: 'cell:cleared'; cellId: string }
		| { type: 'cell:rendered'; cellId: string }
		| { type: 'cell:edited'; cellId: string; source: string }
		| { type: 'notebook:export-target'; target: string | null; base?: string; resolved?: string | null; resolveError?: string | null }
		| {
				type: 'notebook:export-derived';
				hazards?: ExportHazard[];
				resolved?: string | null;
				resolveError?: string | null;
				orphanedModule?: string | null;
				otherModules?: OtherModuleView[];
		  }
		| { type: 'notebook:root'; root: string | null }
		| { type: 'notebook:header-numbering'; levels: number[] }
		| { type: 'notebook:hide-all-code'; hidden: boolean }
		| { type: 'notebook:language'; language: string };

	/** A run-lifecycle event (run:cleared / run:start / run:output / run:output-append / run:end). */
	type RunEvent =
		| { type: 'run:cleared'; cellId?: string }
		// `at` is the server's run-start instant, the same origin `run:end` measures
		// `durationMs` from — see RunningView.startedAt.
		| { type: 'run:start'; cellId?: string; at?: number; actor?: Actor }
		| { type: 'run:output'; cellId?: string; output: CellOutput; index?: number }
		| { type: 'run:output-append'; cellId?: string; index: number; base: number; keep: number; chunk: string }
		| { type: 'run:end'; cellId?: string; at?: number; durationMs?: number; actor?: Actor; refused?: boolean };

	/**
	 * A run-queue snapshot (queue:changed). `running` lists EVERY busy kernel's
	 * active cell (notebooks run in parallel, so there can be several) and `queue`
	 * every notebook's pending runs; both are tagged with `nb` and this notebook
	 * filters to its own.
	 */
	interface QueueChangedEvent {
		type?: string;
		running?: RunningView[];
		queue?: QueueEntryView[];
	}

	// A live, kernel-attached notebook document addressed by its workspace path.
	// Owns its own cell array + all cell operations (every request carries
	// `nb: path` so it mutates *this* notebook's file, not the active one). The
	// default workspace notebook and every opened `.ipynb` use this same
	// component — one code path, one behavior. Runs go through this notebook's OWN
	// kernel, which serializes its own cells: a run requested while it is busy is
	// queued server-side (`run-queue.js`), so this component never gates a run.
	// `gitRefresh` is the shell's `fsRefreshSignal`: a bump means the workspace's
	// git state may have moved, so re-fetch the HEAD baseline the cells diff against.
	let {
		path,
		active = false,
		follow = true,
		gitRefresh = 0,
		virtualize = false,
		showCodeRoot = false,
		onCellsChange,
		onFoldsChange,
		onNumberingChange,
		onHideAllCodeChange,
		onLanguageChange,
		onRunStateChange,
		onSelectionChange,
		onNotice,
		onModuleWritten,
		onExportModule,
		onRegisterFolds,
		onRegisterNumbering,
		onRegisterApi,
		onRegisterSearchCache,
		onRunStart,
		onRunEnd,
		onInterruptKernel,
		onRestartKernel,
		onConsolidateImports,
		consolidating = false,
		onBlame,
		searchHighlight = null
	}: Props = $props();

	// Find-in-page highlighting is scoped to THIS notebook only when the bar is open
	// and it is the searched one. Cell ids repeat across the several mounted
	// notebooks, so a background notebook must stay dark even for the same query.
	const searchOn = $derived(
		!!searchHighlight && searchHighlight.open && searchHighlight.notebookPath === path
	);
	const cellHighlights = $derived(
		searchOn && searchHighlight
			? buildCellHighlights(searchHighlight.matches, searchHighlight.activeIndex)
			: null
	);

	let cells = $state<UICell[]>([]);
	let fetching = $state(true); // loading the notebook's cells from the server
	let loadError = $state('');
	// nbdev-style export: the notebook's `.py` module target + how many cells are
	// marked for export. `exportTarget` mirrors `notebook.metadata.cellar.export_target`
	// (loaded on mount, kept live via the `notebook:export-target` SSE event); the
	// count derives from the live cell flags. Rendered as the export section of the
	// notebook toolbar's language-and-export menu (Notebook.svelte).
	let exportTarget = $state<string | null>(null);
	// The stored target's BASE (`$lib/exportTarget`: workspace / notebook / git;
	// `workspace` = the absent-key legacy default) plus the server's resolution of
	// the effective target - the workspace-relative file the module IS, or why a
	// configured target cannot resolve. All three ride every set-target/set-base
	// reply and the `notebook:export-target` event, so like `exportTarget` the tab
	// keeps no derivation of its own. With NO stored target `exportBase` is a
	// local-only pre-choice: it is sent with the first path commit, since a base
	// alone is meaningless server-side (`export_base` is a fact about a stored
	// target).
	let exportBase = $state<string>('workspace');
	let exportResolved = $state<string | null>(null);
	let exportResolveError = $state<string | null>(null);
	// The notebook's LANGUAGE - what every plain `code` cell in it is written in.
	// Mirrors `notebook.metadata.cellar.language` (loaded on mount, kept live via the
	// `notebook:language` SSE event). `python` is what a notebook declaring nothing
	// is, which is every notebook that predates the selector, so this default is what
	// keeps an untouched notebook rendering exactly as before.
	//
	// It is the ONE notebook-level condition every language-aware surface reads: the
	// cell badge and type label, the export eligibility the row toggle asks about,
	// the toolbar's Consolidate imports button, and - published up through
	// `onLanguageChange` below - the two Python-only affordances the SHELL owns.
	// Nothing per-cell is written when it changes, so markdown, raw, SQL and chat
	// cells are untouched by construction rather than by being skipped.
	let notebookLanguage = $state<NotebookLanguage>('python');
	// Publish it up so the shell's own Python-only affordances - the sidebar's
	// variable inspector and the palette's Consolidate imports - can be hidden for a
	// Mojo notebook. The same reporting shape as `onHideAllCodeChange` one block up,
	// and it fires on every path that moves the language (the mount load, the
	// `notebook:language` SSE event, and this tab's own commit), so criterion "the
	// switch updates what is shown without a reload" holds for those two surfaces
	// exactly as it already does for the notebook-local ones.
	$effect(() => {
		onLanguageChange?.(path, notebookLanguage);
	});
	// Does this notebook's target name a MODULE at all (`.py`/`.mojo`/`.rs`, versus a
	// hand-edited `notes.txt` or nothing configured)? Read off the server's
	// RESOLUTION where there is one and the stored form otherwise, so a target
	// expressed under a non-workspace base still answers.
	const exportTargetNamesModule = $derived(
		exportTargetLanguage(exportResolved ?? exportTarget) !== null
	);
	// The MODULE language, or null when there is no module for a sentence to be
	// about. The rule is the shared, unit-tested `exportModuleLanguage`, whose header
	// owns the reason and states it beside its `exportEligibilityLanguage` twin - the
	// two halves of one split, so which of them a surface reads is a decision made
	// once rather than at each call site, where it has now been got wrong twice.
	// Derived from `notebookLanguage`, which is itself mirrored over SSE, so this
	// needs no wire field of its own and cannot lag the server's answer.
	const exportModuleLanguage = $derived(
		exportModuleLanguageOf(notebookLanguage, exportTargetNamesModule)
	);
	// The language ELIGIBILITY is decided against - the notebook's, whether or not a
	// target is configured, exactly as `docExportLanguage` answers on the server. An
	// unconfigured PYTHON notebook still answers `python`, so its per-cell toggle
	// behaves exactly as it always has.
	const exportLanguage = $derived(notebookLanguage);
	const exportCount = $derived(exportCellCount(cells, exportLanguage));
	// Cells whose export FLAG is set but which no longer match the target's language
	// (or which have no target to match at all). Summarised here beside `exportCount`,
	// so the bar states the notebook-wide fact ONCE from the same cell list the
	// count comes from - and it carries how many of them have a module language of
	// their own, since that is what decides which remedy the bar may name.
	const exportStranded = $derived(exportStrandedSummary(cells, exportLanguage));
	/**
	 * The cells whose top-level `def main()` the next `.mojo` export will DROP - a
	 * Mojo module can define main only once, so the LAST exported cell that defines
	 * one keeps it (`$lib/mojoExport`).
	 *
	 * Derived HERE, from the cells this tab already holds, rather than fetched: the
	 * warning has to appear the moment a later cell gains a `main` and clear the
	 * moment it loses one, and it is the SAME rule the exporter applies, so the
	 * badge can never disagree with the file. Empty for any non-`.mojo` target, so
	 * an ordinary notebook derives one `!== 'mojo'` comparison and stops.
	 *
	 * It reads the NULLABLE module language, not the notebook's: this SPEAKS ABOUT A
	 * MODULE, and with no target configured there is no module for it to be about -
	 * exactly the gate the server's own twin applies (`docHazards` returns `[]` on
	 * that branch, so fed the notebook language the per-cell badge would warn about a
	 * dropped `main` while the once-per-notebook hazard it pairs with stayed silent,
	 * over an export that cannot happen at all). Eligibility - `exportCount`,
	 * `exportStranded`, `moduleSourceIds` - takes the notebook language instead,
	 * which is what the server decides eligibility against.
	 */
	const mojoMainDropped = $derived(mojoMainDroppedIds(cells, exportModuleLanguage));
	// The Rust twin: what each exported cell of a Rust notebook loses to the `.rs`
	// module (its top-level statements, or its own fn main()), read from the same plan
	// the server's exporter writes. Same nullable-language gate as above.
	const rustDrops = $derived(rustExportDrops(cells, exportModuleLanguage));
	// Whether any exported cell is the main cell, so a dropped badge can say what to do.
	const rustMainIsMarked = $derived(rustMainMarked(cells));
	// Constructs in the MARKED cells that make the generated module uncompilable
	// (`$lib/exportHazard`). Server-derived like the three fields above - the rule
	// needs the Python line tokenizer, which is server-only - seeded on load and
	// kept live, TOGETHER WITH `exportResolved`/`exportResolveError`, by the
	// `notebook:export-derived` event, which the server publishes only when that
	// state CHANGES. Both are facts about the DOCUMENT rather than about the file
	// on disk, so a SAVE is what moves them - editing a marked cell, marking one
	// that already holds a hazard, or editing a `#|default_exp` line - even though
	// a save no longer exports; the push is what lets the bar say so BEFORE the
	// user presses Export.
	let exportHazards = $state<ExportHazard[]>([]);
	// A module Cellar generated from this notebook that its target no longer names -
	// what a LANGUAGE switch leaves on disk, since re-expressing the target's
	// extension renames nothing. Server-derived (it is a fact about a FILE, so only
	// the server can see it), seeded on load and kept live by the same
	// `notebook:export-derived` push as the three fields above.
	let exportOrphanedModule = $state<string | null>(null);
	// Why this notebook's kernel last lost its variables without being asked (an
	// idle cull or a process death), as the server recorded it. Read on load and
	// kept live by `kernel:loss`; the notice shows until someone dismisses it.
	let kernelLoss = $state<KernelLoss | null>(null);

	/** Dismiss the kernel-loss notice for every tab. The server echoes `kernel:loss`
	 *  with `loss: null`; until then it is hidden here. If the server did not take
	 *  the dismissal, the notice comes back and the notice line says so. */
	async function dismissKernelLoss() {
		const loss = kernelLoss;
		if (!loss) return;
		kernelLoss = null;
		try {
			const res = await fetch('/api/kernel/loss', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ path: canonicalId ?? path, at: loss.at })
			});
			if (res.ok) return;
			const body = await res.json().catch(() => null);
			throw new Error(body?.message ?? `HTTP ${res.status}`);
		} catch (err) {
			if (kernelLoss === null) kernelLoss = loss;
			onNotice?.(`Could not dismiss the kernel notice: ${(err as Error)?.message ?? err}`);
		}
	}
	// Each `#| export <module>` cell: the module another notebook owns that it goes
	// into, or why it goes into none. Server-derived (it needs the workspace's other
	// notebooks), seeded on load and kept live by the same push as the fields above.
	let exportOtherModules = $state<OtherModuleView[]>([]);
	const otherModules = $derived(new Map(exportOtherModules.map((o) => [o.id, o])));
	let exportBaseBusy = $state(false);
	// Code root: the workspace-relative directory THIS notebook's kernel runs in and
	// imports from (null = the workspace root, the default and today's behavior).
	// Mirrors `notebook.metadata.cellar.root`, kept live via the `notebook:root` SSE
	// event. `availableRoots` is the workspace's code roots, fetched the first time
	// the root BAR can be seen (`rootBarVisible` below) and whenever the root
	// changes - it decides only what that bar's PICKER offers, never whether the bar
	// is shown, which is `Notebook.svelte`'s `showRootBar` rule. `isPy` is a `.py`
	// text notebook, which stores no notebook metadata and therefore cannot hold a
	// root at all (the server refuses one).
	let root = $state<string | null>(null);
	let isPy = $state(false);
	let availableRoots = $state<WorkspaceRootOption[]>([]);
	let rootBusy = $state(false);
	// The language selector's in-flight + outcome state, the code-root picker's
	// shape: this write is SETTLED by the server rather than applied optimistically,
	// because it can be REFUSED (a `.py` text notebook) and showing the switch as
	// taken before the server agrees would claim every code cell runs in a language
	// the document does not hold.
	let languageBusy = $state(false);
	let languageFeedback = $state('');
	let languageFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
	let rootFeedback = $state('');
	// The root bar's SESSION LATCH: once this notebook has been seen with a
	// declared root, the bar stays for the life of this component - even after the
	// root is cleared, and whatever the Settings preference says - so the clear's
	// own feedback line (and the picker the user may be about to use again) cannot
	// vanish under the very click that produced them. It lives HERE, not in
	// Notebook.svelte, because every `load()` refetch destroys that component
	// (`{:else if fetching}`), which would reset a latch kept there mid-session.
	let rootSeen = $state(false);
	$effect(() => {
		if (root !== null) rootSeen = true;
	});
	// Generation guard for the root list (the statusSeq / kernelReqSeq convention):
	// a reveal fetch and a `notebook:root` fetch are unordered, so only the NEWEST
	// one may apply — an older reply landing last would restore a stale list, and
	// with it a "missing on disk" banner for a root that has since come back.
	let rootsSeq = 0;
	let rootsFetched = false;
	// Whether the root bar is on screen at all - the SAME inputs as
	// `Notebook.svelte`'s `showRootBar`, which is what this must track: the list it
	// gates decides only whether that bar's PICKER is offered, so fetching it for a
	// bar nobody can see buys nothing. And it is not free: the route reads `roots/`,
	// every live notebook's declaration and `git worktree list` (a blocking
	// `spawnSync`, plus a `resolveRootDir` per candidate) on the process carrying the
	// kernel websockets and the SSE fan-out. Once the bar became opt-in chrome that
	// was a read per notebook OPEN in the DEFAULT configuration, for a control the
	// default configuration never renders.
	const rootBarVisible = $derived(!isPy && (showCodeRoot || root !== null || rootSeen));
	// ONE fetch per component, the first time the bar can be seen: at mount when it
	// already is (a declared root, or the Settings preference on) and otherwise the
	// moment the preference reveals it, with no reload. `fetching` holds it back
	// until `load()` has settled `isPy`/`root`, so a `.py` notebook opened with the
	// preference on is never probed on the pre-load defaults. `rootsFetched` is a
	// plain `let`, so this writes nothing reactive: it is the once-guard the mount
	// fetch used, shared with the `notebook:root` refetch so a root change and this
	// reveal can never both spawn the same read.
	$effect(() => {
		if (fetching || rootsFetched || !rootBarVisible) return;
		rootsFetched = true;
		void loadRoots();
	});
	let rootFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
	/** How long the root bar keeps reporting the outcome of a root change. */
	const ROOT_FEEDBACK_MS = 8000;
	// Display-only automatic header numbering. `headerNumbering` mirrors
	// `notebook.metadata.cellar.header_numbering` (loaded on mount, kept live via
	// the `notebook:header-numbering` SSE event); the per-heading numbers are
	// derived from it + the live heading structure and prepended at RENDER time,
	// so no cell's markdown source is ever touched and the `.ipynb` stays git-clean.
	// Re-derives automatically on add/remove/reorder/level-change.
	let headerNumbering = $state<number[]>([]);
	const numberingLevels = $derived(new Set(headerNumbering));
	// `computeHeadingNumbers(outlineHeadings(cells), ...)` re-parses every markdown
	// cell (fence-aware regex) and produces a FRESH object identity on ANY `cells`
	// change - including a code-cell edit-flush or a streaming-output tick that never
	// touched a heading. That identity fans out as a prop into every Cell, where it
	// invalidates the markdown `segments` derived and re-runs markdown-it + DOMPurify
	// on EVERY markdown cell (a re-sanitize storm). The result depends ONLY on the
	// heading layout (`foldSig`) + the enabled levels (`numberingLevels` identity), so
	// memoize on exactly those - identical to the `foldCache` memo below, and sound for
	// the same reason: the value is byte-for-byte what the unmemoized derived returns,
	// only its identity is stabilized so an unrelated `cells` change no longer
	// re-renders every markdown cell.
	const foldSig = $derived(foldSignature(cells));
	let numbersCache: { sig: string; levels: Set<number>; value: Record<string, string> } | null =
		null;
	const headingNumbers = $derived.by(() => {
		const sig = foldSig;
		const levels = numberingLevels;
		if (numbersCache && numbersCache.sig === sig && numbersCache.levels === levels)
			return numbersCache.value;
		const value = computeHeadingNumbers(outlineHeadings(cells), levels);
		numbersCache = { sig, levels, value };
		return value;
	});
	// Publish numbers + enabled levels up so the sidebar Outline shows the same
	// numbers and its per-level toggle reflects the current setting.
	$effect(() => {
		onNumberingChange?.(path, headingNumbers, headerNumbering);
	});
	// Notebook-wide "hide all code inputs" (report view) default. Mirrors
	// `notebook.metadata.cellar.hide_all_code` (loaded on mount, kept live via the
	// `notebook:hide-all-code` SSE event). It is the default for cells without an
	// explicit per-cell `cellar.hide_input`; a per-cell choice always wins. Display
	// only - no cell source is touched, so the `.ipynb` stays git-clean.
	let hideAllCode = $state(false);
	// Publish it up so the navbar's "Hide all code" toggle reflects + drives it.
	$effect(() => {
		onHideAllCodeChange?.(path, hideAllCode);
	});
	let runningId = $state<string | null>(null); // the cell running in THIS notebook (≤1)
	// When that run began executing (server wall-clock ms), so the running cell can
	// show a live elapsed clock. Server-stamped, never derived from when THIS tab
	// noticed `running` flip: the three ways a tab learns a run started
	// (`run:start` on its own NDJSON stream, `run:start` over SSE, the
	// `queue:changed` snapshot a mid-run mount/reconnect is seeded from) all carry
	// the same origin, which is also what `run:end` measures `durationMs` from — so
	// the clock is right for a run that was already 10 minutes old when this tab
	// arrived, and hands over to the settled badge with no jump. Null means the
	// start is genuinely unknown (a pre-`startedAt` snapshot); the cell then renders
	// as running with no clock rather than inventing an origin.
	let runningSince = $state<number | null>(null);
	// The running cell's stdin request and pdb state, mirrored from the run-queue
	// snapshot (`RunningView.input` / `.debug`), so a tab that connects mid-prompt
	// still shows the input box. Null when nothing of ours waits.
	let stdin = $state<{ cellId: string; input: InputRequestView | null; debug: DebugStateView | null } | null>(null);
	// The input request that last opened its collapsed cell. A cell opens once per
	// request, so a user who collapses it again while the prompt waits keeps it closed.
	let expandedForInputId: string | null = null;

	// `runningId` and `runningSince` are ONE fact and must move together — a stale
	// `runningSince` would time the wrong run. These two are the ONLY writers of
	// either (pinned by a source guard in tests/unit/run-elapsed.test.ts), so a new
	// run path has to state the start rather than silently inherit the last one's.
	/** This notebook's kernel is now executing `id`, which began at `since` (null = unknown). */
	function markRunning(id: string, since: number | null) {
		runningId = id;
		runningSince = since;
	}
	/** This notebook's kernel is no longer executing anything of ours. */
	function clearRunning() {
		runningId = null;
		runningSince = null;
	}

	/**
	 * Answer the running cell's stdin request `id` with `value` (a line for
	 * `input()`, a pdb command). False when the server refused it: the prompt has
	 * gone (answered in another tab, or its run ended). The input box itself goes
	 * away through the next run-queue snapshot, which is the one source of truth.
	 */
	async function answerInput(id: string, value: string): Promise<boolean> {
		try {
			const res = await fetch('/api/kernel/input', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ path, id, value })
			});
			return res.ok;
		} catch {
			return false;
		}
	}

	// Cells of THIS notebook waiting in ITS kernel's FIFO → their 1-based
	// position in that queue (1 = next up). Positions are per notebook: a cell
	// only ever waits behind its own notebook's cells (notebooks run in
	// parallel), so "queued · 3" means three of THIS notebook's runs are ahead of
	// it. Mirrored from the server's `queue:changed` snapshot, never derived
	// locally — the queue spans tabs and agents, so no single client can compute it.
	let queued = $state<Record<string, number>>({});

	// Live run requests this tab has in flight (or still held by the browser's
	// connection pool), keyed by cell id → the fetch's AbortController. An interrupt
	// aborts every one EXCEPT the running cell's: a queued/held run holds an open
	// streaming response, and enough of them saturate the browser's ~6-connection
	// HTTP/1.1 limit, so the interrupt request itself cannot get a connection until a
	// run finishes on its own - by which point the queue has already drained.
	// Aborting the queued fetches is synchronous (no network), so it frees the
	// connections AND cancels the queued/held runs at once. See `cancelQueuedRuns`.
	const runControllers = new Map<string, AbortController>();
	// Bumped on interrupt so a sequential bulk-run loop (runAbove/below/stale) stops
	// advancing to the next cell after its current run is aborted, instead of firing
	// the rest of the batch (nothing is queued server-side there to clear).
	let interruptGeneration = 0;
	// How many sequential bulk-run loops (`runCodeIds`: Run all / above / below /
	// stale) are in flight. This is the ONE signal that a batch is still going:
	// `runningId` and `queued` both go empty BETWEEN two cells of a batch, because
	// `runCell`'s finally clears `runningId` and dispatch is sequential, so only one
	// `/run` stream is ever open and nothing is ever server-side queued - so a
	// toolbar control gated on those alone would flicker off for a round trip per
	// cell. A counter, not a boolean, so two overlapping batches (Run all clicked
	// twice) cannot have the first to finish declare the notebook idle.
	let bulkRuns = $state(0);
	const bulkRunning = $derived(bulkRuns > 0);

	// ---- Selection -----------------------------------------------------------
	// THE authoritative selection model (the pure algebra lives in
	// `$lib/cellSelection`, which is where the rules and their rationale are
	// written down). Three pieces, deliberately separate:
	//
	//   `activeId`    the PRIMARY cell: what takes DOM focus, what a single-cell op
	//                 addresses, and the moving end of a Shift range.
	//   `anchorId`    where a Shift range starts from. Kept apart from `activeId` so
	//                 a second Shift+click re-ranges from the same origin.
	//   `selectedIds` the selection. It ALWAYS contains `activeId`, so a plain
	//                 single selection is `{activeId}` and every bulk op is the
	//                 single-cell op at size 1.
	//
	// All three hold document-model ids, never DOM state: windowing means most of a
	// large notebook has no node at all, and a range spanning 200 cells must select
	// (and bulk-delete/move/retype) every one of them regardless of what is mounted.
	let activeId = $state<string | null>(null); // the primary/selected cell (visual emphasis)
	let anchorId = $state<string | null>(null); // where a Shift range starts from
	let selectedIds = $state<Set<string>>(new Set());
	let keyMode = $state<KeyMode>('command'); // 'command' | 'edit' (visuals only; the dispatcher reads the DOM)
	// Transient jump targets forced to stay mounted under windowing, so a scroll-to
	// helper can land on a real DOM node even when the target is off-screen. Passed
	// down to Notebook, where it joins the pinned set. Empty (and inert) unless
	// `virtualize` is on. Taken by `ensureCellMounted` - which EVERY jump/reveal/focus
	// path routes through (P4) - and dropped by `releaseScrollPin` once that jump's
	// scroll has settled, so the set stays transient rather than accumulating.
	let scrollPins = $state<Set<string>>(new Set());
	// The cell holding DOM focus, tracked off the DOM (not off `activeId`), and pinned
	// under windowing so an EDITED cell scrolled far out of the window keeps its
	// CodeMirror cursor + undo history until it blurs - the one unmount that would
	// lose user state. Its text never is: `Cell` flushes on blur and on destroy, and
	// `cell.source` is authoritative. See `pinnedCellIds` in `$lib/virtualization`.
	let focusedId = $state<string | null>(null);
	// This notebook's DOM subtree. Scopes the modal-keyboard handler and cell
	// lookups (ids repeat across the open, still-mounted notebooks), and takes
	// focus when the tab activates - so it must be a real, focusable box.
	let rootEl = $state<HTMLElement | null>(null);

	// Canonical (absolute) notebook id, learned from the server on load. The shell
	// addresses this component by a workspace-relative `path` (fine for the REST
	// API, which resolves it server-side), but SSE events are tagged with the
	// server's absolute doc key — so we filter on this, the one id both sides
	// agree on. `null` until the first load resolves; events are ignored until then
	// (the load itself is the initial sync).
	let canonicalId: string | null = null;
	let lastSeq: number | null = null; // last per-notebook `seq` seen (gap detection → refetch)
	// The latest `notebook:export-derived` push per notebook id that arrived before
	// the first load resolved. The server answers that load from its last workspace
	// scan and starts a fresh one, whose result can reach this tab before
	// `canonicalId` is known. Derived state is published only when it changes, so a
	// dropped push would never come again. `load()` applies this tab's entry.
	const earlyExportDerived = new Map<string, PublishedEvent>();

	// ---- Staleness -----------------------------------------------------------
	// Per-cell staleness verdict (id → {state, reason, upstream}), computed on the
	// SERVER (it owns the dependency graph + the run epochs) and fetched here, so
	// the UI and the MCP agent surface render the exact same verdict. Refetched
	// (debounced) whenever something that could change it happens: a run ends, a
	// cell is edited, the notebook structure changes, or the kernel is reset.
	let staleness = $state<StalenessMap>({});
	let stalenessTimer: ReturnType<typeof setTimeout>;
	async function refreshStaleness() {
		try {
			const res = await fetch(`/api/notebooks/staleness?path=${encodeURIComponent(path)}`);
			if (!res.ok) return;
			const body = await res.json();
			staleness = body.cells ?? {};
		} catch {}
	}
	function scheduleStaleness() {
		// A disk-changing event (edit, run, structural change) also moves git blame —
		// refetch it (own, longer debounce so it reads the just-persisted source).
		scheduleBlame();
		clearTimeout(stalenessTimer);
		stalenessTimer = setTimeout(refreshStaleness, 250);
	}
	$effect(() => () => clearTimeout(stalenessTimer));

	// ---- Collapsible headings ------------------------------------------------
	// THE per-notebook fold state: the set of folded heading keys (see
	// `headings.js` - a key addresses one heading occurrence, since a markdown cell
	// can hold several headings and each folds its own section). The sidebar
	// Outline reads and writes this same set through `onFoldsChange` /
	// `onRegisterFolds`, so the outline's chevrons and the notebook's chevrons are
	// one control over one state and cannot diverge.
	//
	// Kept runtime-only (the per-project UI store keyed by this notebook - see
	// `$lib/uiState`), never written to the `.ipynb`, so folding a section produces
	// zero git-diff noise. Folded cells stay in `cells` (they run/persist normally);
	// we only hide them from the rendered flow.
	let foldedIds = $state<Set<string>>(new Set());
	// `computeFolding` is an O(N) fence-aware re-parse of every markdown cell, but it
	// depends ONLY on the heading layout (`foldSignature`) and the folded set - not on
	// outputs, code-cell edits, execution counts or metadata. Recomputing it on every
	// `cells` change (a run streams outputs constantly) is wasted work, so memoize on
	// the structural signature + the folded-set identity. `foldedIds` is only ever
	// REPLACED with a fresh Set (never mutated in place - see every write below), so
	// identity comparison is a sound cache key. The value is byte-for-byte what an
	// unmemoized `computeFolding(cells, foldedIds)` would return. `foldSig` (the
	// heading-layout signature) is declared up by `headingNumbers`, which shares it.
	let foldCache: { sig: string; folded: Set<string>; value: Folding } | null = null;
	const folding = $derived.by(() => {
		const sig = foldSig;
		const folded = foldedIds;
		if (foldCache && foldCache.sig === sig && foldCache.folded === folded) return foldCache.value;
		const value = computeFolding(cells, folded);
		foldCache = { sig, folded, value };
		return value;
	});

	// Publish the fold state (and let the Outline toggle it) - see `+page.svelte`.
	$effect(() => {
		onFoldsChange?.(path, foldedIds, folding);
	});
	// Publish the live run/queue state so the sidebar Outline can mark which
	// section is running / queued. Reads the same `runningId` + `queued` snapshot
	// the cells render from, so outline and notebook agree by construction.
	$effect(() => {
		onRunStateChange?.(path, runningId, queued);
	});
	$effect(() => {
		onRegisterFolds?.(path, { toggle: toggleFold, collapseAll: () => setAllFolded(true), expandAll: () => setAllFolded(false) });
		return () => onRegisterFolds?.(path, null);
	});
	// Same shape as the fold registry: an imperative handle the shell hands to the
	// sidebar (Databricks preview) and the command palette. `dispatch` runs the very
	// action the modal keyboard runs for a registry shortcut id, so the palette and
	// the keyboard share one handler and cannot diverge.
	$effect(() => {
		onRegisterApi?.(path, { insertAndRunCode, dispatch: dispatchCommand, runAll, clearAll, runAbove, runBelow, runStale, formatAll, exportPy, toggleHideAllCode, save, revealRunning, jumpToCell, focusRoot, cancelQueuedRuns });
		return () => onRegisterApi?.(path, null);
	});
	$effect(() => {
		onRegisterNumbering?.(path, { setLevel: setNumberingLevel });
		return () => onRegisterNumbering?.(path, null);
	});
	// This notebook's per-cell search-text cache. Owned here (we own `cells`),
	// published up so the sidebar Search runs the shared engine over it; entries
	// self-invalidate on content change, so a bare stable reference is all we pass.
	const searchCache: SearchCache = createSearchCache();
	$effect(() => {
		onRegisterSearchCache?.(path, searchCache);
		return () => onRegisterSearchCache?.(path, null);
	});

	function foldStorageKey(): string | null {
		return canonicalId ? `cellar-folds:${canonicalId}` : null;
	}
	function loadFolds() {
		const key = foldStorageKey();
		if (!key) return;
		const saved = getUi(key, null);
		foldedIds = new Set(Array.isArray(saved) ? saved : []);
	}
	function saveFolds() {
		const key = foldStorageKey();
		if (!key) return;
		setUi(key, [...foldedIds]);
	}
	function toggleFold(key: string) {
		const next = new Set(foldedIds);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		foldedIds = next;
		saveFolds();
		// Command mode always acts on the selected cell, so the selection can never
		// be a cell the user cannot see. (`folding` is derived, so it already reflects
		// `next`.)
		if (activeId && folding.hidden.has(activeId)) reseatPrimaryAfterFold(activeId, folding.hidden, key);
	}

	// Collapse/expand every heading section in one go, writing the same shared fold
	// state the chevrons do (so the notebook and the Outline stay one view of one
	// state). Idempotent: `folded=true` yields the full set of heading keys, `false`
	// the empty set, regardless of the starting state.
	function setAllFolded(folded: boolean) {
		const next = folded ? new Set(outlineHeadings(cells).map((h) => h.key)) : new Set<string>();
		foldedIds = next;
		saveFolds();
		// A collapse-all can hide the selected cell; re-seat the primary by the same
		// rule `toggleFold` applies, through the same seam and for the same reason.
		const hidden = computeFolding(cells, next).hidden;
		if (activeId && hidden.has(activeId)) {
			const id = activeId;
			const owner = outlineHeadings(cells).find((h) =>
				computeFolding(cells, new Set([h.key])).hidden.has(id)
			);
			reseatPrimaryAfterFold(id, hidden, owner?.key ?? null);
		}
	}

	/**
	 * A fold just hid the primary. Move it to the nearest still-visible MEMBER of
	 * the selection, which keeps the set the user built intact - a selection may
	 * legitimately hold fold-hidden cells (a Shift range fills in by document index,
	 * select-all takes the whole order), so collapsing it would discard six cells
	 * because one chevron moved.
	 *
	 * Only when the fold hides EVERY member is there nowhere inside the selection to
	 * put the primary, and then the selection collapses onto the cell holding the
	 * header that swallowed it - through `selectOnly`, never a bare `activeId`
	 * write, because the primary must stay a MEMBER of the selection or
	 * `pruneSelection`'s `kept.add(activeId)` would silently widen the set on the
	 * next refetch and a following `dd`/`x` would take a cell the user never picked.
	 */
	function reseatPrimaryAfterFold(hiddenPrimary: string, hidden: ReadonlySet<string>, ownerKey: string | null) {
		const stay = reseatHiddenPrimary(cellOrder, selectedIds, hiddenPrimary, hidden);
		if (stay) {
			activeId = stay;
			anchorId = stay;
			return;
		}
		if (ownerKey) selectOnly(cellIdOfKey(ownerKey));
	}

	// ---- Collapsible code editors --------------------------------------------
	// Per-cell "collapse the code editor to a fixed scrollable height" choice.
	// Like the fold state above, kept runtime-only (the per-project UI store keyed
	// by this notebook), never written to the `.ipynb` — a pure view preference
	// with zero git-diff (the deliberate contrast with `output_scrolled`, which does
	// round-trip to disk). A cell id maps to an explicit boolean (true = force
	// collapsed, false = force full height); an absent id means auto (the Cell
	// collapses it only when the editor is taller than the cap).
	let editorCollapsed = $state<Record<string, boolean | undefined>>({});

	function editorCollapsedKey(): string | null {
		return canonicalId ? `cellar-editor-collapsed:${canonicalId}` : null;
	}
	function loadEditorCollapsed() {
		const key = editorCollapsedKey();
		if (!key) return;
		const saved = getUi(key, null);
		editorCollapsed = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
	}
	function saveEditorCollapsed() {
		const key = editorCollapsedKey();
		if (!key) return;
		setUi(key, editorCollapsed);
	}
	function setEditorCollapsed(id: string, collapsed: boolean | null | undefined) {
		const next = { ...editorCollapsed };
		if (collapsed === null || collapsed === undefined) delete next[id];
		else next[id] = collapsed;
		editorCollapsed = next;
		saveEditorCollapsed();
	}

	// ---- Fully collapsed cells -----------------------------------------------
	// "Hide this whole cell": input AND output gone, only the header row (with the
	// cell id) left. Distinct from `editorCollapsed` above, which only contracts a
	// TALL editor to a scroll box and leaves the output alone, and from heading
	// folding, which hides a RANGE of cells outright. The three are orthogonal:
	// expanding a cell restores whatever its editor-collapse / fold state was.
	//
	// Persisted per notebook through the same UI store as `editorCollapsed` - "hide
	// this cell" is a deliberate, durable intent, so it survives a reload - and, being
	// a view preference, never reaches the `.ipynb` (zero git diff). Keyed by cell id,
	// never off a mounted node: with windowing on, most cells have no DOM at all.
	// The rules (key, shape, preview) are pure and unit-tested in `$lib/cellCollapse`.
	let cellCollapsed = $state<CollapsedRecord>({});

	function loadCellCollapsed() {
		const key = collapsedKeyFor(canonicalId);
		if (!key) return;
		cellCollapsed = sanitizeCollapsed(getUi(key, null));
	}
	function saveCellCollapsed() {
		const key = collapsedKeyFor(canonicalId);
		if (key) setUi(key, cellCollapsed);
	}
	function setCellCollapsed(id: string, collapsed: boolean) {
		const next = withCollapse(cellCollapsed, id, collapsed);
		if (next === cellCollapsed) return; // already in that state - no write, no re-render
		cellCollapsed = next;
		saveCellCollapsed();
	}
	/** Drop the collapse entries of cells that no longer exist (the delete paths). */
	function forgetCollapsed(ids: Iterable<string>) {
		const next = withoutCells(cellCollapsed, ids);
		if (next === cellCollapsed) return;
		cellCollapsed = next;
		saveCellCollapsed();
	}
	/**
	 * Reconcile the record against the cells a load just returned.
	 *
	 * `forgetCollapsed` only fires for deletions THIS tab saw. A cell deleted while
	 * the tab was disconnected (the reconnect / seq-gap refetch) or removed by a
	 * checkpoint restore never reaches it, so without this its entry would sit in the
	 * per-project JSON for good. Identity-preserving like the helpers above: a load
	 * with nothing to drop writes nothing.
	 */
	function pruneCollapsedToCells() {
		const next = retainCells(
			cellCollapsed,
			cells.map((c) => c.id)
		);
		if (next === cellCollapsed) return;
		cellCollapsed = next;
		saveCellCollapsed();
	}

	// ---- Markdown raw-edit mode ----------------------------------------------
	// Which markdown cells the user has opened for RAW source editing (a rendered
	// markdown cell shows its rendered HTML until then). Owned here, not in the
	// Cell, for the same reason as the collapse choice above: windowing destroys
	// and rebuilds a Cell whenever it leaves and re-enters the window, so a
	// per-instance flag would snap a cell the user is editing back to its rendered
	// view the moment it scrolled out of sight.
	//
	// Unlike `editorCollapsed` this is IN-SESSION ONLY - deliberately NOT written to
	// the per-project UI store. This notebook stays mounted for the life of its tab,
	// which is all the windowed unmount/remount needs; persisting it would reopen a
	// notebook with every markdown cell the user ever edited showing raw source
	// instead of rendered HTML, a far louder change than a collapsed editor.
	let rawEdits = $state<Record<string, boolean | undefined>>({});

	// `false` DELETES the entry rather than storing it, so this doubles as the
	// delete-path cleanup: a deleted cell can never come back under the same id, and
	// the map must not grow for the life of the tab.
	function setRawEdit(id: string, raw: boolean) {
		if ((rawEdits[id] ?? false) === raw) return;
		const next = { ...rawEdits };
		if (raw) next[id] = true;
		else delete next[id];
		rawEdits = next;
	}

	// ---- Git cell decorations ------------------------------------------------
	// The notebook-level counterpart of the editor's gutter change bars: mark
	// which *cells* differ from the notebook's git-HEAD version. The server hands
	// out HEAD's cells once (normalized through the same `deserialize` the live
	// doc uses); the diff itself is a `$derived` over the live cells, so a cell
	// lights up the moment its edit lands and goes quiet again when it is undone.
	// An untracked notebook has no baseline → no decorations.
	let gitBaselineCells = $state.raw<CellView[] | null>(null);

	async function loadGitBaseline() {
		let baseline: CellView[] | null = null;
		try {
			const res = await fetch(`/api/fs/git/head?path=${encodeURIComponent(path)}&kind=notebook`);
			const body = await res.json();
			if (res.ok && body.tracked) baseline = body.cells;
		} catch {}
		gitBaselineCells = baseline;
	}

	// Re-baseline on mount and whenever the shell signals the workspace's git
	// state may have moved; `focus` covers a commit/checkout made outside Cellar.
	$effect(() => {
		gitRefresh;
		loadGitBaseline();
	});
	onMount(() => {
		const onFocus = () => loadGitBaseline();
		window.addEventListener('focus', onFocus);
		return () => window.removeEventListener('focus', onFocus);
	});

	const gitChanges = $derived(gitBaselineCells ? notebookCellChanges(gitBaselineCells, cells) : NO_CELL_CHANGES);

	// ---- Git blame (bottom status bar) ---------------------------------------
	// Blame the whole notebook once (per-cell map keyed by stable cell id, cached),
	// then report the FOCUSED cell's record to the shell footer — exactly how a
	// FileTab reports its cursor line. Cheap: one `git blame` per notebook, refreshed
	// only on save / git-state changes, never per keystroke. A cell edited but not
	// yet committed comes back `notCommitted` ("You, uncommitted"); an untracked or
	// non-git notebook reports null (no blame bar). `blameTimer` coalesces the
	// refetch after an edit/run persists to disk.
	let cellBlame = $state.raw<Record<string, BlameLine> | null>(null);
	let blameTimer: ReturnType<typeof setTimeout>;

	async function loadBlame() {
		let map: Record<string, BlameLine> | null = null;
		try {
			const res = await fetch(`/api/fs/git/blame?path=${encodeURIComponent(path)}&kind=notebook`);
			const body = await res.json();
			if (res.ok && body.tracked) map = body.cells;
		} catch {}
		cellBlame = map;
	}

	// Refetch after a change lands on disk. Longer than the editor's 500ms autosave
	// debounce so the blame we read reflects the just-persisted source.
	function scheduleBlame() {
		clearTimeout(blameTimer);
		blameTimer = setTimeout(loadBlame, 700);
	}

	// The focused cell's blame record (or null when there's no map / no selection).
	const activeCellBlame = $derived((cellBlame && activeId && cellBlame[activeId]) || null);

	// Report it up to the shell footer whenever it changes. The change-guard is
	// load-bearing: `onBlame` writes PARENT state (`blameByPath`), so an effect that
	// re-reported the same record on every flush would spin the scheduler
	// (`effect_update_depth_exceeded`). Reporting only on an actual change breaks
	// that — the record is a stable reference within one blame map.
	let lastReportedBlame: BlameLine | null | undefined;
	$effect(() => {
		const rec = activeCellBlame;
		if (rec === lastReportedBlame) return;
		lastReportedBlame = rec;
		onBlame?.(path, rec);
	});

	// Load on mount and whenever the shell signals git state may have moved; window
	// `focus` covers a commit/checkout made outside Cellar.
	$effect(() => {
		gitRefresh;
		loadBlame();
	});
	onMount(() => {
		const onFocus = () => loadBlame();
		window.addEventListener('focus', onFocus);
		return () => {
			window.removeEventListener('focus', onFocus);
			clearTimeout(blameTimer);
		};
	});

	// ---- Follow the running cell ---------------------------------------------
	// While a cell runs in the notebook the user is VIEWING, we bring that cell
	// into view so a human can keep up with what is executing - whether the run is
	// the user's own, another tab's, or an agent's (`runningId` covers all three).
	// Four rules keep it from being hostile:
	//
	//   1. Viewed notebook only. The effect gates on `active`, so a run in a
	//      notebook the user is NOT looking at (an agent working a background
	//      notebook) never moves the viewport. This is the load-bearing scope that
	//      preserves the active/viewed-notebook decoupling: no background hijack.
	//   2. User opt-out. The `follow` preference (default on, persisted by the
	//      shell) disables the whole behavior.
	//   3. Follow-tail, not fight-the-user: we scroll only when the running cell
	//      isn't already on screen, and never while the user is typing in this
	//      notebook (a viewport jump mid-keystroke is the hostile case).
	//   4. Selection is untouched - `activeId` stays where the user left it. The
	//      running cell is marked by its own (warning-hued) accent in `Cell.svelte`.

	let followedId: string | null = null; // last running cell we scrolled to (one scroll per run)
	let lastTypedAt = 0; // last keystroke inside this notebook (see `userIsTyping`)

	// Typing guard. Focus alone is too coarse - a cell keeps editor focus long
	// after the user stopped typing, and following would silently never happen.
	const TYPING_GRACE_MS = 3000;
	function userIsTyping() {
		if (Date.now() - lastTypedAt > TYPING_GRACE_MS) return false;
		const el = document.activeElement;
		return !!(el && rootEl?.contains(el));
	}

	$effect(() => {
		const el = rootEl;
		if (!el) return;
		const onType = () => (lastTypedAt = Date.now());
		el.addEventListener('keydown', onType, true);
		return () => el.removeEventListener('keydown', onType, true);
	});

	// DOM-focus tracking (the `focusedId` pin). Attached ONLY while windowing is on —
	// with the flag off nothing can unmount, so the pin has no job and the focus path
	// carries no extra listener (the same rule the scroll-metrics effect in
	// `Notebook.svelte` follows). `focusin` bubbles, so one listener on the notebook
	// root sees an editor, a toolbar button, or the cell card itself take focus.
	// The pin is added EAGERLY (on focusin) but dropped LAZILY: a `focusout`
	// only schedules a re-read of the settled `document.activeElement`, because focus
	// moves as blur→focus in the same task (clicking another cell, CodeMirror
	// refocusing its own content) and acting on the intermediate state would unpin a
	// cell that is about to keep focus - the in-flight-focus-event case the report
	// calls out. Losing focus to somewhere outside the notebook (the find bar, the
	// sidebar) clears it: the cell is then unmount-eligible, its edit already flushed.
	$effect(() => {
		const el = rootEl;
		if (!virtualize || !el) return;
		let settle: ReturnType<typeof setTimeout> | undefined;
		const cellIdOf = (node: EventTarget | null): string | null =>
			(node as HTMLElement | null)?.closest?.('[data-cell-id]')?.getAttribute('data-cell-id') ?? null;
		const onFocusIn = (e: FocusEvent) => {
			const id = cellIdOf(e.target);
			if (id) focusedId = id;
		};
		const onFocusOut = () => {
			clearTimeout(settle);
			settle = setTimeout(() => {
				const active = document.activeElement;
				focusedId = active && el.contains(active) ? cellIdOf(active) : null;
			}, 0);
		};
		el.addEventListener('focusin', onFocusIn);
		el.addEventListener('focusout', onFocusOut);
		return () => {
			clearTimeout(settle);
			el.removeEventListener('focusin', onFocusIn);
			el.removeEventListener('focusout', onFocusOut);
		};
	});

	// "Already visible" means the cell's TOP edge is on screen with room to spare:
	// the run affordance (accent bar, spinner) lives at the top, so a tall cell
	// scrolled past its header is not actually showing the user anything.
	function cellIsVisible(el: HTMLElement): boolean {
		const parent = scrollParent(el);
		const view = parent ? parent.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
		const r = el.getBoundingClientRect();
		const top = view.top + (parent ? stickyTopInset(parent) : 0);
		return r.top >= top - 4 && r.top <= view.bottom - Math.min(r.height, 96);
	}

	function reducedMotion(): boolean {
		return !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
	}

	// Snappy programmatic scroll. The browser's native `behavior: 'smooth'` is
	// noticeably laggy on this heavy app (long main-thread frames during a run),
	// so we drive a short ease-out tween on the container's `scrollTop` ourselves
	// (~140ms) via rAF. Honors prefers-reduced-motion by jumping instantly.
	// Resolves once the scroll has SETTLED, so a jump path knows when it is safe to
	// drop its transient mount pin (see `releaseScrollPin`).
	// `isCurrent` is the supersession guard (see `scrollElementIntoView`): a newer
	// scroll on the same pane makes this tween stop writing `scrollTop` immediately,
	// so two overlapping jumps can never fight frame-by-frame over the viewport.
	const SCROLL_TWEEN_MS = 140;
	function tweenScrollTop(
		parent: HTMLElement,
		top: number,
		isCurrent: () => boolean = () => true
	): Promise<void> {
		const target = Math.max(0, Math.min(top, parent.scrollHeight - parent.clientHeight));
		const start = parent.scrollTop;
		const dist = target - start;
		if (reducedMotion() || Math.abs(dist) < 1) {
			parent.scrollTop = target;
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			let done = false;
			const settle = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve();
			};
			// A backgrounded tab suspends rAF, so the tween would never finish and the
			// jump's transient mount pin (which waits on this promise) would be held
			// forever - virtualization undone. Snap to the target and settle well past
			// the tween's own duration, so this is a backstop, never the normal path.
			// It snaps to the SAME destination the tween was heading for, so winning the
			// race costs the animation, never the landing.
			const timer = setTimeout(() => {
				if (isCurrent()) parent.scrollTop = target;
				settle();
			}, SCROLL_TWEEN_MS * 4);
			const t0 = performance.now();
			const step = (now: number) => {
				if (done) return;
				if (!isCurrent()) return settle();
				const p = Math.min(1, (now - t0) / SCROLL_TWEEN_MS);
				const eased = 1 - Math.pow(1 - p, 3); // ease-out cubic
				parent.scrollTop = start + dist * eased;
				if (p < 1) requestAnimationFrame(step);
				else settle();
			};
			requestAnimationFrame(step);
		});
	}

	// How far the pane must scroll to frame `el` deliberately: centered when it fits,
	// otherwise top-pinned near the pane's top so the cell's header + first outputs
	// are what the user sees (centering a tall cell would push its top off screen).
	function reframeDelta(parent: HTMLElement, el: HTMLElement): number {
		const inset = stickyTopInset(parent);
		const box = parent.getBoundingClientRect();
		const view = { top: box.top + inset, height: box.height - inset };
		const r = el.getBoundingClientRect();
		const margin = 24;
		return r.height + margin * 2 <= view.height
			? r.top - view.top - (view.height - r.height) / 2
			: r.top - view.top - margin;
	}

	// Deliberately REFRAME the viewport around `el` (jump-to-cell, follow-running).
	// Distinct from `scrollElementIntoViewNearest` below - the keyboard-selection
	// writer - which wants the smallest possible movement, not a reframing.
	//
	// A long jump under windowing lands TWICE, and `settle` is why it lands at all.
	// The first scroll is computed against the window's *estimated* heights for every
	// cell it flies over; the moment it moves, those cells mount and their real
	// heights replace the estimates, so the target slides out from under the tween -
	// measured at ~2.6k px of drift on a 64k px jump in a 300-cell notebook, i.e. the
	// target ended up four viewports below the fold. So we re-measure and re-scroll
	// (bounded, so a pathological notebook cannot spin). The first pass tweens (it is
	// the movement the user perceives); the corrections snap, since animating a
	// correction only adds lag to the same destination.
	//
	// WHAT counts as settled is the caller's, because the two kinds of caller want
	// different things - and conflating them is what made a streaming cell get
	// re-snapped four extra times:
	//   'frame'   - DISCRETE targets (`jumpToCell`, `revealRunning`): converge on the
	//               exact framing. The user asked to be taken to this cell.
	//   'visible' - the CONTINUOUS follow-running path (`followCell`): stop the moment
	//               the cell is on screen. Its target is *streaming*, so its own height
	//               (and, once it outgrows the viewport, its framing rule) keeps
	//               changing and an exact-framing loop would keep re-snapping a
	//               viewport the user is reading. Correcting only until visible fixes
	//               the mount-drift - which the window does NOT catch up on by itself,
	//               so leaving the cell short would silently break follow under
	//               windowing - without ever chasing a growing cell.
	// Omitted (the default) = one scroll, no re-measure.
	//
	// When layout is STATIC - windowing OFF, the shipping default - both modes settle
	// on pass 1 with a ~0 delta / an already-visible cell, so nothing re-snaps and the
	// flag-OFF path is one tween exactly as before.
	//
	// `scrollGen` is the supersession guard: a NEWER scroll on this pane cancels the
	// older loop (and its in-flight tween) on the spot, so overlapping jumps - the
	// find bar's Enter-repeat, rapid outline/search clicks, a follow-running scroll
	// landing mid-jump - never fight, and the pane rests where the LAST caller asked.
	// EVERY writer of this pane bumps it, `scrollElementIntoViewNearest` included, so
	// a keyboard selection cancels an in-flight loop rather than racing it. It is
	// per-pane and distinct from `pinSeq`, which is per-cell pin ownership; a
	// superseded loop still returns normally so its caller's release path runs.
	const SCROLL_SETTLE_PASSES = 5;
	const SCROLL_SETTLE_TOLERANCE_PX = 8;
	let scrollGen = 0;
	async function scrollElementIntoView(
		el: HTMLElement,
		opts: { settle?: 'frame' | 'visible' } = {}
	): Promise<void> {
		const gen = ++scrollGen;
		const parent = scrollParent(el);
		if (!parent) {
			el.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
			return;
		}
		const passes = opts.settle ? SCROLL_SETTLE_PASSES : 1;
		const isCurrent = () => gen === scrollGen;
		for (let pass = 0; pass < passes; pass++) {
			// The loop spans frames of DOM churn, so the target can be deleted, moved,
			// or re-rendered out from under it. A detached node measures an all-zero
			// rect, which would read as "scroll the pane to the top" on every remaining
			// pass - abandon a target that no longer exists instead.
			if (!el.isConnected || !isCurrent()) return;
			if (opts.settle === 'visible' && cellIsVisible(el)) return;
			const delta = reframeDelta(parent, el);
			if (Math.abs(delta) <= SCROLL_SETTLE_TOLERANCE_PX) return;
			if (pass === 0) await tweenScrollTop(parent, parent.scrollTop + delta, isCurrent);
			else parent.scrollTop = Math.max(0, Math.min(parent.scrollTop + delta, parent.scrollHeight - parent.clientHeight));
			if (pass + 1 >= passes) return;
			// Let the moved viewport re-plan the window (the metrics read is
			// rAF-coalesced) and the newly mounted cells report their real heights.
			await nextFrames(2);
		}
	}

	// The other pane writer: reveal `el` with the SMALLEST movement, instantly. That
	// is what makes arrow-key nav feel immediate, so this is deliberately NOT a
	// settle-loop caller (settle is for discrete jump targets; keyboard selection and
	// follow-running stay single-scroll). It bumps `scrollGen` for the same reason
	// `scrollElementIntoView` does, and it is the one choke point for every native pane
	// write THIS component makes, so a future site here cannot forget: a selection that
	// scrolled outside the guard would be undone by an in-flight loop's next corrective
	// pass, and - when it targets the SAME cell - would take pin ownership and unpin
	// that target two frames later, leaving the older loop to abandon on its
	// `isConnected` guard, i.e. the jump silently lands nowhere.
	//
	// Known exception, pre-existing and outside this component: `Cell.svelte`'s
	// search-highlight scrolls (the active match's anchor `scrollIntoView`, and
	// `EditorView.scrollIntoView` for a match inside a built editor, both from Search
	// P4) write the same ancestor pane without bumping `scrollGen`, and they fire
	// during the find-bar jump's own settle loop. Bounded, not a fight: they target the
	// very cell that jump is scrolling to, so the two converge - but their ordering
	// relative to the loop's passes is not guaranteed.
	function scrollElementIntoViewNearest(el: HTMLElement) {
		scrollGen++;
		el.scrollIntoView({ behavior: 'auto', block: 'nearest' });
	}

	// Unfold whatever collapsed sections hide `id`, so a cell the agent is running
	// is actually rendered (a `display:none` cell can neither be scrolled to nor
	// show its running accent). Fold state is runtime-only, so this costs the user
	// nothing but a re-fold. Removes exactly the folded headers whose own section
	// contains the cell - nested outer folds included, unrelated folds untouched.
	function revealCell(id: string) {
		if (!folding.hidden.has(id)) return;
		const next = new Set(foldedIds);
		for (const key of foldedIds) {
			if (computeFolding(cells, new Set([key])).hidden.has(id)) next.delete(key);
		}
		foldedIds = next;
		saveFolds();
	}

	/** A transient mount pin, identified by the cell AND the jump that took it. */
	type ScrollPin = { id: string; seq: number };
	/** What `ensureCellMounted` hands back: the node, plus the pin to release. */
	type MountedCell = { el: HTMLElement | null; pin: ScrollPin };

	// Force a jump target to mount under windowing before we query its DOM node.
	// Off-screen cells are spacers, so a `querySelector` would miss; pinning splits
	// the spacer and mounts the cell. A no-op when windowing is off (every cell is
	// already mounted). Pins are TRANSIENT by contract - every jump path releases its
	// own once the scroll settles, else they accumulate and pin the whole notebook
	// mounted, which is virtualization undone. `pinSeq` makes a release belong to the
	// jump that took it: a newer jump re-pinning the same id supersedes the older
	// release, so a rapid second jump to the same cell can't be unpinned mid-flight.
	// The sequence is captured at PIN time and carried in the returned `ScrollPin` -
	// reading it back at release time would compare the newest value against itself,
	// so an older jump resuming after a newer one re-pinned the same id would pass the
	// ownership test and unpin a target the newer jump is still scrolling to.
	const pinSeq = new Map<string, number>();
	function pinScrollTarget(id: string): ScrollPin {
		const seq = (pinSeq.get(id) ?? 0) + 1;
		pinSeq.set(id, seq);
		if (virtualize && !scrollPins.has(id)) scrollPins = new Set(scrollPins).add(id);
		return { id, seq };
	}
	function unpinScrollTarget(id: string) {
		if (!scrollPins.has(id)) return;
		const next = new Set(scrollPins);
		next.delete(id);
		scrollPins = next;
	}

	// Drop a transient pin once `settled` (the scroll it was taken for) has finished
	// AND the window has re-planned against the resulting scrollTop. Both halves
	// matter: `Notebook.svelte` reads the pane metrics rAF-coalesced, so unpinning in
	// the same frame as the scroll re-plans against the PRE-scroll viewport and
	// unmounts the very cell we just jumped to. Two frames after the scroll ends, the
	// target sits in the natural window and the pin is redundant.
	function releaseScrollPin(pin: ScrollPin, settled: Promise<void> = Promise.resolve()) {
		// Swallow BEFORE the no-pin early return: with windowing off - the shipping
		// default - nothing is ever pinned, so this is the only handler every scroll
		// promise gets, and a throw inside the settle loop would otherwise surface as
		// an unhandled rejection on the default path.
		const done = settled.catch(() => {}); // a scroll that failed must still release its pin
		if (!scrollPins.has(pin.id)) return;
		void done.then(() => nextFrames(2)).then(() => {
			if (pinSeq.get(pin.id) === pin.seq) unpinScrollTarget(pin.id);
		});
	}
	/**
	 * Resolve after `n` animation frames (the granularity the window re-plans at),
	 * with a timeout floor. rAF is the FAST path and stays load-bearing - waiting two
	 * real frames after a scroll is what stops the window re-planning against the
	 * pre-scroll viewport and unmounting the cell just jumped to - but a backgrounded
	 * tab suspends rAF entirely, and a release that never fires holds its mount pin
	 * forever, which is virtualization undone. So the timeout is a backstop, never a
	 * replacement: whichever settles first wins.
	 *
	 * The floor is therefore gated on visibility, not fixed. This app has long
	 * main-thread frames during a run (it drives its own tween precisely because of
	 * them), so a tight per-frame floor is reachable on a VISIBLE tab - and a timeout
	 * that wins there unpins BEFORE `Notebook.svelte`'s rAF-coalesced metrics read
	 * lands, re-planning against the pre-scroll viewport and unmounting the very cell
	 * just jumped to. A visible tab gets a floor well past any plausible frame; only a
	 * hidden one (rAF suspended, the leak this backstop exists for) gets a tight one,
	 * and a tab whose visibility flips mid-wait re-arms in EITHER direction - widening
	 * back on return to visible is what stops the tight floor it armed while hidden
	 * from firing once rAF has resumed but before two real frames have landed.
	 */
	const FRAME_TIMEOUT_HIDDEN_MS = 50;
	const FRAME_TIMEOUT_VISIBLE_MS = 1000;
	function nextFrames(n = 1): Promise<void> {
		const hasRaf = typeof requestAnimationFrame === 'function';
		const doc = typeof document !== 'undefined' ? document : null;
		return new Promise((resolve) => {
			let done = false;
			let timer: ReturnType<typeof setTimeout>;
			function arm(perFrame: number) {
				clearTimeout(timer);
				timer = setTimeout(settle, perFrame * n);
			}
			function onVisibility() {
				// Re-arm in BOTH directions, replacing the pending timer rather than
				// stacking one: a tab hidden at t=0 armed the tight floor, so returning to
				// visible must widen it back or that stale short timer fires before two
				// real frames land - the premature unpin the visible floor exists to stop.
				arm(doc?.hidden ? FRAME_TIMEOUT_HIDDEN_MS : FRAME_TIMEOUT_VISIBLE_MS);
			}
			function settle() {
				if (done) return;
				done = true;
				clearTimeout(timer);
				doc?.removeEventListener('visibilitychange', onVisibility);
				resolve();
			}
			if (!hasRaf) {
				arm(16);
				return;
			}
			arm(doc?.hidden ? FRAME_TIMEOUT_HIDDEN_MS : FRAME_TIMEOUT_VISIBLE_MS);
			doc?.addEventListener('visibilitychange', onVisibility);
			let left = n;
			const step = () => (--left > 0 ? requestAnimationFrame(step) : settle());
			requestAnimationFrame(step);
		});
	}

	// The single seam that makes an arbitrary cell reachable for scrolling: reveal
	// (unfold) any collapsed section hiding it, and PIN it so windowing mounts it
	// (off-screen cells are spacers, so a `querySelector` would otherwise miss).
	// Returns the cell's DOM node once it is in the tree, or null if it does not
	// exist. Virtualization only has to make this ONE primitive mount off-screen
	// cells; run-follow, jump-to-running, and the find-bar all route through it.
	// The CALLER is responsible for `releaseScrollPin(pin, settled)` once it has
	// scrolled - which is why the pin it took comes back alongside the node, rather
	// than being looked up again later (see `pinScrollTarget`). Every scroll-to-cell /
	// reveal / focus path in the app goes through here (P4), with no exceptions:
	// jump-to-running, follow-running, the find bar, the shell's outline /
	// search-result jump (via `jumpToCell`), and - via `selectAndAct` /
	// `scrollCellIntoView` - keyboard selection, cell moves, paste/undo selection,
	// `insertAndRunCode`, run-and-advance, run-and-insert-below and split-cell.
	//
	// `reveal:false` is the opt-in MOUNT-ONLY mode, for a path that needs an
	// addressable DOM node but is NOT a navigation (`mountAndFocus`, below).
	// `revealCell` unfolds a collapsed section AND persists that through
	// `saveFolds()`, so a non-navigating caller would silently expand a section the
	// user collapsed and the change would survive a reload. Everything that
	// genuinely takes the user somewhere (`selectAndAct`, `jumpToCell`,
	// follow-running, the outline/search jumps) must keep the default: scrolling to
	// a `display:none` cell shows nothing.
	async function ensureCellMounted(id: string, opts: { reveal?: boolean } = {}): Promise<MountedCell> {
		if (opts.reveal !== false) revealCell(id);
		const pin = pinScrollTarget(id);
		await tick(); // a just-revealed (unfolded) or off-screen (windowed) cell needs its DOM node
		// Scope the lookup to THIS notebook: cell ids are unique per document, not
		// across documents, and every open notebook stays mounted (hidden).
		const el =
			(rootEl?.querySelector(`[data-cell-id="${CSS.escape(id)}"]`) as HTMLElement | null) ?? null;
		return { el, pin };
	}

	/**
	 * MOUNT `id` and put command-mode focus on it, WITHOUT navigating to it - the
	 * one seam for a selection change that is not a jump (a Cmd/Ctrl or Shift
	 * gesture, and Cmd/Ctrl+A).
	 *
	 * The mount is not optional: `activeId` is also the PRIMARY every single-cell
	 * action addresses through `apiOf(activeId)`, so under windowing a primary left
	 * unmounted has no registered API and `run-cell` / `edit-mode` / `command-mode` /
	 * `split-cell` silently no-op - and the modal keyboard, which reads a keystroke's
	 * mode and target off the focused element, goes with it.
	 *
	 * What it must NOT do is what `scrollCellIntoView` does on top: chase the viewport
	 * to a cell the user did not ask to be taken to, and REVEAL it - `revealCell`
	 * unfolds the collapsed section hiding the target and `saveFolds()` PERSISTS that,
	 * so merely deselecting a cell (or pressing Cmd/Ctrl+A) would expand a section the
	 * user collapsed and the change would survive a reload. A fold-hidden target
	 * therefore neither mounts nor takes focus (a `display:none` cell cannot), leaving
	 * focus where the user already was - the accepted cost of not writing fold state.
	 * `focusCell` already focuses `{preventScroll:true}`.
	 */
	async function mountAndFocus(id: string | null) {
		if (!id) return;
		const { pin } = await ensureCellMounted(id, { reveal: false });
		apiOf(id)?.focusCell();
		// Safe to drop immediately: every caller has just made `id` the primary, and
		// `pinnedCellIds` pins the primary, so nothing depends on the transient pin.
		releaseScrollPin(pin);
	}

	// Explicit "jump to running cell": reveal + center this notebook's running
	// (or, failing that, first queued) cell, regardless of the `follow` preference,
	// the typing guard, or the imports-cell skip that the automatic follow-effect
	// honors - the user clicked the tab spinner and asked to be taken there.
	async function revealRunning() {
		const id = runningId ?? Object.keys(queued)[0] ?? null;
		if (!id) return;
		const { el, pin } = await ensureCellMounted(id);
		// The pin is redundant for a still-running cell (`runningId` pins it anyway),
		// but the queued-head fallback is only pinned while it stays a queued head.
		releaseScrollPin(pin, el ? scrollElementIntoView(el, { settle: 'frame' }) : Promise.resolve());
	}

	// The deliberate "take me to this cell" seam, shared by the find bar and the
	// shell's outline / sidebar-search rows. Reveals + MOUNTS the target (so a cell
	// windowed out by virtualization still navigates - the crucial cooperation),
	// scrolls it into view, and flashes it. `opts.foldKey` addresses one heading
	// inside a cell that holds several: the heading row is what gets scrolled to,
	// while the whole cell is what flashes. `opts.match` is accepted for a future
	// match-precise scroll (the highlight itself is Search P4's overlay). Resolves
	// to the mounted node (or null if the cell is gone).
	async function jumpToCell(id: string, opts: JumpOptions = {}): Promise<HTMLElement | null> {
		const { el, pin } = await ensureCellMounted(id);
		if (el) {
			const target =
				(opts.foldKey &&
					(el
						.querySelector(`[data-fold-key="${CSS.escape(opts.foldKey)}"]`)
						?.closest('[data-testid="heading-row"]') as HTMLElement | null)) ||
				el;
			const settled = scrollElementIntoView(target, { settle: 'frame' });
			el.classList.add('cellar-flash');
			setTimeout(() => el.classList.remove('cellar-flash'), 1200);
			releaseScrollPin(pin, settled);
		} else {
			releaseScrollPin(pin);
		}
		return el;
	}

	// Return keyboard focus to this notebook (e.g. after the find bar closes), so
	// command-mode keys work again without the user first clicking a cell.
	function focusRoot() {
		rootEl?.focus({ preventScroll: true });
	}

	async function followCell(id: string) {
		if (userIsTyping()) return;
		// Adding/updating an import re-runs the imports cell; following it would
		// reframe the viewport to it (wherever it sits) and back once the agent's
		// real cell runs - jarring. Leave the user's scroll put. Position-independent:
		// keyed on the role, not the top, so it holds now the cell can live anywhere.
		if (isImportsCell(findCell(id))) return;
		// an `add_and_run` cell (or a just-revealed / windowed one) needs its DOM node
		const { el, pin } = await ensureCellMounted(id);
		// `settle:'visible'` (not `'frame'`): this target is a STREAMING cell, so we
		// correct only until it is on screen and never chase its growing geometry.
		releaseScrollPin(
			pin,
			el && !cellIsVisible(el) ? scrollElementIntoView(el, { settle: 'visible' }) : Promise.resolve()
		);
	}

	// Follow whenever this notebook's running cell changes, and also when the user
	// switches to this tab while a run is already in flight (a hidden pane has no
	// geometry to scroll, so `active` flipping true re-runs this and catches up).
	// Turning `follow` off mid-run stops it; turning it back on catches up to the
	// still-running cell. One scroll per run: `followedId` clears when the run ends.
	$effect(() => {
		const id = runningId;
		const visible = active;
		const on = follow;
		if (!id || !on) {
			followedId = null;
			return;
		}
		if (!visible || id === followedId) return;
		followedId = id;
		// `untrack`: followCell reads (and revealCell writes) fold state - tracking
		// those would re-run this effect on every cell edit, and turn the unfold
		// into a write-what-you-read loop.
		untrack(() => followCell(id));
	});

	/** Cell ids in document order - what every selection rule resolves against. */
	const cellOrder = $derived(cells.map((c) => c.id));
	/** The selection in document order: the ids every bulk op iterates. */
	const selectedInOrder = $derived(orderedSelection(cellOrder, selectedIds));
	// Publish the selection SIZE up so the shell footer can report it. A multi-cell
	// selection reaches past the viewport (and, under windowing, past the DOM), so
	// the per-cell accent rails cannot say how big it is; the always-visible status
	// bar is the one place that stays true across a scroll.
	$effect(() => {
		onSelectionChange?.(path, selectedIds.size);
	});

	/**
	 * Collapse the selection to `id` alone - the plain, single-cell selection, and
	 * what every non-gesture selection path (keyboard nav, insert, paste, undo,
	 * delete, entering edit mode) does. `setActive` is this: a selection change with
	 * no modifier is always a collapse.
	 */
	function selectOnly(id: string | null) {
		activeId = id;
		anchorId = id;
		selectedIds = id ? new Set([id]) : new Set();
	}
	function setActive(id: string | null) {
		selectOnly(id);
	}

	/**
	 * A cell asked to become the selected one - the ONE entry point for every
	 * pointer/focus-driven selection change (`Cell`'s pointerdown and focusin).
	 *
	 * A modifier gesture goes through the pure algebra and then places DOM focus on
	 * the resulting primary itself: `Cell` `preventDefault`s a modifier press so it
	 * never opens the editor, and the keyboard dispatcher decides a keystroke's mode
	 * and target from the focused element - so a selection focus doesn't follow is a
	 * selection the next keystroke doesn't act on.
	 *
	 * The `fromFocus` guard is what makes the two events compose: a plain pointerdown
	 * always collapses, but the `focusin` that FOLLOWS a gesture (or a keyboard
	 * selection) carries no modifiers, and collapsing there would undo the range
	 * built one event earlier. It only ever spares a cell the selection ALREADY
	 * holds - the primary itself, or a member the focus promotes to primary; a plain
	 * click on any other cell still collapses.
	 */
	async function activateCell(id: string, gesture: CellActivation = {}) {
		if (gesture.extend || gesture.toggle) {
			const next = applyGesture(cellOrder, { activeId, anchorId, selected: selectedIds }, id, gesture);
			// Assigned SYNCHRONOUSLY, before the mount seam is awaited: the `focusin`
			// that follows this pointerdown must already see the new primary, or its
			// `fromFocus` guard won't recognize a re-statement and would collapse the
			// selection this gesture just built.
			activeId = next.activeId;
			anchorId = next.anchorId;
			selectedIds = next.selected;
			// Mount-only, like `selectAllCells` and for the same two reasons: toggling
			// the primary OUT hands primacy to a survivor that windowing may have left
			// with no DOM node and no registered API (focus would go nowhere, and with
			// it the modal keyboard), while a gesture on a cell the user is already
			// looking at is NOT a navigation - so it must not scroll, and above all must
			// not REVEAL, which unfolds and `saveFolds()`-persists a section the user
			// collapsed. (A selection may legitimately hold fold-hidden cells: a Shift
			// range fills in by document index and select-all takes the whole order.)
			await mountAndFocus(next.activeId);
			return;
		}
		if (gesture.fromFocus) {
			if (activeId === id) return;
			// Focus landing on another MEMBER of the selection promotes it to primary and
			// keeps the set. This is what preserves a multi-cell selection through a
			// right/middle-click on one of its cells: that press is a context-menu gesture,
			// not a selection gesture, so it never collapses - and the focus the browser
			// then hands the card (it is `tabindex=-1`) must not collapse on its behalf.
			// The anchor follows the primary, as it does when a toggle re-seats it.
			if (selectedIds.size > 1 && selectedIds.has(id)) {
				activeId = id;
				anchorId = id;
				return;
			}
		}
		selectOnly(id);
	}

	/**
	 * Drop selected ids that no longer exist (a refetch, a remote delete) and keep
	 * the invariant that the primary is a member. A selection reduced to nothing
	 * collapses onto the primary rather than leaving the notebook with no selection.
	 */
	function pruneSelection() {
		const live = new Set(cellOrder);
		const kept = new Set([...selectedIds].filter((id) => live.has(id)));
		if (activeId && live.has(activeId)) kept.add(activeId);
		if (!kept.size) {
			selectOnly(activeId && live.has(activeId) ? activeId : (cellOrder[0] ?? null));
			return;
		}
		selectedIds = kept;
		if (anchorId && !live.has(anchorId)) anchorId = activeId;
	}

	// Each Cell registers its imperative API (by id) so the shortcut actions can
	// focus/blur its editor, enter edit mode, and run its *live* editor text.
	const cellApis: Record<string, CellRegisterApi> = {};
	function registerCell(id: string, api: CellRegisterApi | null) {
		if (api) cellApis[id] = api;
		else delete cellApis[id];
	}
	function findCell(id: string | null | undefined): UICell | undefined {
		return cells.find((c) => c.id === id);
	}
	/** The per-cell API for `id`, or undefined (safe for a null/absent selection). */
	function apiOf(id: string | null | undefined): CellRegisterApi | undefined {
		return id ? cellApis[id] : undefined;
	}

	// ---- Live-kernel editor introspection ------------------------------------
	// The handle every cell editor asks for Tab completion and the Shift+Tab
	// documentation tooltip. It lives HERE because this is the only layer that knows
	// which notebook the editor belongs to - a cell knows its id, never its
	// notebook - and it is drilled down as a prop rather than reached for globally,
	// so the CodeMirror extensions stay transport-free and testable against a fake.
	//
	// One object for the life of this component: `Cell` installs it into a
	// long-lived editor extension, so a new object per render would be a new
	// completion source per render (and CodeMirror restarts a query whose source
	// identity changed). That is safe because `path` is read at CALL time rather
	// than captured - a rename/move remaps a tab's path on the SAME component
	// instance, so a captured value would keep addressing the old notebook.
	const kernelIntrospect: KernelIntrospectHandle = {
		complete: (code, cursorPos, signal) =>
			introspectRequest<CompleteOutcome>('/api/kernel/complete', { code, cursorPos }, signal),
		inspect: (code, cursorPos, detail, signal) =>
			introspectRequest<InspectOutcome>('/api/kernel/inspect', { code, cursorPos, detail }, signal)
	};

	/**
	 * POST one introspection request for THIS notebook.
	 *
	 * A verdict the SERVER reached comes back as its own `{ok:false, reason}` shape
	 * and is RETURNED, because it says something true about the kernel that the
	 * tooltip can state. Anything else - a rejected fetch, an aborted one, a reply
	 * that is not this route's shape (a proxy's HTML error page) - THROWS, because
	 * nothing was observed about the kernel and a `reason` invented here would claim
	 * one. That is the same refusal-vs-no-verdict split the rest of this file makes
	 * (see `commitExportTarget`); each caller decides what to do with a throw:
	 * completion falls silently back to CodeMirror's own sources, the tooltip says
	 * only that the server could not be reached.
	 */
	async function introspectRequest<T>(
		url: string,
		body: Record<string, unknown>,
		signal?: AbortSignal
	): Promise<T> {
		const res = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...body, path }),
			signal
		});
		const parsed = (await res.json().catch(() => null)) as { ok?: unknown } | null;
		if (!parsed || typeof parsed.ok !== 'boolean') throw new Error(`introspection failed (${res.status})`);
		return parsed as T;
	}

	// The editor holding focus IS edit mode; losing it drops back to command mode.
	// Entering an editor also collapses a multi-selection: you are now typing in one
	// cell, so the bulk ops must not still be aimed at a set the caret left behind.
	function onEditorFocus(id: string) {
		selectOnly(id);
		keyMode = 'edit';
	}
	function onEditorBlur(id: string) {
		if (activeId === id) keyMode = 'command';
	}

	// Report the live cells array (a reactive proxy) upward so the shell's
	// sidebar (outline / search / variables) reflects this notebook when active.
	// Re-runs when the array reference changes (add/delete/reorder); in-place
	// source/output edits propagate through the shared proxy without re-reporting.
	$effect(() => {
		onCellsChange?.(path, cells);
	});

	async function load() {
		fetching = true;
		try {
			const res = await fetch(`/api/notebooks?path=${encodeURIComponent(path)}`);
			const body = await res.json();
			if (!res.ok) throw new Error(body?.message || 'could not open notebook');
			cells = body.notebook.cells;
			canonicalId = body.notebook.path; // the absolute id SSE events are tagged with
			exportTarget = body.notebook.exportTarget ?? null; // nbdev export target
			exportBase = body.notebook.exportBase ?? 'workspace'; // what that path is measured from
			exportResolved = body.notebook.exportResolved ?? null; // its workspace-relative resolution
			exportResolveError = body.notebook.exportResolveError ?? null; // or why it cannot resolve
			exportHazards = body.notebook.exportHazards ?? []; // why the generated module would not import
			exportOrphanedModule = body.notebook.exportOrphanedModule ?? null; // a generated module this notebook stopped writing
			exportOtherModules = body.notebook.exportOtherModules ?? []; // where each `#| export <module>` cell goes
			kernelLoss = isKernelLoss(body.kernelLoss) ? body.kernelLoss : null; // why the kernel last lost its variables unasked
			const early = canonicalId === null ? undefined : earlyExportDerived.get(canonicalId);
			earlyExportDerived.clear();
			if (early) applyStructuralEvent(early as unknown as StructuralEvent);
			headerNumbering = body.notebook.headerNumbering ?? []; // display-only heading numbering
			hideAllCode = !!body.notebook.hideAllCode; // notebook-wide hide-code (report view)
			// The notebook's language, read back through the shared guard so a hand-edited
			// value falls to `python` here exactly as it does on the server.
			notebookLanguage = isNotebookLanguage(body.notebook.language) ? body.notebook.language : 'python';
			root = body.notebook.root ?? null; // code root (kernel cwd + sys.path)
			isPy = !!body.notebook.isPy; // a `.py` text notebook holds no root at all
			// The root list is NOT fetched here: it is gated on the root bar being
			// visible at all (the `rootBarVisible` effect above), which also covers the
			// preference revealing the bar later. Fetching on every load would be wrong
			// twice over - `load()` is also the reconnect / seq-gap / output-append
			// resync backstop, and the list only decides whether a picker is OFFERED,
			// never what runs; a genuine change arrives on `notebook:root`.

			// A notebook always has a selected cell (command mode acts on it), so
			// j/k and the rest work the moment the notebook opens. A refetch can also
			// have removed cells out from under a multi-selection, so prune it to what
			// still exists and keep the primary a member.
			if (!activeId || !cells.some((c) => c.id === activeId)) selectOnly(cells[0]?.id ?? null);
			else pruneSelection();
			loadFolds(); // restore this notebook's collapsed sections (runtime-only, per notebook)
			loadEditorCollapsed(); // restore this notebook's collapsed code editors (runtime-only)
			loadCellCollapsed(); // restore this notebook's fully collapsed cells (runtime-only)
			pruneCollapsedToCells(); // drop entries for cells deleted while we were away
			// A load RE-ESTABLISHES server truth for every cell at once, so it supersedes
			// every in-flight local write - which is exactly what the hide-from-agent
			// revert's generation guard must see. Clearing (rather than bumping per cell)
			// is what makes that true: `cells` is replaced wholesale here, so a write that
			// predates this load must neither revert nor claim anything. Without it the
			// guard misses this carrier entirely - a notebook:restored, an sse:open
			// reconnect or a seq-gap refetch would leave the pre-load generation intact,
			// so a failing hide would revert over the server's own newer state and the
			// notice would assert the OPPOSITE of what the document holds.
			agentVisibilitySeq.clear();
			// This refetch is the correctness backstop (reconnect / seq gap): the
			// freshly loaded cells carry authoritative outputs, so drop any stale live
			// run state. Otherwise a lost run:end (tab disconnected while an agent run
			// finished server-side) would leave the spinner stuck and, via runCell's
			// `runningId === id` double-submit guard, permanently refuse to re-run it.
			clearRunning();
			lastSeq = null; // reconnect refetches once here; don't also trip the seq-gap check
			// `queued` is NOT reset: the queue lives on the server and outlives this
			// refetch. Then RE-APPLY the latest queue snapshot, so a run the server
			// still holds gets its `runningId` back after the wipe above. This must be
			// the RETAINED snapshot, never a consumed one-shot: on a page reload the
			// mount load can resolve BEFORE the SSE stream opens, so `sse:open`
			// triggers this second load - and the connect-seeded `queue:changed`
			// lands (and is applied) while that load is in flight. A one-shot pending
			// was long consumed by then, so the `clearRunning()` above erased the
			// running cell for the rest of the run (the kernel badge stayed busy - it
			// rides `kernel:status`, which nothing wipes) until the next genuine
			// queue change, i.e. `run:end`. Re-applying is always safe: the snapshot
			// is the server's full statement, and a newer one overwrites this one the
			// moment it arrives.
			if (lastQueueEvent) applyQueueEvent(lastQueueEvent);
			refreshStaleness();
		} catch (err) {
			loadError = String((err as Error)?.message ?? err);
		} finally {
			fetching = false;
		}
	}
	// Load the authoritative cells from the server on mount. The server holds the
	// live doc across tab close/reopen, so a remounted tab reflects in-session
	// edits (rather than a stale snapshot), and cells are only created once the
	// real source is known — so each Cell's editor seeds with correct content.
	onMount(load);

	// The root-feedback line is the one timer this component owns outside a
	// subscription; drop it with the notebook so a torn-down tab writes nothing.
	onMount(() => () => {
		if (rootFeedbackTimer) clearTimeout(rootFeedbackTimer);
		rootFeedbackTimer = null;
	});

	// Live server→client sync. Subscribe to the shared per-tab event stream and
	// apply run-lifecycle events that target THIS notebook, so an agent-driven run
	// (or a run from another tab) shows the running indicator + streaming outputs
	// with no reload. Our own UI runs are skipped here (we render them from the
	// `/run` NDJSON response) via the per-tab `originId`, so they never double-apply.
	// Apply a structural document event (agent-driven, or from another tab) as a
	// live patch to `cells`. Insert/remove/reorder/retype in place — cheap and
	// reload-free; the seq-gap backstop refetches if we ever miss one. Each patch
	// is idempotent enough to tolerate an out-of-order or duplicate delivery.
	function applyStructuralEvent(ev: StructuralEvent) {
		if (ev.type === 'cell:added') {
			if (!ev.cell || findCell(ev.cell.id)) return; // already present → no double-insert
			const view: UICell = {
				id: ev.cell.id,
				cell_type: ev.cell.cell_type,
				source: ev.cell.source,
				outputs: ev.cell.outputs ?? [],
				metadata: ev.cell.metadata ?? {}
			};
			// `index` is authoritative when present (an insert at the very top - the
			// imports cell - has no `afterId` to hang off, and appending would be wrong).
			const i = ev.afterId ? cells.findIndex((c) => c.id === ev.afterId) : -1;
			if (typeof ev.index === 'number') {
				const at = Math.max(0, Math.min(ev.index, cells.length));
				cells = [...cells.slice(0, at), view, ...cells.slice(at)];
			} else if (i >= 0) cells = [...cells.slice(0, i + 1), view, ...cells.slice(i + 1)];
			else cells = [...cells, view];
		} else if (ev.type === 'cell:role') {
			// A cell was designated (or un-designated) the notebook's imports cell.
			// Reassign `metadata` rather than mutating it: the cell may have had no
			// `cellar` namespace at all, and a deep write would not be seen.
			const cell = findCell(ev.cellId);
			if (cell) {
				const cellar = { ...(cell.metadata?.cellar ?? {}) };
				if (ev.role) cellar.role = ev.role;
				else delete cellar.role;
				cell.metadata = { ...(cell.metadata ?? {}), cellar };
			}
		} else if (ev.type === 'cell:export') {
			// A cell was marked (or unmarked) for nbdev-style export. Reassign metadata
			// for reactivity (the cell may have had no `cellar` namespace).
			const cell = findCell(ev.cellId);
			if (cell) {
				const cellar = { ...(cell.metadata?.cellar ?? {}) };
				if (ev.exported) cellar.export = true;
				else {
					delete cellar.export;
					// The server drops a Rust main mark with the export flag (`setCellExports`).
					delete cellar.export_main;
				}
				cell.metadata = { ...(cell.metadata ?? {}), cellar };
			}
		} else if (ev.type === 'cell:export-main') {
			// The Rust main cell moved. The server emits one event per cell it changed,
			// so applying each one as it comes keeps at most one cell marked.
			const cell = findCell(ev.cellId);
			if (cell) {
				const cellar = { ...(cell.metadata?.cellar ?? {}) };
				if (ev.main) cellar.export_main = true;
				else delete cellar.export_main;
				cell.metadata = { ...(cell.metadata ?? {}), cellar };
			}
		} else if (ev.type === 'cell:hide-input') {
			// A code cell's per-cell hide-code choice changed. Reassign metadata for
			// reactivity (the cell may have had no `cellar` namespace); a null clears
			// the explicit choice so the cell follows the notebook-wide default.
			const cell = findCell(ev.cellId);
			if (cell) {
				const cellar = { ...(cell.metadata?.cellar ?? {}) };
				if (ev.hidden === null || ev.hidden === undefined) delete cellar.hide_input;
				else cellar.hide_input = !!ev.hidden;
				cell.metadata = { ...(cell.metadata ?? {}), cellar };
			}
		} else if (ev.type === 'cell:visibility') {
			// A cell was hidden from (or shown to) the agent surface. Reassign metadata
			// for reactivity (the cell may have had no `cellar` namespace). SHOWING
			// deletes the key rather than storing `false`, mirroring the server's own
			// rule, so an optimistic apply and a reload cannot disagree about the shape
			// of a visible cell's metadata.
			applyHiddenFromAgentLocally(ev.cellId, ev.hidden);
		} else if (ev.type === 'notebook:export-target') {
			// The event carries the whole stored state (base + resolution beside the
			// target), so an agent's or another tab's change lands as one consistent
			// snapshot. `exportTarget` is assigned LAST - the source guard in
			// `mcp-export-target.test.ts` pins this branch as ending with it.
			exportBase = ev.base ?? 'workspace';
			exportResolved = ev.resolved ?? null;
			exportResolveError = ev.resolveError ?? null;
			exportTarget = ev.target;
		} else if (ev.type === 'notebook:export-derived') {
			// DERIVED state, not an echo: the server publishes it whenever what the
			// marks and the target RESOLVE TO changes (on any save, and after a manual
			// export), with no `originId`, so every tab - the one that just typed
			// included - renders it. It carries no `target`/`base`: those are the
			// STORED setting, owned by `notebook:export-target`, whose `originId` echo
			// suppression is what keeps this push from clobbering a field mid-edit.
			// Without this the misplaced-`#|default_exp` message survived the very
			// source edit that fixed it, until a reload.
			exportResolved = ev.resolved ?? null;
			exportResolveError = ev.resolveError ?? null;
			exportHazards = (ev.hazards ?? []) as ExportHazard[];
			exportOrphanedModule = ev.orphanedModule ?? null;
			exportOtherModules = ev.otherModules ?? [];
		} else if (ev.type === 'notebook:root') {
			// The code root changed in another tab or from an agent (this tab's own
			// change is echo-suppressed by originId and refreshes the list itself). The
			// picker follows; the kernel was already freed server-side, so the cells'
			// run status refreshes through the `kernel:shutdown` event as usual. Any
			// feedback about OUR last change is about the root someone else just moved,
			// so it goes rather than staying to describe a state that no longer holds.
			root = ev.root ?? null;
			showRootFeedback('');
			rootsFetched = true;
			void loadRoots();
		} else if (ev.type === 'notebook:header-numbering') {
			headerNumbering = ev.levels ?? [];
		} else if (ev.type === 'notebook:hide-all-code') {
			hideAllCode = !!ev.hidden;
		} else if (ev.type === 'notebook:language') {
			// An unrecognised value can only come from a newer Cellar or a hand edit; the
			// same strict test the server applies keeps this tab on the safe default
			// rather than guessing a language for the user's code.
			notebookLanguage = isNotebookLanguage(ev.language) ? ev.language : 'python';
		} else if (ev.type === 'cell:deleted') {
			cells = cells.filter((c) => c.id !== ev.cellId);
			setRawEdit(ev.cellId, false);
			forgetCollapsed([ev.cellId]);
			if (runningId === ev.cellId) clearRunning();
			// A cell an agent (or another tab) removed leaves the selection: it no
			// longer exists, so a bulk op must not still be aimed at it. Dropping the
			// PRIMARY deliberately leaves `activeId` null rather than moving it - a
			// remote delete must not yank this user's caret to a neighbouring cell.
			if (selectedIds.has(ev.cellId)) {
				const next = new Set(selectedIds);
				next.delete(ev.cellId);
				selectedIds = next;
			}
			if (activeId === ev.cellId) activeId = null;
			if (anchorId === ev.cellId) anchorId = activeId;
		} else if (ev.type === 'cell:moved') {
			const from = cells.findIndex((c) => c.id === ev.cellId);
			if (from < 0) return;
			const next = [...cells];
			const [cell] = next.splice(from, 1);
			const to = Math.max(0, Math.min(ev.toIndex, next.length));
			next.splice(to, 0, cell);
			cells = next;
		} else if (ev.type === 'cell:type') {
			// The RECEIVING half of a type switch goes through the SAME
			// `applyCellTypeLocally` the optimistic half uses, rather than re-deriving
			// the metadata rules here: `cell:type` carries only the nbformat type and
			// the language, so every rule about what a switch DROPS (the imports role,
			// the export flag) lives on the two client halves and the server's
			// `applyCellType`. A third hand-written copy is how one gets fixed and the
			// others left behind - which is exactly what happened here, leaving this tab
			// drawing the imports/export badge over a cell the server had stripped, with
			// no further event able to correct it before a reload.
			applyCellTypeLocally(ev.cellId, logicalTypeFor(ev.cell_type, ev.language));
		} else if (ev.type === 'cell:cleared') {
			const cell = findCell(ev.cellId);
			if (cell) cell.outputs = [];
		} else if (ev.type === 'cell:rendered') {
			// A markdown cell was "run" (agent run_cell / add_and_run). Markdown doesn't
			// execute on the kernel; running it renders it, so flip the cell to its
			// rendered view. View-only (no doc mutation, no staleness recompute).
			// The raw-edit flag is OURS, so clear it here rather than relying on the
			// cell's API: windowing may have unmounted that cell, and a mounted-only
			// clear would leave it stuck on raw source when it scrolled back.
			setRawEdit(ev.cellId, false);
			cellApis[ev.cellId]?.showRendered?.();
			return;
		} else if (ev.type === 'cell:edited') {
			// Don't blindly overwrite the editor: hand the new source to the Cell,
			// which applies it only when the user isn't actively editing that cell
			// (else it surfaces a "changed on server" affordance). A fresh object
			// each time so the Cell's effect fires even on a same-source re-edit.
			const cell = findCell(ev.cellId);
			if (cell) {
				// With NO mounted Cell there is no editor to clobber and no typing to
				// protect, so the model must be written HERE - the marker alone would sit
				// unconsumed for as long as windowing keeps the cell out of the DOM, and
				// `cell.source` is what every model reader falls back to: a bulk run reads
				// it (`runCodeIds`) and the run route persists what it POSTs, so a stale
				// value would execute the pre-edit code AND write it over the agent's edit
				// in the .ipynb. It also feeds `onCellsChange` (find bar / sidebar search /
				// outline). The MOUNTED path is unchanged: the Cell owns its editor's text.
				if (!cellApis[ev.cellId]) cell.source = ev.source;
				cell.remoteEdit = { source: ev.source };
			}
		}
		// Any structural change (add/edit/type/delete/move/clear) can shift the
		// dependency graph or the run/edit stamps — recompute staleness.
		scheduleStaleness();
	}

	// The kernel's queue, rebroadcast in full on every change (and replayed to us
	// on subscribe / SSE connect). Keep only this notebook's entries, but preserve
	// their GLOBAL position so the badge tells the truth about how many runs are
	// ahead. The latest snapshot is RETAINED (each one is the server's full
	// statement, so keeping only the newest is always right): a snapshot that
	// lands before `load()` has told us our absolute id is applied at the end of
	// that load, and every LATER load re-applies it too - `load()` wipes
	// `runningId` as its stale-state backstop, so without the re-apply a refetch
	// racing a live run (a reload's `sse:open` backstop load, a seq-gap refetch,
	// a checkpoint restore) erased the running cell until the queue next changed.
	let lastQueueEvent: QueueChangedEvent | null = null;
	function applyQueueEvent(ev: QueueChangedEvent) {
		lastQueueEvent = ev;
		if (!canonicalId) return;
		const next: Record<string, number> = {};
		for (const item of ev.queue ?? []) {
			if (item.nb === canonicalId) next[item.cellId] = item.position;
		}
		queued = next;

		// The snapshot also names the cell holding each kernel, which is how a tab
		// that connects mid-run learns what is executing — `run:start` fired before it
		// was listening. Without this, such a tab renders cells "queued · 1" behind a
		// cell it shows as idle. We pick out THIS notebook's running cell (each
		// notebook has its own kernel, so at most one). Adopting a running cell here
		// does move `runningId`, so a tab that connects mid-run and is VIEWING this
		// notebook will follow it - which is the intended behavior (it is looking at
		// the notebook that is running); a background tab stays put via the `active`
		// guard on the follow effect.
		// It also carries WHEN that run started, so the elapsed clock on a run this tab
		// never saw begin is measured from the real start rather than from our arrival —
		// a query already 10 minutes in reads `10m 4s`, not `0s`. A snapshot without it
		// (the sub-ms window before the run reports in) leaves the start unknown and the
		// cell renders running with no clock.
		const running = ev.running?.find((r) => r.nb === canonicalId) ?? null;
		stdin =
			running?.cellId && (running.input || running.debug)
				? { cellId: running.cellId, input: running.input ?? null, debug: running.debug ?? null }
				: null;
		if (stdin?.input && stdin.input.id !== expandedForInputId && findCell(stdin.cellId)) {
			expandedForInputId = stdin.input.id;
			if (cellCollapsed[stdin.cellId]) setCellCollapsed(stdin.cellId, false);
		}
		if (running?.cellId) {
			if (findCell(running.cellId)) markRunning(running.cellId, running.startedAt ?? null);
		} else if (runningId) {
			// This notebook's kernel is idle: nothing of ours runs (another notebook's
			// kernel may still be busy — that is not ours to reflect).
			clearRunning();
		}
	}

	// Apply a whole streamed output to a cell's output array at its STABLE index: a
	// fresh output takes the next index (append), a rich output or a growing stream
	// element's FIRST emission overwrites/establishes its element. Subsequent growth
	// of a stream element arrives as a `run:output-append` delta (applyOutputAppend),
	// not a full re-emit, so a runaway cell no longer re-broadcasts its whole buffer
	// per chunk. Reassigning the element (not mutating in place) keeps Svelte's deep
	// `$state` proxy reactive. Events without an index (defensive / older shapes)
	// simply append.
	// Defence in depth, like applyOutputAppend's base check: an index PAST the end of
	// our array would leave a hole, and a hole throws while rendering — with no error
	// boundary anywhere in the app that takes the whole notebook's render tree down,
	// not just this cell. So an index we cannot place contiguously means this tab is
	// out of sync: bail and let the caller resync. The server keeps the two in step
	// (a mid-run clear resets that run's accumulator, so its indices restart at 0
	// alongside our emptied array), so this should be unreachable.
	function applyOutput(cell: UICell, output: CellOutput, index?: number): boolean {
		if (!cell.outputs) cell.outputs = [];
		const at = index ?? cell.outputs.length;
		if (at > cell.outputs.length) return false;
		cell.outputs[at] = output;
		return true;
	}

	// Apply a streamed-output DELTA (`run:output-append`) to a growing stream
	// element. To keep a slow streaming cell from re-broadcasting its whole buffer
	// each ~40ms flush, the server sends only what changed: splice the element's
	// text as `prev.slice(0, keep) + chunk` (a pure append has `keep === base`; the
	// terminal reducer can rewrite the tail, giving `keep < base`). `base` is the
	// length this element's text MUST currently have for the splice to be valid — a
	// mismatch means we missed the establishing frame or an earlier delta (or a
	// reconnect refetch is racing a live delta), so we return false and the caller
	// resyncs with one `load()` (authoritative: the server keeps the live doc's
	// outputs current on every flush). Reassigning the element (not mutating in
	// place) keeps Svelte's `$state` proxy reactive.
	function applyOutputAppend(cell: UICell, index: number, base: number, keep: number, chunk: string): boolean {
		const cur = cell.outputs?.[index];
		if (!cur || cur.output_type !== 'stream') return false;
		const oldText = typeof cur.text === 'string' ? cur.text : Array.isArray(cur.text) ? cur.text.join('') : '';
		if (oldText.length !== base) return false; // out of sync → caller resyncs with one load()
		cell.outputs![index] = { ...cur, text: oldText.slice(0, keep) + chunk };
		return true;
	}

	function applyRunEvent(ev: RunEvent) {
		const cell = ev.cellId ? findCell(ev.cellId) : undefined;
		if (ev.type === 'run:cleared') {
			// The cell was just QUEUED (or is starting, when there is no wait): empty its
			// prior output immediately so it reads as pending-with-no-output under the
			// "queued · N" badge, instead of lingering until its turn comes.
			if (cell) cell.outputs = [];
		} else if (ev.type === 'run:start') {
			if (cell && ev.cellId) {
				// `ev.at` is the server's run-start instant, which is also what this run's
				// `run:end` measures `durationMs` from — so the live clock hands over to
				// the settled badge with no jump.
				markRunning(ev.cellId, ev.at ?? null);
				// Following is driven by `runningId` + the viewed-notebook (`active`)
				// guard, so any run in the viewed notebook follows and a background
				// notebook's run never does - no per-actor bookkeeping needed here.
				// Clear stale output the moment execution starts (the server fires
				// run:start when the kernel is actually claimed, after any queue wait),
				// so a re-run reads as "running, no output yet" until fresh output
				// streams in — not the prior run's result lingering under a spinner.
				cell.outputs = [];
			}
		} else if (ev.type === 'run:output') {
			if (cell && !applyOutput(cell, ev.output, ev.index) && !fetching) load();
		} else if (ev.type === 'run:output-append') {
			// A stream delta whose base doesn't match means we're out of sync (a dropped
			// establishing frame / earlier delta, or a reconnect refetch racing a live
			// delta): resync with ONE load(), guarded by `!fetching` so a burst of
			// mismatches triggers at most one in-flight refetch. The load is
			// authoritative because the server keeps the live doc's outputs current on
			// every flush (setOutputsLive), so it returns the last-flushed text and the
			// next delta's base matches again — no refetch storm.
			if (cell && !applyOutputAppend(cell, ev.index, ev.base, ev.keep, ev.chunk) && !fetching) load();
		} else if (ev.type === 'run:end') {
			stampLastRun(cell, ev); // update the run-metadata badge (agent / other-tab runs)
			if (runningId === ev.cellId) clearRunning();
			scheduleStaleness(); // a finished run clears/creates staleness downstream
		}
	}

	// Store runtime-only run metadata on a cell so `Cell.svelte` renders its badge.
	// Reassigns `metadata` (not a deep mutation) to trigger reactivity even when
	// the cell had no `cellar` namespace yet. Ignores events without `at` (older
	// run:end shapes / non-run events). `refused` rides along so the badge can say
	// a run Cellar refused never ran, instead of "ran … · <how long it waited>".
	function stampLastRun(
		cell: UICell | undefined,
		ev: { at?: number; durationMs?: number; actor?: Actor; refused?: boolean }
	) {
		if (!cell || ev.at == null) return;
		const cellar: CellarNamespace = {
			...(cell.metadata?.cellar ?? {}),
			lastRun: { at: ev.at, durationMs: ev.durationMs, actor: ev.actor, ...(ev.refused ? { refused: true } : {}) } as LastRun
		};
		cell.metadata = { ...(cell.metadata ?? {}), cellar };
	}
	onMount(() =>
		subscribeEvents((ev: ClientEvent) => {
			// (Re)connect → refetch as the correctness backstop (covers events missed
			// while disconnected). `canonicalId` gates until the first load resolves.
			if (ev.type === 'sse:open') {
				if (canonicalId) load();
				return;
			}
			if (ev.type === 'hello') return;
			// The run queue spans every notebook (one kernel), so its events carry no
			// `nb` and no `seq`: each is a full snapshot. Dispatch before the
			// per-notebook filter, and without the `originId` echo suppression below —
			// the queue is shared state, not one tab's action, so every tab renders it.
			if (ev.type === 'queue:changed') {
				applyQueueEvent(ev as unknown as QueueChangedEvent);
				return;
			}
			// ipywidgets (tqdm bars) are global too: model ids are unique per kernel
			// session, so they feed one shared store keyed by model id. Dispatched
			// before the per-notebook filter and without echo suppression — the store
			// is shared state, and every mounted notebook feeding it is idempotent.
			if (isWidgetEvent(ev)) {
				applyWidgetEvent(ev as Parameters<typeof applyWidgetEvent>[0]);
				return;
			}
			// Past this point every event is a per-notebook `PublishedEvent`.
			const pe = ev as PublishedEvent;
			if (!canonicalId) {
				if (pe.type === 'notebook:export-derived') earlyExportDerived.set(pe.nb, pe);
				return;
			}
			if (pe.nb !== canonicalId) return;
			// A gap in this notebook's monotonic seq means we missed events → refetch.
			if (lastSeq !== null && pe.seq > lastSeq + 1) load();
			lastSeq = pe.seq; // advance even for our own echo, so it isn't seen as a gap
			// A checkpoint restore replaces the whole document; every tab (the initiating
			// one included, since it applies no optimistic local change) refetches.
			if (pe.type === 'notebook:restored') {
				load();
				return;
			}
			// This notebook's kernel was shut down (manual, idle cull, or venv rebind):
			// with no live kernel its cells must read "not run this session". Refetch
			// run-status/staleness (the sidebar cards update via the kernel:status
			// snapshot separately). No optimistic local change, so no originId gate.
			if (pe.type === 'kernel:shutdown') {
				scheduleStaleness();
				return;
			}
			// The kernel lost its variables without being asked (idle cull, process
			// death), or a tab dismissed that notice (`loss: null`). Server state, so
			// every tab mirrors it, the dismissing one included.
			if (pe.type === 'kernel:loss') {
				kernelLoss = isKernelLoss(pe.loss) ? pe.loss : null;
				return;
			}
			// This notebook's kernel had its user variables wiped (kernel stays alive):
			// the cells that defined a cleared name lost their run stamp, so refetch
			// staleness (they now read "not run this session" and dependents "stale").
			if (pe.type === 'kernel:variables-wiped') {
				scheduleStaleness();
				return;
			}
			if (pe.originId && pe.originId === originId) return; // our own UI action
			if (
				pe.type?.startsWith('cell:') ||
				pe.type === 'notebook:export-target' ||
				pe.type === 'notebook:export-derived' ||
				pe.type === 'notebook:header-numbering' ||
				pe.type === 'notebook:hide-all-code' ||
				pe.type === 'notebook:language' ||
				pe.type === 'notebook:root'
			)
				applyStructuralEvent(pe as unknown as StructuralEvent);
			else applyRunEvent(pe as unknown as RunEvent);
		})
	);

	// When this notebook is focused, make it the active notebook the agent-facing
	// (MCP) tools default to, and own the modal keyboard.
	$effect(() => {
		if (!active) return;
		fetch('/api/notebooks', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ path })
		}).catch(() => {});
		window.addEventListener('keydown', onKeydown, true);
		return () => {
			window.removeEventListener('keydown', onKeydown, true);
			clearPending(); // a half-typed `d` must not survive into the next tab
		};
	});

	// Command-mode keys only fire for keystrokes aimed at this notebook, so a
	// freshly activated notebook tab must take the keyboard: otherwise focus is
	// still on whatever opened it (a file-tree button) and `j`/`k` do nothing
	// until the user clicks a cell. Never steals focus from an editor in use.
	$effect(() => {
		if (!active || fetching || !rootEl) return;
		if (!rootEl.contains(document.activeElement)) rootEl.focus({ preventScroll: true });
	});

	/**
	 * Request a run. This notebook's own kernel runs one of its cells at a time
	 * (other notebooks' kernels run in parallel), but the serialization lives on
	 * the SERVER (`run-queue.js`): a run requested while this notebook's kernel is
	 * busy waits its turn in that notebook's FIFO instead of
	 * being dropped, and the `/run` response stream simply stays open across the
	 * wait. So this function no longer gates on a busy flag — it POSTs, and the
	 * server decides when the cell actually executes.
	 *
	 * The only local guard left is against enqueueing the same cell twice from the
	 * same click; the server dedupes authoritatively (`run:duplicate`), because a
	 * second tab or an agent can ask for the same cell at the same moment.
	 */
	async function runCell(id: string, source: string): Promise<void> {
		const cell = findCell(id);
		if (!cell) return;
		// Markdown "runs" by rendering client-side (in the Cell) — no kernel.
		// A raw cell is verbatim text for a downstream tool and never executes at
		// all; both persist the submitted source, which is what a Mod-Enter in such
		// a cell should do. The server refuses either shape too (`run:refused`), so
		// this is defence in depth - it only spares the round trip and the queue
		// churn, and the authoritative rule stays on the server.
		if (cell.cell_type !== 'code') {
			await editCell(id, source);
			return;
		}
		const gen = interruptGeneration;
		const prior = runPostOrder;
		let release!: () => void;
		runPostOrder = new Promise<void>((r) => (release = r));
		let prepared: string | null;
		try {
			await prior;
			prepared = interruptGeneration === gen ? await prepareRun(cell, id, gen) : null;
		} catch (err) {
			release();
			throw err;
		}
		if (prepared === null) {
			release();
			return;
		}
		source = prepared;
		// A CHAT run is deliberately NOT reported to the shell's kernel counters: it
		// touches no kernel (no session stamp, staleness n/a), and `onRunStart` is
		// what makes the navbar badge assert a live BUSY kernel and optimistically
		// mark one started. Asking a question in a notebook that never booted one
		// would otherwise read "busy" for the whole reply. The two callbacks stay
		// PAIRED - skipping the start means skipping the end - so the in-flight
		// count is never left standing.
		const kernelRun = !isChatCell(cell);
		if (kernelRun) onRunStart?.(path, id);
		cell.source = source;
		// The run's own lifecycle, learned from the server: `started` flips on the
		// `run:start` frame. Everything that mutates this cell's outputs is gated on
		// it, so a request the server refused (duplicate) or dropped (a restart
		// cancelled the queued run) never touches what is on screen.
		let started = false;
		// Track this run's fetch so an interrupt can abort it while it is queued or
		// still held by the browser's connection pool (see `runControllers`).
		const controller = new AbortController();
		runControllers.set(id, controller);
		try {
			const pending = fetch(`/api/cells/${id}/run`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ source, nb: path, originId }),
				signal: controller.signal
			});
			release();
			const res = await pending;
			if (res.ok) markSourceSaved(id, source);
			else if (unsavedFormats.has(id)) onNotice?.(`${formatterName()} formatted this cell, but the server did not save it.`);
			const reader = res.body!.getReader();
			const decoder = new TextDecoder();
			let buf = '';
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });
				let nl;
				while ((nl = buf.indexOf('\n')) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const ev = JSON.parse(line);
					if (ev.type === 'run:cleared') {
						// Emitted the instant this run enters the queue (before any wait). Clear
						// the prior output now so a queued cell shows empty under its "queued · N"
						// badge, rather than only once the kernel frees and run:start arrives.
						cell.outputs = [];
					} else if (ev.type === 'run:start') {
						// The kernel is ours now (immediately, or after a wait in the queue).
						// Clear stale output at execution start so the cell reads as
						// "running, no output yet" until fresh output streams in.
						// `ev.at` is the server's start instant — the same one this run's
						// `run:end` measures `durationMs` from — so the live elapsed clock is
						// timed from the run itself, not from when this frame reached us.
						started = true;
						markRunning(id, typeof ev.at === 'number' ? ev.at : null);
						cell.outputs = [];
					} else if (ev.type === 'output') {
						// A refused index (see applyOutput) is a NO-OP here, exactly like the
						// delta branch below — never a `load()`. Dropping it loses nothing: the
						// only way to reach it is the window between this tab emptying
						// `cell.outputs` optimistically and the server truncating that run's
						// accumulator, so the refused element is one the truncate is about to
						// discard anyway. A refetch would be actively harmful — it rebinds
						// `cells` and nulls `runningId`, while this loop captured `cell` once
						// before the await, so every later frame and `run:end`'s stampLastRun
						// would write into a detached object with nothing left to correct it
						// (our own `run:end` SSE is echo-suppressed and `lastSeq` was reset):
						// a frozen cell body and no running bar for the rest of the run.
						applyOutput(cell, ev.output, ev.index);
					} else if (ev.type === 'output-append') {
						// Streamed-output delta on our own run's stream (see applyOutputAppend).
						// A base mismatch here would only happen if we missed the establishing
						// frame on this same ordered stream — treat it as a no-op; the final
						// run:end + persisted outputs (and any SSE seq-gap refetch) settle it.
						applyOutputAppend(cell, ev.index, ev.base, ev.keep, ev.chunk);
					} else if (ev.type === 'run:end') {
						stampLastRun(cell, ev); // this tab's own user run → its badge
					}
					// `run:duplicate` / `run:cancelled` close the stream without a run:start:
					// the cell keeps its outputs untouched (we only clear on run:start) and
					// the queue badge (if any) is cleared by the `queue:changed` broadcast.
				}
			}
		} catch (err) {
			// An AbortError is an intentional cancel (the interrupt aborted this queued /
			// held run) - not a failure. Leave the cell's outputs as they are (empty for a
			// never-started run), so a cancelled queued cell reads as idle, no output.
			if ((err as { name?: string })?.name !== 'AbortError') {
				// The request itself failed (the server is gone). That IS this cell's result.
				cell.outputs = [{ output_type: 'error', ename: 'CellarError', evalue: String(err), traceback: [String(err)] }];
			}
		} finally {
			release();
			runControllers.delete(id);
			// Only a run WE actually started may clear the spinner: a request the server
			// answered `run:duplicate` was refused precisely because that cell is running
			// (here or in another tab), and clearing then would erase a live indicator.
			// The `=== id` test additionally keeps an overlapping run's spinner alone.
			if (started && runningId === id) clearRunning();
			if (kernelRun) onRunEnd?.();
			scheduleStaleness(); // this cell (and its dependents) may have changed staleness
		}
	}

	/** Resolves once the latest requested run has sent its POST, so runs reach the server in request order. */
	let runPostOrder: Promise<void> = Promise.resolve();

	/**
	 * What a code-cell run should send, or null when it must not run: the cell's
	 * current text, read after each wait, formatted first when format on run is on.
	 */
	async function prepareRun(cell: UICell, id: string, gen: number): Promise<string | null> {
		let source = liveSourceOf(id);
		const manualFormat = formatJobs.get(id);
		if (manualFormat) {
			await manualFormat;
			if (interruptGeneration !== gen) return null;
			source = liveSourceOf(id);
		}
		if (runningId === id || queued[id] != null || formattingIds.has(id)) return null;
		// Format on run: the formatted code is what runs and what the run route saves.
		if (getUserSettingFlag(FORMAT_ON_RUN_KEY) && isPythonCodeCell(cell, notebookLanguage)) {
			const formatted = await formatBeforeRun(id, source);
			if (interruptGeneration !== gen || runningId === id || queued[id] != null) {
				if (formatted !== source && (await saveCellSource(id, formatted)) === 'failed') {
					unsavedFormats.add(id);
					onNotice?.(`${formatterName()} formatted this cell, but the server did not save it.`);
				}
				return null;
			}
			if (formatted !== source) unsavedFormats.add(id);
			source = liveSourceOf(id);
		}
		return source;
	}

	/**
	 * Interrupt-triggered local cancellation of this notebook's own run requests.
	 * Called (from the shell's interrupt handler) BEFORE the interrupt hits the
	 * server, and it is what makes the interrupt actually reach the server: aborting
	 * the queued/held run fetches is synchronous and frees the browser connections
	 * they hold, so the interrupt request is no longer starved by the HTTP/1.1
	 * connection-pool limit. It also cancels those runs outright - a queued run's
	 * abort closes its stream, which the /run route turns into a `ticket.cancel()`,
	 * and a browser-held (never-sent) run is dropped before it can reach the kernel.
	 *
	 * The RUNNING cell's fetch is deliberately kept: `kernel.interrupt()` stops it
	 * server-side and its stream still delivers the KeyboardInterrupt output. Bumping
	 * `interruptGeneration` stops any in-progress sequential bulk-run loop (runAbove /
	 * runBelow / runStale) from advancing to the next cell after this abort.
	 */
	function cancelQueuedRuns() {
		interruptGeneration += 1;
		for (const [id, ctrl] of runControllers) {
			if (id !== runningId) ctrl.abort();
		}
	}

	// ---- Bulk run actions (Run all / above / below / stale) ------------------
	// Run a set of code cells one at a time, in the given (document) order. `runCell`
	// awaits the whole run before returning, so awaiting it in sequence keeps the
	// execution order — which is dependency order for these actions (a cell's
	// upstreams always precede it), so downstream cells run against fresh inputs.
	//
	// No CHAT cell reaches this loop: every caller selects through `$lib/runTargets`
	// (which skips them) or off staleness (where a chat cell reads `n/a`), so a bulk
	// run cannot spend the user's Claude quota - which is also why there is no
	// rate-limit stop here. Asking a chat cell is the deliberate per-cell act.
	//
	// Awaiting each run is also what keeps a bulk run RELIABLE: at most ONE `/run`
	// NDJSON stream is ever open, so a bulk run never oversubscribes the browser's
	// ~6-connection HTTP/1.1 pool. The old "Run all" fired every cell's POST at once
	// (fire-and-forget) and relied on the server FIFO to serialize them; on a reused
	// kernel that oversubscription intermittently churned/cancelled streams and left
	// a cell wedged "running" while later cells stayed "queued" (recovered only by
	// the ~120-210s kernel watchdog). Sequential dispatch removes that entirely —
	// which is why Run all now routes through here like Run above/below always have.
	async function runCodeIds(ids: string[]) {
		// An interrupt during the batch must stop it here, not fire the rest: each run
		// is awaited in turn, so an aborted cell's `runCell` returns like a normal
		// finish and the loop would otherwise advance to the next cell.
		const gen = interruptGeneration;
		bulkRuns += 1;
		try {
			for (const id of ids) {
				const cell = findCell(id);
				if (!cell || cell.cell_type !== 'code') continue;
				// Use the editor's LIVE text, not the debounced `cell.source`.
				const src = cellApis[id]?.currentSource?.() ?? cell.source;
				await runCell(id, src);
				if (interruptGeneration !== gen) return; // interrupted mid-batch
			}
		} finally {
			// In a `finally` so an early return (interrupted mid-batch) or a throw can
			// never leave the batch claiming to run forever.
			bulkRuns -= 1;
		}
		refreshStaleness();
	}
	/**
	 * Drive one bulk selection: run what it selected, and SAY what it left alone.
	 * `$lib/runTargets` owns which cells a bulk run skips (chat cells - see its
	 * header); this is the half that has the notice channel, so every bulk action
	 * reports through here rather than each deciding for itself whether to
	 * mention the skip.
	 */
	function runSelection(sel: RunTargets) {
		if (sel.chatSkipped.length) onNotice?.(chatSkipNotice(sel.chatSkipped.length));
		return runCodeIds(sel.ids);
	}
	function targetsInRange(from: number, to: number): RunTargets {
		return runTargets(cells.slice(from, to));
	}
	/** Run every code cell above the selected one (exclusive). */
	function runAbove() {
		const i = cells.findIndex((c) => c.id === activeId);
		if (i < 0) return;
		runSelection(targetsInRange(0, i));
	}
	/**
	 * Run every code cell above `id` (exclusive), in document order — the per-cell
	 * "Run all above" affordance. Addressed by cell id (not the active selection),
	 * so a cell's own button runs the cells above IT regardless of what's selected.
	 * A no-op on the first cell (nothing above).
	 */
	function runAboveCell(id: string) {
		runSelection(runTargetsAbove(cells, id));
	}
	/** Run the selected cell and every code cell below it (Jupyter's "run all below"). */
	function runBelow() {
		const i = cells.findIndex((c) => c.id === activeId);
		if (i < 0) return;
		runSelection(targetsInRange(i, cells.length));
	}
	/**
	 * Run every STALE code cell, in document (dependency) order — clears staleness.
	 * It needs no chat filter of its own: a chat cell's staleness is `n/a`, so it
	 * is never in this list (the same reason MCP's `run_stale` inherits the batch
	 * exclusion for free).
	 */
	function runStale() {
		runCodeIds(cells.filter((c) => staleness[c.id]?.state === 'stale').map((c) => c.id));
	}

	/**
	 * Save the notebook now (Cmd/Ctrl+S). Edits already autosave on a debounce, so
	 * the job here is to flush every cell's pending edit immediately and let the
	 * normal PATCH persistence write it — no separate save endpoint. Awaits all
	 * flushed PATCHes so the caller's "Saved" confirmation means persisted. A cell
	 * with nothing dirty flushes to a resolved no-op.
	 */
	async function save(): Promise<boolean> {
		await Promise.all(Object.values(cellApis).map((a) => a.flush?.() ?? Promise.resolve()));
		for (const id of unsavedFormats) if (!findCell(id)) unsavedFormats.delete(id);
		const outcomes = await Promise.all([...unsavedFormats].map((id) => saveCellSource(id, liveSourceOf(id))));
		const failed = outcomes.filter((o) => o === 'failed').length;
		if (failed) onNotice?.(`The server did not save ${failed} formatted cell${failed === 1 ? '' : 's'}.`);
		return failed === 0;
	}

	/** A save of `source` succeeded: the cell is no longer unsaved, if it still holds that text. */
	function markSourceSaved(id: string, source: string) {
		if (liveSourceOf(id) === source) unsavedFormats.delete(id);
		cellApis[id]?.markSaved(source);
	}

	/**
	 * How an in-flight cell-source PATCH ended, for the callers that have to know:
	 * the three REGENERATING export paths, each of which writes the `.py` module
	 * from the source the SERVER holds.
	 *
	 * - `committed`  the server took the new source
	 * - `failed`     it did not (unreachable, or a refusal), so the server still
	 *                holds the PREVIOUS source
	 */
	type EditCommit = 'committed' | 'failed';
	/**
	 * The IN-FLIGHT source writes, keyed by cell, so a regenerating path can wait
	 * for the ones it depends on to land - the `exportTargetCommit` treatment, for
	 * the sibling half of the same blur-then-click hazard.
	 *
	 * Reaching any of those controls BLURS the editor, and `Cell.svelte`'s blur
	 * handler flushes the pending edit fire-and-forget; the write that follows then
	 * went out on its own connection and could be serviced FIRST, regenerating the
	 * module from the pre-edit source and reporting success over it. Nothing healed
	 * that afterwards once an ordinary save stopped re-exporting, so each of them
	 * has to await the write it raced.
	 *
	 * Keyed by cell rather than kept as one promise because several cells can be in
	 * flight at once (a Cmd/Ctrl+S flush, an unload flush) and because WHICH cells
	 * matter differs per caller (`moduleSourceIds`), and each entry DROPS ITSELF the
	 * moment it settles - the `exportTargetCommit` rule - so a write that has
	 * already landed can never gate a later regeneration.
	 */
	const cellEditCommits = new Map<string, Promise<EditCommit>>();

	/**
	 * The cells whose SOURCE the next regeneration will read: the ones marked for
	 * export right now (`isExportCell`, asked of the shared `$lib/exportRole` rule
	 * rather than re-derived here), plus any `addressed` ids the caller is about to
	 * put INTO the module.
	 *
	 * This is what keeps every claim below true rather than merely safe. Waiting on
	 * (and refusing for) EVERY in-flight edit was over-broad in both directions: an
	 * unmarked cell mid-autosave whose PATCH failed refused an export whose module
	 * would have matched exactly, under a sentence asserting it would not - the
	 * assert-more-than-was-verified defect this whole change is about, reached
	 * through its own fix.
	 *
	 * `addressed` exists because a cell being MARKED is not yet an export cell, so a
	 * bare `isExportCell` sweep would skip exactly the edit that matters. It is
	 * deliberately NOT passed on an UNMARK: that cell is leaving the module, so its
	 * source stops being read and refusing for it would be the same false claim with
	 * the sign flipped.
	 */
	function moduleSourceIds(addressed: readonly string[] = []): string[] {
		const ids = new Set(addressed);
		for (const c of cells)
			if (isExportCell(c, exportLanguage) || exportOtherModuleName(c, exportLanguage) !== null) ids.add(c.id);
		return [...ids];
	}

	/**
	 * Wait out the cell-source writes still on the wire FOR THOSE ids, and report
	 * whether they all landed. The ONE wait every REGENERATING path takes, so the
	 * three of them cannot drift: `exportPy` (the button), `setExport` (marking a
	 * cell, which regenerates because choosing the module's contents is an explicit
	 * export action) and `commitExportTarget` (naming the module's file, likewise).
	 *
	 * SCOPED TO WHAT IS STILL IN FLIGHT, the same bound `exportTargetCommit` states
	 * for itself: `editCell`'s `drop` removes an entry the microtask after its PATCH
	 * settles, so a write that already FAILED and settled is gone from the map by
	 * the time any of this reads it. Widening that is the pre-existing
	 * silent-autosave-failure problem and is deliberately not attempted here.
	 */
	async function settleCellEdits(ids: readonly string[]): Promise<EditCommit[]> {
		const pending = ids.map((id) => cellEditCommits.get(id)).filter((p) => p !== undefined);
		return Promise.all(pending).catch(() => ['failed' as const]);
	}

	/**
	 * The ONE sentence every regenerating path says when a source write it depended
	 * on did not land, so a reword can never reach only one of them (the
	 * `unknownTokenWarning` precedent). The shared clause is the FACT; the parameter
	 * is what this caller then DID about it, which is the only thing that differs -
	 * the export ABORTS (the module is its whole product), while a mark and a target
	 * are the user's document intent and are still written.
	 */
	const unsavedExportEdit = $derived(
		`a cell edit that belongs in the ${exportModuleLanguage === null ? 'module' : `${moduleExtension(exportModuleLanguage)} module`} could not be saved`
	);
	function unsavedExportEditNotice(outcome: 'skipped' | 'proceeding'): string {
		const said = unsavedExportEdit;
		return outcome === 'skipped'
			? `Export skipped: ${said}, so the module would not have matched the notebook. Fix the edit and export again.`
			: `${said[0].toUpperCase()}${said.slice(1)}, so the module may not include it. Fix the edit and export again.`;
	}

	async function editCell(id: string, source: string, opts: { keepalive?: boolean } = {}): Promise<void> {
		await saveCellSource(id, source, opts);
	}

	/** `editCell` that also reports whether the server saved the edit. */
	async function saveCellSource(id: string, source: string, { keepalive = false }: { keepalive?: boolean } = {}): Promise<EditCommit> {
		const cell = findCell(id);
		if (cell) cell.source = source;
		const commit = commitCellEdit(id, source, keepalive);
		cellEditCommits.set(id, commit);
		const drop = () => {
			if (cellEditCommits.get(id) === commit) cellEditCommits.delete(id);
		};
		commit.then(drop, drop);
		const outcome = await commit;
		if (outcome === 'committed') markSourceSaved(id, source);
		// The edit stamped `editedAt` server-side, so this cell (and everything that
		// uses its names) may now be stale — recompute from the server's view.
		scheduleStaleness();
		return outcome;
	}

	/**
	 * The PATCH itself, split out so its outcome is a value a regenerating path can
	 * read. It never rejects: a rejected write has always been swallowed here (an
	 * autosave has no surface to report on), and those paths are the only callers
	 * that need to know, so they read `failed` rather than catch an exception.
	 */
	async function commitCellEdit(id: string, source: string, keepalive: boolean): Promise<EditCommit> {
		// Only the page-unload flush opts into `keepalive`: the browser caps the
		// combined keepalive body at ~64KB and rejects past it, so normal
		// (page-alive) autosaves stay plain fetch. `.catch` keeps a rejected PATCH
		// from surfacing as an unhandled rejection either way.
		const res = await fetch(`/api/cells/${id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ source, nb: path, originId }),
			keepalive
		}).catch(() => null);
		return res?.ok ? 'committed' : 'failed';
	}

	async function clearCell(id: string) {
		const cell = findCell(id);
		if (cell) cell.outputs = [];
		await fetch(`/api/cells/${id}/clear?nb=${encodeURIComponent(path)}&originId=${encodeURIComponent(originId)}`, { method: 'POST' });
		scheduleStaleness();
	}

	/**
	 * The client half of a type switch, shared by ALL THREE of this component's type
	 * paths so they cannot diverge: the optimistic single-cell `setType`, the
	 * optimistic `setTypeSelection` batch, and the REMOTE `cell:type` handler (an
	 * agent's or another tab's switch). The server shares its own half the same way,
	 * in `notebook.ts`'s `applyCellType`, so there are exactly two implementations of
	 * the rules - not one per call site.
	 */
	function applyCellTypeLocally(id: string, cellType: LogicalCellType) {
		const cell = findCell(id);
		if (!cell) return;
		// 'sql'/'chat' are code cells tagged cellar.language
		// ($lib/cellLanguage.js's `languageTagFor`, the ONE tag rule); 'code' clears
		// the tag. Reassign metadata (the cell may have had no cellar namespace) so
		// the grammar switch in Cell.svelte reacts.
		const lang = languageTagFor(cellType);
		cell.cell_type = nbCellType(cellType);
		const cellar = { ...(cell.metadata?.cellar ?? {}) };
		if (lang) cellar.language = lang;
		else delete cellar.language;
		// The same drop the server's `applyCellType` makes - the imports role may not
		// sit on a cell holding no Python - mirrored here for the `clampMoveIndex`
		// reason: `cell:type` carries no metadata, so a client half that skipped it
		// would keep drawing the imports badge over a cell the server has already
		// stripped, with no event able to correct it before reload. The EXPORT flag is
		// KEPT, exactly as the server keeps it: a mark the current target cannot honour
		// STRANDS and stays visible and clearable rather than being silently deleted
		// from the user's committed notebook. `hide_input` is KEPT for its own reason.
		const runnable = cell.cell_type === 'code' && !lang;
		if (!runnable && cellar.role === IMPORTS_ROLE) delete cellar.role;
		cell.metadata = { ...(cell.metadata ?? {}), cellar };
		if (cell.cell_type !== 'code') cell.outputs = [];
	}

	/**
	 * Would `cellType` be refused by the server for this notebook? The optimistic
	 * mirror of the doc layer's `assertCanHoldType` - the `clampMoveIndex` pairing -
	 * so a `.py` notebook never renders a conversion the server is about to refuse.
	 * It SAYS so on the shell's transient status line rather than returning
	 * silently, because the keyboard paths (`r`, the palette) send no request that
	 * could fail and disable no control, so a bare return is indistinguishable from
	 * a dead key. WHICH types are refused is read from `$lib/cellLanguage`, never
	 * listed again here. Enforcement stays the server's.
	 */
	function refuseUnsupportedType(cellType: LogicalCellType): boolean {
		if (offersCellType(cellType, isPy)) return false;
		noticeUnsupportedType(cellType);
		return true;
	}

	async function setType(id: string, cellType: LogicalCellType) {
		if (refuseUnsupportedType(cellType)) return;
		applyCellTypeLocally(id, cellType);
		const res = await fetch(`/api/cells/${id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ cell_type: cellType, nb: path, originId })
		}).catch(() => null);
		// A refusal this tab did not predict must SAY why and put the cell back: the
		// route emits no `cell:type` when it refuses, and this tab would suppress its
		// own echo anyway, so nothing else would ever correct the optimistic apply.
		if (!res || !res.ok) {
			await noticeRefusal(res);
			await load();
		}
		scheduleStaleness();
	}

	/**
	 * Designate `id` the notebook's imports cell, or un-designate it (`role: null`).
	 * Exactly one imports cell per notebook, so marking a new one strips the role
	 * from any other — applied optimistically here and enforced server-side by
	 * `setCellRole`. Reassign each affected cell's `metadata` (it may have had no
	 * `cellar` namespace) so the imports badge/menu react.
	 */
	async function setRole(id: string, role: string | null) {
		for (const c of cells) {
			const has = c.metadata?.cellar?.role != null;
			const target = c.id === id;
			if (!target && !has) continue; // untouched
			const cellar = { ...(c.metadata?.cellar ?? {}) };
			if (target && role) cellar.role = role;
			else delete cellar.role;
			c.metadata = { ...(c.metadata ?? {}), cellar };
		}
		await fetch(`/api/cells/${id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ role, nb: path, originId })
		}).catch(() => {});
	}

	/**
	 * What an export-directive refusal SAYS, whichever half refused - and it is
	 * conditional because the remedy is. With only the directive marking the cell,
	 * removing that line really does stop the export. With Cellar's own flag set too,
	 * it does NOT: the flag still marks the cell and the exporter still writes it, so
	 * the sentence has to name both marks rather than promise an outcome one of them
	 * does not produce.
	 *
	 * It takes the ANSWER, never the cell, because the two callers know it in
	 * different ways and only one of them can look it up. The optimistic mirror
	 * asks `exportMarkedTwice` on the cell it can see, which is sound there - nothing
	 * has contradicted that reading. The server backstop must use the flag the 409
	 * carried, because it is reached only when this tab's copy of the source was
	 * WRONG about the directive, and that same copy is what a local derivation would
	 * read: it would answer "not marked twice" for every refusal, delivering the
	 * single-mark remedy exactly where it is false.
	 */
	function exportDirectiveNotice(markedTwice: boolean): string {
		return markedTwice
			? 'That cell is marked for export twice - by an "#| export" line in its own source AND by Cellar\'s own flag. Remove that line, then unmark it here to clear the flag.'
			: 'That cell is marked for export by an "#| export" line in its own source - remove that line to stop exporting it.';
	}

	/** What to say when a cell's own `#| export <module>` line decides where it goes. */
	function exportOtherModuleNotice(module: string): string {
		return `That cell's "#| export ${module}" line sends it to another module, so Cellar cannot mark or unmark it here - edit or remove that line instead.`;
	}

	/**
	 * What to say when the server refuses a MARK because the cell is not eligible.
	 *
	 * Reachable only through a stale reading: this tab renders the toggle from
	 * `exportLanguage`, which it mirrors over SSE, so another tab's or an agent's
	 * target change in flight lets it offer a mark the document then refuses. The
	 * cell it read is looked up again, so the sentence describes what is on screen
	 * now rather than what was clicked.
	 *
	 * It states only what is OBSERVED about the cell, the split
	 * `exportStrandedExplanation` already makes for the notebook: a cell that
	 * contributes no module source in ANY language cannot be marked whatever the
	 * target is, while a cell WITH a language simply does not match this notebook's
	 * module. Naming an extension would assert a target this tab may have wrong -
	 * which is the very staleness that produced the refusal.
	 */
	function exportIneligibleNotice(id: string): string {
		return exportLanguageOf(findCell(id)) === null
			? 'That cell contributes no module source, so it cannot be marked for export.'
			: "That cell does not match this notebook's export module, so the mark was not applied.";
	}

	/**
	 * Mark (or unmark) a code cell for nbdev-style export to the `.py` module.
	 * Applied optimistically here (reassign metadata so the badge/menu react) and
	 * persisted server-side, which ALSO regenerates the module - not because a save
	 * writes it (an ordinary save no longer does) but because choosing what is IN
	 * the module is one of the three EXPLICIT export actions.
	 *
	 * That is why it waits for the in-flight cell sources, exactly as `exportPy`
	 * does and for the same reason: the click that flips this toggle blurs the
	 * editor, so `Cell.svelte` flushes the pending edit fire-and-forget, and this
	 * PATCH can be serviced FIRST - regenerating the module from the pre-edit source
	 * with nothing left to heal it. The mark itself is the user's document intent,
	 * so an edit that did not land never cancels it; it is REPORTED instead, since a
	 * module quietly built from a source the notebook has moved past is the same
	 * confident-looking lie the export button's wait exists to remove.
	 *
	 * It waits on `moduleSourceIds` rather than on every in-flight edit, and the
	 * addressed cell rides along only when it is being MARKED: on an unmark that
	 * cell is leaving the module, so its source stops being read.
	 */
	async function setExport(id: string, exported: boolean) {
		const cell = findCell(id);
		// A `.py` text notebook cannot hold a mark (`notebookHoldsExport`, the rule the
		// server refuses on too). `Cell.svelte` withholds the toggle there, so this is
		// the optimistic mirror for any other caller: nothing is applied and nothing is
		// sent, and it is SAID rather than silently dropped.
		if (exported && !notebookHoldsExport(isPy)) {
			onNotice?.(TEXT_NOTEBOOK_EXPORT_MARK_MESSAGE);
			return;
		}
		// A cell whose SOURCE carries nbdev's `#| export` is marked by that line, and
		// Cellar never writes a directive - so clearing the metadata half would leave
		// the cell exported with the toggle bouncing straight back to ON. Refused here
		// as well as on the server, and SAID on the shell's transient notice line rather
		// than silently doing nothing: the `refuseUnsupportedType` shape, for its reason
		// - a click that appears to do nothing reads as a bug. Nothing is applied and
		// nothing is sent, so there is no optimistic state to revert.
		//
		// This is the OPTIMISTIC MIRROR, which spares the round trip; it cannot be the
		// whole rule, because it reads `cell.source` and that value is deliberately NOT
		// refreshed for a MOUNTED cell whose remote edit is stashed behind the "changed
		// on server" banner. In that window the directive is on the server's copy and
		// not on ours, so the server's own refusal below is what keeps the promise.
		// A `#| export <module>` line decides BOTH directions: the cell goes into that
		// module and never into this notebook's, so a mark here would change nothing.
		const otherModule = exportOtherModuleName(cell, exportLanguage);
		if (otherModule !== null) {
			onNotice?.(exportOtherModuleNotice(otherModule));
			return;
		}
		if (!exported && exportDirectiveOwnsCell(cell, exportLanguage)) {
			onNotice?.(exportDirectiveNotice(exportMarkedTwice(cell, exportLanguage)));
			return;
		}
		// Only whether THIS key was there, and what it held - never a snapshot of the
		// whole `cellar` namespace, which is the rule `setHiddenFromAgent` already
		// follows one control along: an SSE `cell:role`/`cell:hide-input`/
		// `cell:visibility`, or a `load()` refetch, can rewrite that namespace while
		// the request is in flight, and putting a pre-click copy back would silently
		// undo a disclosure-shaped change this write never touched.
		const hadExport = cell ? 'export' in (cell.metadata?.cellar ?? {}) : false;
		const wasExport = cell?.metadata?.cellar?.export;
		if (cell) {
			const cellar = { ...(cell.metadata?.cellar ?? {}) };
			if (exported) cellar.export = true;
			else {
				delete cellar.export;
				delete cellar.export_main;
			}
			cell.metadata = { ...(cell.metadata ?? {}), cellar };
		}
		if ((await settleCellEdits(moduleSourceIds(exported ? [id] : []))).includes('failed'))
			onNotice?.(unsavedExportEditNotice('proceeding'));
		const res = await fetch(`/api/cells/${id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ export: exported, nb: path, originId })
		}).catch(() => null);
		if (!res || res.ok) return;
		// The SERVER-AUTHORITATIVE backstop for the refusal this tab could not predict.
		// Decided from the route's OWN refusal shape, never from the status alone: a
		// proxy 502/503 or an HTML error page landed no verdict, and claiming one would
		// put the toggle back ON over a cell nothing said is exported.
		const verdict = await res
			.json()
			.then((b) => (b as { reason?: string; alsoFlagged?: boolean; module?: string } | null) ?? null)
			.catch(() => null);
		// FOUR refusals revert (`py-notebook` is the server backstop for the gate
		// above), and `not-code` is the one this tab could not predict at
		// all: eligibility is a NOTEBOOK-level fact mirrored over SSE, so a target
		// change still in flight lets this tab offer a mark the document refuses.
		// Left as `{ok:true}` the phantom flag survived until the next `load()`, and
		// the export bar counted it as marked for a mark that exists in no file. The
		// revert is purely local - the stale language heals on its own when the
		// `notebook:export-target` event lands - so no cross-tab coordination is
		// involved.
		if (
			verdict?.reason !== 'export-other-module' &&
			verdict?.reason !== 'export-directive-owns-cell' &&
			verdict?.reason !== 'not-code' &&
			verdict?.reason !== 'py-notebook'
		)
			return;
		// Looked up AGAIN, because a `load()` refetch replaces `cells` and the object
		// the click read may no longer be the one on screen.
		const c = findCell(id);
		if (c) {
			const cellar = { ...(c.metadata?.cellar ?? {}) };
			if (hadExport) cellar.export = wasExport;
			else delete cellar.export;
			c.metadata = { ...(c.metadata ?? {}), cellar };
		}
		onNotice?.(
			verdict.reason === 'py-notebook'
				? TEXT_NOTEBOOK_EXPORT_MARK_MESSAGE
				: verdict.reason === 'not-code'
					? exportIneligibleNotice(id)
					: verdict.reason === 'export-other-module'
						? exportOtherModuleNotice(verdict.module ?? '<module>')
						: exportDirectiveNotice(verdict.alsoFlagged === true)
		);
	}

	/**
	 * Hide (or show) a code cell's input in place - a display-only choice that
	 * survives clean-on-save (`cellar.hide_input`). Applied optimistically here
	 * (reassign metadata so the editor hides/reveals) and persisted server-side.
	 * The source is never touched and the cell still runs.
	 */
	async function setHideInput(id: string, hidden: boolean) {
		const cell = findCell(id);
		if (cell) {
			const cellar = { ...(cell.metadata?.cellar ?? {}) };
			cellar.hide_input = hidden;
			cell.metadata = { ...(cell.metadata ?? {}), cellar };
		}
		await fetch(`/api/cells/${id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ hideInput: hidden, nb: path, originId })
		}).catch(() => {});
	}

	/**
	 * Mark (or unmark) the MAIN cell of a Rust notebook's `.rs` module - the one
	 * exported cell whose statements go inside the generated `fn main()`. One per
	 * notebook: marking a cell clears every other cell's mark and marks this one for
	 * export too, mirroring `setCellExportMain` on the server. Applied optimistically;
	 * the server regenerates the module, and a refusal it reports puts the marks back.
	 */
	async function setExportMain(id: string, main: boolean) {
		// Snapshot only this one key on every cell, never the whole namespace, so a
		// concurrent change to another key is never undone by a revert.
		const before = new Map<string, { main: boolean; exported: boolean }>();
		for (const c of cells)
			before.set(c.id, {
				main: c.metadata?.cellar?.export_main === true,
				exported: c.metadata?.cellar?.export === true
			});
		const apply = (c: (typeof cells)[number], m: boolean, exported?: boolean) => {
			const cellar = { ...(c.metadata?.cellar ?? {}) };
			if (m) cellar.export_main = true;
			else delete cellar.export_main;
			if (exported !== undefined) {
				if (exported) cellar.export = true;
				else delete cellar.export;
			}
			c.metadata = { ...(c.metadata ?? {}), cellar };
		};
		for (const c of cells) {
			if (c.id === id) apply(c, main, main ? true : undefined);
			else if (main && c.metadata?.cellar?.export_main === true) apply(c, false);
		}
		if ((await settleCellEdits(moduleSourceIds(main ? [id] : []))).includes('failed'))
			onNotice?.(unsavedExportEditNotice('proceeding'));
		const res = await fetch(`/api/cells/${id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ exportMain: main, nb: path, originId })
		}).catch(() => null);
		// A rejected fetch landed no verdict: keep what was applied and let the next
		// refetch settle it, rather than claim the mark did not take.
		if (!res || res.ok) return;
		const verdict = await res
			.json()
			.then((b) => (b as { reason?: string; message?: string } | null) ?? null)
			.catch(() => null);
		if (!verdict?.reason) return;
		for (const c of cells) {
			const b = before.get(c.id);
			if (b) apply(c, b.main, b.exported);
		}
		onNotice?.(verdict.message ?? 'The main cell could not be set.');
	}

	/**
	 * Hide (or show) a cell on the AGENT surface (`cellar.hidden_from_agent`) - a
	 * withholding choice that survives clean-on-save. Applied optimistically here
	 * (reassign metadata so the toggle reacts) and persisted server-side. Applies to
	 * EVERY cell type, so unlike `setExport`/`setHideInput` there is no code-cell
	 * gate; the source and the output are untouched and the cell still runs.
	 *
	 * SHOWING deletes the key rather than storing `false`, matching the server's own
	 * rule, so the optimistic shape and the persisted shape agree.
	 *
	 * It deliberately does NOT follow `setExport`/`setHideInput`'s fire-and-forget
	 * convention, and that divergence is the point rather than an inconsistency to
	 * harmonise away: those two are PREFERENCES whose failure is cosmetic, while
	 * this one is a WITHHOLDING control whose failure is a false claim of
	 * concealment - a row reading "hidden from AI agents" over a document that still
	 * hands the cell to every agent read, chat transcript and MCP tool. A refetch
	 * eventually corrects it (an SSE drop, a seq gap), which makes the window rare,
	 * not honest. So the outcome is READ - and read as the SAME three-way split
	 * `commitExportTarget` already uses in this file (`VisibilityCommit` mirrors
	 * `TargetCommit`), rather than as a boolean, because "the server refused" and
	 * "we never heard back" are different facts and only one of them licenses a
	 * claim about the cell's disclosure state:
	 *
	 * - `committed`   the server stored it
	 * - `refused`     the server REJECTED it (no such cell); the flag goes back and
	 *                 the notice SAYS what is true
	 * - `writeFailed` the notebook write failed, and `setVisibility` ROLLED ITS OWN
	 *                 change back before rethrowing, so the document holds the prior
	 *                 value and the same definite copy is true
	 * - `unreachable` the request landed no verdict we can read; CLAIM NOTHING
	 * - `superseded`  another writer owns the cell: touch nothing, say nothing
	 *
	 * `unreachable` is the one that must not revert, and it is the whole reason this
	 * is not a boolean. A rejected fetch does NOT mean the write did not happen: the
	 * reachable path is a SHOW the server applied and persisted whose response was
	 * lost on the way back (the connection dropped - a second `cellar` launch in this
	 * folder reaps the running instance, `cellar cleanup`, a transient socket error).
	 * The document then holds the cell VISIBLE, so REVERTING IS WHAT MANUFACTURES THE
	 * DIVERGENCE - and telling the user the cell is still hidden asserts a
	 * concealment that was just revoked, the exact failure this control exists to
	 * prevent. So the flag is left as applied, the notice says only that the change
	 * could not be CONFIRMED, and the normal refetch paths settle it; there is
	 * deliberately no bespoke `load()` here.
	 *
	 * A verdict is READABLE only when the reply carries this route's own
	 * `{ok:false, reason}` shape. Anything else - a rejected fetch, a proxy 502/503,
	 * an HTML error page - is `unreachable`, exactly as the sibling decides it.
	 *
	 * The revert is SUPERSEDE-SAFE by GENERATION (`agentVisibilitySeq`, the per-cell
	 * `pinSeq` shape and the `exportTargetCommit`/`statusSeq` reasoning), never by
	 * comparing the cell's VALUE against what we wrote: an SSE `cell:visibility`, a
	 * `load()` refetch or another local flip may have landed while the request was in
	 * flight, and a value test cannot tell "the cell still holds what WE wrote" from
	 * "someone else just wrote the same value" - so an agent hiding the cell during
	 * our own failed hide read as ours, was reverted, and the row then claimed the
	 * OPPOSITE of what the server holds. A superseded write therefore does nothing at
	 * all: no revert, and no notice either, because another writer owns the cell and
	 * anything we said would describe a state we no longer own. When it does fire it
	 * restores THAT KEY alone rather than a whole metadata snapshot, which would
	 * clobber a concurrent change to the export flag one control along.
	 *
	 * The network write is SERIALIZED PER CELL (`agentVisibilityWrites`): two rapid
	 * flips of one toggle issue two PATCHes of the same field to the same URL, and
	 * if they settle out of order the server ends on the FIRST click's value while
	 * the row shows the second's - silently, since both responses are `ok` (no
	 * revert, no notice) and both `cell:visibility` echoes carry this tab's
	 * `originId` (both suppressed). In the dangerous direction the row reads "hidden
	 * from AI agents" over a document that hands the cell to every agent surface. The
	 * window is small; the direction is what makes it worth closing here.
	 *
	 * Scoped to this control ALONE, and deliberately not extended to `setExport` /
	 * `setHideInput`: those are preferences whose worst case is a stale display,
	 * while this is the disclosure control - doing it there too is worth deciding
	 * separately rather than inheriting from here.
	 *
	 * Only the FETCH is serialized: the optimistic apply stays immediate, or the row
	 * would stop responding to a click while a request is in flight. That ordering is
	 * safe BECAUSE of the generation guard above - the second click's optimistic
	 * apply bumps the generation, so when the first write's turn comes and it fails,
	 * its revert sees itself superseded and does nothing. The two are one mechanism;
	 * do not "simplify" either half without the other.
	 */
	async function setHiddenFromAgent(id: string, hidden: boolean): Promise<VisibilityCommit> {
		const before = findCell(id)?.metadata?.cellar ?? {};
		const had = 'hidden_from_agent' in before;
		const was = before.hidden_from_agent;
		applyHiddenFromAgentLocally(id, hidden);
		const seq = agentVisibilitySeq.get(id);
		const prior = agentVisibilityWrites.get(id);
		const run = (async (): Promise<VisibilityCommit> => {
			if (prior) await prior;
			const res = await fetch(`/api/cells/${id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ hiddenFromAgent: hidden, nb: path, originId })
			}).catch(() => null);
			if (res?.ok) return 'committed';
			// Read ONCE, and only this route's own refusal shape counts as a verdict.
			const body = res
				? await res
						.json()
						.then((b) => (b && typeof b === 'object' ? (b as Record<string, unknown>) : null))
						.catch(() => null)
				: null;
			const reason = typeof body?.reason === 'string' ? body.reason : null;
			if (agentVisibilitySeq.get(id) !== seq) return 'superseded';
			if (!reason) {
				onNotice?.(
					'That cell was not confirmed changed - the server did not answer. Reload to see whether it is hidden from AI agents.'
				);
				return 'unreachable';
			}
			const now = findCell(id);
			if (now) {
				const cellar = { ...(now.metadata?.cellar ?? {}) };
				if (had) cellar.hidden_from_agent = was;
				else delete cellar.hidden_from_agent;
				now.metadata = { ...(now.metadata ?? {}), cellar };
				bumpAgentVisibilitySeq(id);
			}
			onNotice?.(
				hidden
					? 'That cell is still VISIBLE to AI agents - hiding it was not saved.'
					: 'That cell is still HIDDEN from AI agents - showing it was not saved.'
			);
			return reason === 'write-failed' ? 'writeFailed' : 'refused';
		})();
		agentVisibilityWrites.set(id, run);
		try {
			return await run;
		} finally {
			// drop the entry once this cell's chain has drained, the way the server's
			// own `withPathLock` does, so the map never grows with the session
			if (agentVisibilityWrites.get(id) === run) agentVisibilityWrites.delete(id);
		}
	}

	/**
	 * What became of an agent-visibility write - the `TargetCommit` shape, member for
	 * member, because the two answer the same question and a second vocabulary for it
	 * is how one of them quietly loses a case. See `setHiddenFromAgent`'s header for
	 * what each outcome licenses; the one that matters is that `unreachable` claims
	 * NOTHING about the cell's disclosure state.
	 */
	type VisibilityCommit = 'committed' | 'refused' | 'unreachable' | 'writeFailed' | 'superseded';

	/**
	 * One in-flight agent-visibility write per cell - the tail-chain that makes two
	 * rapid flips of one toggle land in the order they were clicked. A cell's entry
	 * is deleted when its chain drains (see `setHiddenFromAgent`), so this holds only
	 * writes that are actually outstanding.
	 */
	const agentVisibilityWrites = new Map<string, Promise<VisibilityCommit>>();

	/**
	 * Per-cell ownership of the agent-visibility flag - the `pinSeq` shape, and what
	 * makes `setHiddenFromAgent`'s revert a real generation guard rather than a value
	 * test. Bumped by every LOCAL write of `hidden_from_agent` (the optimistic apply,
	 * the revert) and by every APPLIED `cell:visibility`, so a failed write can tell
	 * whether it still owns the cell. Transient and never persisted: it describes who
	 * wrote last in THIS tab's session, not anything the `.ipynb` records. Entries are
	 * not pruned on delete, but only because there is nothing to gain (one Map entry
	 * per toggled cell): pruning would be SAFE here, unlike under `pinSeq`'s per-cell
	 * counting, since the single monotonic counter below means a removed entry's next
	 * bump yields a strictly larger, never-before-issued token that no captured token
	 * can match. `load()` relies on exactly that when it clears the map wholesale.
	 *
	 * The token is drawn from ONE monotonically increasing counter for the life of
	 * this component, so it is globally unique and the map is per-cell only in WHICH
	 * cell a token names - never in how the token is counted. That is what makes
	 * `load()`'s wholesale `clear()` safe: minted per cell as `(current ?? 0) + 1`, a
	 * cleared map re-issues `1` to the very next write, colliding with the token an
	 * in-flight write already captured whenever that write was the cell's first - the
	 * common case, not an exotic one. The failed write then read as still owning a
	 * cell another writer had taken, reverted over the server's newer value and
	 * announced the OPPOSITE of what the document holds: exactly the false-concealment
	 * claim this guard exists to prevent, reached through the one carrier that
	 * supersedes every in-flight write at once.
	 */
	let agentVisibilityWrite = 0;
	const agentVisibilitySeq = new Map<string, number>();
	function bumpAgentVisibilitySeq(id: string) {
		agentVisibilitySeq.set(id, ++agentVisibilityWrite);
	}

	/**
	 * Write the agent-visibility flag onto the local cell in its CANONICAL shape, the
	 * ONE place that shape lives on this side: the optimistic apply and the SSE
	 * handler must both DELETE the key on show (the server's own rule), or an
	 * optimistic flip and a reload disagree about what a visible cell's metadata
	 * looks like. Metadata is reassigned so the toggle reacts even for a cell that
	 * had no `cellar` namespace.
	 *
	 * The failed-write revert in `setHiddenFromAgent` deliberately does NOT come
	 * through here and must not be "unified" into it: this writes the canonical shape
	 * (set `true`, or delete the key), while a revert restores a SNAPSHOT - which may
	 * be the one shape this writer never emits, a pre-existing explicit `false`.
	 * Widening this to take a restore value would make it express a legacy shape it
	 * otherwise never needs; unifying the two would silently lose the ability to
	 * restore that shape at all. It bumps the same generation, so ownership is
	 * tracked for all three writes either way.
	 */
	function applyHiddenFromAgentLocally(id: string, hidden: boolean) {
		const cell = findCell(id);
		if (!cell) return;
		const cellar = { ...(cell.metadata?.cellar ?? {}) };
		if (hidden) cellar.hidden_from_agent = true;
		else delete cellar.hidden_from_agent;
		cell.metadata = { ...(cell.metadata ?? {}), cellar };
		bumpAgentVisibilitySeq(id);
	}

	/**
	 * Flip the notebook-wide "hide all code inputs" (report view) default.
	 * Optimistic + persisted. Per-cell `hide_input` choices still win over it.
	 */
	async function toggleHideAllCode() {
		const next = !hideAllCode;
		hideAllCode = next;
		await fetch('/api/notebooks/hide-code', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ hidden: next, path, originId })
		}).catch(() => {});
	}

	/**
	 * Fetch the workspace's code roots (for the picker). Never throws: a failure
	 * leaves the list as it was, and the notebook's OWN root — which is what
	 * actually runs — comes from the notebook load, not from here.
	 *
	 * Generation-guarded: only the newest fetch may apply, so an older reply landing
	 * last cannot restore a stale list (and with it a "missing on disk" banner for a
	 * directory that has since been restored).
	 */
	async function loadRoots() {
		const seq = ++rootsSeq;
		try {
			const res = await fetch(`/api/notebooks/root?path=${encodeURIComponent(path)}`);
			const body = await res.json();
			if (res.ok && seq === rootsSeq) availableRoots = body.roots ?? [];
		} catch {
			// Offline / route error: keep whatever the picker already had.
		}
	}

	/**
	 * The outcome of the last root change, shown beside the picker. Self-dismissing:
	 * it describes ONE action at ONE moment, so leaving it in the bar indefinitely
	 * would keep asserting it over a notebook the user has since moved on from.
	 */
	function showRootFeedback(msg: string) {
		rootFeedback = msg;
		if (rootFeedbackTimer) clearTimeout(rootFeedbackTimer);
		rootFeedbackTimer = msg
			? setTimeout(() => {
					rootFeedback = '';
					rootFeedbackTimer = null;
				}, ROOT_FEEDBACK_MS)
			: null;
	}

	/**
	 * The outcome of the last language change, beside the selector. Self-dismissing
	 * for the same reason the root bar's is: it describes ONE action at ONE moment.
	 */
	function showLanguageFeedback(msg: string) {
		languageFeedback = msg;
		if (languageFeedbackTimer) clearTimeout(languageFeedbackTimer);
		languageFeedbackTimer = msg
			? setTimeout(() => {
					languageFeedback = '';
					languageFeedbackTimer = null;
				}, ROOT_FEEDBACK_MS)
			: null;
	}

	/**
	 * Set the notebook's language, then let the server's answer settle it.
	 *
	 * NOT optimistic (the `setRootValue` rule): it can be refused on a `.py` text
	 * notebook, and it moves the export target's extension, so the reply is what
	 * both this state and the target field are settled from. Nothing per-cell is
	 * written by either side, which is why switching costs no kernel and no cell
	 * rewrite - see `setNotebookLanguage`.
	 *
	 * FOUR outcomes - the `TargetCommit` / `VisibilityCommit` vocabulary this file
	 * already uses, member for member, because they answer the same question and a
	 * second spelling of it is how one of them quietly loses a case:
	 *
	 * - `committed`   the server stored it; adopt what the reply says it HOLDS
	 * - `refused`     a `.py` text notebook, or an unknown value: nothing changed,
	 *                 so the select goes back to what the server holds and says why
	 * - `writeFailed` the opposite of a refusal - the live document HOLDS the new
	 *                 language, so `run.ts` compiles every code cell in it from now
	 *                 on, and only the save failed; ADOPT it and say only that it
	 *                 could not be SAVED
	 * - `unreachable` the request landed no verdict we can read; CLAIM NOTHING
	 *
	 * `unreachable` is the one that must not revert, and it is why this is not the
	 * three-way split it started as. A rejected fetch does NOT mean the write did
	 * not happen: the server can have applied it, PERSISTED it, published
	 * `notebook:language` carrying this tab's own `originId` (so this tab suppresses
	 * its own echo) and lost only the response on the way back. Reverting there is
	 * what MANUFACTURES the divergence this whole axis exists to prevent - a select
	 * reading Python over a document every code cell of which now compiles as
	 * `%%mojo` - under a sentence asserting the opposite. So the applied value is
	 * left standing (which `Notebook.svelte`'s resync effect then keeps, since it
	 * reads `notebookLanguage` once `languageBusy` clears), the notice says only
	 * that the change could not be CONFIRMED, and the ordinary refetch paths settle
	 * it; there is deliberately no bespoke `load()` here.
	 *
	 * A verdict is READABLE only from the reply BODY carrying this route's own
	 * shape - `{ok:true}`, `{ok:false, reason}` or `{writeFailed}`. NEVER from the
	 * status code: a proxy 502/503 or an HTML error page is a 5xx that landed no
	 * verdict at all, and reading a status as one would report it as accepted.
	 *
	 * There is no `superseded` member: `languageBusy` gates the whole function, so
	 * exactly one language change is ever in flight and there is no second writer
	 * of this value in this tab to be superseded BY.
	 */
	async function setLanguageValue(next: NotebookLanguage): Promise<LanguageCommit> {
		if (next === notebookLanguage || languageBusy) return 'superseded';
		languageBusy = true;
		showLanguageFeedback('');
		const was = notebookLanguage;
		try {
			const res = await fetch('/api/notebooks/language', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ language: next, path, originId })
			}).catch(() => null);
			// Read ONCE, and only this route's own shape counts as a verdict.
			const body = res
				? await res
						.json()
						.then((b) => (b && typeof b === 'object' ? (b as Record<string, unknown>) : null))
						.catch(() => null)
				: null;
			const writeFailed = typeof body?.writeFailed === 'string' ? body.writeFailed : null;
			const refused =
				body?.ok === false && writeFailed === null && typeof body?.message === 'string' && typeof body?.reason === 'string'
					? body.message
					: null;
			if (!body || (body.ok !== true && writeFailed === null && refused === null)) {
				// NO VERDICT. Keep the value the user asked for - the write may well have
				// landed - and claim nothing about it.
				notebookLanguage = next;
				scheduleStaleness();
				showLanguageFeedback(
					`Not confirmed - the server did not answer. This notebook is showing ${NOTEBOOK_LANGUAGE_LABELS[next]}; reload to see what it really holds.`
				);
				return 'unreachable';
			}
			notebookLanguage = isNotebookLanguage(body.language) ? body.language : notebookLanguage;
			// The stored target's extension may have MOVED with the language, and this
			// tab suppresses its own `notebook:export-target` echo (originId), so the
			// reply is the only thing that can settle its field. Adopted as one snapshot,
			// in the same order the SSE branch uses (`exportTarget` LAST), rather than
			// re-deriving an extension here - the server is what stored it.
			const t = body.exportTarget as
				| { base?: string; resolved?: string | null; resolveError?: string | null; target?: string | null }
				| undefined;
			if (t) {
				exportBase = t.base ?? 'workspace';
				exportResolved = t.resolved ?? null;
				exportResolveError = t.resolveError ?? null;
				exportTarget = t.target ?? null;
			}
			// The language decides which cells the Python dataflow graph even contains, so
			// every verdict in the notebook has just changed - and this tab suppresses its
			// OWN `notebook:language` echo (originId), so nothing else would recompute
			// them. (Another tab's change goes through `applyStructuralEvent`, which
			// schedules this for the same reason.)
			if (notebookLanguage !== was) scheduleStaleness();
			if (refused !== null) {
				showLanguageFeedback(refused);
				return 'refused';
			}
			showLanguageFeedback(
				writeFailed !== null
					? `Applied to this session - code cells now run as ${NOTEBOOK_LANGUAGE_LABELS[notebookLanguage]}, but the notebook could not be saved: ${writeFailed}`
					: `Applied - code cells now run as ${NOTEBOOK_LANGUAGE_LABELS[notebookLanguage]}.${
							body.namespace_cleared ? ' The kernel was freed, so its variables are cleared.' : ''
						}`
			);
			return writeFailed !== null ? 'writeFailed' : 'committed';
		} finally {
			languageBusy = false;
		}
	}

	/**
	 * What became of a notebook-language write - the `TargetCommit` shape, because
	 * the two answer the same question. See `setLanguageValue`'s header for what each
	 * outcome licenses; the one that matters is that `unreachable` claims NOTHING and
	 * therefore may not revert the select. `superseded` is only ever the early return
	 * for a no-op or a change already in flight - nothing was sent.
	 */
	type LanguageCommit = TargetCommit;

	/**
	 * Declare (or clear, with '') this notebook's code root, then let the server's
	 * answer settle the state — NOT optimistically, unlike the display settings
	 * beside it: this one frees the kernel and can be REFUSED (a root that is not a
	 * usable directory inside the workspace), so showing it as applied before the
	 * server agrees would claim the notebook runs somewhere it does not.
	 */
	async function setRootValue(next: string) {
		rootBusy = true;
		showRootFeedback('');
		try {
			const res = await fetch('/api/notebooks/root', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ root: next, path, originId })
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(body?.message || 'could not set the code root');
			root = body.root ?? null;
			// This tab suppresses its OWN `notebook:root` echo (originId), so nothing
			// else refreshes the list — and it has just changed: a newly declared root
			// gains a notebook, and one whose directory came back stops being "missing".
			void loadRoots();
			// Adopting an external worktree may also have written agent config there,
			// and that write is REPORTED rather than thrown — so anything it has to say
			// (most importantly: written, but the checkout will show it as untracked)
			// rides the same feedback line instead of being discarded.
			const agentNote = agentConfigNotice(body.agent_config);
			const applied = !body.changed
				? 'Already running there.'
				: body.namespace_cleared
					? 'Kernel freed — variables cleared; the next run starts in the new root.'
					: 'Applied — the kernel will start in the new root.';
			showRootFeedback(agentNote ? `${applied} Note: ${agentNote}` : applied);
		} catch (err) {
			showRootFeedback(String((err as Error)?.message ?? err));
		} finally {
			rootBusy = false;
		}
	}

	/**
	 * What became of a target write. Five OUTCOMES, not a boolean: a single flag
	 * conflated three of them and each conflation surfaced as its own defect -
	 * an unreachable server read as success (the field kept a value the server
	 * never stored, and the export then reported success against the OLD target),
	 * while a merely SUPERSEDED write read as a refusal and turned the export
	 * button into a dead control that issued no request and said nothing.
	 *
	 * - `committed`   the server stored it
	 * - `refused`     the server REJECTED the path; explained
	 * - `unreachable` the request landed no verdict we can read; explained
	 * - `writeFailed` the path was ACCEPTED but could not be saved; explained
	 * - `superseded`  the field moved on, so a newer value owns it: touch nothing
	 *
	 * `writeFailed` is the fifth because the route validates before it mutates: a
	 * disk failure leaves the live document HOLDING the target, so saying it was not
	 * set sent the user to fix a path that was never wrong. It is decided by the
	 * `writeFailed` FLAG the route sets, never by the status code - any other 5xx (a
	 * proxy 502/503, an HTML error page) landed no verdict and is `unreachable`,
	 * which must never claim the target was accepted.
	 */
	type TargetCommit = 'committed' | 'refused' | 'unreachable' | 'writeFailed' | 'superseded';
	/**
	 * The IN-FLIGHT target write, so the manual export can wait for it to land -
	 * and learn its outcome, since pressing Export blurs the input and therefore
	 * commits the edit first.
	 *
	 * It is dropped the moment it SETTLES, because that is what makes the abort in
	 * `exportPy` belong to the blur-then-click interaction and nothing else: a
	 * refusal kept here after settling silently aborted the NEXT manual export -
	 * one that would have run fine against the stored target - and produced no
	 * message at all, since the export never issued a request to report on.
	 */
	let exportTargetCommit: Promise<TargetCommit> | null = null;

	/**
	 * Set (or clear) the notebook's `.py` export target. Optimistic + persisted; the
	 * field then ADOPTS whatever the reply says the document holds, and the reason is
	 * said out loud whenever that is not what was sent.
	 *
	 * The SERVER is the only place this value lives. The tab deliberately keeps no
	 * copy of it: two of them (the last confirmed value and the last sent one) needed
	 * a rule apiece to stay agreeing with each other and with the server, and each
	 * rule had its own hole - a write failure left the two describing different paths,
	 * so retyping the previous one wrote nothing while the server kept the newer; and
	 * a background refetch resolving inside a commit window seeded them staler than
	 * the write in flight. Every reply carries `target`, so there is nothing to
	 * reconcile: a refusal reverts to what the server really holds, and a redundant
	 * identical POST (the setter is idempotent and writes byte-identically) is the
	 * accepted price of having no skip-check to get wrong.
	 *
	 * The route refuses a `.py` text notebook (which stores no cellar metadata), a
	 * target escaping the workspace and one that names no module Cellar can generate
	 * (anything but `.py`, `.mojo` or `.rs`), and it emits
	 * `notebook:export-target` only on success, which this tab would echo-suppress
	 * anyway. So without reading the response the input kept showing a rejected path
	 * and the export bar read as configured over metadata holding nothing, reverting
	 * silently on the next reload: the very "shown a setting that does nothing"
	 * failure those refusals were added to prevent, one layer up. The reason goes to
	 * the shell's existing transient notice channel, like every other refused write
	 * here - a refusal with no surface is indistinguishable from a dead control.
	 *
	 * Called ONCE PER EDIT, from the input's `change` (a blur after typing, or Enter)
	 * - never per keystroke. Per-keystroke writing was harmless only while the route
	 * could refuse nothing: with real refusals it made every character of a bad path
	 * 400, revert the field and move the caret, and the debounce + generation guard +
	 * pending-value mirror stacked to contain that were themselves a race. One commit
	 * per edit removes all of it: an unmodified blur fires no `change`, so clicking
	 * through the field still writes nothing.
	 *
	 * `change` is not reliably delivered before unload, though, so a value typed and
	 * never blurred would be lost on a reload or a tab close - which is why the field
	 * also flushes on `pagehide` (`Notebook.svelte`), the idiom `Cell.svelte` already
	 * uses for its debounced edit, and on unload ONLY. That flush passes
	 * `keepalive`, so the write survives the page going away.
	 */
	function setExportTargetValue(target: string, { keepalive = false }: { keepalive?: boolean } = {}) {
		const next = target.trim() || null;
		exportTarget = next;
		const commit = commitExportTarget(target, next, keepalive);
		exportTargetCommit = commit;
		const drop = () => {
			if (exportTargetCommit === commit) exportTargetCommit = null;
		};
		commit.then(drop, drop);
	}

	async function commitExportTarget(raw: string, next: string | null, keepalive = false): Promise<TargetCommit> {
		// Naming the module's file REGENERATES it from the cells marked right now, so
		// this takes the same wait as the export button and the per-cell mark: tabbing
		// (or clicking) into this input blurs the editor, whose flushed edit is still
		// on the wire. NOT on the unload flush - the page is going away, so awaiting
		// anything there loses the write `keepalive` exists to deliver - and not on a
		// CLEAR, which names no module, so no source is read and there is nothing a
		// failed edit could affect. A target that did not land is the user's setting
		// and is still stored; the unsaved edit is reported instead.
		if (!keepalive && next != null && (await settleCellEdits(moduleSourceIds())).includes('failed'))
			onNotice?.(unsavedExportEditNotice('proceeding'));
		const res = await fetch('/api/notebooks/export-py', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			// `base` rides every path commit: with no stored target the select's choice
			// is client-local (a base alone is meaningless server-side), so this is the
			// moment it becomes real.
			body: JSON.stringify({ op: 'set-target', target: raw, base: exportBase, path, originId }),
			// Only from the unload flush: the request must outlive the page, and this body
			// is one path, far under the ~64KB a keepalive body is capped at.
			keepalive
		}).catch(() => null);
		// Read ONCE. Every set-target reply states the target the document HOLDS, which
		// is what the field adopts on every outcome the server answered at all - that
		// reply is the only copy of this value the tab has.
		const body = res
			? await res
					.json()
					.then((b) => (b && typeof b === 'object' ? (b as Record<string, unknown>) : null))
					.catch(() => null)
			: null;
		// The one comparison left, and it is against the FIELD rather than any memory of
		// server state: while this write was on the wire the value moved on (the user
		// typed again, or an agent's / another tab's `notebook:export-target` landed, or
		// a refetch did), so a newer value owns it and writing our reply back would
		// discard state this write knows nothing about.
		if (exportTarget !== next) return 'superseded';
		const knowsHeld = !!body && 'target' in body;
		const held = knowsHeld ? ((body!.target ?? null) as string | null) : null;
		// The base + resolution travel WITH the held target on every reply, so a
		// refusal puts the select back beside the input (and the resolution display
		// can never describe a target the field no longer shows).
		//
		// The BASE is adopted only when the document really HOLDS a target: a base is a
		// fact about a stored target, so with none stored the reply's `workspace` says
		// nothing, while the select is holding a client-local pre-choice that has not
		// been persisted yet (a base alone is meaningless server-side, so it rides up
		// with the first path commit). Adopting it there discarded that choice on any
		// REFUSED first commit - a missing `.py`, an escaping path - and the corrected
		// retype then silently stored the path workspace-relative, a different file for
		// a notebook in a subdirectory. The resolution is null in that case anyway, so
		// it is adopted either way and a stale display can never survive.
		//
		// THE ONE EXCEPTION is a locally-held value that is not a legal base at all:
		// only the DOCUMENT can have put one there (a hand-edited `export_base`, shown
		// unmatched by the select rather than masquerading as workspace), never the
		// select, so it is no user pre-choice to protect - and keeping it made the
		// documented repair LOOP. Clearing the target deletes both keys and answers
		// `held:null`, so the guard held the dead base; the very next path commit then
		// sent it again and was refused with "clear the export target to reset the
		// base, then set the path again" - the advice just followed. Adopting the
		// reply there is what makes that repair terminate.
		const adoptHeldMeta = () => {
			if (!knowsHeld) return;
			if (held !== null || !isExportBase(exportBase))
				exportBase = typeof body!.base === 'string' ? (body!.base as string) : 'workspace';
			exportResolved = (body!.resolved ?? null) as string | null;
			exportResolveError = (body!.resolveError ?? null) as string | null;
		};
		if (res?.ok) {
			// What the server STORED, not what we sent: `setExportTarget` normalizes an
			// absolute in-workspace path to its relative form, and this tab echo-suppresses
			// its own `notebook:export-target`, so keeping the sent value left the field
			// showing a path the document does not hold. An unreadable body keeps what was
			// sent (the pre-normalization behavior).
			if (knowsHeld) exportTarget = held;
			adoptHeldMeta();
			return 'committed';
		}
		const failure = typeof body?.writeFailed === 'string' ? body.writeFailed : null;
		const message = typeof body?.message === 'string' ? body.message : null;
		if (failure) {
			// NOT a refusal: the route validates the path BEFORE it mutates, so this is the
			// notebook WRITE failing (EACCES, ENOSPC, a read-only checkout) over a target the
			// live document already holds and will save with its next successful write - which
			// is why `held` is the NEW path here and the field keeps it. Saying it was not set
			// was a "fix the path" remedy for a problem that did not occur.
			if (knowsHeld) exportTarget = held;
			adoptHeldMeta();
			onNotice?.(`Export target accepted but not saved: ${failure}`);
			return 'writeFailed';
		}
		if (knowsHeld) {
			exportTarget = held;
			adoptHeldMeta();
			onNotice?.(`Export target not set${message ? `: ${message}` : '.'}`);
			return 'refused';
		}
		// No verdict we can read: the server was unreachable, or something other than
		// this route answered (a proxy 502/503, an HTML error page). We do not know what
		// the server holds, so the field is left alone and the reply is NOT claimed as an
		// acceptance - leaving the typed path while implying it took showed a target the
		// server may never have stored, and the export then ran on to report a success
		// against the old one.
		onNotice?.(`Export target not saved${message ? `: ${message}` : ': the server could not be reached.'}`);
		return 'unreachable';
	}

	/**
	 * Turn the display-only auto-number for heading `level` (1-6) on or off.
	 * Optimistic + persisted; the numbers themselves are derived at render time,
	 * so this only changes *which levels* are numbered - the `.ipynb` cell sources
	 * are never touched.
	 */
	async function setNumberingLevel(level: number, on: boolean) {
		const next = new Set(headerNumbering);
		if (on) next.add(level);
		else next.delete(level);
		const levels = [...next].sort((a, b) => a - b);
		headerNumbering = levels;
		await fetch('/api/notebooks/header-numbering', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ levels, path, originId })
		}).catch(() => {});
	}

	/**
	 * Pick what the export path is measured from (`$lib/exportTarget`'s bases).
	 *
	 * Two regimes, split on whether a target is STORED. With none, the choice is
	 * LOCAL: `export_base` is a fact about a stored target, so there is nothing to
	 * persist - the choice rides up with the first path commit (`commitExportTarget`
	 * sends `base`), which is what lets a user pick the base BEFORE typing the path.
	 * With a stored target the server RE-EXPRESSES it: the same file, spelled
	 * relative to the new base - never a reinterpretation of the typed text, which
	 * would silently retarget a different file. That write is NON-optimistic (the
	 * `setRootValue` idiom): it can be refused (a `git` base with no enclosing
	 * repository, a stored target that no longer resolves), and every reply carries
	 * the state the document holds, which is simply adopted - so a refusal snaps the
	 * select back and says why on the notice channel.
	 *
	 * A reply is dropped when the TARGET moved while it was in flight (the user
	 * committed a new path, or another tab's / an agent's event landed) - the same
	 * `superseded` rule as `commitExportTarget`, against the field rather than any
	 * remembered baseline.
	 *
	 * An in-flight PATH commit is AWAITED first, the `exportPy` rule and for the same
	 * reason: clicking (or tabbing into) the select blurs the target input, which
	 * fires its `change`, so both writes address one document at once. Whichever
	 * reply landed first won, and the other was discarded by the `superseded` guard,
	 * leaving the tab showing a (path, base) pair the server does not hold until a
	 * reload - and with NO stored target it was worse: this function read the
	 * OPTIMISTIC path, took the re-express branch, and the server's honest no-op
	 * (`target:null, base:'workspace'`) was adopted over both the typed path and the
	 * client-local base pre-choice, the very loss the `adoptHeldMeta` held-guard
	 * exists to prevent. The commit is CONSUMED by the wait: it drops itself from
	 * `exportTargetCommit` the moment it settles, so a concurrent `exportPy` can
	 * never re-handle it - and it is deliberately not nulled UP FRONT, which would
	 * instead let an export clicked during this wait skip the commit it must await.
	 * Both branch conditions are then re-read against the SETTLED value: the commit's
	 * own reply may have adopted a base, stored a path, or put both back.
	 */
	async function setExportBaseValue(base: string) {
		if (base === exportBase) return;
		exportBaseBusy = true;
		try {
			const pending = exportTargetCommit;
			if (pending) await pending.catch(() => null);
			if (base === exportBase) return; // the commit's reply already landed this base
			if (!exportTarget) {
				// Nothing stored (never was, or the commit was refused): the base is a
				// fact ABOUT a stored target, so the choice stays client-local and rides
				// up with the first path commit.
				exportBase = base;
				return;
			}
			const before = exportTarget;
			const res = await fetch('/api/notebooks/export-py', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'set-base', base, path, originId })
			}).catch(() => null);
			const body = res
				? await res
						.json()
						.then((b) => (b && typeof b === 'object' ? (b as Record<string, unknown>) : null))
						.catch(() => null)
				: null;
			if (exportTarget !== before) return; // superseded: a newer value owns the field
			if (body && 'target' in body) {
				const held = (body.target ?? null) as string | null;
				exportTarget = held;
				// The same held-guard as `commitExportTarget`: with no target held the
				// reply's base describes nothing, so the PICK stands as the client-local
				// pre-choice (what the no-target branch above does) rather than snapping
				// the select back to a base the document does not record.
				exportBase = held !== null ? (typeof body.base === 'string' ? body.base : 'workspace') : base;
				exportResolved = (body.resolved ?? null) as string | null;
				exportResolveError = (body.resolveError ?? null) as string | null;
			}
			if (!res?.ok) {
				// The SAME split as `commitExportTarget`, decided by the FLAG the route sets
				// and never by the status code: `writeFailed` is NOT a refusal - the setter
				// validates before it mutates, so the document already HOLDS the new base
				// (which is why the block above adopted it) and only the persist failed.
				// Reported as "not changed", the notice denied a change the select was
				// visibly showing and blamed an unreachable server that had in fact
				// answered. The unreachable wording is reserved for a reply that landed no
				// verdict we can read.
				const failure = typeof body?.writeFailed === 'string' ? body.writeFailed : null;
				const message = typeof body?.message === 'string' ? body.message : null;
				if (failure) onNotice?.(`Export base accepted but not saved: ${failure}`);
				else
					onNotice?.(
						`Export base not changed${message ? `: ${message}` : ': the server could not be reached.'}`
					);
			}
		} finally {
			// Settling the busy flag is what lets Notebook.svelte's select resync to the
			// base the document really holds, whichever way the attempt went.
			exportBaseBusy = false;
		}
	}

	/**
	 * Regenerate the `.py` module now (manual trigger). Returns the server result.
	 *
	 * An in-flight target write is AWAITED first, so the export runs against the path
	 * the field is showing rather than the previous one: pressing the button blurs the
	 * input, which commits the edit, but that POST would otherwise still be on the
	 * wire. A commit that did NOT land - `refused` or `unreachable` - ABORTS the
	 * export, because that path was never (verifiably) stored: exporting on would run
	 * against the previous (or absent) target and its outcome would REPLACE that
	 * commit's own reason on the single notice channel - telling the user to set a
	 * target they just tried to set, or reporting a success against a path the field
	 * does not show. Each of those outcomes already explained itself, so nothing more
	 * is said here. A `superseded` commit is NOT an abort: nothing was refused, the
	 * field simply moved on, and aborting made the button a dead control that issued
	 * no request and rendered no message. Nor is a `writeFailed` one: the target WAS
	 * accepted and the live document holds it, so the export runs against the path the
	 * field shows - and if the disk is still failing, the export says so itself. That
	 * abort is scoped to a commit still IN
	 * FLIGHT (an already-settled one drops itself), so a refusal the user has since
	 * moved on from can never silently abort a later export. A failure carries the
	 * server's own reason - the refusals this path can hit ("it is not a
	 * Cellar-generated module", a non-`.py` or escaping target) exist for their
	 * actionable message, and a generic "Export failed." names no cause - reported
	 * through the same transient notice channel as every other refused write here.
	 *
	 * THE IN-FLIGHT CELL SOURCES ARE AWAITED FOR THE SAME REASON, through the shared
	 * `settleCellEdits` every regenerating path takes, and they are the half that
	 * matters most: the click blurs the EDITOR too, so `Cell.svelte`'s blur handler
	 * flushes the pending edit fire-and-forget, and the export POST went out on its
	 * own connection where the server could service it FIRST - writing the module
	 * from the pre-edit source and reporting "Exported N cells" over it. An ordinary
	 * save used to re-export and heal that; nothing does now, so the export must wait
	 * for the write it raced. Awaited, never re-flushed: `flushEdit` has already
	 * advanced `savedSource`, so a second flush is a no-op and the only thing that
	 * can be waited on is the promise that PATCH is riding. An edit that did NOT land
	 * aborts WITH a message rather than exporting a module the notebook has moved
	 * past - a silent abort would be a dead button, and a silent export would be the
	 * confident-looking lie this wait exists to remove. Scoped to the cells this
	 * export really READS (`moduleSourceIds`), so an unrelated cell's failed autosave
	 * refuses nothing and the message never claims a mismatch nobody measured.
	 *
	 * THAT ABORT IS SCOPED TO A WRITE STILL IN FLIGHT, exactly as the target commit's
	 * is one paragraph above: `editCell` drops an entry the microtask after its PATCH
	 * settles, so a source write that already FAILED - a 500 on the persist, or the
	 * tab offline - is gone from the map before the click is even possible, and this
	 * export runs against what the server holds and reports success. Closing THAT is
	 * the pre-existing silent-autosave-failure problem (an autosave has no surface to
	 * report on) and is deliberately out of scope here; the wait covers the race.
	 */
	async function exportPy() {
		// Consumed, so one refusal cannot abort two exports (the field has been put back
		// to the value the server reported holding, so a second click is a fresh request).
		const pending = exportTargetCommit;
		exportTargetCommit = null;
		const outcome = pending ? await pending.catch(() => null) : null;
		if (outcome === 'refused' || outcome === 'unreachable') return null;
		// The same wait for the CELL SOURCES: the click blurred the editor, so its
		// pending edit is on the wire fire-and-forget, and the export reads what the
		// server holds. Awaited, not flushed - `Cell.svelte`'s blur handler already
		// ran `flushEdit` and advanced `savedSource`, so a second flush is a no-op;
		// the promise to wait for is the one that PATCH is already riding. Scoped to
		// the cells this export will actually READ, so an unrelated cell's failed
		// autosave can never refuse an export whose module would have matched.
		if ((await settleCellEdits(moduleSourceIds())).includes('failed')) {
			// Aborting SILENTLY would make the button a dead control, and exporting on
			// would write the module from the source the server still holds and report
			// success over it - the confident-looking lie this whole wait exists to
			// remove. The notice channel is single and nonce-keyed, so an export result
			// posted afterwards would replace this reason: say it, and stop.
			onNotice?.(unsavedExportEditNotice('skipped'));
			return null;
		}
		try {
			const res = await fetch('/api/notebooks/export-py', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'export', path })
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(body?.message || 'export failed');
			// Another notebook's module this export rebuilt counts too.
			if (body.written || body.modules?.some((m: { written: boolean }) => m.written)) onModuleWritten?.();
			return body as ExportPyResult;
		} catch (err) {
			onNotice?.(`Export failed: ${(err as Error)?.message || 'export failed'}`);
			return null;
		}
	}

	// ---- Cut / copy / paste / undo-delete ------------------------------------
	// The clipboard is shared across notebooks (`cellClipboard`); the undo stack is
	// per-notebook and local: it records the cells THIS user deleted here, so `z`
	// can never resurrect a cell an agent (or another tab) deliberately removed.
	const UNDO_LIMIT = 20;
	/**
	 * The undo stack, one entry per USER ACTION rather than per cell: a bulk delete
	 * of seven cells pushes ONE group, so `z` restores the whole thing instead of an
	 * eighth of it. Each record carries the cell's pre-removal document index, so
	 * re-inserting the group in ascending index order lands every cell back where it
	 * was (each insert shifts the later ones right by exactly one).
	 */
	type DeletedGroup = DeletedCell[];
	let deletedCells: DeletedGroup[] = [];
	let undoInFlight = false;
	function pushUndo(group: DeletedGroup) {
		if (!group.length) return;
		deletedCells.push(group);
		if (deletedCells.length > UNDO_LIMIT) deletedCells.shift();
	}

	/**
	 * A cell as the CLIPBOARD and the UNDO STACK store it: its live source (the
	 * EDITOR's text, which the model's `source` lags by the autosave debounce) and
	 * its WHOLE `cellar` namespace, never a named subset.
	 *
	 * ONE snapshot for both, deliberately - they were two shapes and they drifted,
	 * which is the bug. Undo carried the namespace whole while the clipboard named
	 * three fields, so cutting a SQL cell and pressing `z` brought back a SQL cell
	 * while pasting the same cell produced Python, and with it went the nbdev
	 * `export` mark, the report-view `hide_input` choice, the imports `role` and
	 * `hidden_from_agent`. Bulk cut/copy turned that from a one-cell annoyance into
	 * an N-cell one. The rule and the reasoning live in `$lib/cellClipboard`; what
	 * the SERVER will accept from it is `seedCellar`'s allowlist, which also strips
	 * the runtime-only records - so neither this file nor that one keeps a second,
	 * drifting copy of either rule.
	 */
	function snapshotCell(cell: UICell): ClipboardCell {
		return clipboardCellFrom(cell, cellApis[cell.id]?.currentSource?.() ?? cell.source);
	}

	/** The clipboard snapshot plus the pre-removal document index undo restores to. */
	interface DeletedCell extends ClipboardCell {
		index: number;
	}
	function snapshotDeletedCell(cell: UICell, index: number): DeletedCell {
		return { index, ...snapshotCell(cell) };
	}

	/** What an insert re-materializes: a cell's type, source and `cellar` metadata.
	 *  The type is LOGICAL (the add route's vocabulary): paste/undo feed it the
	 *  nbformat type + the tagged `cellar` namespace, an add affordance that NAMES a
	 *  type (`markdown`/`chat`) passes it through, and a plain `code` request is
	 *  RESOLVED first through `codeTypeAt`/`codeTypeAfter` - so it may arrive here as
	 *  `sql` (see `$lib/cellInherit`). */
	interface InsertSpec {
		cell_type: LogicalCellType;
		source: string;
		cellar?: CellarNamespace;
	}

	/**
	 * The logical type a plain "add a code cell" GESTURE should create, given where
	 * the new cell lands. `$lib/cellInherit` owns the rule (nearest preceding code
	 * cell wins, prose is skipped, chat is never inherited); these two are only the
	 * wiring, so every human insertion path asks ONE question of ONE rule.
	 *
	 * Applied only where the caller asked for the UNTYPED `code` - a button that
	 * NAMES `markdown`/`chat`, a paste, a split, an extracted fence and the
	 * Databricks table preview all state their type and must keep it.
	 */
	function codeTypeAt(index: number): LogicalCellType {
		return inheritedCodeType(cells, index);
	}
	function codeTypeAfter(afterId: string | null | undefined): LogicalCellType {
		return inheritedCodeTypeAfter(cells, afterId);
	}
	/** `addCell` for the bottom add row: a plain `code` request inherits, a named type does not. */
	function addCellFromRow(afterId: string | null | undefined, cellType: LogicalCellType = 'code') {
		return addCell(afterId, cellType === 'code' ? codeTypeAfter(afterId) : cellType);
	}

	/**
	 * Insert a cell carrying `spec`'s type, source and `cellar` metadata at `index`,
	 * and return it. All three are seeded server-side in the SAME add, so restoring a
	 * cell is one persist and one `cell:added` event rather than an add trailed by a
	 * PATCH per metadata key.
	 *
	 * Selection is the CALLER's: both callers insert a whole group and then select
	 * the resulting block (paste the pasted cells, undo the restored ones), so this
	 * deliberately touches neither `activeId` nor `selectedIds`.
	 */
	async function insertCellAt(index: number, spec: InsertSpec): Promise<UICell> {
		const at = Math.max(0, Math.min(index, cells.length));
		const afterId = at > 0 ? cells[at - 1]?.id : null;
		// The add API can only insert *after* an id, so an insert at the very top
		// appends and then hoists (one extra persist, identical clean-on-save result).
		const created = await addCell(afterId ?? cells.at(-1)?.id, spec.cell_type, spec.source, spec.cellar);
		if (!afterId && cells.length > 1) await moveCellToIndex(created.id, 0);
		return created;
	}

	/**
	 * Append a code cell carrying `source` and run it. The entry point for the
	 * sidebar's Databricks table preview: point-and-click, but what lands in the
	 * notebook is an ordinary cell holding ordinary code the user can edit, re-run,
	 * and commit.
	 *
	 * Deliberately does NOT touch `activeId`. Selection and DOM focus must move
	 * together (the keyboard dispatcher reads a keystroke's mode off the focused
	 * element), and the user's focus is in the sidebar right now - selecting the new
	 * cell without focusing it would leave the next `j`/`k` acting on a cell the
	 * caret is nowhere near. So we scroll it into view and leave the selection be.
	 */
	async function insertAndRunCode(source: string) {
		// Deliberately NOT `codeTypeAt` (see `$lib/cellInherit`): this appends
		// `spark.read.table(...).toPandas()`, which IS Python, to whatever notebook is
		// open. Inheriting would compile a Python snippet as SQL or hand it to `mojo run`.
		const created = await insertCellAt(cells.length, { cell_type: 'code', source });
		await scrollCellIntoView(created.id);
		await runCell(created.id, source);
		return created.id;
	}

	// ---- Extract a rendered code block into a cell ---------------------------
	/**
	 * Where the NEXT block extracted from `sourceId` lands, per source cell.
	 *
	 * Without it, extracting three blocks top-to-bottom - each "directly below the
	 * chat cell" - stacks them in REVERSE. So each extraction remembers the cell it
	 * created and the next one goes after THAT, giving the reading order of the
	 * reply. It is a fact about a run of extractions rather than about the
	 * document, so it lives here (in the notebook, which survives a windowed
	 * unmount of the cell) and is deliberately NOT persisted: after a reload the
	 * anchor is simply the source cell again, which is the honest default.
	 *
	 * Self-healing rather than trusted - the user may have deleted the anchor,
	 * moved it above the source cell, or moved the source cell past it - so
	 * {@link extractAnchor} re-derives it from the CURRENT order every time and
	 * falls back to the source cell whenever it no longer makes sense.
	 */
	const extractAnchors = new Map<string, string>();

	/** The cell a new extraction is inserted after: the last one still sitting below `sourceId`. */
	function extractAnchor(sourceId: string): string {
		const from = cells.findIndex((c) => c.id === sourceId);
		const last = extractAnchors.get(sourceId);
		const at = last ? cells.findIndex((c) => c.id === last) : -1;
		return at > from ? (last as string) : sourceId;
	}

	/**
	 * One extraction at a time PER SOURCE CELL, so reading the anchor above and
	 * recording the cell it produced is ONE critical section.
	 *
	 * The anchor resolves before the `await` and is recorded after it, so two clicks
	 * issued inside a single round trip - easy to do, since that trip includes a
	 * synchronous fsync'd `.ipynb` persist - both resolved to the source cell and
	 * both inserted directly after it, landing block A then block B as
	 * `[source, B, A]`: exactly the reversal the anchor exists to prevent. Serializing
	 * is the `withPathLock` shape, tail-chained per source cell and dropped when the
	 * chain drains so the map never grows; two DIFFERENT source cells still run in
	 * parallel, because the anchor they contend for is per source cell too.
	 */
	const extractChains = new Map<string, Promise<unknown>>();

	function withExtractLock<T>(sourceId: string, fn: () => Promise<T>): Promise<T> {
		const prev = extractChains.get(sourceId) ?? Promise.resolve();
		const run = prev.then(fn);
		const tail = run.then(
			() => {},
			() => {}
		);
		extractChains.set(sourceId, tail);
		tail.then(() => {
			if (extractChains.get(sourceId) === tail) extractChains.delete(sourceId);
		});
		return run;
	}

	/**
	 * Create a cell below `sourceId` holding `block`'s code, with the type its
	 * fence asked for. The ONE extraction path: the control on the block and the
	 * keyboard chord both land here, and both read the block through the same
	 * `$lib/codeBlockExtract` rule, so neither can produce a cell the other would
	 * not.
	 *
	 * FOCUS AND SELECTION ARE DELIBERATELY UNTOUCHED - the `insertAndRunCode`
	 * precedent, for the same reason. The user is READING a reply; the extraction
	 * is a side action taken with the pointer resting on a block, and moving the
	 * selection would move DOM focus with it (the keyboard dispatcher reads a
	 * keystroke's mode off the focused element), yanking them out of the prose and
	 * scrolling the viewport away from the block they were reading. The new cell
	 * lands immediately below the source cell, where it is already in view or one
	 * scroll away, and focus stays on the control - so extracting the next block is
	 * one Tab or one hover away.
	 *
	 * The types a fence can ask for are `code`/`sql`/`markdown`, which EVERY
	 * notebook format can hold, so there is no `refuseUnsupportedType` gate here:
	 * `chat` and `raw` - i.e. exactly the types a `.py` notebook refuses - are both
	 * unreachable (see `fenceCellType`, whose header owns that decision).
	 */
	async function extractCodeBlock(sourceId: string, block: ExtractedCodeBlock): Promise<boolean> {
		// The whole read-modify-write of the anchor runs inside the lock, the
		// still-there check included: a preceding extraction resyncs the model, so
		// both questions have to be asked against the order this insert will use.
		return withExtractLock(sourceId, async () => {
			if (!findCell(sourceId)) return false;
			try {
				const created = await addCell(extractAnchor(sourceId), block.cellType, block.source);
				extractAnchors.set(sourceId, created.id);
				return true;
			} catch {
				// `addCell` has already resynced the model (and named the reason, for the
				// refusal codes `noticeRefusal` knows). The rejection is caught HERE rather
				// than left to the caller because both routes are fire-and-forget event
				// handlers, where an escaping rejection is an unhandled one - and reporting
				// FALSE is what keeps the control from confirming a cell that never landed.
				return false;
			}
		});
	}

	/**
	 * The KEYBOARD route. It resolves its own target from the DOM - the block under
	 * the pointer, else the one holding focus (`targetCodeBlock` owns that rule and
	 * why hover wins) - because a chord fired while reading has no other way to
	 * name one of several blocks in a reply.
	 *
	 * BOTH registry entries run THIS ONE action - the primary command-mode `e` and
	 * the global `Mod-Shift-e` - which is what keeps the two routes resolving the
	 * same hovered-then-focused target. It is also why there is no per-route "not
	 * handled" opt-out: returning false is a property of the action, not of the
	 * chord that reached it, so declining would decline for both. Declining buys
	 * nothing either way - the key reaches nothing useful in either mode - and a
	 * control that silently does nothing is the outcome being avoided. So with no
	 * block in play it SAYS so on the shell's transient line, which is also what
	 * teaches the feature.
	 *
	 * ACCEPTED CONSEQUENCE, stated because it changes what an unbound key used to
	 * do: this is `async`, so it always returns a Promise and the dispatcher's
	 * `=== false` check never fires - the keystroke is consumed unconditionally.
	 * A stray `e` in command mode with no block hovered therefore now shows that
	 * notice, where before this binding existed `e` was unbound and did nothing.
	 */
	async function extractHoveredCodeBlock() {
		const el = targetCodeBlock(rootEl);
		const block = readCodeBlock(el);
		const sourceId = (el?.closest('[data-cell-id]') as HTMLElement | null)?.dataset.cellId;
		if (!block || !sourceId) {
			onNotice?.('Hover a code block in a rendered reply or markdown cell, then press the shortcut to extract it.');
			return;
		}
		// Confirm on the block's own control, so the chord and a click leave the same
		// mark - and only once the cell really landed, so a refused add never leaves
		// a check (nor the permanent "click again") over a cell that was not created.
		if (await extractCodeBlock(sourceId, block)) flashExtracted(el?.querySelector(`[data-testid="${EXTRACT_TESTID}"]`));
	}

	/**
	 * Say WHY nothing happened when the non-empty invariant refused a delete/cut.
	 *
	 * The rule itself is deliberate and enforced server-side (`deleteCells`); what
	 * this fixes is that a keystroke refusal has no other surface. Cmd/Ctrl+A then
	 * `dd` (or `x`) sends no request that could fail and disables no button, so a
	 * silent return is indistinguishable from a dead keyboard. Routed to the shell's
	 * existing transient status line rather than a new affordance.
	 */
	function noticeKeepOneCell() {
		onNotice?.('A notebook keeps at least one cell - that delete would leave none.');
	}

	/** The server's refusal code for the non-empty invariant (`deleteCells`). */
	const KEEP_ONE_CELL_REASON = 'would-empty-notebook';

	/**
	 * Say why a conversion the client thought legal came back refused - the same
	 * silent-refusal gap `noticeKeepOneCell` closes, for the notebook's OTHER
	 * write-side rule. The message is the SHARED one the server threw with, per
	 * refused TYPE (a lost raw cell and a lost chat REPLY are different costs), so
	 * the two surfaces cannot describe the refusal differently.
	 */
	function noticeUnsupportedType(cellType: LogicalCellType) {
		onNotice?.(textNotebookTypeMessage(cellType));
	}

	/**
	 * Say why a delete the client thought legal came back refused.
	 *
	 * The optimistic guards above catch the ordinary case, but they compare against
	 * THIS tab's cell list, which is stale for as long as an agent's `cell:deleted`
	 * events are in flight - so the server can legitimately refuse a batch the browser
	 * had already rendered as gone. The recovery is a refetch, and a refetch alone is
	 * exactly the silent refusal the notice channel exists to close: the cells simply
	 * reappear, with no explanation and nothing else to explain them (the events that
	 * would carry this tab's own `originId` are echo-suppressed).
	 *
	 * Driven by the reason the server ACTUALLY sent, never assumed from the failure: a
	 * refetch caused by a dropped connection or any other error must not claim the
	 * notebook-must-keep-a-cell rule it never invoked.
	 */
	async function noticeRefusal(res: Response | null | undefined) {
		if (!res || res.ok) return;
		const reason = await res
			.json()
			.then((body) => body?.reason)
			.catch(() => null);
		if (reason === KEEP_ONE_CELL_REASON) return noticeKeepOneCell();
		// The refusal codes are per TYPE, so the notice is looked up by resolving the
		// server's code back to the type it belongs to rather than by keeping a
		// second copy of either the codes or the messages. Resolved DIRECTLY, off
		// the same record the codes come from, so the notice can never name a type
		// other than the one the server refused.
		const refused = textNotebookTypeForReason(reason);
		if (refused) noticeUnsupportedType(refused);
	}

	// Copy/cut take the whole selection, in document order. The clipboard has always
	// held a LIST and `pasteCells` has always inserted every entry, so this needed no
	// new machinery - and the alternative (copying one cell while five are visibly
	// selected) would be a worse surprise than anything multi-select fixes.
	function copyActive() {
		const snapshots = selectionTargets().flatMap((id) => {
			const cell = findCell(id);
			return cell ? [snapshotCell(cell)] : [];
		});
		if (snapshots.length) cellClipboard.copy(snapshots);
	}

	function cutActive() {
		const ids = selectionTargets();
		// A cut that cannot delete would be half a cut - copied but still there -
		// which is worse than doing nothing. So it refuses on exactly the conditions
		// the delete refuses on: a lone cell, or a selection covering every cell.
		if (!ids.length) return;
		if (ids.length >= cells.length) return noticeKeepOneCell();
		copyActive();
		deleteSelection();
	}

	async function pasteCells(where: 'above' | 'below') {
		const entries = cellClipboard.read();
		if (!entries.length) return;
		// The clipboard is shared by every notebook in the tab, so a raw cell copied
		// from an .ipynb can be pasted into a `.py` one, which cannot hold it. Refused
		// for the WHOLE paste rather than by entry: pasting three of five cells and
		// silently dropping the rest is the degrade this refusal exists to prevent.
		//
		// Asked of the LOGICAL type through the shared `offersCellType`, never of
		// `cell_type`: now that the entry carries `cellar.language`, a chat cell
		// really does arrive as an nbformat `code` cell that the document cannot
		// hold, and `assertCanHoldCell` refuses it server-side - so a `cell_type ===
		// 'raw'` test would leave the user a thrown insert where every other surface
		// gives a named notice.
		const refusedType = entries.map(clipboardCellType).find((t) => !offersCellType(t, isPy));
		if (refusedType) return noticeUnsupportedType(refusedType);
		const i = cells.findIndex((c) => c.id === activeId);
		// No selection (an empty notebook) → paste at the end.
		let index = i < 0 ? cells.length : where === 'above' ? i : i + 1;
		// The pasted BLOCK becomes the selection, not just its last cell: cut/copy act
		// on the whole set and undo restores the whole group, so leaving five pasted
		// cells with one selected would be an asymmetry this path invented.
		const inserted: string[] = [];
		try {
			for (const entry of entries) {
				inserted.push((await insertCellAt(index, entry)).id);
				index++;
			}
		} catch {
			// An insert the server rejected has already said why and resynced; select
			// whatever DID land rather than escaping as an unhandled rejection, which
			// would also skip the selection below.
		}
		if (inserted.length) await selectGroup(inserted);
	}

	async function undoDelete() {
		// The group leaves the stack only once every cell is back (an insert can
		// reject, and discarding it first would leave the notebook half-restored with
		// the only description of what was deleted already thrown away), so it stays
		// visible for the whole multi-fetch window - and a second `z`, or plain key
		// auto-repeat, would otherwise read the SAME group and restore it twice,
		// persisting duplicates. One restore at a time closes that without giving the
		// record-survives-a-failure property back.
		if (undoInFlight) return;
		const group = deletedCells.at(-1);
		if (!group?.length) return;
		undoInFlight = true;
		const restored: string[] = [];
		// Ascending index order is what makes each insert land its cell back where it
		// was (every earlier restore shifts the later ones right by exactly one), and
		// sorting the group ITSELF is what lets a record be dropped the instant its
		// cell is back: the group left on the stack then describes exactly what is
		// still missing, so a retry after a mid-restore failure resumes rather than
		// replaying - which would insert the cells that already landed a second time.
		group.sort((a, b) => a.index - b.index);
		try {
			while (group.length) {
				restored.push((await insertCellAt(group[0].index, group[0])).id);
				group.shift();
			}
			// Dropped by identity, not by position: a delete landing while the restore
			// awaited has pushed a newer group on top, and popping would discard THAT.
			const at = deletedCells.indexOf(group);
			if (at >= 0) deletedCells.splice(at, 1);
		} catch {
			// A rejected insert leaves the remaining records on the stack for another
			// `z`; it must not escape as an unhandled rejection, which would also skip
			// the selection restore below and strand the user with no selected cell.
		} finally {
			undoInFlight = false;
		}
		// Restore the SELECTION too, not just the cells: undoing a bulk delete should
		// hand back the state the delete was issued from, so the next action can act
		// on the same set. After a partial restore it covers what actually landed.
		await selectGroup(restored);
	}

	async function deleteCell(id: string) {
		const i = cells.findIndex((c) => c.id === id);
		const cell = cells[i];
		// A notebook always keeps at least one cell - the same invariant the toolbar's
		// delete button enforces by disabling itself at one cell - so there is always
		// somewhere to type. The ENFORCEMENT is the server's (`deleteCell` refuses),
		// because only it knows the real cell count; this is the optimistic mirror.
		if (!cell) return;
		if (cells.length <= 1) return noticeKeepOneCell();
		// Snapshot BEFORE the cell leaves the model - the only moment its live source
		// and metadata are readable - but push the group only once the server confirms,
		// exactly as the bulk delete does: a refused delete refetches the cell back, and
		// a phantom group would make `z` re-insert a cell that is still there.
		const snapshot = [snapshotDeletedCell(cell, i)];
		cells = cells.filter((c) => c.id !== id);
		setRawEdit(id, false);
		// Keep a cell selected: command mode acts on the selection, so deleting the
		// selected cell must hand the selection to its neighbor, not drop it. Focus
		// follows, because the delete button that had it is gone with the cell.
		if (activeId === id) selectAfterRemoval(i, { focus: true });
		else if (selectedIds.has(id)) pruneSelection(); // a per-cell delete of a member
		const res = await fetch(`/api/cells/${id}?nb=${encodeURIComponent(path)}&originId=${encodeURIComponent(originId)}`, {
			method: 'DELETE'
		}).catch(() => null);
		// A refused/failed delete published no `cell:deleted`, and this tab suppresses
		// its own echo anyway, so nothing else would ever correct the divergence - nor
		// explain it, hence the notice before the refetch puts the cell back.
		// The collapse prune waits on the server too, and for a sharper reason than the
		// undo group: unlike `setRawEdit` above it is PERSISTED, so pruning optimistically
		// and then being refused leaves `load()` putting the cell back with its collapse
		// state durably gone - `loadCellCollapsed()` re-reads the already-pruned record,
		// so nothing restores it. A stale entry in the interim is harmless; the next
		// load's `pruneCollapsedToCells` is the backstop.
		if (res?.ok) {
			pushUndo(snapshot);
			forgetCollapsed([id]);
		} else {
			await noticeRefusal(res);
			await load();
		}
		scheduleStaleness();
	}

	/**
	 * After removing the cell at `index`, select whatever slid into its place.
	 * Only a local delete takes focus with it: an agent (or other-tab) delete must
	 * not yank the caret out of a cell this user is typing in.
	 */
	function selectAfterRemoval(index: number, { focus = false }: { focus?: boolean } = {}) {
		const id = cells[Math.min(Math.max(index, 0), cells.length - 1)]?.id ?? null;
		selectOnly(id);
		if (focus && id) selectAndFocus(id);
	}

	// ---- Bulk operations over the selection ----------------------------------
	// Each one is the SAME operation the single-cell path performs, applied to a
	// set: at size 1 it delegates to the existing single-cell function verbatim, so
	// the common case cannot regress, and past that it goes through `POST
	// /api/cells/bulk` - ONE request, ONE document write, ONE `.ipynb` persist. The
	// batch is about atomicity, not round trips: N single-cell calls walk the file
	// through N-1 intermediate states and (for a delete) leave N undo entries where
	// the user performed one action. The server replies with the ordinary per-cell
	// events, so other tabs apply patches they already understand.
	//
	// All three address document-model ids, so they are exactly as correct for a
	// selection whose cells are windowed out as for one entirely on screen.

	/** The ids a bulk op acts on: the selection in document order (never empty when a cell is selected). */
	function selectionTargets(): string[] {
		const ids = selectedInOrder;
		return ids.length ? ids : activeId ? [activeId] : [];
	}

	/**
	 * One bulk request, checked against what the caller optimistically rendered.
	 *
	 * A REFUSED batch is not an HTTP failure: `moveCells` returns `[]` when its own
	 * recomputed plan is blocked (or any `clampMoveIndex` step refuses) and
	 * `setCellTypes` returns `[]` when it matched nothing, both under `{ok:true}`.
	 * So the honest signal is the COUNT the server reports acting on, not the
	 * status - and reading it is not optional, because these events carry THIS
	 * tab's `originId`: the initiating tab suppresses its own echo, so the very
	 * events that would correct the divergence are the ones it will never apply.
	 * Without this check it would sit forever on a document the server never had.
	 *
	 * `applied` is what the caller changed locally, derived through the same rules
	 * the server uses, so a batch the server legitimately skipped (cells already of
	 * the target type) is not mistaken for a refusal and does not refetch.
	 *
	 * Returns whether the server confirmed the caller's change, so a caller with
	 * state that only makes sense once the batch landed (the delete's undo group)
	 * can hold it back rather than record something that never happened.
	 */
	async function bulkOp(body: Record<string, unknown>, applied: number): Promise<boolean> {
		const res = await fetch('/api/cells/bulk', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...body, nb: path, originId })
		}).catch(() => null);
		// A refusal the client's stale cell count did not predict must SAY so before the
		// refetch silently puts the cells back (see `noticeRefusal`).
		await noticeRefusal(res);
		const payload = res?.ok ? await res.json().catch(() => null) : null;
		const acted = payload?.removed ?? payload?.moved ?? payload?.changed;
		if (!Array.isArray(acted) || acted.length !== applied) {
			await load();
			return false;
		}
		return true;
	}

	/** Delete every selected cell in one action (`dd` / the palette's Delete cell). */
	async function deleteSelection() {
		const ids = selectionTargets();
		if (ids.length <= 1) {
			if (ids[0]) await deleteCell(ids[0]);
			return;
		}
		// "A notebook always keeps at least one cell" - the ENFORCEMENT is the server's
		// (`deleteCells` refuses the batch), because only it knows the real cell count;
		// this is the optimistic mirror, like the client/server `clampMoveIndex` pair,
		// so the common case never renders a delete the server is about to refuse.
		if (ids.length >= cells.length) return noticeKeepOneCell();
		const order = cellOrder;
		const removed = new Set(ids);
		// Snapshot BEFORE the cells leave the model - this is the only moment their
		// live source and metadata are readable - but push the group only once the
		// server confirms, because a refused batch refetches the cells back and a
		// phantom group would make `z` re-insert copies of cells still present.
		const group = ids.flatMap((id) => {
			const cell = findCell(id);
			return cell ? [snapshotDeletedCell(cell, order.indexOf(id))] : [];
		});
		const nextActive = selectionAfterRemoval(order, removed);
		const before = cells.length;
		cells = cells.filter((c) => !removed.has(c.id));
		const applied = before - cells.length;
		for (const id of ids) setRawEdit(id, false);
		if (runningId && removed.has(runningId)) clearRunning();
		selectOnly(nextActive);
		if (nextActive) await selectAndFocus(nextActive);
		// The persisted collapse record is pruned only on confirmation, for the same
		// reason `deleteCell` defers it: a refused batch refetches the cells back, and
		// an optimistic prune would have already written their collapse state away for
		// good (the reload re-reads the pruned record, so nothing restores it).
		if (await bulkOp({ op: 'delete', ids }, applied)) {
			pushUndo(group);
			forgetCollapsed(ids);
		}
		scheduleStaleness();
	}

	/**
	 * Move the whole selection one step, carrying it as a unit (`moveSelectionPlan`
	 * owns the rule and its rationale). The optimistic half mirrors the server's
	 * `clampMoveIndex` guard exactly as `moveCell` already does - and, like the
	 * server, abandons the WHOLE plan on a refusal rather than leaving the selection
	 * half-slid past itself.
	 */
	async function moveSelection(dir: 'up' | 'down', mode: KeyMode) {
		const ids = selectionTargets();
		if (ids.length <= 1) return moveActive(dir, mode);
		const steps = moveSelectionPlan(cellOrder, selectedIds, dir);
		if (!steps.length) return;
		const work = [...cells];
		for (const step of steps) {
			const from = work.findIndex((c) => c.id === step.id);
			if (from < 0 || clampMoveIndex(work, from, step.toIndex) !== step.toIndex) return;
			const [cell] = work.splice(from, 1);
			work.splice(step.toIndex, 0, cell);
		}
		cells = work;
		// The move moved the primary's DOM node, which drops focus; restore it the way
		// the single-cell move does so repeated moves chain. `scrollCellIntoView`
		// directly, NOT `selectAndAct`: the latter calls `setActive`, which collapses,
		// and would silently discard the very selection the move just carried. The
		// selection is otherwise unchanged (same ids, same relative order), and the
		// `focusin` it triggers is a `fromFocus` re-statement of the existing primary,
		// so `activateCell` leaves the selection alone.
		if (activeId) await scrollCellIntoView(activeId, (api) => (mode === 'edit' ? api?.focus() : api?.focusCell()));
		await bulkOp({ op: 'move', ids, dir }, steps.length);
		scheduleStaleness(); // reordering changes the preceding-definer graph
	}

	/** Change every selected cell's type in one action (`m` / `y` / `r` / `t` / the palette). */
	async function setTypeSelection(cellType: LogicalCellType) {
		const ids = selectionTargets();
		if (ids.length <= 1) {
			if (ids[0]) await setType(ids[0], cellType);
			// An empty selection has no single-cell path to say it for us.
			else refuseUnsupportedType(cellType);
			return;
		}
		if (refuseUnsupportedType(cellType)) return;
		// A cell already of the target type is a no-op the server skips too
		// (`setCellTypes` uses this same `isLogicalCellType` rule), so counting the ones
		// that really change is what keeps that legitimate skip from reading as a
		// refused batch.
		const pending = ids.filter((id) => {
			const cell = findCell(id);
			return !!cell && !isLogicalCellType(cell, cellType);
		});
		// Nothing would change (`m` on an already-markdown selection), so there is no
		// batch to send - the same early return `moveSelection` makes on an empty plan.
		if (!pending.length) return;
		for (const id of pending) applyCellTypeLocally(id, cellType);
		await bulkOp({ op: 'type', ids, cellType }, pending.length);
		scheduleStaleness();
	}

	// The optimistic half of the imports cell's pin: the server applies the very
	// same `clampMoveIndex`, so a refused move is refused here too rather than
	// being rendered and then silently reverted by the next refetch.
	async function moveCell(id: string, dir: 'up' | 'down') {
		const i = cells.findIndex((c) => c.id === id);
		const j = dir === 'up' ? i - 1 : i + 1;
		if (j < 0 || j >= cells.length) return;
		if (clampMoveIndex(cells, i, j) !== j) return;
		const next = [...cells];
		[next[i], next[j]] = [next[j], next[i]];
		cells = next;
		await fetch(`/api/cells/${id}/move`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ dir, nb: path, originId })
		});
		scheduleStaleness(); // reordering changes the preceding-definer graph
	}

	// Drag-to-reorder: move a cell to an absolute index. Reuses the server's
	// `moveCellTo` (via the move route's `toIndex`) so a drag persists exactly
	// like a keyboard/toolbar move and stays git-clean on save.
	async function moveCellToIndex(id: string, toIndex: number) {
		const from = cells.findIndex((c) => c.id === id);
		if (from < 0) return;
		const allowed = clampMoveIndex(cells, from, toIndex);
		if (allowed < 0) return; // the pinned imports cell never moves
		const to = Math.max(0, Math.min(allowed, cells.length - 1));
		if (to === from) return;
		const next = [...cells];
		const [cell] = next.splice(from, 1);
		next.splice(to, 0, cell);
		cells = next;
		await fetch(`/api/cells/${id}/move`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ toIndex: cells.findIndex((c) => c.id === id), nb: path, originId })
		});
		scheduleStaleness(); // reordering changes the preceding-definer graph
	}

	// Persist a cell's "scroll outputs" choice (undefined = auto height, true =
	// force scrolled, false = force full) in the `cellar` metadata namespace.
	async function setScrolled(id: string, scrolled: boolean | null | undefined) {
		const cell = findCell(id);
		if (cell) {
			cell.metadata = cell.metadata ?? {};
			cell.metadata.cellar = cell.metadata.cellar ?? {};
			if (scrolled === null || scrolled === undefined) delete cell.metadata.cellar.output_scrolled;
			else cell.metadata.cellar.output_scrolled = scrolled;
		}
		await fetch(`/api/cells/${id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ scrolled: scrolled ?? null, nb: path })
		});
	}

	// `source` and `cellar` seed the new cell server-side, so a paste / split /
	// undo-delete is one request, one persist and one `cell:added` event carrying the
	// real text and the cell's real metadata.
	async function addCell(
		afterId: string | null | undefined,
		cellType: LogicalCellType = 'code',
		source = '',
		cellar?: CellarNamespace
	): Promise<UICell> {
		const res = await fetch('/api/cells', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ afterId, cellType, source, cellar, nb: path, originId })
		}).catch(() => null);
		// An add the server did not make is REPORTED and resynced, never read as one it
		// did: the body of a refusal carries no `cell`, so reaching into it produced a
		// bare TypeError that said nothing and left the model unreconciled. Throwing is
		// the "an insert can reject" contract `undoDelete` already handles - it keeps
		// the record for another `z` rather than dropping a cell that never came back.
		if (!res || !res.ok) {
			await noticeRefusal(res);
			await load();
			throw new Error('the cell was not added');
		}
		const { cell } = await res.json();
		const view: UICell = { id: cell.id, cell_type: cell.cell_type, source: cell.source, outputs: cell.outputs, metadata: cell.metadata ?? {} };
		if (afterId) {
			const i = cells.findIndex((c) => c.id === afterId);
			cells = [...cells.slice(0, i + 1), view, ...cells.slice(i + 1)];
		} else {
			cells = [...cells, view];
		}
		scheduleStaleness();
		return view;
	}

	// Shift+Enter: run in place, then advance, identically for code and markdown
	// (a markdown cell "runs" by rendering, and `Cell.doRun` has already switched it
	// to its rendered view by the time we get here). From edit mode we focus the
	// next cell's editor (keep typing); from command mode we move the selection and
	// its focus. Either way focus lands on the next cell, never back in the cell
	// that just ran. Creates a fresh cell when run on the last one.
	async function runAndAdvance(id: string, source: string, { focusNext = true }: { focusNext?: boolean } = {}) {
		runCell(id, source); // fire; advancing shouldn't wait for completion
		const i = cells.findIndex((c) => c.id === id);
		let nextId: string | null = i >= 0 && i < cells.length - 1 ? cells[i + 1].id : null;
		if (!nextId) {
			const created = await addCell(id, codeTypeAfter(id));
			nextId = created.id;
		}
		if (!focusNext) {
			await selectAndFocus(nextId);
			return;
		}
		// `focus()` lands on the next cell's editor, or on the cell itself when that
		// cell is rendered markdown (whose editor is display:none and unfocusable).
		await selectAndAct(nextId, (api) => api?.focus());
	}

	// ---- Modal keyboard ------------------------------------------------------
	// Every notebook shortcut lives in the registry (`shortcuts.svelte.js`) and is
	// dispatched here, in one capture-phase handler, so it wins over CodeMirror's
	// own keymap and the browser default. Registered only while this notebook is
	// the active tab. The action map below is the other half of the registry: an
	// entry with no action is inert, and an action with no entry is unreachable.

	// Cells the user can actually select: the ones a folded heading isn't hiding.
	const selectable = $derived(cells.filter((c) => !folding.hidden.has(c.id)));

	// The ONE mount/reveal/release tail: mount `id` through the shared
	// `ensureCellMounted` seam so a target windowed out by virtualization mounts
	// first (it would otherwise be a spacer, i.e. a scroll to nowhere), let the
	// caller land on it while it is mounted (`land`, see `selectAndAct`), then reveal
	// it with the smallest movement and drop the transient pin. Two callers:
	// `selectAndAct` (which delegates its whole tail here, so keyboard selection and
	// this share one path) and `insertAndRunCode` (no `land`: that path deliberately
	// never touches `activeId`, so nothing else pins its appended cell).
	//
	// Every caller here MOVES focus, which is why the mount is not optional: under
	// windowing a target outside the natural window has no DOM node and no
	// registered API, so the land - and with it the modal keyboard, which reads a
	// keystroke's mode and target off the focused element - would go nowhere. Every
	// caller here also SCROLLS and REVEALS, so a caller that must do neither
	// (`selectAllCells`, which is not a navigation) goes to `ensureCellMounted`
	// directly in its mount-only mode instead: this seam reveals as it mounts, and a
	// reveal WRITES persisted fold state.
	async function scrollCellIntoView(id: string | null, land?: (api: CellRegisterApi | undefined) => void) {
		if (!id) return;
		const { el, pin } = await ensureCellMounted(id);
		land?.(cellApis[id]);
		if (el) scrollElementIntoViewNearest(el);
		releaseScrollPin(pin);
	}

	/**
	 * Select `id`, MOUNT it, then land on it however the caller lands. The one
	 * mount-then-act seam behind every select-and-focus path; sites differ only in
	 * `act` - `focusCell` (plain selection), `focus` (the next cell's editor), or
	 * `enterEdit` (a created cell that must open in edit mode, since a markdown cell
	 * with text mounts in its rendered view whose editor is `display:none`).
	 *
	 * The mount runs BEFORE `act`: under windowing a cell outside the natural window
	 * has no DOM node and no registered API, so the act (and with it the whole modal
	 * keyboard, which reads a keystroke's mode off the focused element) would
	 * silently go nowhere. It also subsumes the `tick()` these paths used to await
	 * for a just-created cell to register. Selection is set FIRST, then the mount /
	 * land / reveal / release tail is `scrollCellIntoView`'s - one path, not two.
	 */
	async function selectAndAct(id: string | null, act: (api: CellRegisterApi | undefined) => void) {
		if (!id) return;
		setActive(id);
		await scrollCellIntoView(id, act);
	}

	/**
	 * Select `id` and give it DOM focus (command mode). The dispatcher decides both
	 * a keystroke's mode and its target from the focused element, so a selection the
	 * focus doesn't follow is a selection the next keystroke doesn't act on: the
	 * next key would instead reach whatever button or rendered cell the user last
	 * clicked.
	 */
	async function selectAndFocus(id: string | null) {
		await selectAndAct(id, (api) => api?.focusCell());
	}

	/**
	 * Select a whole GROUP of freshly-materialized cells (a paste, an undone bulk
	 * delete) and focus its last member. The two ends span the group - anchor at the
	 * first, primary at the last - the same shape `selectAllCells` leaves, so a
	 * following Shift+J/K extends from a coherent range instead of discarding it.
	 *
	 * Focus goes through the shared mount seam and NOT `selectAndAct`, whose
	 * `setActive` collapses: the set must survive the focus that follows it. A
	 * one-cell group is the degenerate case and is byte-for-byte a `selectOnly` plus
	 * focus, so a single-cell paste behaves exactly as it always did.
	 */
	async function selectGroup(ids: string[]) {
		if (!ids.length) return;
		selectedIds = new Set(ids);
		anchorId = ids[0];
		activeId = ids[ids.length - 1];
		await scrollCellIntoView(activeId, (api) => api?.focusCell());
	}

	/**
	 * Plain `j`/`k` (and the bare Arrows): move the selection one selectable cell,
	 * clamped at either end.
	 *
	 * The head may legitimately sit on a cell the walk does NOT contain - select-all
	 * leaves it on the last cell of the document without revealing it - so an
	 * unwalkable head is resolved by DOCUMENT position through the SAME
	 * `stepFromUnwalkableHead` Shift+J/K uses. Falling back to the first entry instead
	 * (what a bare `findIndex` miss gives) flung the selection to the top of the
	 * notebook on the very next keystroke after Cmd/Ctrl+A whenever the last section
	 * was collapsed. One rule, so the two moves cannot diverge on it again.
	 */
	function selectRelative(delta: number) {
		const list = selectable;
		if (!list.length) return;
		const i = list.findIndex((c) => c.id === activeId);
		const next =
			i >= 0
				? list[Math.min(list.length - 1, Math.max(0, i + delta))].id
				: stepFromUnwalkableHead(
						cellOrder,
						list.map((c) => c.id),
						activeId,
						delta
					);
		if (next) selectAndFocus(next);
	}

	/**
	 * Shift+J/K (and Shift+Arrows): grow or shrink the contiguous selection by one
	 * cell from the moving end. The head walks the SELECTABLE list, so it skips
	 * cells a folded heading hides exactly like plain `j`/`k`, while the range
	 * itself fills in by full-document index (`extendSelection`).
	 *
	 * Focus follows the head, and must be placed WITHOUT collapsing: `selectAndAct`
	 * would call `setActive`. Under windowing the head may be a cell with no DOM
	 * node yet, so it goes through the shared `scrollCellIntoView` mount seam like
	 * every other selection move.
	 */
	async function extendSelectionBy(delta: number) {
		const next = extendSelection(
			cellOrder,
			selectable.map((c) => c.id),
			{ activeId, anchorId },
			delta
		);
		if (!next) return;
		activeId = next.activeId;
		anchorId = next.anchorId;
		selectedIds = next.selected;
		await scrollCellIntoView(next.activeId, (api) => api?.focusCell());
	}

	/**
	 * Cmd/Ctrl+A in command mode: select every cell of the notebook - the FULL
	 * document order, fold-hidden cells included, so there is ONE rule for what a
	 * selection may contain and it is the one a Shift range already follows
	 * (`rangeIds` fills in by document index). Selecting only the visible cells
	 * would also make a bulk move destructive: with a section collapsed it would
	 * select the heading but not its body, and `moveSelectionPlan` would then swap
	 * each heading past the first cell of its own section - shuffling headings into
	 * the sections they title. Selecting the section too moves it as a unit.
	 *
	 * The two ends are left spanning the whole document (anchor at the first cell,
	 * head at the last), because `extendSelection` REBUILDS the selection as
	 * `rangeIds(anchor, head)`: leaving the head wherever the primary happened to be
	 * would make the very next Shift+J/K discard everything past it - 300 cells
	 * collapsing to a handful on one keystroke.
	 *
	 * The head still has to be MOUNTED and FOCUSED, so it goes through `mountAndFocus`
	 * - never `scrollCellIntoView`, whose two extra side effects are exactly the ones
	 * select-all must not have (see that helper). The head may therefore still be a
	 * fold-hidden cell, which is why BOTH keyboard moves resolve a head absent from the
	 * walk by document position (`stepFromUnwalkableHead`) instead of restarting from
	 * the top.
	 */
	async function selectAllCells() {
		const order = cellOrder;
		if (!order.length) return;
		selectedIds = new Set(order);
		anchorId = order[0];
		activeId = order[order.length - 1];
		await mountAndFocus(activeId);
	}

	// Fold/unfold act on the selected cell only when it is a markdown header, and
	// reuse the same `toggleFold` the chevron button calls (one fold API).
	function setFolded(id: string | null, folded: boolean) {
		if (!id || headerLevel(findCell(id)) == null) return;
		if (foldedIds.has(id) !== folded) toggleFold(id);
	}

	/**
	 * Insert a fresh `cellType` cell directly above/below `targetId` (the selected
	 * cell by default), then select and focus it. The ONE positional-insert path,
	 * shared by the `a`/`b` command-mode shortcuts, the per-cell toolbar buttons,
	 * and the hover-between "+" control. Reuses `insertCellAt`, which addresses an
	 * absolute gap index and handles the top-of-notebook hoist (the add API can
	 * only insert *after* an id), so every insertion is one positional path -
	 * ids stay stable and the cell participates in run/dataflow/staleness like
	 * any other. With no target (empty selection) it appends.
	 */
	async function insertCell(where: 'above' | 'below', targetId: string | null = activeId, cellType: LogicalCellType = 'code') {
		const i = targetId ? cells.findIndex((c) => c.id === targetId) : -1;
		const index = i < 0 ? cells.length : where === 'above' ? i : i + 1;
		// A plain code insertion takes the language of the code cell above it (see
		// `codeTypeAt`); a caller that NAMED markdown/chat keeps what it asked for.
		const type = cellType === 'code' ? codeTypeAt(index) : cellType;
		const created = await insertCellAt(index, { cell_type: type, source: '' });
		await selectAndFocus(created.id);
		return created;
	}

	// Reordering moves the cell's DOM node and drops focus; restore it onto the
	// editor (edit mode) or onto the cell (command mode), so moves chain.
	async function moveActive(dir: 'up' | 'down', mode: KeyMode) {
		const id = activeId;
		if (!id) return;
		moveCell(id, dir);
		if (mode === 'edit') await selectAndAct(id, (api) => api?.focus());
		else await selectAndFocus(id);
	}

	// Alt+Enter: run in place, then insert a fresh cell below and start typing in
	// it (Jupyter lands in edit mode there, whichever mode the run came from).
	async function runAndInsertBelow() {
		const id = activeId;
		if (!id) return;
		apiOf(id)?.run(false); // fire; the insert shouldn't wait for the kernel
		const created = await addCell(id, codeTypeAfter(id));
		await selectAndAct(created.id, (api) => api?.enterEdit());
	}

	// Ctrl+Shift+-: split the focused cell at the cursor. The text above the cursor
	// stays, the text below moves into a new cell of the same type, and (Jupyter)
	// the lower cell becomes the selected one, still in edit mode.
	async function splitActiveCell() {
		const id = activeId;
		const cell = findCell(id);
		const api = apiOf(id);
		if (!cell || !api || !id) return;
		const source = api.currentSource();
		const at = api.cursorOffset();
		api.replaceSource(source.slice(0, at));
		await editCell(id, source.slice(0, at));
		// The lower half is the same cell's second half, so it inherits the keys that
		// say how that cell is read and displayed (`splitInheritedCellar` states which,
		// and why the imports role and the export flag are not among them). Seeded in
		// the SAME write as the source, so a split stays one persist and one event.
		const created = await addCell(id, cell.cell_type, source.slice(at), splitInheritedCellar(cell.metadata?.cellar));
		// `enterEdit`, not `focus`: a markdown cell created with text mounts in its
		// rendered view, whose editor is `display:none` and cannot take the caret.
		await selectAndAct(created.id, (api) => api?.enterEdit());
	}

	// 1-6: make the selected cell a markdown heading of that level, converting a
	// code cell on the way (Jupyter). An existing heading prefix is replaced, so
	// pressing 2 after 1 demotes the heading rather than nesting a second one.
	async function setHeadingLevel(level: number) {
		const id = activeId;
		const cell = findCell(id);
		if (!cell || !id) return;
		if (cell.cell_type !== 'markdown') await setType(id, 'markdown');
		const api = apiOf(id);
		const source = api?.currentSource?.() ?? cell.source;
		const next = withHeadingLevel(source, level);
		if (next === source) return;
		api?.replaceSource(next);
		await editCell(id, next);
	}

	/**
	 * shortcut id → what it does. `mode` is the mode the keystroke fired in.
	 *
	 * Returning `false` means NOT HANDLED: the dispatcher then leaves the keystroke
	 * entirely alone (no `preventDefault`, no `stopPropagation`) so it bubbles on
	 * normally. That opt-out exists because `onKeydown` is a window CAPTURE listener
	 * covering the whole app - consuming a key an action did nothing with silently
	 * breaks unrelated bubble-phase listeners (the sidebar dismisses its context menu
	 * on Escape, the key `clear-selection` binds). Every other return value means
	 * handled, promises from async actions included, so an action has to opt out
	 * deliberately and nothing that consumes its key today stops doing so.
	 */
	const actions: Record<string, (mode: KeyMode) => unknown> = {
		'command-mode': () => apiOf(activeId)?.blur(),
		'edit-mode': () => apiOf(activeId)?.enterEdit(),
		'run-cell': () => apiOf(activeId)?.run(false),
		'run-advance': (mode) => apiOf(activeId)?.run(true, { focusNext: mode === 'edit' }),
		'select-prev': () => selectRelative(-1),
		'select-next': () => selectRelative(1),
		'extend-select-prev': () => extendSelectionBy(-1),
		'extend-select-next': () => extendSelectionBy(1),
		'select-all-cells': () => selectAllCells(),
		'clear-selection': () => {
			// Nothing to collapse - report NOT HANDLED so Escape keeps bubbling to
			// whoever else is listening for it (see the `actions` doc comment).
			if (selectedIds.size <= 1) return false;
			// A notebook always keeps a selected cell, so the collapse target has to
			// tolerate a NULL primary: a remote `cell:deleted` that removed the primary
			// deliberately leaves `activeId` null while the other members stand (it must
			// not yank this user's caret to a neighbour), and collapsing onto that null
			// would empty the selection outright and leave command mode acting on nothing.
			selectOnly(activeId ?? selectedInOrder[0] ?? cellOrder[0] ?? null);
		},
		'fold-section': () => setFolded(activeId, true),
		'unfold-section': () => setFolded(activeId, false),
		'collapse-all-headings': () => setAllFolded(true),
		'expand-all-headings': () => setAllFolded(false),
		// The three bulk-capable ops. Each delegates to its single-cell function
		// verbatim at selection size 1, so the common case is unchanged.
		'move-cell-up': (mode) => moveSelection('up', mode),
		'move-cell-down': (mode) => moveSelection('down', mode),
		'insert-above': () => insertCell('above'),
		'insert-below': () => insertCell('below'),
		'to-markdown': () => setTypeSelection('markdown'),
		'to-code': () => setTypeSelection('code'),
		'to-raw': () => setTypeSelection('raw'),
		'to-chat': () => setTypeSelection('chat'),
		'run-insert-below': () => runAndInsertBelow(),
		'delete-cell': () => deleteSelection(),
		'undo-delete': () => undoDelete(),
		'cut-cell': () => cutActive(),
		'copy-cell': () => copyActive(),
		'paste-below': () => pasteCells('below'),
		'paste-above': () => pasteCells('above'),
		'split-cell': () => splitActiveCell(),
		// Tab / Shift+Tab: complete and show docs where the kernel applies, indent
		// and dedent everywhere else (see `requestCompletion` in `Cell.svelte`).
		// Escape, which leaves edit mode, is the keyboard way out of the editor.
		// `?? false` leaves the key alone when no cell API is registered.
		'kernel-complete': () => apiOf(activeId)?.startCompletion() ?? false,
		'kernel-docs': () => apiOf(activeId)?.showKernelDocs() ?? false,
		// One action, both registry entries: the command-mode `e` and the global
		// `Mod-Shift-e` resolve their target the same way (hover, then focus), so a
		// Firefox user - whose Ctrl+Shift+E the browser keeps - hovers and presses `e`.
		'extract-code-block': () => extractHoveredCodeBlock(),
		'extract-code-block-anywhere': () => extractHoveredCodeBlock(),
		// While typing, the cell being edited; in command mode, the selection. NOT
		// HANDLED when none of those is a Python code cell, so the key is left alone.
		'format-cell': () => formatSelection(),
		...Object.fromEntries([1, 2, 3, 4, 5, 6].map((level) => [`heading-${level}`, () => setHeadingLevel(level)]))
	};

	// The command palette dispatches a registry shortcut by id into the same action
	// the keyboard runs, always in command mode (the palette isn't a cell editor).
	// An unknown id is a harmless no-op.
	function dispatchCommand(shortcutId: string) {
		actions[shortcutId]?.('command');
	}

	// Run every code cell top-to-bottom, SEQUENTIALLY through `runCodeIds` (awaits
	// each run before the next), exactly like Run above/below. This is the reliable
	// path: only one `/run` stream is open at a time, so Run all can never
	// oversubscribe the browser connection pool and wedge on a reused kernel (see
	// `runCodeIds`). `runCodeIds` reads each cell's live editor text and honors the
	// interrupt (`interruptGeneration`) so an interrupt stops the whole batch. Both
	// the top-of-notebook button and the palette "Run all cells" call this.
	function runAll() {
		runSelection(runTargets(cells));
	}

	// ---- Formatting ---------------------------------------------------------
	// The formatter runs on the server (`/api/cells/format`, black by default, ruff
	// by choice), which writes nothing: this side applies each result as ONE
	// undoable editor edit (`applyFormatted`) and saves it through the ordinary
	// edit path. A result is applied only while the cell still holds the text that
	// was formatted, so typing during a format is never overwritten.

	/** Cells whose format request is in flight (drives the per-cell spinner). */
	let formattingIds = $state<Set<string>>(new Set());
	/** The in-flight manual format of each cell, so a run requested meanwhile waits for it. */
	const formatJobs = new Map<string, Promise<void>>();
	/** Cells holding an applied format result that the server did not save. Cmd/Ctrl+S saves them again. */
	const unsavedFormats = new Set<string>();
	/** True while "Format all" runs. */
	let formattingAll = $state(false);

	/** The reason a stale result is not applied. */
	const FORMAT_STALE_REASON = 'the cell changed while the formatter ran. Format it again';

	function isFormattable(id: string | null | undefined): boolean {
		const cell = id ? findCell(id) : null;
		return !!cell && isPythonCodeCell(cell, notebookLanguage);
	}

	function liveSourceOf(id: string): string {
		return cellApis[id]?.currentSource?.() ?? findCell(id)?.source ?? '';
	}

	function setFormatting(ids: readonly string[], on: boolean) {
		const next = new Set(formattingIds);
		for (const id of ids) {
			if (on) next.add(id);
			else next.delete(id);
		}
		formattingIds = next;
	}

	/** POST the cells to the formatter. A failed request refuses every cell with its reason. */
	async function requestFormat(items: { id: string; source: string }[]): Promise<FormatCellResult[]> {
		try {
			const res = await fetch('/api/cells/format', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ nb: path, cells: items })
			});
			const body = await res.json().catch(() => null);
			if (res.ok && Array.isArray(body?.results)) return body.results as FormatCellResult[];
			const reason = `the format request failed (HTTP ${res.status})`;
			return items.map((c) => ({ id: c.id, status: 'refused', reason }));
		} catch (err) {
			const reason = `the format request failed: ${String(err)}`;
			return items.map((c) => ({ id: c.id, status: 'refused', reason }));
		}
	}

	/**
	 * Put a formatted source into cell `id` as one undoable edit. False when the
	 * cell no longer holds `expected`, the text that was formatted. With no
	 * mounted editor (windowing), the model is written directly; the caller saves.
	 */
	function applyFormatResult(id: string, expected: string, source: string): boolean {
		const api = cellApis[id];
		if (api) return api.applyFormatted(expected, source);
		const cell = findCell(id);
		if (!cell || cell.source !== expected) return false;
		cell.source = source;
		return true;
	}

	function formatterName(): string {
		return formatterLabel(normalizeFormatter(getUserSettingText(FORMATTER_KEY)));
	}

	/**
	 * Format the given cells (the non-Python ones are skipped), apply every result,
	 * save the changed cells in one write, and say what happened.
	 */
	async function formatCells(ids: readonly string[]) {
		const formattable = ids.filter(isFormattable);
		if (!formattable.length) {
			onNotice?.('Nothing to format: only Python code cells are formatted.');
			return;
		}
		const targets = formattable.filter((id) => !formattingIds.has(id));
		if (!targets.length) return;
		const job = formatTargets(targets);
		for (const id of targets) formatJobs.set(id, job);
		try {
			await job;
		} finally {
			for (const id of targets) if (formatJobs.get(id) === job) formatJobs.delete(id);
		}
	}

	async function formatTargets(targets: readonly string[]) {
		const items = targets.map((id) => ({ id, source: liveSourceOf(id) }));
		setFormatting(targets, true);
		let results: FormatCellResult[];
		try {
			results = await requestFormat(items);
		} finally {
			setFormatting(targets, false);
		}
		const sent = new Map(items.map((c) => [c.id, c.source]));
		const edits: { id: string; source: string }[] = [];
		const refused: string[] = [];
		let unchanged = 0;
		for (const r of results) {
			if (r.status === 'unchanged') unchanged += 1;
			else if (r.status === 'refused') refused.push(r.reason);
			else if (applyFormatResult(r.id, sent.get(r.id) ?? '', r.source)) edits.push({ id: r.id, source: r.source });
			else refused.push(FORMAT_STALE_REASON);
		}
		if (edits.length === 1) {
			if ((await saveCellSource(edits[0].id, edits[0].source)) === 'failed') {
				unsavedFormats.add(edits[0].id);
				onNotice?.(`${formatterName()} formatted this cell, but the server did not save it.`);
				return;
			}
		} else if (edits.length > 1) {
			const res = await fetch('/api/cells/bulk', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ op: 'source', edits, nb: path, originId })
			}).catch(() => null);
			scheduleStaleness();
			if (!res?.ok) {
				for (const e of edits) unsavedFormats.add(e.id);
				onNotice?.(
					`${formatterName()} formatted ${edits.length} cells, but the server did not save them (${res ? `HTTP ${res.status}` : 'no answer'}).`
				);
				return;
			}
			for (const e of edits) markSourceSaved(e.id, e.source);
		}
		onNotice?.(formatNotice(formatterName(), results.length, edits.length, unchanged, refused));
	}

	/** What a format did, in one line. */
	function formatNotice(tool: string, total: number, formatted: number, unchanged: number, refused: string[]): string {
		if (total === 1) {
			if (refused.length) return `${tool} did not format this cell: ${refused[0]}.`;
			return formatted ? `${tool} formatted this cell.` : `${tool} made no changes to this cell.`;
		}
		const cells = (n: number) => `${n} cell${n === 1 ? '' : 's'}`;
		const parts = [`${tool} formatted ${cells(formatted)}`];
		if (unchanged) parts.push(`${cells(unchanged)} needed no changes`);
		let text = `${parts.join(', ')}.`;
		if (refused.length) text += ` ${cells(refused.length)} not formatted - ${refused[0]}.`;
		return text;
	}

	/** The `format-cell` shortcut: format the command-mode selection. */
	function formatSelection(): boolean {
		const ids = selectionTargets().filter(isFormattable);
		if (!ids.length) return false;
		void formatCells(ids);
		return true;
	}

	/** Format every Python code cell - the navbar menu's and the palette's "Format all cells". */
	async function formatAll() {
		if (formattingAll) return;
		formattingAll = true;
		try {
			await formatCells(cells.filter((c) => isPythonCodeCell(c, notebookLanguage)).map((c) => c.id));
		} finally {
			formattingAll = false;
		}
	}

	/**
	 * Format on run: format `source` right before cell `id` runs, and return what
	 * should run. On success that is the formatted code, already in the editor as
	 * one undoable edit (the run route saves it). When formatting fails, the cell
	 * runs its code unformatted and a notice says why.
	 */
	async function formatBeforeRun(id: string, source: string): Promise<string> {
		setFormatting([id], true);
		let result: FormatCellResult;
		try {
			[result] = await requestFormat([{ id, source }]);
		} finally {
			setFormatting([id], false);
		}
		if (result?.status === 'formatted') {
			if (applyFormatResult(id, source, result.source)) return result.source;
			onNotice?.(`Formatting skipped, the cell ran unformatted: ${FORMAT_STALE_REASON}.`);
		} else if (result?.status === 'refused') {
			onNotice?.(`Formatting skipped, the cell ran unformatted: ${result.reason}.`);
		}
		return source;
	}

	// Clear every cell's outputs. Palette "Clear all outputs" and the top toolbar's
	// clear-all button are both this function, so the two cannot diverge.
	//
	// A cell whose run is IN FLIGHT is cleared like any other - nothing here is
	// skipped and nothing is reported - and the clear is PERMANENT: the server's
	// clear path truncates that run's own output accumulator
	// (`run-output-registry`), so the output produced before the clear is dropped
	// for good. Only what the cell produces AFTERWARDS accumulates, and that is what
	// `run:end` persists. Resetting the accumulator also restarts its element
	// indices at 0 alongside our emptied array, which is what keeps the next frame
	// from landing past the end of it.
	//
	// (MCP `clear_outputs` deliberately answers differently for an agent, whose call
	// is a one-shot report rather than a live view; the two surfaces differ on
	// purpose.)
	async function clearAll() {
		for (const c of cells) {
			if (c.outputs?.length) await clearCell(c.id);
		}
	}

	// ---- Key sequences (`d d`) -----------------------------------------------
	// A binding may be several chords long. The leading chords are held here as a
	// pending prefix until the sequence completes, a foreign key ends it, or it
	// times out - so a lone `d` does nothing at all.
	let pendingChords: string[] = [];
	let pendingMode: ShortcutMode | null = null; // the mode the prefix was typed in
	let pendingTimer: ReturnType<typeof setTimeout>;

	function clearPending() {
		clearTimeout(pendingTimer);
		pendingChords = [];
		pendingMode = null;
	}

	function armPending(chords: string[], mode: ShortcutMode) {
		clearTimeout(pendingTimer);
		pendingChords = chords;
		pendingMode = mode;
		pendingTimer = setTimeout(clearPending, SEQUENCE_TIMEOUT_MS);
	}

	/**
	 * What `chord` means, given any prefix already pending: the shortcut to fire,
	 * or the prefix to keep waiting on. Always consumes the pending prefix - a
	 * prefix typed in command mode can never combine with a keystroke in an editor,
	 * which is what keeps `d` from leaking into typing.
	 */
	function resolveChord(mode: ShortcutMode, chord: string): { shortcut?: EffectiveShortcut; prefix?: string[] } {
		const seq = pendingMode === mode ? [...pendingChords, chord] : [chord];
		clearPending();
		const shortcut = shortcuts.lookup(mode, seq.join(' '));
		if (shortcut) return { shortcut };
		if (shortcuts.isPrefix(mode, seq)) return { prefix: seq };
		// The sequence dead-ends (`d` then `j`): let this keystroke stand on its own.
		if (seq.length > 1) return resolveChord(mode, chord);
		return {};
	}

	function onKeydown(e: KeyboardEvent) {
		// A modal (settings, delete-confirm) owns the keyboard while it is open.
		if (document.querySelector('.modal-open')) return;
		const chord = chordFromEvent(e);
		if (!chord) return;

		const t = e.target as HTMLElement | null;
		// CodeMirror's own panels (the search/replace bar) are its keyboard, not
		// ours: they live inside `.cm-editor`, so the `inEditor` test alone would
		// hand their Enter and Mod-Enter to the notebook.
		if (t?.closest?.('.cm-panel')) return;
		// An open popover (the notebook-settings menu, a cell's ⋮ menu) owns the keys
		// aimed into it. It sits inside this notebook's DOM, so without this a
		// command-mode letter would act on the selected cell while focus is on a
		// menu button, and an Escape consumed here could never reach the browser,
		// which is what closes the popover.
		if (t?.closest?.('[popover]')) return;
		const inEditor = !!t?.closest?.('.cm-editor');
		// The keystroke's mode is read off the DOM, not off `keyMode`: whatever has
		// focus decides. That is what guarantees a command-mode letter (`j`, `a`)
		// can never fire while the user is typing in an editor.
		if (!inEditor && t?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
		// Only keystrokes aimed at this notebook (or at no element at all, which is
		// where focus lands after Escape) are ours; the sidebar keeps its own keys.
		if (!(t === document.body || rootEl?.contains(t))) return;
		const mode = inEditor ? 'edit' : 'command';
		// Let a focused control keep its native activation keys.
		if (mode === 'command' && (chord === 'Enter' || chord === 'Space') && t?.closest?.('button, a, [role="button"]')) return;
		// Escape belongs to CodeMirror while CodeMirror has something to close (its
		// completion tooltip, its search panel). That is Jupyter's behavior, and
		// preempting it would strand the tooltip on screen. Only once the editor has
		// nothing of its own open does Escape leave for command mode. Keyed off the
		// *focused* cell rather than `activeId`, which is the same cell in edit mode
		// but need not be if a focus event is still in flight.
		if (mode === 'edit' && chord === 'Escape') {
			const focusedId = (t?.closest('[data-cell-id]') as HTMLElement | null)?.dataset.cellId;
			if (apiOf(focusedId)?.editorOverlayOpen?.()) return;
		}

		const { shortcut, prefix } = resolveChord(mode, chord);
		// The first chord of a sequence is swallowed while we wait for the rest. It
		// only ever reaches here in a mode where it isn't a character being typed.
		if (prefix) {
			e.preventDefault();
			e.stopPropagation();
			armPending(prefix, mode);
			return;
		}
		const action = shortcut && actions[shortcut.id];
		if (!action) return;
		// The action runs BEFORE the keystroke is consumed because it is what decides
		// whether it was handled at all; `preventDefault`/`stopPropagation` still take
		// effect afterwards, since we are inside the same event dispatch.
		if (action(mode) === false) return;
		e.preventDefault();
		e.stopPropagation();
	}
</script>

{#if loadError}
	<div class="mx-auto w-full cellar-notebook-column px-4 py-6">
		<div class="p-4 text-sm text-error" data-testid="notebook-load-error">
			Could not open <code class="font-mono">{path}</code>: {loadError}
		</div>
	</div>
{:else if fetching}
	<div class="mx-auto w-full cellar-notebook-column px-4 py-6">
		<p class="px-2 text-sm text-base-content/40">loading…</p>
	</div>
{:else}
	<!-- `rootEl` scopes the modal-keyboard handler, the typing guard and cell
	     lookups to THIS notebook: several notebooks stay mounted (hidden) and a
	     cell id is only unique within one document. It also takes focus when the
	     tab activates, so it is a real box, not `display:contents`. The scroll
	     pane is the shell's `overflow-y-auto` ancestor, so this stays layout-neutral. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div bind:this={rootEl} tabindex="-1" class="outline-none" data-testid="notebook-root">
		<Notebook
			{cells}
			{virtualize}
			{scrollPins}
			{focusedId}
			runningId={runningId}
			{runningSince}
			{queued}
			stdin={stdin && stdin.cellId === runningId ? stdin : null}
			onAnswerInput={answerInput}
			{bulkRunning}
			{activeId}
			{selectedIds}
			{keyMode}
			{staleness}
			hidden={folding.hidden}
			foldedIds={foldedIds}
			hiddenSegs={folding.segs}
			hiddenCounts={folding.counts}
			headingNumbers={headingNumbers}
			gitStatus={gitChanges.status}
			gitRemovedBefore={gitChanges.removedBefore}
			gitRemovedAtEnd={gitChanges.removedAtEnd}
			onToggleFold={toggleFold}
			onRun={runCell}
			onRunAdvance={runAndAdvance}
			onRunAbove={runAboveCell}
			onRunAll={runAll}
			onInterrupt={onInterruptKernel}
			onRestart={onRestartKernel}
			{onExportModule}
			onClear={clearCell}
			onClearAll={clearAll}
			onFormat={(id: string) => formatCells([id])}
			{formattingIds}
			onConsolidateImports={onConsolidateImports}
			consolidating={consolidating}
			onDelete={deleteCell}
			onMove={moveCell}
			onMoveToIndex={moveCellToIndex}
			onEdit={editCell}
			onSetType={setType}
			onSetRole={setRole}
			onSetExport={setExport}
			onSetExportMain={setExportMain}
			{rustDrops}
			{rustMainIsMarked}
			{otherModules}
			exportTarget={exportTarget}
			exportCount={exportCount}
			exportStranded={exportStranded}
			exportLanguage={exportModuleLanguage}
			{mojoMainDropped}
			onSetExportTarget={setExportTargetValue}
			onExportPy={exportPy}
			exportBase={exportBase}
			exportResolved={exportResolved}
			exportResolveError={exportResolveError}
			exportHazards={exportHazards}
			exportOrphanedModule={exportOrphanedModule}
			{kernelLoss}
			onDismissKernelLoss={dismissKernelLoss}
			exportBaseBusy={exportBaseBusy}
			onSetExportBase={setExportBaseValue}
			root={root}
			isPy={isPy}
			availableRoots={availableRoots}
			notebookLanguage={notebookLanguage}
			languageBusy={languageBusy}
			languageFeedback={languageFeedback}
			onSetLanguage={setLanguageValue}
			rootBusy={rootBusy}
			rootFeedback={rootFeedback}
			onSetRoot={setRootValue}
			rootSectionEnabled={showCodeRoot}
			rootDeclaredThisSession={rootSeen}
			onSetScrolled={setScrolled}
			hideAllCode={hideAllCode}
			onSetHideInput={setHideInput}
			onSetHiddenFromAgent={setHiddenFromAgent}
			editorCollapsed={editorCollapsed}
			onSetEditorCollapsed={setEditorCollapsed}
			cellCollapsed={cellCollapsed}
			onSetCellCollapsed={setCellCollapsed}
			rawEdits={rawEdits}
			onSetRawEdit={setRawEdit}
			onExtractCode={extractCodeBlock}
			onActivate={activateCell}
			{kernelIntrospect}
			onRegister={registerCell}
			onEditorFocus={onEditorFocus}
			onEditorBlur={onEditorBlur}
			searchQuery={searchOn && searchHighlight ? searchHighlight.query : ''}
			searchCaseSensitive={searchHighlight?.caseSensitive ?? false}
			searchWholeWord={searchHighlight?.wholeWord ?? false}
			searchRegex={searchHighlight?.regex ?? false}
			{cellHighlights}
			onAddCell={addCellFromRow}
			onInsertCell={insertCell}
		/>
	</div>
{/if}
