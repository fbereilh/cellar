<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { browser } from '$app/environment';
	import { EditorView } from '@codemirror/view';
	import { EditorState, Compartment } from '@codemirror/state';
	import { isolateHistory } from '@codemirror/commands';
	import {
		acceptCompletion,
		completionStatus,
		hasNextSnippetField,
		hasPrevSnippetField,
		startCompletion
	} from '@codemirror/autocomplete';
	import { searchPanelOpen } from '@codemirror/search';
	import { basicSetup } from 'codemirror';
	import { python } from '@codemirror/lang-python';
	import { markdown } from '@codemirror/lang-markdown';
	import { sql } from '@codemirror/lang-sql';
	import { renderChatReply, renderMarkdown, renderOutputMarkdown } from '$lib/markdown';
	import { EDITOR_THEME } from '$lib/editorTheme';
	import { scrollParent, stickyTopInset } from '$lib/scrollPane';
	import { directiveCommentHighlight } from '$lib/directiveComment';
	import StaticCode from '$lib/StaticCode.svelte';
	import StdinPanel from '$lib/StdinPanel.svelte';
	import type { DebugStateView, InputRequestView } from '$lib/debugger';
	import { rustLanguage, type StaticLang } from '$lib/staticHighlight';
	import DataFrameGrid from '$lib/DataFrameGrid.svelte';
	import { parseDataFrameHtml } from '$lib/dataframeHtml';
	import PlotlyOutput from '$lib/PlotlyOutput.svelte';
	import HtmlOutput from '$lib/HtmlOutput.svelte';
	import WidgetOutput from '$lib/WidgetOutput.svelte';
	import { foldKey, numberHeadingLine, splitHeadingSegments } from '$lib/headings';
	import {
		isImportsCell,
		importsRoleStranded,
		notebookUsesImportsCell,
		IMPORTS_ROLE_STRANDED_TITLE
	} from '$lib/importsRole';
	import {
		canExportCell,
		isExportCell,
		exportEligibilityLanguage,
		exportDirectiveOwnsCell,
		exportMarkStranded,
		exportMarkedTwice,
		EXPORT_STRANDED_BADGE,
		EXPORT_STRANDED_CELL_TITLE,
		notebookHoldsExport,
		type OtherModuleView,
		type ExportLanguage,
		moduleExtension
	} from '$lib/exportRole';
	import { MAIN_DROPPED_BADGE, MAIN_DROPPED_REASON } from '$lib/mojoExport';
	import {
		isExportMainCell,
		RUST_MAIN_TOGGLE_LABEL,
		rustDropBadge,
		rustDropReason,
		rustMainToggleOffered,
		rustMainToggleTitle,
		type RustCellDrop
	} from '$lib/rustExport';
	import { isHiddenFromAgent } from '$lib/agentVisibility';
	import { isPageOutput } from '$lib/pageOutput';
	import { isCodeHidden } from '$lib/hideInput';
	import { collapsedPreview } from '$lib/cellCollapse';
	import {
		isSqlCell,
		isRawCell,
		isChatCell,
		codeTypeMenuLabel,
		isMojoCell,
		isPythonCodeCell,
		offersCellType,
		logicalCellType,
		type NotebookLanguage,
		isRustCell
	} from '$lib/cellLanguage';
	import { relativeTime, formatDuration, formatElapsed } from '$lib/relativeTime';
	import { nowMs, subscribeNow, runNowMs, subscribeRunNow } from '$lib/now.svelte';
	import { cmSearchHighlight, setCmSearch, activeCmMatch } from '$lib/cmSearchHighlight';
	import { cmDebugLine, setDebugLine } from '$lib/cmDebugLine';
	import { kernelCompletion, tabStartsCompletion } from '$lib/kernelCompletion';
	import { FOUR_SPACE_INDENT, dedentLines, hasSelection, indentAtCaret } from '$lib/editorIndent';
	import { kernelDocTooltip, docTooltipOpen, showKernelDocs } from '$lib/kernelDocTooltip';
	import type { KernelIntrospectHandle } from '$lib/kernelIntrospect';
	import { findOccurrences, type CellHighlight, type HighlightField } from '$lib/searchHighlight';
	import { matchesCellId } from '$lib/search';
	import { copyOutputText, hasCopyableOutput } from '$lib/copyCell';
	import {
		CODE_BLOCK_ATTR,
		EXTRACT_TESTID,
		decorateCodeBlocks,
		flashExtracted,
		readCodeBlock,
		type ExtractedCodeBlock
	} from '$lib/codeBlockExtract';
	import { setSurfaceRanges, clearSurface, buildTextRanges, allocSurfaceKey } from '$lib/domHighlight';
	import { isMac } from '$lib/shortcuts.svelte';
	import { pointerIntent } from '$lib/cellSelection';
	import type { CellOutput, CellType, LogicalCellType } from '$lib/server/types';
	import type { CellActivation, KeyMode, UICell, SegHidden, CellRegisterApi } from '$lib/types';
	import type { StalenessEntry } from '$lib/staleness';

	const NO_SEGS_HIDDEN: SegHidden = { headings: new Set(), bodies: new Set() };

	interface Props {
		cell: UICell;
		index: number;
		count: number;
		running: boolean;
		/**
		 * Server wall-clock ms at which THIS cell's in-flight run began executing, for
		 * the live elapsed clock beside the running indicator. Null when the cell is
		 * not the running one, or when the start is genuinely unknown (a tab seeded
		 * from a queue snapshot taken before the run reported in) — the indicator then
		 * renders without a clock rather than inventing an origin.
		 */
		runStartedAt?: number | null;
		/** 1-based place in the kernel's run queue, or null. */
		queuedPosition?: number | null;
		active?: boolean;
		/**
		 * This cell is part of the notebook's multi-cell selection. Distinct from
		 * `active` (the ONE primary cell that holds focus and anchors a range): a
		 * plain selection is `active && selected`, and a multi-selection is several
		 * `selected` cells of which exactly one is also `active`. Derived from the
		 * notebook's id set, so a cell windowing brought back into view renders
		 * selected without remembering anything itself.
		 */
		selected?: boolean;
		/** Notebook mode; only meaningful while `active`. */
		keyMode?: KeyMode;
		/** Staleness verdict ($lib/staleness), or null. */
		staleState?: StalenessEntry | null;
		/**
		 * The MODULE LANGUAGE the notebook's export target names (`$lib/exportRole`),
		 * or **null when no target is configured at all**.
		 *
		 * FOR SENTENCES THAT NAME A MODULE, and for nothing else. ELIGIBILITY is judged
		 * by the NOTEBOOK's language (`notebookLanguage`, below) through the shared
		 * `exportEligibilityLanguage`, whose header owns the reason - reading THIS
		 * nullable value for eligibility is the defect, not the rule.
		 *
		 * NULLABLE on purpose: a bare language cannot tell a `.py` target from no
		 * target, and copy built on it named a module that does not exist.
		 */
		exportLanguage?: ExportLanguage | null;
		/**
		 * The NOTEBOOK's language - what a plain `code` cell in it is written in.
		 * Threaded down rather than read off the cell, because there is no per-cell
		 * mojo tag: the notebook is the ONE authority (`$lib/cellLanguage`).
		 *
		 * Defaults to `python`, so a standalone mount - and every Python notebook -
		 * renders exactly as it did before the selector existed.
		 */
		notebookLanguage?: NotebookLanguage;
		/**
		 * This cell is marked for a `.mojo` export AND a LATER exported cell also
		 * defines a top-level `def main()`, so this one's `main` will not be written
		 * to the module (a Mojo module can hold one). Decided for the notebook in
		 * `LiveNotebook` from the same rule the exporter applies; the cell only draws
		 * the warning.
		 */
		mainDropped?: boolean;
		/**
		 * What a `.rs` export leaves out of this cell, or null when it loses nothing.
		 * Decided for the notebook in `LiveNotebook` from the exporter's own split
		 * (`$lib/rustExport`); the cell only draws the badge.
		 */
		rustDrop?: RustCellDrop | null;
		/** Whether any cell in the notebook is the main cell of the `.rs` module. */
		rustMainIsMarked?: boolean;
		/**
		 * This cell's `#| export <module>`: the module another notebook owns that it
		 * goes into, or why it goes into none. Null for every other cell. Decided on
		 * the server, which can see the workspace's other notebooks.
		 */
		otherModule?: OtherModuleView | null;
		dragging?: boolean;
		/** Fold keys of every collapsed heading in the notebook. */
		foldedIds?: Set<string>;
		/** Segment indices of THIS cell an outer fold hides. */
		segHidden?: SegHidden;
		/** Fold key → whole cells that fold hides (the "N cells hidden" hint). */
		foldCounts?: Record<string, number>;
		/** Fold key → display-only auto-number for that heading (e.g. "1", "2.3"). */
		headingNumbers?: Record<string, string>;
		onToggleFold?: (key: string) => void;
		onRun: (id: string, source: string) => void;
		onRunAdvance: (id: string, source: string, opts: { focusNext: boolean }) => void;
		/** Run every code cell above this one (exclusive), in document order. */
		onRunAbove?: (id: string) => void;
		/** Interrupt this notebook's kernel (reuses the Kernels-section handler). */
		onInterrupt?: () => void;
		onClear: (id: string) => void;
		/** Format this Python code cell with the user's formatter (black by default). */
		onFormat?: (id: string) => void;
		/** True while this cell's format request is in flight. */
		formatting?: boolean;
		onDelete: (id: string) => void;
		onMove: (id: string, dir: 'up' | 'down') => void;
		/** Insert a fresh `cellType` cell above/below this one, then select+focus it. */
		onInsertCell: (where: 'above' | 'below', targetId: string, cellType: CellType) => void;
		onEdit: (id: string, source: string, opts?: { keepalive?: boolean }) => void | Promise<void>;
		onSetType: (id: string, type: LogicalCellType) => void;
		/** Designate this cell the imports cell ('imports') or un-designate it (null). */
		onSetRole: (id: string, role: string | null) => void;
		/** Mark this code cell for nbdev-style `.py` export, or unmark it. */
		onSetExport?: (id: string, exported: boolean) => void;
		/** Make this cell the main cell of the `.rs` module, or clear the mark. */
		onSetExportMain?: (id: string, main: boolean) => void;
		onSetHiddenFromAgent?: (id: string, hidden: boolean) => void;
		onSetScrolled?: (id: string, scrolled: boolean) => void;
		/** Notebook-wide "hide all code inputs" default (a per-cell choice overrides it). */
		hideAllCode?: boolean;
		/** This is a `.py` TEXT notebook, which cannot hold a raw, Mojo or chat cell
		 *  (WHICH types those are is `$lib/cellLanguage`'s; see `typeOptions`). */
		isPy?: boolean;
		/** Hide (or show) this code cell's input in place. */
		onSetHideInput?: (id: string, hidden: boolean) => void;
		/** Per-cell code-editor collapse choice (undefined = auto / true / false). */
		editorCollapsed?: boolean;
		onSetEditorCollapsed?: (id: string, collapsed: boolean) => void;
		/** This cell is FULLY collapsed: input AND output hidden, header row only.
		 *  Owned by the notebook (`$lib/cellCollapse`), so it survives a windowed
		 *  unmount and a reload. Orthogonal to `editorCollapsed` and to heading folds. */
		cellCollapsed?: boolean;
		onSetCellCollapsed?: (id: string, collapsed: boolean) => void;
		/** This markdown cell is open for RAW source editing (see `mode` below). Owned
		 *  by the notebook, like `editorCollapsed`, so it survives a windowed unmount. */
		rawEdit?: boolean;
		onSetRawEdit?: (id: string, raw: boolean) => void;
		/** Lift a rendered code block out of this cell's prose into a new cell below.
		 *  Fired by the control the decorator hangs on each block; the KEYBOARD route
		 *  reaches the same notebook function directly (see `$lib/codeBlockExtract`). */
		onExtractCode?: (id: string, block: ExtractedCodeBlock) => Promise<boolean>;
		onActivate?: (id: string, gesture?: CellActivation) => void;
		/** Find-in-page query (Search P4); empty when the find bar is closed / this
		 *  notebook isn't the searched one. Non-empty drives in-place highlighting. */
		searchQuery?: string;
		searchCaseSensitive?: boolean;
		searchWholeWord?: boolean;
		searchRegex?: boolean;
		/** This cell's highlight payload (present iff it has ≥1 match), or null. */
		searchHighlight?: CellHighlight | null;
		/** The stdin request this running cell waits on (`input()`, a pdb prompt), or null. */
		stdinInput?: InputRequestView | null;
		/** Where pdb stopped in this running cell, or null when it is not in the debugger. */
		debugState?: DebugStateView | null;
		/** Answer this cell's stdin request. Resolves false when it was refused. */
		onAnswerInput?: (id: string, value: string) => Promise<boolean>;
		/**
		 * This notebook's handle on its live kernel, for Tab completion and the
		 * Shift+Tab documentation tooltip. Undefined when the notebook has none to
		 * offer; `kernelIntrospectFor` narrows it further to Python code cells.
		 */
		kernelIntrospect?: KernelIntrospectHandle | null;
		/** Hands the notebook this cell's imperative API (null on teardown). */
		onRegister?: (id: string, api: CellRegisterApi | null) => void;
		/** Reports this card's rendered height (px) into the notebook's height cache
		 *  (for windowed rendering). Passive: fires on mount and on every resize. */
		onMeasure?: (id: string, px: number) => void;
		onEditorFocus?: (id: string) => void;
		onEditorBlur?: (id: string) => void;
		onDragStart?: (e: DragEvent, id: string) => void;
		onDragEnd?: () => void;
	}

	let {
		cell,
		index,
		count,
		running,
		runStartedAt = null,
		queuedPosition = null,
		active = false,
		selected = false,
		keyMode = 'command',
		staleState = null,
		exportLanguage = null,
		notebookLanguage = 'python',
		mainDropped = false,
		rustDrop = null,
		otherModule = null,
		rustMainIsMarked = false,
		dragging = false,
		foldedIds = new Set(),
		segHidden = NO_SEGS_HIDDEN,
		foldCounts = {},
		headingNumbers = {},
		onToggleFold,
		onRun,
		onRunAdvance,
		onRunAbove,
		onInterrupt,
		onClear,
		onFormat,
		formatting = false,
		onDelete,
		onMove,
		onInsertCell,
		onEdit,
		onSetType,
		onSetRole,
		onSetExport,
		onSetExportMain,
		onSetHiddenFromAgent,
		onSetScrolled,
		hideAllCode = false,
		isPy = false,
		onSetHideInput,
		editorCollapsed,
		onSetEditorCollapsed,
		cellCollapsed = false,
		onSetCellCollapsed,
		rawEdit = false,
		onSetRawEdit,
		onExtractCode,
		onActivate,
		searchQuery = '',
		searchCaseSensitive = false,
		searchWholeWord = false,
		searchRegex = false,
		searchHighlight = null,
		stdinInput = null,
		debugState = null,
		onAnswerInput,
		kernelIntrospect,
		onRegister,
		onMeasure,
		onEditorFocus,
		onEditorBlur,
		onDragStart,
		onDragEnd
	}: Props = $props();

	let cardEl: HTMLDivElement | undefined; // the cell's outer card: what holds focus in command mode
	let scrollBoxEl: HTMLDivElement | undefined; // the overflow/height-clamp box (measured for auto-collapse)
	let scrollPane: HTMLElement | null = null; // the notebook pane this cell scrolls in, found on first use
	let editorEl: HTMLDivElement | undefined; // the CodeMirror mount point (empty until the editor is built)
	let view: EditorView | undefined;
	// The heavy CodeMirror `EditorView` is built lazily, on first edit-intent
	// (click / keyboard enter-edit / a programmatic focus), NOT on mount — a big
	// notebook opened N editors + N ResizeObservers up front (tens of MB, seconds
	// of mount). Until then the cell renders its source read-only via `StaticCode`,
	// so the notebook looks complete on open. `editorBuilt` flips the template from
	// the static stand-in to the live editor. See `buildEditor()`.
	let editorBuilt = $state(false);
	let editorResizeObserver: ResizeObserver | undefined;
	let cardResizeObserver: ResizeObserver | undefined; // reports card height into the notebook's virtualization height cache
	let editTimer: ReturnType<typeof setTimeout>;
	// True while the user has uncommitted local typing (a debounced save pending).
	// Together with editor focus this gates whether a remote source edit may
	// overwrite the editor (the editor-safety rule).
	let editPending = false;
	// True only while WE programmatically replace the doc (applying a remote
	// edit); the update listener checks it so a remote apply is never echoed back
	// to the server as a local edit.
	let applyingRemote = false;
	// Last source already handed to `onEdit`. Lets us flush a pending debounced
	// edit immediately on blur / page unload, so an edit is never lost in the
	// sub-debounce window when the tab or the whole app closes.
	let savedSource = cell.source;

	/**
	 * Persist any pending edit right now, cancelling the debounce. Called on
	 * editor blur (focus leaves the cell) and on page unload (`pagehide`), so a
	 * cell edit is saved without requiring a run and survives closing Cellar.
	 * `keepalive` is only set from the unload path (the browser caps a keepalive
	 * request body at ~64KB, so normal page-alive saves must not use it).
	 */
	function flushEdit({ keepalive = false }: { keepalive?: boolean } = {}): void | Promise<void> {
		clearTimeout(editTimer);
		if (view && liveSource !== savedSource) {
			savedSource = liveSource;
			editPending = false;
			clearRemoteStash();
			return onEdit(cell.id, liveSource, { keepalive });
		}
	}

	const isMarkdown = $derived(cell.cell_type === 'markdown');
	// A SQL cell: a code cell tagged cellar.language='sql'. Its source is SQL, run
	// against `spark` (see server/sql.js); the editor highlights it as SQL.
	const isSql = $derived(isSqlCell(cell));
	// A CHAT cell: a code cell tagged cellar.language='chat'. Its source is a
	// question for the AI, run through the chat engine (server/chat/), never the
	// kernel; the reply arrives as a markdown display_data output. Runnable like
	// SQL - the run button IS "ask".
	const isChat = $derived(isChatCell(cell));
	// A MOJO cell: a plain code cell in a notebook whose LANGUAGE is Mojo (there is
	// no per-cell tag - `$lib/cellLanguage`). Its source is Mojo, compiled to a
	// `%%mojo` cell magic at run time and executed by the PYTHON kernel (Modular
	// ships no Mojo kernel - see server/mojo.ts). Runnable like SQL; its Python-only
	// affordances (imports role, staleness) are HIDDEN, each by the shared rule that
	// already excludes it rather than by a check here.
	const isMojo = $derived(isMojoCell(cell, notebookLanguage));
	const isRust = $derived(isRustCell(cell, notebookLanguage));
	// An nbformat `raw` cell: verbatim text Cellar never executes and never renders
	// (Quarto/nbdev frontmatter, nbconvert directives). It has NO rendered mode -
	// the deliberate contrast with markdown - so it is always shown as its source.
	const isRaw = $derived(isRawCell(cell));
	// A cell the kernel executes: python, sql or mojo, never markdown or raw. Every
	// execution-shaped affordance below gates on THIS, not on `!isMarkdown` - that
	// shorthand is what rendered a Run button on a raw cell and posted YAML
	// frontmatter to Python.
	const isRunnable = $derived(!isMarkdown && !isRaw);
	// Only a plain Python code cell takes a formatter - never markdown, raw, SQL,
	// chat, or a Mojo or Rust notebook's code - so only it shows the Format button.
	const isFormattable = $derived(isPythonCodeCell(cell, notebookLanguage));

	// ---- stdin and the pdb debugger --------------------------------------------
	// Both arrive with the run-queue snapshot and belong to the running cell only.
	const showStdin = $derived(isRunnable && running && !!(stdinInput || debugState));
	// "Paused" follows the prompt, but is held for a moment after it goes, so one
	// step (prompt answered, new prompt a few ms later) does not blink the status
	// to "Running" and the line highlight off and on again.
	let debugPaused = $state(false);
	$effect(() => {
		if (running && stdinInput && debugState) {
			debugPaused = true;
			return;
		}
		const t = setTimeout(() => (debugPaused = false), 250);
		return () => clearTimeout(t);
	});
	// The paused line, in THIS cell's own source: only when pdb stopped in the cell's
	// own code (a library frame is named in the panel instead), and only in a plain
	// Python cell, whose source is what the kernel ran line for line.
	const debugLine = $derived(
		debugPaused && debugState?.inCell && isPythonCodeCell(cell, notebookLanguage) ? debugState.line : null
	);
	// The built editor paints it through `cmDebugLine`; the static stand-in takes it
	// as a prop. Re-sent when the editor is built mid-session.
	$effect(() => {
		const line = debugLine;
		if (!editorBuilt || !view) return;
		view.dispatch({ effects: setDebugLine.of(line) });
	});
	// The logical cell type the type menu speaks: code | sql | chat | markdown | raw.
	const logicalType = $derived(logicalCellType(cell));
	const TYPE_LABELS: Record<LogicalCellType, string> = {
		sql: 'SQL',
		chat: 'chat',
		markdown: 'markdown',
		raw: 'raw',
		code: 'python3'
	};
	// A `code` cell is labelled by the NOTEBOOK's language, since that is what it is
	// written in - so a Mojo notebook's cells read `mojo` while its SQL, chat,
	// markdown and raw cells keep their own labels, which the language never touches.
	const typeLabel = $derived(
		logicalType === 'code' && isMojo
			? 'mojo'
			: logicalType === 'code' && isRust
				? 'rust'
				: (TYPE_LABELS[logicalType] ?? 'python3')
	);
	// The notebook's designated imports cell: user-choosable, marked in the toolbar
	// with the "imports" badge, and free to live at any index. Only a Python code
	// cell can hold the role, so the mark action is offered only when `canBeImports`.
	const isImports = $derived(isImportsCell(cell));
	// The mark is set but the notebook's language means it can never do anything -
	// a designation made while the notebook was Python and kept when it switched,
	// since a language change touches no cell. The rule is the shared, unit-tested
	// `importsRoleStranded`, whose header owns the reason.
	const importsStranded = $derived(importsRoleStranded(cell, notebookLanguage));
	// Only a PYTHON code cell can hold the role - the imports cell is RUN by the
	// Python kernel, so every import routed into one on a Mojo notebook would be
	// stranded with nothing to execute them (and `routeImports`/`consolidateImports`
	// refuse such a notebook at their entry, so MARKING there would be a dead
	// control and stays hidden).
	//
	// A cell that ALREADY carries the mark is the exception, and it is the same
	// hidden-vs-greyed rule the export toggle one control along follows: the item is
	// RENDERED, greyed and able only to CLEAR, because this menu is the one surface
	// that can retire a key the user would otherwise be left with in their committed
	// `.ipynb` under a badge still asserting it. Hidden there, the state is
	// unreachable except by switching the notebook back.
	const canBeImports = $derived(
		logicalType === 'code' && (notebookUsesImportsCell(notebookLanguage) || isImports)
	);
	// nbdev-style export: this code cell is written to the notebook's `.py` module.
	// The row toggle asks `canExportCell` - the SAME eligibility rule the setters and
	// `isExportCell` ask - rather than re-deriving one: `canBeImports` is
	// `logicalCellType(cell) === 'code'`, which maps a FOREIGN nbformat `cell_type`
	// (`deserialize` passes one through verbatim) onto `code`, while `canExportCell`
	// is the strict test, so such a cell got a toggle whose `aria-pressed` could
	// never move and whose setter always skipped it. An always-visible control that
	// can never apply is worse than one behind a menu, so it is GATED, not disabled.
	// WHICH language eligibility is judged by is the shared, unit-tested
	// `exportEligibilityLanguage` rather than an expression here: vitest runs
	// without the SvelteKit plugin so this component cannot be mounted, and e2e
	// runs in neither CI nor the gate, so a rule left as a template expression can
	// regress and merge green (the `defaultProfileNoticeApplies` precedent). It
	// answers the NOTEBOOK's language - what the server decides it against too -
	// and the reason the nullable module language may not be read here lives with
	// it. Every SENTENCE below reads that nullable prop instead, so none of them
	// claims a module the notebook does not have.
	const exportCellLanguage = $derived(exportEligibilityLanguage(notebookLanguage, exportLanguage));
	const canExport = $derived(canExportCell(cell, exportCellLanguage));
	const isExport = $derived(isExportCell(cell, exportCellLanguage));
	// How this control NAMES the module it writes to. With a target it is that
	// target's own extension (the bar's `Export to .mojo` button is derived the same
	// way); with none there is no file to name, so it says only "module" rather than
	// inventing a `.py` one.
	const exportModuleLabel = $derived(
		exportLanguage === null ? 'module' : `${moduleExtension(exportLanguage)} module`
	);
	// Cellar's own flag is set, but this cell can go in no module the notebook
	// currently names - its own source is Mojo under a `.py` module, or it was
	// converted to a type with no module source (`exportMarkStranded`). The toggle is RENDERED for
	// such a cell rather than omitted, greyed, and it still CLEARS the flag: the
	// server gates marking on eligibility and unmarking on nothing, so this is the
	// one surface that can retire an otherwise invisible key from the user's
	// committed `.ipynb`. Scoped to the MARKED case - an ineligible cell with no flag
	// has no state to clear, so it keeps the omitted toggle.
	//
	// What it SAYS here is deliberately a short marker, not a sentence: the reason is
	// a NOTEBOOK-WIDE fact, so it is stated once in the export bar
	// (`exportStrandedExplanation`) and a per-cell copy would repeat one sentence on
	// every previously marked cell, wrapping each toolbar row to say the same thing.
	const exportStranded = $derived(exportMarkStranded(cell, exportCellLanguage));
	// Whether this notebook's FORMAT can hold an export mark at all - the ONE rule
	// the server's refusals ask too (`notebookHoldsExport`). A `.py` text notebook
	// cannot: it stores no cell metadata, so the toggle used to show a mark that
	// lived only in memory and was gone after a relaunch. The control is HIDDEN
	// there, like the export section of the notebook menu and every other affordance a
	// notebook cannot use, rather than rendered and refused on click.
	const exportOffered = $derived(notebookHoldsExport(isPy));
	// The `.rs` module's main cell: its statements become the body of `fn main()`.
	// Offered on a cell that is already exported (marking main is a choice ABOUT
	// an exported cell) or that already carries the mark, so a mark is always
	// clearable where it is. Only in a notebook that writes a Rust module.
	const isExportMain = $derived(isExportMainCell(cell));
	const mainToggleOffered = $derived(rustMainToggleOffered(cell, exportCellLanguage, exportOffered));
	const rustDropText = $derived(rustDropBadge(rustDrop));
	// The accessible NAME. It tracks what the control DOES - clear a stale mark, or
	// write this cell to the notebook's module - and never the pressed state, which
	// is `aria-pressed`'s job.
	const exportToggleName = $derived(
		exportStranded
			? "Clear this cell's stale export mark"
			: `Export this cell to the notebook's ${exportModuleLabel}`
	);
	// Marked by nbdev's `#| export` in the cell's own SOURCE rather than by
	// `metadata.cellar.export`. The toggle then shows ON (it IS exported - showing an
	// unticked control over a cell the exporter writes is the lie this exists to
	// avoid) and stays LIVE rather than going `disabled`: a disabled button gets no
	// pointer events, so its `title` can never be hovered and the one thing the user
	// needs - which line to remove - would be unreachable. Clicking it declines on the
	// shell's notice line instead (`LiveNotebook.setExport`), which is the same
	// live-control-that-explains-itself stance the Databricks card takes.
	//
	// The explanation rides `title`, NOT `aria-label`: the label stays STABLE across
	// every state (the state is `aria-pressed`'s job - a label that moves announces
	// the same fact twice), and a browser exposes `title` as the accessible
	// DESCRIPTION beside that name, which is exactly the right split for a reason.
	const exportByDirective = $derived(exportDirectiveOwnsCell(cell, exportCellLanguage));
	// ...and marked by Cellar's own flag AS WELL, in which case the title may not
	// promise that removing the line stops the export: the flag would still mark it.
	// The shared rule (`exportMarkedTwice`) is what keeps this tooltip, the shell's
	// refusal notice and MCP's saying the same true thing about the same cell.
	const exportMarkedBoth = $derived(exportMarkedTwice(cell, exportCellLanguage));
	// A `#| export <module>` line sends this cell to the module ANOTHER notebook
	// owns. The toggle shows ON (the cell is exported), and a chip beside it names
	// the file, because ON alone reads as this notebook's own module. A refused one
	// shows OFF: it goes into no module, and its warning badge says why.
	const exportOther = $derived(otherModule && !otherModule.error && otherModule.target ? otherModule : null);
	const exportOtherTitle = $derived(
		exportOther
			? `Exported to ${exportOther.target}, the module of ${exportOther.owner}, by the "#| export ${exportOther.module}" line in this cell - remove that line to stop exporting it there`
			: null
	);
	// Withheld from every agent surface (`cellar.hidden_from_agent`, the shared
	// predicate MCP filters every read through). Deliberately UNGATED: unlike export
	// and hide-code this applies to every cell type - a markdown cell's prose is as
	// much a thing to withhold as a code cell's source - so the row toggle sits
	// outside the `isRunnable` run of controls that precedes it.
	const agentHidden = $derived(isHiddenFromAgent(cell));

	// A remote (agent / other-tab) source edit that arrived while the user was
	// editing this cell, held until they choose to load it (the affordance below).
	let remoteChanged = $state(false);
	let pendingRemoteSource: string | null = null;

	/**
	 * Drop an unresolved remote stash (and its banner). EVERY path that deliberately
	 * writes or persists this cell's source LOCALLY must call this: the stash is what
	 * the teardown hands back (see the destroy handler), so a stash left standing over
	 * a local write is re-armed as a marker the next instance adopts - reverting the
	 * cell to the pre-write text while the server holds what the local path just
	 * persisted. Typing, a rewrite (`replaceSource`), a run (`doRun`), a flush and the
	 * Load button all supersede it; centralized here so a future source path cannot
	 * silently miss it.
	 */
	function clearRemoteStash() {
		remoteChanged = false;
		pendingRemoteSource = null;
	}

	// The editor's live text. Declared before `mode` because `mode` derives from it.
	let liveSource = $state(cell.source);

	// User intent to edit this markdown cell's raw source. A markdown cell with
	// content that the user has NOT opened for editing shows RENDERED by default;
	// opening it (double-click / pencil / keyboard enter-edit / a type-toggle to
	// markdown / focusing its editor) sets this and shows the raw source.
	//
	// `mode` is DERIVED from this + the live source, deliberately NOT a one-shot
	// mount-time snapshot: an agent-created markdown cell (add_cell / add_and_run /
	// run_cell) renders reliably even if the Cell mounts before its source is
	// populated or the `cell:rendered` event races the mount — the rule re-evaluates
	// as `liveSource` fills in, so it can never get stuck in `edit` the way the old
	// `$state`-init-plus-one-shot-event design did (the bug this fixes). Reopening a
	// notebook already rendered because those cells mount with source; this makes
	// live agent-created cells behave identically.
	//
	// The flag itself is OWNED BY THE NOTEBOOK (the `rawEdit` prop + `onSetRawEdit`,
	// exactly like `editorCollapsed`): under windowing this Cell is destroyed and
	// rebuilt whenever it leaves and re-enters the window, and per-instance `$state`
	// would silently snap a cell the user opened for editing back to its rendered
	// view. Every set/clear site below writes through `setRawEdit`.
	function setRawEdit(raw: boolean) {
		onSetRawEdit?.(cell.id, raw);
	}
	const mode = $derived(
		isMarkdown && !rawEdit && liveSource.trim().length > 0 ? 'rendered' : 'edit'
	);

	/**
	 * The card's pointerdown: an ordinary click activates this cell, a MODIFIER
	 * click is a multi-cell selection gesture (Shift = contiguous range from the
	 * anchor, Cmd/Ctrl = toggle this cell in or out). Either way it is the PRIMARY
	 * button that selects - see the non-primary branch at the end.
	 *
	 * A modifier gesture `preventDefault`s so the press never hands focus to the
	 * editor - JupyterLab does the same, and without it a Shift+click anywhere in a
	 * cell (which is mostly editor) would drop into edit mode and collapse the very
	 * range it was asked for. The notebook focuses the resulting primary cell
	 * itself, so the modal keyboard still has a focused target.
	 *
	 * The exemptions all guard presses that already mean something else, and they
	 * exist because cancelling `pointerdown` suppresses the compatibility mouse
	 * events - so anything the browser or a library drives off those is lost:
	 *   - a SECONDARY press only ever means the context menu / an auxiliary gesture.
	 *     That is a non-primary button - and, on macOS, CTRL+CLICK, which arrives as
	 *     `button === 0`: `pointerIntent` owns that platform reading so this file
	 *     cannot disagree with the toggle modifier about what Ctrl means.
	 *   - a control (button/link/field) keeps its own activation.
	 *   - an editor that ALREADY HAS THE CARET keeps CodeMirror's text gesture. That
	 *     test asks the editor itself (`view.hasFocus`) rather than the notebook's
	 *     `keyMode`, which is a visual mirror and can lag a focus change by an event.
	 *   - RENDERED MARKDOWN and the OUTPUT block keep the NATIVE text gesture, so
	 *     Shift+click still EXTENDS a text selection over part of a traceback or a
	 *     printed table - the everyday reason to click there. Reading is what those
	 *     surfaces are for; the cell-range gesture stays on the card's chrome.
	 * An exempted MODIFIER press must also PRESERVE the selection, and for the same
	 * reason it was exempted: the press belongs to the browser / CodeMirror / the
	 * native text gesture, so it is not a cell-selection gesture at all and must not
	 * COLLAPSE a five-cell selection on its way past - Shift+dragging across part of a
	 * traceback would otherwise discard it. Preserved the way the non-primary branch
	 * below preserves it, by not collapsing rather than by cancelling the press, so
	 * every compatibility mouse event still fires. The `focusin` that follows carries
	 * no modifiers and is tagged `fromFocus`, so it promotes this cell to primary when
	 * the selection already holds it and collapses to it when it does not - which is
	 * exactly what an unmodified click on the same spot does.
	 */
	function onCardPointerDown(e: PointerEvent) {
		const t = e.target as HTMLElement | null;
		const { extend, toggle, secondary } = pointerIntent(e, isMac);
		if (
			(extend || toggle) &&
			!t?.closest?.('button, a, input, select, textarea, [role="button"]') &&
			!t?.closest?.('[data-testid="markdown-rendered"], [data-testid="output"]') &&
			!(view?.hasFocus && t?.closest?.('.cm-editor'))
		) {
			e.preventDefault();
			onActivate?.(cell.id, { extend, toggle });
			return;
		}
		// The PLAIN activation is refused for a SECONDARY press for the same reason: it
		// collapses the selection to this one cell, so a right-click aimed at a
		// context menu would destroy a five-cell selection before the menu even
		// opened - and on macOS that press is Ctrl+click, so the button number alone
		// cannot tell them apart (`pointerIntent`). Accepted cost, deliberately: a
		// secondary press on an UNSELECTED cell no longer selects it first.
		//
		// The selection is preserved by NOT collapsing it, never by CANCELLING the
		// press: `preventDefault` on `pointerdown` suppresses the compatibility mouse
		// events, so a right-click inside a code cell would stop focusing its editor
		// (the native menu's Cut/Copy/Paste then act on nothing) and X11 middle-click
		// paste would stop working. The `focusin` a secondary press may still trigger
		// carries no modifiers and is tagged `fromFocus`, so it re-states the primary
		// rather than rebuilding the selection.
		if (secondary || extend || toggle) return;
		onActivate?.(cell.id);
	}

	// Markdown is rendered through the shared authored-prose renderer in
	// `$lib/markdown` (safe mode + DOMPurify, `$…$`/`$$…$$` math typeset), so cells
	// and the `.md` file preview parse identically. Kernel output is the other
	// content class and goes through `renderOutputMarkdown` instead - see
	// `renderTable` below.
	// A markdown cell renders one block per heading segment rather than one blob,
	// because each heading is independently foldable (a cell may hold several) and
	// a fold hides the heading's body while leaving the heading itself in view.
	const hasMarkdown = $derived(isMarkdown && liveSource.trim().length > 0);
	const segments = $derived(
		isMarkdown && browser
			? splitHeadingSegments(liveSource).map((s) => ({
					...s,
					key: foldKey(cell.id, s.index),
					// Prepend the display-only auto-number (if this level is numbered) into
					// the heading line before rendering, so it lands inside the <h2>… tag at
					// heading size. The cell's real markdown source (`cell.source`) is never
					// touched - numbers are recomputed live from the notebook structure.
					headingHtml:
						s.level != null
							? renderMarkdown(numberHeadingLine(s.heading, headingNumbers[foldKey(cell.id, s.index)]))
							: '',
					bodyHtml: s.body.trim() ? renderMarkdown(s.body) : ''
				}))
			: []
	);

	// Running indicator: only reveal after a short delay so fast cells never
	// flash it (avoids the flicker the play-button spinner had).
	let showRunning = $state(false);
	let runIndicatorTimer: ReturnType<typeof setTimeout>;
	$effect(() => {
		if (running) {
			runIndicatorTimer = setTimeout(() => (showRunning = true), 180);
		} else {
			clearTimeout(runIndicatorTimer);
			showRunning = false;
		}
		return () => clearTimeout(runIndicatorTimer);
	});

	// Live elapsed for the cell executing RIGHT NOW ("running 12s"), the in-flight
	// counterpart of the settled `ran … · 1.2s` badge below. It rides the FAST
	// shared ticker (ONE 1s interval for the whole app; see $lib/now.svelte.ts) and
	// subscribes only while this cell is visibly running — so the interval starts
	// when a run starts and stops with the last one, and a notebook at rest ticks
	// nothing. Never a per-cell setInterval: at most one cell per notebook runs, but
	// every cell mounts this component.
	//
	// Gated on `showRunning`, not `running`, so a cell fast enough never to reveal
	// the indicator never arms the timer either. `runStartedAt` is the SERVER's run
	// start, so this is right for a run that was already going when this tab
	// arrived, and no `at` (unknown start) simply shows no clock.
	$effect(() => {
		if (!showRunning || runStartedAt == null) return;
		return subscribeRunNow();
	});
	const elapsedText = $derived(showRunning && runStartedAt != null ? formatElapsed(runNowMs() - runStartedAt) : '');

	// Queued = submitted, waiting for this notebook's kernel to free. Deliberately a
	// *quieter* sibling of the running affordance (same `warning` hue, no pulse,
	// no spinner): the eye should still land on the one cell that is executing.
	// A run that starts before its queue event lands would otherwise show both.
	const isQueued = $derived(queuedPosition != null && !running);

	// ---- Per-cell run metadata badge ("ran 2m ago · 1.2s · agent") ----------
	// Runtime-only `{ at, durationMs, actor }` stamped by both run paths, stripped
	// from disk by clean.js. The relative-time freshness rides the app-wide shared
	// ticker (ONE interval for the whole app; see $lib/now.svelte.ts) rather than a
	// per-cell setInterval — 200 cells no longer means 200 timers. Subscribe only
	// while this cell has a run to show, so the shared timer stops when idle.
	const lastRun = $derived(cell.metadata?.cellar?.lastRun);
	$effect(() => {
		if (!lastRun) return;
		return subscribeNow();
	});
	// A refused run never reached a kernel, so "ran … · <how long it waited>" would
	// claim a run that did not happen. It says when it was refused instead.
	const ranText = $derived(
		!lastRun
			? ''
			: lastRun.refused
				? `refused ${relativeTime(lastRun.at, nowMs())}`
				: `ran ${relativeTime(lastRun.at, nowMs())} · ${formatDuration(lastRun.durationMs)}`
	);
	const isAgentRun = $derived(lastRun?.actor === 'agent');

	// ---- Clipboard: cell id, input, output ----------------------------------
	// Three view-only copies sharing ONE writer and ONE transient "copied" flash,
	// so a second copy affordance can never drift from the first. None of them
	// touches the doc or the kernel.
	//
	// `writeClipboard` prefers the async clipboard API and falls back to
	// execCommand when it is absent (a non-secure context). A REJECTED promise -
	// the permission-denied case - is caught and reported as `false`, so a denied
	// copy simply shows no confirmation rather than throwing.
	async function writeClipboard(text: string): Promise<boolean> {
		try {
			if (browser && navigator.clipboard?.writeText) {
				await navigator.clipboard.writeText(text);
				return true;
			}
			if (browser && typeof document !== 'undefined') {
				const ta = document.createElement('textarea');
				ta.value = text;
				ta.style.position = 'fixed';
				ta.style.opacity = '0';
				document.body.appendChild(ta);
				ta.select();
				const ok = document.execCommand('copy');
				document.body.removeChild(ta);
				return ok;
			}
		} catch {
			return false;
		}
		return false;
	}

	/** Which copy affordance is showing its confirmation right now (one at a time). */
	type CopyFlash = 'id' | 'input' | 'output';
	let copiedFlash = $state<CopyFlash | null>(null);
	let copiedTimer: ReturnType<typeof setTimeout> | null = null;
	function flashCopied(kind: CopyFlash) {
		copiedFlash = kind;
		if (copiedTimer) clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => (copiedFlash = null), 1000);
	}

	// The label shows `cell #<first-8>`; a click copies exactly that short id
	// (no "cell " / "#" prefix) and briefly flips to "copied!".
	const shortId = $derived(cell.id.slice(0, 8));
	const copied = $derived(copiedFlash === 'id');
	async function copyCellId(e: Event) {
		e.stopPropagation();
		e.preventDefault();
		if (await writeClipboard(shortId)) flashCopied('id');
	}

	// Copy this cell's SOURCE exactly as it would be edited (a SQL cell copies its
	// SQL, a markdown cell its markdown). `currentSource()` is the live editor doc
	// when one is built and the doc-backed source otherwise, so an edit still
	// inside the 500ms autosave debounce copies as typed.
	async function copyInput(e: Event) {
		e.stopPropagation();
		e.preventDefault();
		if (await writeClipboard(currentSource())) flashCopied('input');
	}

	// Copy a text form of every output, built from the cell MODEL (`cell.outputs`)
	// rather than the rendered DOM - see `$lib/copyCell` for the mime rule and for
	// why that matters under windowing. The enabled state is decided on the
	// CONVERTED text, so the button is disabled exactly when the copy would be
	// empty (`hasCopyableOutput` and `copyOutputText` read one memoized per-output
	// conversion, so they cannot disagree). The empty guard below is therefore
	// unreachable EXCEPT under a run landing between render and click - `run:start`
	// clearing `cell.outputs`, or a `cell:cleared` SSE event - which is exactly the
	// case it covers.
	const canCopyOutput = $derived(isRunnable && hasCopyableOutput(cell.outputs));
	async function copyOutput(e: Event) {
		e.stopPropagation();
		e.preventDefault();
		const text = copyOutputText(cell.outputs);
		if (!text) return;
		if (await writeClipboard(text)) flashCopied('output');
	}

	// ---- Staleness indicator -------------------------------------------------
	// A code cell that ran this session but whose inputs changed since is STALE:
	// its output no longer matches its current code (self-edit) or an upstream
	// cell it depends on (edited / re-run). Distinct from running/queued/selected -
	// a persistent amber chip, not a bar. A cell that ran in a PREVIOUS session
	// shows a quieter "not run" hint, but only when it looks like it has a result
	// to distrust (saved outputs, or a run badge). Suppressed while running/queued,
	// which are the louder, more immediate states.
	const staleState_ = $derived(staleState?.state ?? null);
	const isStale = $derived(isRunnable && staleState_ === 'stale' && !showRunning && !isQueued);
	const notRunThisSession = $derived(
		isRunnable &&
			staleState_ === 'not_run' &&
			!showRunning &&
			!isQueued &&
			// A refused run's own output already says nothing ran, and the badge's
			// "saved output is from a previous session" would be false for it.
			!lastRun?.refused &&
			(lastRun || (cell.outputs || []).length > 0)
	);
	const staleTitle = $derived(
		staleState?.reason ? `Stale — ${staleState.reason}. Re-run to refresh.` : 'Stale — an input changed after this cell ran. Re-run to refresh.'
	);

	// Strip ANSI SGR color codes (ESC[…m) that Jupyter puts in tracebacks.
	const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');
	const stripAnsi = (s: string): string => s.replace(ANSI, '');
	const asText = (s: unknown): string => (Array.isArray(s) ? s.join('') : ((s as string) ?? ''));

	// Build a data: URL for an nbformat image bundle. Raster mimes (png/jpeg/gif)
	// carry base64 text; image/svg+xml carries raw XML, so it is URI-encoded.
	function imageDataUrl(mime: string, payload: unknown): string {
		const data = asText(payload);
		if (mime === 'image/svg+xml') return `data:image/svg+xml;utf8,${encodeURIComponent(data)}`;
		return `data:${mime};base64,${data.replace(/\s+/g, '')}`;
	}

	// A markdown-table separator row: pipes, dashes, colons, spaces, ≥1 dash.
	const TABLE_SEP = /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/;
	const isTableRow = (l: string): boolean => l.includes('|') && l.trim() !== '';

	// A parsed span of text output: plain monospace text, or a rendered md table.
	type TextSegment = { type: 'text'; text: string } | { type: 'table'; html: string };
	// Split plain text into segments: contiguous markdown tables (header row +
	// separator row + body rows) become {type:'table'}; everything else stays
	// {type:'text'}. A table needs a header line immediately followed by a
	// separator line, so ordinary pipe-containing text is left untouched.
	function textSegments(text: string): TextSegment[] {
		const lines = text.split('\n');
		const segs: TextSegment[] = [];
		let buf: string[] = [];
		const flush = () => {
			if (buf.length) segs.push({ type: 'text', text: buf.join('\n') });
			buf = [];
		};
		for (let i = 0; i < lines.length; i++) {
			if (isTableRow(lines[i]) && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('|')) {
				let j = i + 2;
				while (j < lines.length && isTableRow(lines[j])) j++;
				flush();
				segs.push({ type: 'table', html: renderTable(lines.slice(i, j).join('\n')) });
				i = j - 1;
			} else {
				buf.push(lines[i]);
			}
		}
		flush();
		return segs;
	}
	// Render a markdown table to sanitized HTML, then apply daisyUI table classes.
	// Goes through the shared `$lib/markdown` (not a private markdown-it + DOMPurify
	// pair) so this surface can't drift from the cell/preview one - same markdown-it
	// config, same sanitizer config, same sanitize call site. The one deliberate
	// difference is `renderOutputMarkdown`: kernel output is arbitrary DATA (a
	// printed price column is "$5"/"$1,200"), so math is NOT parsed here - see
	// `markdown.ts`.
	function renderTable(src: string): string {
		if (!browser) return '';
		return renderOutputMarkdown(src).replace(/<table>/g, '<table class="table table-zebra table-xs">');
	}

	// Map an nbformat output object to a renderable {tone, text, segments}. Text
	// outputs (stdout / stderr / result) carry parsed segments so embedded
	// markdown tables render as real tables; errors stay raw monospace.
	// A renderable output. `dataframe`/`plotly` are dynamic mimebundle payloads
	// (untyped JSON from the kernel) handed straight to the typed child renderers,
	// so they are `any` at this boundary.
	interface RenderedOutput {
		tone: string;
		text?: string;
		dataframe?: any;
		plotly?: any;
		image?: string;
		html?: string;
		/** ipywidgets model id (tqdm bar) — rendered live from the widget store. */
		widget?: string;
		/** Sanitized HTML of a `text/markdown` payload (a chat reply). */
		markdownHtml?: string;
		segments: TextSegment[] | null;
	}

	function renderOutput(o: CellOutput): RenderedOutput {
		let tone = 'stdout';
		let text = '';
		switch (o.output_type) {
			case 'stream':
				tone = o.name === 'stderr' ? 'stderr' : 'stdout';
				text = asText(o.text);
				break;
			case 'execute_result':
			case 'display_data': {
				const d = o.data || {};
				// ipywidgets view (tqdm progress bars): the mime carries only a
				// `model_id`; the live widget store holds the actual state, rendered as a
				// bar/text tree by WidgetOutput. Checked first — it never has a useful
				// rich fallback, only a `text/plain` repr like `HBox(children=…)`.
				const widgetView = d['application/vnd.jupyter.widget-view+json'] as { model_id?: string } | undefined;
				if (widgetView?.model_id) {
					return { tone: 'result', widget: widgetView.model_id, segments: null };
				}
				// Prefer Cellar's structured DataFrame payload: a pandas DataFrame emits
				// it (see kernel.js) alongside its text/plain + text/html reprs, and we
				// render it as an interactive grid instead of the static repr.
				const df = d['application/vnd.cellar.dataframe+json'];
				if (df) {
					return { tone: 'result', dataframe: df, segments: null };
				}
				// Mimetype priority mirrors Jupyter: a rich bundle usually ships a
				// text/plain fallback alongside its real payload, so the richer
				// representation is chosen first.
				//
				// Plotly figures (`fig.show()` / the default renderer) emit
				// `application/vnd.plotly.v1+json` = {data, layout, config}; render it
				// as a live interactive chart (preferred over any text/html fallback).
				const plotly = d['application/vnd.plotly.v1+json'];
				if (plotly) {
					return { tone: 'result', plotly, segments: null };
				}
				// Prefer a rich image over the text/plain repr: a matplotlib figure
				// emits BOTH an image/png and its `<Figure … with N Axes>` text repr,
				// and (like Jupyter) we show the image, not the placeholder text.
				const imgMime = Object.keys(d).find((k) => k.startsWith('image/'));
				if (imgMime) {
					return { tone: 'result', image: imageDataUrl(imgMime, d[imgMime]), segments: null };
				}
				// A *saved* DataFrame lost its structured MIME to clean-on-save and now
				// carries only its text/html repr. Recognize that repr - pandas' and
				// polars' `class="dataframe"` tables, and a pandas Styler, which the
				// kernel formatter never fires for at all - and render it with the
				// interactive grid, so a reopened notebook looks like the live one.
				// Only reached when no structured payload was present (checked above);
				// any html the parser cannot read confidently (an unrecognized layout,
				// a shape mismatch, a Styler whose cells hold markup) parses to null and
				// falls through to the sandboxed iframe. See `$lib/dataframeHtml`.
				if (d['text/html']) {
					const parsed = parseDataFrameHtml(asText(d['text/html']));
					if (parsed) {
						return { tone: 'result', dataframe: parsed, segments: null };
					}
				}
				// Rich text/html (Bokeh, Altair, folium, a styled DataFrame the grid
				// refused, plotly's HTML renderer, …) renders in a sandboxed iframe so
				// its embedded JS runs safely without touching the app.
				if (d['text/html']) {
					return { tone: 'result', html: asText(d['text/html']), segments: null };
				}
				// A `text/markdown` payload renders like a markdown cell - through the
				// shared, sanitizing markdown funnel - instead of showing raw
				// markdown source. Browser-only like the markdown-cell render
				// (DOMPurify needs a DOM); SSR falls through to the text/plain twin.
				//
				// BOTH renderers are OUTPUT renderers: nothing in a `text/markdown`
				// payload fetches on render, whatever the cell's current type. That
				// rule keys on PROVENANCE - this markdown was emitted by a machine,
				// never authored by the user - because a cell's logical type is
				// MUTABLE (retyping a chat cell to code KEEPS its outputs) and a
				// foreign notebook's metadata is FORGEABLE, so neither could carry
				// the guarantee. See `$lib/markdownNoFetch`.
				//
				// The one thing the CELL still decides is MATH: a chat cell's payload
				// is the model's PROSE, where `$x$` means math, so it takes
				// `renderChatReply`. Any other cell's is KERNEL OUTPUT - arbitrary
				// data, where `display(Markdown('Revenue: $5 vs $1,200'))` must keep
				// its dollar amounts - so it takes `renderOutputMarkdown` (math off),
				// the same content-class split `renderTable` above already makes.
				if (browser && d['text/markdown']) {
					const md = asText(d['text/markdown']);
					return { tone: 'result', markdownHtml: isChat ? renderChatReply(md) : renderOutputMarkdown(md), segments: null };
				}
				if (d['text/plain']) {
					// `func?` / `func??` documentation is INFORMATION, not the cell's
					// value, so it takes the plain tone a `print` gets rather than the
					// green `result` one - which at `??` length would be several KB of
					// bold green source. See `$lib/pageOutput` for the whole rule; every
					// other text/plain display is untouched.
					tone = isPageOutput(o) ? 'stdout' : 'result';
					text = asText(d['text/plain']);
				} else {
					// Last resort for a genuinely unhandled mimetype — name it so the
					// gap is visible instead of a mute "[rich output]".
					const mime = Object.keys(d)[0] || 'unknown';
					return { tone: 'result', text: `[unsupported output: ${mime}]`, segments: null };
				}
				break;
			}
			case 'error':
				return { tone: 'error', text: stripAnsi((o.traceback || [o.ename + ': ' + o.evalue]).join('\n')), segments: null };
			default:
				return { tone: 'stdout', text: '', segments: null };
		}
		const segments = textSegments(text);
		// Only keep segment rendering when a table was actually found; otherwise a
		// single plain-text segment renders identically to the old monospace pre.
		return { tone, text, segments: segments.some((s) => s.type === 'table') ? segments : null };
	}
	// Memoize the render by output-object identity. A streamed run overwrites a
	// single output element in place (`LiveNotebook.applyOutput`) — the growing
	// coalesced stream element is a NEW object each flush (re-rendered, correct),
	// while every stable prior output keeps its identity and is served from cache.
	// So this map costs O(changed outputs), not O(all outputs) per frame — the
	// append-only render that keeps a runaway cell from re-rendering its whole
	// history each chunk. `renderOutput` is a pure function of its output, so
	// caching by identity is sound EXCEPT for the one thing `renderOutput` reads
	// besides its argument - `isChat`, which decides whether the markdown renderer
	// above parses math - so the entry records the mode it was rendered in and a
	// converted cell (code<->chat keeps its outputs) re-renders instead of serving
	// the other content class's render. Both modes are no-fetch, so a conversion
	// can never re-open the image channel either. The WeakMap lets overwritten
	// objects be GC'd.
	const renderCache = new WeakMap<CellOutput, { chat: boolean; rendered: RenderedOutput }>();
	function renderOutputMemo(o: CellOutput): RenderedOutput {
		const hit = renderCache.get(o);
		if (hit && hit.chat === isChat) return hit.rendered;
		const rendered = renderOutput(o);
		renderCache.set(o, { chat: isChat, rendered });
		return rendered;
	}
	const outputs = $derived((cell.outputs || []).map(renderOutputMemo));

	// ---- Full-size image outputs (JupyterLab double-click) -------------------
	// Double-clicking an image output toggles it between fit-to-width and its
	// natural pixel size, matching JupyterLab. In full size the image is wrapped
	// in an overflow-auto box (bounded height) so it scrolls within the output
	// area rather than widening the notebook. View-only runtime state keyed by
	// output index; a re-run rebuilds `outputs` and resets the choice, which is
	// the honest default (a new render is a fresh image), so it never touches the
	// `.ipynb`.
	let fullImages = $state<Set<number>>(new Set());
	const hasFullImage = $derived(fullImages.size > 0);
	function toggleFullImage(i: number) {
		const next = new Set(fullImages);
		if (next.has(i)) next.delete(i);
		else next.add(i);
		fullImages = next;
	}

	// ---- Scrollable / contracted outputs ------------------------------------
	// Per-cell choice persisted in `cell.metadata.cellar.output_scrolled`
	// (undefined = auto, true = force scrolled, false = force full). Above a
	// height threshold we auto-scroll unless the user set an explicit choice.
	const SCROLL_THRESHOLD = 360; // px of output beyond which we contract by default
	let outputInner = $state<HTMLElement | null>(null);
	// The output scroll box (bind:this below). Its vertical scrollbar, when the
	// output is contracted, would sit under the top-right expand toggle — measured
	// here so the toggle can clear the gutter. See `scrollbarClearRight` below.
	let outputScrollEl = $state<HTMLElement | null>(null);
	let outputScrollbarW = $state(0);
	let outputTall = $state(false);
	// The DataFrame grid — and a full-size image — manage their own fixed height +
	// scroll, so they must not also be wrapped in the outer output-scroll box (that
	// would double-scroll and clip content). When either is present, skip
	// auto-contraction and hide the toggle entirely.
	const hasDataframe = $derived(outputs.some((o) => o.dataframe));
	// Plotly charts and sandboxed HTML iframes own their own height/scroll (the
	// chart resizes to its container, the iframe scrolls internally past its cap),
	// so they must not also sit inside the outer output-scroll box.
	const hasSelfSized = $derived(outputs.some((o) => o.plotly || o.html != null));
	const ownsScroll = $derived(hasDataframe || hasFullImage || hasSelfSized);
	const explicitScrolled = $derived(cell.metadata?.cellar?.output_scrolled);
	const scrolled = $derived(ownsScroll ? false : (explicitScrolled ?? outputTall));
	// Measure output height off a ResizeObserver, not on every `cell.outputs`
	// mutation: a runaway cell streams outputs ~25×/s, and reading `scrollHeight`
	// synchronously in an effect forced a full reflow per frame. The observer
	// coalesces size changes into one batched, post-layout callback (so reading
	// scrollHeight there adds no extra reflow), which is the debounce this needs.
	$effect(() => {
		const el = outputInner;
		if (!el) return;
		const measure = () => {
			outputTall = !ownsScroll && el.scrollHeight > SCROLL_THRESHOLD;
		};
		measure(); // initial (and on ownsScroll / element change)
		if (typeof ResizeObserver === 'undefined') return;
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	});
	// Track the width the vertical scrollbar takes off the output box so the expand
	// toggle can be inset past it (a classic/always-on scrollbar has a real layout
	// width; an overlay scrollbar reports 0 and is handled by the floor in
	// `scrollbarClearRight`). Re-measures whenever the box resizes (a scrollbar
	// appearing shrinks the content-box, which the observer catches) and when the
	// contracted state toggles its overflow.
	$effect(() => {
		const el = outputScrollEl;
		if (!el) return;
		void scrolled; // re-measure when the box gains/loses its overflow clamp
		const measure = () => {
			outputScrollbarW = el.offsetWidth - el.clientWidth;
		};
		measure();
		if (typeof ResizeObserver === 'undefined') return;
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	});
	// While the cell waits for input, its output is a conversation with pdb or the
	// program: keep a contracted output box on its newest line, as a terminal does,
	// so each step's answer is in view above the prompt. Scrolling up to read back
	// lets go; scrolling back to the bottom takes hold again.
	$effect(() => {
		const el = outputScrollEl;
		const inner = outputInner;
		if (!el || !inner || !showStdin || !scrolled) return;
		let followTail = true;
		const onScroll = () => {
			followTail = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
		};
		const stick = () => {
			if (followTail) el.scrollTop = el.scrollHeight;
		};
		stick();
		el.addEventListener('scroll', onScroll, { passive: true });
		const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(stick);
		ro?.observe(inner);
		return () => {
			el.removeEventListener('scroll', onScroll);
			ro?.disconnect();
		};
	});
	function toggleScrolled() {
		onSetScrolled?.(cell.id, !scrolled);
	}
	// Right offset for an absolutely-positioned overlay control (the input/output
	// expand toggles) so it always clears the scroll box's vertical scrollbar. The
	// measured width covers classic/always-on scrollbars (a real gutter, so the
	// control sits a constant 0.25rem past whatever the platform's scrollbar width
	// is); the `1rem` floor covers macOS-style overlay scrollbars, which take no
	// layout width (measured 0) yet paint over the content edge — and expand to
	// ~15px — on hover. Keeps a small consistent gap in every state instead of
	// pinning to `right: 0.25rem` over the gutter.
	function scrollbarClearRight(scrollbarW: number): string {
		return `max(1rem, calc(0.25rem + ${scrollbarW}px))`;
	}

	// ---- Collapsible / scrollable code editor -------------------------------
	// Mirrors the scrollable-outputs UX: a tall code editor can be contracted to
	// a fixed-height scroll box instead of growing the cell. The per-cell choice
	// is a tri-state (undefined = auto, true = force collapsed, false = force
	// full) persisted runtime-only by LiveNotebook (the per-project UI store, git-clean) via
	// `onSetEditorCollapsed` — never written to the `.ipynb`, the deliberate
	// contrast with `output_scrolled`. Above the cap we auto-collapse unless the
	// user set an explicit choice.
	const EDITOR_MAX_PX = 576; // px (= max-h-[36rem]); 50% taller than the former 384 cap
	let editorTall = $state(false);
	const collapsed = $derived(!isMarkdown && (editorCollapsed ?? editorTall));
	// Only surface the toggle once there's something to collapse (a tall editor)
	// or an explicit choice already exists — short cells stay uncluttered.
	const canCollapse = $derived(!isMarkdown && (editorTall || editorCollapsed != null));
	// scrollHeight is the full content height regardless of the max-height clamp,
	// so this reads true whether or not the box is currently contracted. Measured
	// on the scroll box (not the CM mount) so a tall UNFOCUSED cell — whose source
	// is shown by the static render, no editor built — also auto-collapses.
	let editorScrollbarW = $state(0);
	function measureEditor() {
		if (scrollBoxEl) {
			editorTall = scrollBoxEl.scrollHeight > EDITOR_MAX_PX;
			// Width the vertical scrollbar takes off the box (0 for overlay/none), so
			// the collapse/expand toggle can clear it — see `scrollbarClearRight`.
			editorScrollbarW = scrollBoxEl.offsetWidth - scrollBoxEl.clientWidth;
		}
	}
	function toggleEditorCollapsed() {
		onSetEditorCollapsed?.(cell.id, !collapsed);
	}

	// ---- Full-cell collapse --------------------------------------------------
	// The whole cell contracts to its header row: input AND output hidden, whatever
	// the cell's length. Deliberately distinct from the two neighbours it sits
	// between - `editorCollapsed` above (a TALL editor contracted to a scroll box,
	// output untouched) and `codeHidden` below (the input hidden as a report view,
	// output kept) - and from heading folding, which hides a RANGE of cells outright.
	// All of them stay independent: a full collapse only supersedes the others
	// VISUALLY while it is on, and expanding restores exactly what they were.
	//
	// The state itself lives in the notebook (`$lib/cellCollapse`), not here: a
	// windowed cell is destroyed and rebuilt as it leaves and re-enters the window,
	// so a per-instance flag would silently expand a cell the user collapsed.
	//
	// The header keeps the whole toolbar rather than growing a second, competing
	// chrome row: it already carries the cell id, the type, the run controls and the
	// run/stale badges, so a collapsed cell stays identifiable AND actionable (it can
	// still be run, moved, deleted and selected) with no new vocabulary. What a
	// header alone cannot say is WHICH cell this is at a glance, hence the one-line
	// source preview beside the id.
	const collapsePreview = $derived(cellCollapsed ? collapsedPreview(liveSource) : '');
	function toggleCellCollapsed() {
		onSetCellCollapsed?.(cell.id, !cellCollapsed);
	}
	function expandCell() {
		if (cellCollapsed) onSetCellCollapsed?.(cell.id, false);
	}
	/**
	 * Click anywhere on a COLLAPSED cell's header (its own controls excepted) to
	 * expand it - the disclosure convention, and the affordance a user reaches for
	 * before finding the chevron. Inert while expanded, so it can never interfere
	 * with the toolbar's ordinary use.
	 *
	 * A press carrying a SELECTION MODIFIER is not a disclosure gesture and must
	 * leave the cell collapsed: a Shift+click range or a Cmd/Ctrl+click toggle
	 * landing on this row means "select", and the rule this feature ships is that a
	 * mere SELECTION never expands (only explicit edit-intent does). `onCardPointerDown`
	 * cancels that press, but `click` is NOT one of the compatibility mouse events
	 * `preventDefault` suppresses, so it still arrives here and would expand a cell
	 * the user only meant to add to a range. The reading goes through the shared
	 * `pointerIntent` rather than a hand-rolled modifier test so this file cannot
	 * disagree with the selection gesture about what Ctrl means on macOS (there it
	 * is the context-menu press, not the toggle).
	 */
	function onHeaderClick(e: MouseEvent) {
		if (!cellCollapsed) return;
		const { extend, toggle, secondary } = pointerIntent(e, isMac);
		if (extend || toggle || secondary) return;
		const t = e.target as HTMLElement | null;
		if (t?.closest?.('button, a, input, select, textarea, [role="button"], [popover]')) return;
		expandCell();
	}

	// ---- Hide code input (report view) --------------------------------------
	// Display-only: the code editor is hidden while the output stays. Distinct
	// from `editorCollapsed` above (which only contracts a TALL editor to a scroll
	// box) - this hides the input entirely, regardless of length. The choice is a
	// tri-state: the explicit per-cell `cellar.hide_input` wins; when unset the
	// cell follows the notebook-wide `hideAllCode` default. The source is never
	// touched and the cell still runs, so the `.ipynb` stays git-clean.
	// `isCodeHidden` is the shared precedence rule (per-cell hide_input wins over
	// the notebook-wide hideAllCode default), used identically by the HTML export
	// and the agent map so the three surfaces cannot drift.
	const codeHidden = $derived(isCodeHidden(cell, hideAllCode));
	function toggleHideInput() {
		roleMenuEl?.hidePopover();
		onSetHideInput?.(cell.id, !codeHidden);
	}

	// ---- Modal selection emphasis --------------------------------------------
	// Jupyter's convention: the selected cell carries a colored gutter bar whose
	// hue says which mode you are in. Mapped onto the app's semantic palette
	// rather than hardcoded hues, so any theme stays coherent: `info` for command,
	// `success` for edit. (Both are distinct from `error` in every shipped theme.)
	const editing = $derived(active && keyMode === 'edit');
	const shellClass = $derived(
		!active
			? 'border-base-300'
			: editing
				? 'border-success ring-1 ring-success/50'
				: 'border-info ring-1 ring-info/60'
	);

	const toneClass: Record<string, string> = {
		stdout: 'text-base-content border-transparent',
		stderr: 'text-warning border-warning/40',
		result: 'text-success font-semibold border-success/40',
		error: 'text-error border-error bg-error/10'
	};

	// ---- Cell-type menu (Python / SQL / Mojo / Chat / Markdown / Raw) -------
	// A native popover so the menu renders in the top layer, unclipped by the
	// card's `overflow-hidden`. Positioned under its trigger button on open.
	let typeMenuEl = $state<HTMLElement | null>(null);
	let typeBtnEl = $state<HTMLElement | null>(null);
	function openTypeMenu() {
		if (!typeMenuEl || !typeBtnEl) return;
		typeMenuEl.showPopover();
		const r = typeBtnEl.getBoundingClientRect();
		const mw = typeMenuEl.offsetWidth || 150;
		typeMenuEl.style.left = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8)) + 'px';
		typeMenuEl.style.top = r.bottom + 4 + 'px';
	}
	// The cell-type menu options (Code / SQL / Chat / Markdown / Raw). This
	// menu is the ONLY create path for raw - there is deliberately no
	// "+ Raw" insert button, it not being worth a button on every gap
	// (raw is once-per-notebook). Mojo is NOT here at all: a code cell's language is
	// the NOTEBOOK's, chosen once in the notebook's language-and-export menu, so offering it per cell
	// is exactly how a notebook ends up holding two languages. Chat
	// is different: asking a question recurs through a session the way code and
	// markdown do, so it IS also creatable directly from the add affordances (the
	// bottom add row and the hover-between strip in `Notebook.svelte`, both gated
	// off `$lib/cellLanguage` on a `.py` notebook exactly like `typeOptions`
	// below). Converting an existing cell stays here for every type.
	//
	// Raw AND chat are DROPPED on a `.py` text notebook: such a document is
	// rebuilt from its cells on every save, carrying neither the raw marker nor any
	// `cellar` metadata or outputs, so the server refuses both
	// (`assertCanHoldType`) - and a notebook that cannot hold a cell type must not
	// be offered a control for one. WHICH types those are is read from
	// `$lib/cellLanguage`, so the menu cannot drift from the writers' rule.
	//
	// The `code` option is LABELLED by the notebook's language, since that is what
	// choosing it produces - `Mojo` in a Mojo notebook - while its VALUE stays
	// `code`: converting a SQL cell back to an ordinary code cell is one action
	// whatever language the notebook is written in. The label comes from the shared,
	// unit-tested `codeTypeMenuLabel`, which takes the NOTEBOOK language and nothing
	// else: read from this cell's `isMojo` it was false for every markdown, raw, SQL
	// and chat cell, so a Mojo notebook offered `Python` on exactly the cells this
	// menu exists to convert (vitest runs without the SvelteKit plugin, so a rule
	// left as an expression here could not be tested at all).
	const ALL_TYPE_OPTIONS: { v: LogicalCellType; label: string; hint: string }[] = [
		{ v: 'code', label: 'Python', hint: 'python3' },
		{ v: 'sql', label: 'SQL', hint: 'spark.sql' },
		{ v: 'chat', label: 'Chat', hint: 'claude' },
		{ v: 'markdown', label: 'Markdown', hint: 'text' },
		{ v: 'raw', label: 'Raw', hint: 'verbatim' }
	];
	const typeOptions = $derived(
		ALL_TYPE_OPTIONS.filter((o) => offersCellType(o.v, isPy)).map((o) =>
			o.v === 'code' ? { ...o, ...codeTypeMenuLabel(notebookLanguage) } : o
		)
	);
	function chooseType(type: LogicalCellType) {
		typeMenuEl?.hidePopover();
		if (type !== logicalType) onSetType(cell.id, type);
	}

	// The cell-actions ("⋮") menu — the imports-cell and hide-code toggles.
	// A popover in the top layer, like the type menu, so the card's overflow never
	// clips it. Positioned under its trigger on open.
	let roleMenuEl = $state<HTMLElement | null>(null);
	let roleBtnEl = $state<HTMLElement | null>(null);
	function openRoleMenu() {
		if (!roleMenuEl || !roleBtnEl) return;
		roleMenuEl.showPopover();
		const r = roleBtnEl.getBoundingClientRect();
		const mw = roleMenuEl.offsetWidth || 200;
		roleMenuEl.style.left = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8)) + 'px';
		roleMenuEl.style.top = r.bottom + 4 + 'px';
	}
	function toggleImportsRole() {
		roleMenuEl?.hidePopover();
		onSetRole(cell.id, isImports ? null : 'imports');
	}
	// The two ROW toggles. No `hidePopover` - unlike their neighbours in the "⋮"
	// menu these are in the row itself, so there is no popover to dismiss.
	function toggleExport() {
		// A STRANDED mark reads `isExport === false` (the cell is eligible for no
		// module), so the plain negation would try to MARK it again - the one thing
		// the server refuses. The only honest action there is to clear the flag.
		onSetExport?.(cell.id, exportStranded ? false : !(isExport || exportOther));
	}
	function toggleExportMain() {
		onSetExportMain?.(cell.id, !isExportMain);
	}
	function toggleAgentHidden() {
		onSetHiddenFromAgent?.(cell.id, !agentHidden);
	}

	function currentSource() {
		// With no live editor, `liveSource` is the doc-backed source (it tracks the
		// server via the remote-edit path below), so the static render and every
		// reader agree with what a lazily-built editor would seed from.
		return view ? view.state.doc.toString() : liveSource;
	}

	// Replace the editor's whole document with `src` without echoing it back to
	// the server as a local edit (the update listener honors `applyingRemote`).
	function applySourceToEditor(src: string) {
		if (!view) return;
		applyingRemote = true;
		try {
			view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: src } });
		} finally {
			applyingRemote = false;
		}
		liveSource = src;
		cell.source = src;
		// A remote apply IS already the server's source, so treat it as saved: this
		// keeps flushEdit (blur / unload) from re-PATCHing the identical content back
		// as a spurious local edit (and echoing a needless cell:edited to other tabs).
		savedSource = src;
	}

	// The editor-safety rule (report §3.4): a remote source edit updates the
	// editor in place ONLY when the user isn't actively editing this cell
	// (unfocused and no pending local change). Otherwise we stash it and surface a
	// subtle "changed on server" affordance so the user's typing is never clobbered.
	//
	// `cell.remoteEdit` is a ONE-SHOT command, so it is CONSUMED (nulled) the moment
	// this effect has handled it - on EVERY branch, the stash included. Under
	// windowing a Cell instance is torn down and rebuilt whenever the cell leaves and
	// re-enters the window, and an unconsumed marker is replayed by the fresh
	// instance: it would overwrite a NEWER local edit the user has since made
	// (`cell.source`/`savedSource` reset to the stale remote text, with no re-PATCH to
	// correct it). That replay is reachable from the stash too - the user resolves the
	// banner (Load, or dismiss by typing on), then edits and blurs - so the marker
	// cannot simply be left set on the editing path. Instead the STASH is what is
	// handed back on teardown, and only while it is genuinely unresolved and the
	// user's text has not diverged (see the destroy handler). LiveNotebook assigns a
	// fresh object per remote edit, so consuming here can never drop a future one.
	$effect(() => {
		const re = cell.remoteEdit;
		if (!re) return;
		cell.remoteEdit = null;
		if (!view) {
			// No live editor is built yet, so there is nothing to clobber and no
			// active typing to protect: adopt the remote source directly. This keeps
			// the static read-only render current (an agent/MCP edit to an unfocused
			// cell still shows) AND means a later lazy build seeds from the edited
			// text — no divergence. `liveSource` also refreshes a rendered markdown cell.
			liveSource = re.source;
			cell.source = re.source;
			savedSource = re.source;
			clearRemoteStash();
			return;
		}
		const editing = view.hasFocus || editPending;
		if (!editing) {
			applySourceToEditor(re.source);
			clearRemoteStash();
			if (isMarkdown && mode === 'rendered') liveSource = re.source; // refresh the rendered view
		} else {
			pendingRemoteSource = re.source;
			remoteChanged = true;
		}
	});

	/**
	 * Replace the editor's text with a deliberate *local* rewrite (a heading
	 * toggle, the upper half of a split). Cancels any pending debounce, because
	 * the caller persists the new source itself, and reuses the remote-apply path
	 * so the update listener doesn't echo the same text back as a second save.
	 *
	 * A deliberate local rewrite SUPERSEDES an unresolved remote stash, exactly as
	 * typing does - but the update listener's supersede-clear cannot see this one:
	 * it returns early on `applyingRemote`, which the remote-apply path sets. So the
	 * stash is dropped here, else teardown would hand the stale marker back over the
	 * rewrite and a remount would adopt the pre-rewrite text while the server holds
	 * what the caller just persisted.
	 */
	function replaceSource(src: string) {
		clearTimeout(editTimer);
		editPending = false;
		clearRemoteStash();
		if (view) {
			applySourceToEditor(src);
			return;
		}
		// No live editor (a command-mode heading restamp on an unfocused cell): rewrite
		// the doc-backed source directly rather than building an editor just to mutate
		// it. The caller persists (`editCell`), and the static render reflects it at once.
		liveSource = src;
		cell.source = src;
		savedSource = src;
	}

	/**
	 * Apply a formatter's result as ONE undoable edit. `expected` is the text that
	 * was sent to the formatter: when the editor no longer holds it (the user typed
	 * while the formatter ran), nothing is applied and this returns false, so a
	 * stale result can never overwrite newer typing.
	 *
	 * Only the changed span is replaced, so the caret and the scroll position stay
	 * where they are, and `isolateHistory` keeps the format a step of its own:
	 * one undo takes back the whole format and nothing else. Like `replaceSource`,
	 * the caller persists the new source, so the update listener must not echo it.
	 */
	function applyFormatted(expected: string, src: string): boolean {
		if (currentSource() !== expected) return false;
		clearTimeout(editTimer);
		editPending = false;
		clearRemoteStash();
		// The editor is built lazily (a cell never focused shows a static render),
		// and only a built editor has a history to undo the format with.
		const view = buildEditor();
		let from = 0;
		while (from < expected.length && from < src.length && expected[from] === src[from]) from++;
		let a = expected.length;
		let b = src.length;
		while (a > from && b > from && expected[a - 1] === src[b - 1]) {
			a--;
			b--;
		}
		applyingRemote = true;
		try {
			view.dispatch({
				changes: { from, to: a, insert: src.slice(from, b) },
				annotations: isolateHistory.of('full'),
				userEvent: 'input.format'
			});
		} finally {
			applyingRemote = false;
		}
		liveSource = src;
		cell.source = src;
		return true;
	}

	function markSaved(src: string) {
		if (currentSource() === src) savedSource = src;
	}

	function loadRemote() {
		if (pendingRemoteSource != null && pendingRemoteSource !== currentSource()) {
			applySourceToEditor(pendingRemoteSource);
		}
		clearRemoteStash();
	}

	// Run/render. For markdown this just renders (parent persists source, no
	// kernel); for code the parent runs it on the kernel. `focusNext` lets a
	// command-mode Shift+Enter advance the *selection* without dropping into the
	// next cell's editor, while an edit-mode one keeps typing there (Jupyter).
	function doRun(advance: boolean = false, { focusNext = true }: { focusNext?: boolean } = {}) {
		const src = currentSource();
		liveSource = src;
		savedSource = src;
		// Running what you see is a deliberate local action, and the run route PERSISTS
		// the source it is handed - so it supersedes an unresolved stash exactly as a
		// rewrite does, and the stash is stale the moment the run is submitted.
		clearRemoteStash();
		if (isMarkdown) setRawEdit(false);
		if (advance) onRunAdvance(cell.id, src, { focusNext });
		else onRun(cell.id, src);
	}

	async function enterEdit() {
		// Edit-intent on a fully collapsed cell EXPANDS it first: its editor is
		// `display:none`, so it could take neither the caret nor a keystroke, and
		// "edit mode" over an invisible editor is a dead end the user cannot see out
		// of. Asking to type in a cell is asking to see it - the same reason a
		// navigation unfolds a folded section.
		expandCell();
		setRawEdit(true);
		buildEditor(); // summon the real editor (no-op if already built)
		await tick();
		view?.focus();
	}

	/**
	 * Put DOM focus on the cell itself (command mode). Jupyter keeps focus on the
	 * selected cell, and so must we: the notebook's dispatcher reads a keystroke's
	 * mode (and its target) off the focused element, so a selection the focus
	 * doesn't follow means the next key acts on whatever the user last clicked.
	 */
	function focusCell() {
		cardEl?.focus({ preventScroll: true });
	}

	/**
	 * Focus for "advance to this cell": its editor, unless that editor is
	 * `display:none` and so cannot take focus - a markdown cell showing rendered
	 * HTML, or a FULLY COLLAPSED cell. Then the cell itself takes focus (command
	 * mode, as Jupyter does it), which is what keeps the modal keyboard alive: the
	 * notebook's dispatcher reads a keystroke's mode and target off the focused
	 * element, so a focus that silently went nowhere would leave the next key acting
	 * on whatever the user last clicked. Collapse is visual - it must not swallow the
	 * selection, and it deliberately does NOT expand here (only explicit edit-intent
	 * does): landing on a collapsed cell is not a request to open it.
	 */
	function focusEditorOrCell() {
		if (cellCollapsed || (isMarkdown && mode === 'rendered')) {
			focusCell();
			return;
		}
		// A programmatic advance targets the editor, so it must exist first — never
		// target a non-existent editor (build-before-focus, the reveal-and-mount rule).
		buildEditor();
		view?.focus();
	}

	/**
	 * True while CodeMirror has an overlay of its own open: the completion tooltip
	 * or the search panel. Escape belongs to whichever of those is showing (Jupyter
	 * parity: Escape only drops you back to command mode once the editor has
	 * nothing of its own left to close).
	 */
	function editorOverlayOpen() {
		if (!view) return false;
		return completionStatus(view.state) != null || searchPanelOpen(view.state) || docTooltipOpen(view.state);
	}

	/**
	 * This cell's handle on the live kernel, or null when there is nothing live to
	 * ask about it.
	 *
	 * Scoped to PLAIN PYTHON CODE CELLS (`isPythonCodeCell`, the strict test - a
	 * foreign nbformat `cell_type` must not be read as code), because the kernel's
	 * completer and `token_at_cursor` speak Python about the Python namespace:
	 * markdown and raw are prose, a chat cell's source is a question for a model, a
	 * SQL cell's source is SQL that only becomes Python at RUN time, and in a MOJO
	 * notebook a code cell's source is Mojo compiled by a `%%mojo` subprocess.
	 * Answering any of those with Python names would be confidently wrong rather than
	 * merely unhelpful - which is why the notebook's language is threaded in here
	 * too: it is what decides whether a plain code cell holds Python at all.
	 *
	 * A function, not a derived value: the CodeMirror extensions are installed once
	 * per editor and must read the CURRENT prop on every use.
	 */
	const kernelIntrospectFor = (): KernelIntrospectHandle | null =>
		isPythonCodeCell(cell, notebookLanguage) ? (kernelIntrospect ?? null) : null;

	/**
	 * Tab. Accepts the open suggestion if there is one (so a second Tab commits what
	 * the first offered - Jupyter's feel), else completes, else indents.
	 *
	 * It completes only in a cell with live-kernel completion (`kernelIntrospectFor()`
	 * is non-null, i.e. a plain Python code cell), with no selection, and with
	 * something before the caret on its line (`tabStartsCompletion`). Everywhere else
	 * it indents through `indentAtCaret`: the selected lines, or one indent unit at
	 * the caret. That is Jupyter's rule, and it keeps Tab inside the editor. Escape
	 * is the keyboard way out: it leaves edit mode.
	 *
	 * The handle gate is a correctness condition, not symmetry with Shift+Tab:
	 * `startCompletion` reports handled whenever `autocompletion()` is installed,
	 * which `basicSetup` does for EVERY cell type, so without it Tab would open
	 * nothing in a markdown, raw or chat cell instead of indenting, and would open
	 * PYTHON file-local names in a mojo cell.
	 *
	 * It declines (false) only with no editor or an ACTIVE SNIPPET FIELD.
	 * `@codemirror/lang-python` ships snippets (`def`, `for`, `class`, …) whose `apply`
	 * installs `addSnippetKeymap` at `Prec.highest`, binding Tab to `nextSnippetField`;
	 * the notebook's dispatcher is a window CAPTURE listener that `stopPropagation`s,
	 * so it runs BEFORE that keymap. Declining - rather than calling the command here -
	 * lets the keystroke fall through, so CodeMirror keeps owning field navigation.
	 */
	function requestCompletion(): boolean {
		if (!view) return false;
		if (hasNextSnippetField(view.state)) return false;
		// An open suggestion is accepted first, so Tab-Tab is a complete gesture.
		if (acceptCompletion(view)) return true;
		// `startCompletion` ALWAYS reports handled once `autocompletion()` is
		// installed, so the choice has to be made here - see `tabStartsCompletion`.
		if (
			kernelIntrospectFor() &&
			!hasSelection(view.state) &&
			tabStartsCompletion(view.state, view.state.selection.main.head)
		)
			return startCompletion(view);
		return indentAtCaret(view);
	}

	/**
	 * Shift+Tab. Shows the live kernel's docs under the same conditions Tab completes
	 * under: a cell with a live-kernel handle, no selection, and something before the
	 * caret on its line. Everywhere else it dedents the caret's line or the selected
	 * lines. It declines (false) while a snippet field is active, for the reason given
	 * above `requestCompletion`, so `prevSnippetField` still moves BACK through a
	 * snippet's fields.
	 */
	function requestKernelDocs(): boolean {
		const v = buildEditor();
		if (hasPrevSnippetField(v.state)) return false;
		const handle = kernelIntrospectFor();
		if (handle && !hasSelection(v.state) && tabStartsCompletion(v.state, v.state.selection.main.head))
			return showKernelDocs(v, handle);
		return dedentLines(v);
	}

	const language = new Compartment();
	// Editor grammar by LOGICAL type: markdown, SQL (spark queries), or python -
	// and NO grammar at all for raw, whose source is not a language Cellar knows or
	// should guess at. CodeMirror with no language extension is plain text: no
	// tokens, so nothing resolves the `--cellar-cm-tok-*` properties and the source
	// renders in the theme's base ink. (`Compartment.reconfigure` accepts any
	// Extension, an empty array included.)
	// Mojo takes the PYTHON grammar deliberately, and that is not a shortcut: the
	// Mojo kernel's own `language_info` specifies `pygments_lexer: python` and
	// `codemirror_mode: python`, i.e. Modular itself says to highlight Mojo with the
	// Python mode. Do not "fix" this to plain text; a real Mojo grammar is only worth
	// it if the syntaxes drift far enough apart to matter.
	// Python, Mojo and Rust also take a four-space indent unit, which Tab inserts and
	// Enter's auto-indent uses. The other grammars keep CodeMirror's default unit.
	function langFor() {
		if (cell.cell_type === 'markdown') return markdown();
		if (isRaw) return [];
		if (isChat) return markdown(); // a chat question is prose; markdown is its grammar
		// Python-family cells (code and mojo) also get the nbdev/Quarto `#|` directive
		// highlight, BESIDE the grammar rather than globally: `#|` is a directive in
		// that ecosystem, so marking a `#` comment in SQL or markdown would invent a
		// class those languages do not have. See `directiveComment.ts`.
		if (isSql) return sql();
		// Rust is its own language with its own kernel, so it gets the Rust grammar and
		// no `#|` directive highlight (`#` opens an attribute there, not a comment).
		if (isRust) return [rustLanguage, FOUR_SPACE_INDENT];
		return [python(), directiveCommentHighlight, FOUR_SPACE_INDENT]; // mojo: python(), per Mojo's own language_info
	}
	// The same grammar choice, for the static (no-editor) render. Kept in lockstep
	// with `langFor` so the read-only view highlights like the editor it precedes -
	// mojo falls through to 'python' there for the reason stated above `langFor`.
	const staticLang = $derived<StaticLang>(
		isRaw ? 'plain' : isMarkdown || isChat ? 'markdown' : isSql ? 'sql' : isRust ? 'rust' : 'python'
	);

	// Reconfigure the editor language when the cell type OR its SQL/chat/Python
	// language toggles; after a manual cell_type toggle, drop into edit mode so the
	// user sees the source. `isSql`/`isChat` are read so a code↔sql/chat switch
	// re-applies the grammar too (cell_type stays 'code' across it). `isMojo` is
	// deliberately NOT tracked: mojo takes the same python() grammar as code, so a
	// code↔mojo switch changes nothing to reconfigure, and sql↔mojo already flips
	// `isSql`. A tracked dep that can never change the answer is a needless dispatch.
	let prevType = cell.cell_type;
	$effect(() => {
		const type = cell.cell_type;
		isSql; // track: code↔sql keeps cell_type 'code' but changes the grammar
		isChat; // track: code↔chat likewise
		isRust; // track: a notebook language change to or from Rust swaps the grammar
		if (view) view.dispatch({ effects: language.reconfigure(langFor()) });
		if (type !== prevType) {
			prevType = type;
			// A manual type toggle drops into edit mode so the user sees the source
			// (a code→markdown conversion that rendered immediately would hide it).
			setRawEdit(true);
		}
	});

	/**
	 * Build the heavy CodeMirror `EditorView` — lazily, on first edit-intent. The
	 * whole point of the lazy editor: a freshly opened notebook builds ZERO editors
	 * (each cell shows its source via `StaticCode`), and an editor is created only
	 * when the user (or a programmatic focus) needs to interact with a given cell.
	 * Idempotent — every edit-intent path calls this, and it no-ops once the editor
	 * exists (this is lazy-*create*: it never tears an editor down itself. Windowing
	 * does, with the whole Cell, when the cell leaves the window - which is why the
	 * focused cell is pinned, so a cursor and undo history in use survive). The new
	 * editor seeds from `liveSource`, the doc-backed source that
	 * has tracked every remote edit while the cell had no editor, so there is no
	 * divergence between what the static render showed and what the editor now holds.
	 */
	function buildEditor(): EditorView {
		if (view) return view;
		view = new EditorView({
			parent: editorEl,
			state: EditorState.create({
				doc: liveSource,
				extensions: [
					basicSetup,
					language.of(langFor()),
					EDITOR_THEME,
					// Find-in-page match highlighting (Search P4), driven by `setCmSearch`.
					cmSearchHighlight,
					// The line pdb is paused on, driven by `setDebugLine` (below).
					cmDebugLine,
					// Live-kernel introspection: Tab completion that knows the running
					// namespace, and the Shift+Tab documentation tooltip. Both read
					// `kernelIntrospectFor()` per use rather than capturing it, because an
					// editor outlives any one value of the prop - a notebook with no kernel
					// when this editor was built gets one on its first run. Installed for
					// EVERY cell type: the handle is null for the ones that have no live
					// Python behind them, so the completion source and the tooltip both
					// simply decline there.
					kernelCompletion(kernelIntrospectFor),
					kernelDocTooltip,
					// The notebook toolbar's sticky row covers the top of the pane, and
					// CodeMirror does not read `scroll-padding`. After its own scroll has
					// brought the cursor into the pane, move the pane by whatever part of
					// the cursor line the row still covers. Not `scrollMargins`: CodeMirror
					// also hides every tooltip anchored inside that margin.
					EditorView.scrollHandler.of((v, range) => {
						v.requestMeasure({
							read: () => {
								if (scrollBoxEl) scrollPane ??= scrollParent(scrollBoxEl);
								const at = scrollPane && v.coordsAtPos(range.head);
								if (!scrollPane || !at) return 0;
								return scrollPane.getBoundingClientRect().top + stickyTopInset(scrollPane) - at.top;
							},
							write: (covered) => {
								if (covered > 0 && scrollPane) scrollPane.scrollTop -= covered;
							}
						});
						return false;
					}),
					// No run/escape keymap here on purpose: every notebook shortcut,
					// edit-mode ones included, is declared in `shortcuts.svelte.js` and
					// dispatched by LiveNotebook's capture-phase handler (which runs
					// before CodeMirror sees the key). One source of truth.
					EditorView.updateListener.of((v) => {
						if (!v.docChanged) return;
						liveSource = v.state.doc.toString();
						if (applyingRemote) return; // programmatic remote apply → don't save/echo
						// A genuine local edit supersedes any stashed remote snapshot: drop
						// it (and the banner) once the buffer diverges, so Load can never
						// clobber newer local content with a now-stale remote source.
						if (remoteChanged && liveSource !== pendingRemoteSource) clearRemoteStash();
						editPending = true;
						clearTimeout(editTimer);
						editTimer = setTimeout(() => {
							editPending = false;
							savedSource = liveSource;
							onEdit(cell.id, liveSource);
						}, 500);
					}),
					// Leaving the editor flushes any pending edit at once, so a save
					// never waits on the debounce when focus moves away. Focus/blur also
					// drive the notebook's edit-vs-command mode: the editor holding
					// focus *is* edit mode, so the indicator can never drift from reality.
					EditorView.domEventHandlers({
						focus: () => {
							// Focusing a visible markdown editor means the user is editing its
							// raw source; latch that so the derived `mode` can't flip to rendered
							// while they type into a fresh empty cell. A rendered markdown cell's
							// editor is display:none and unfocusable, so this only ever fires
							// when edit mode is already showing.
							if (isMarkdown) setRawEdit(true);
							onEditorFocus?.(cell.id);
							return false;
						},
						blur: () => (flushEdit(), onEditorBlur?.(cell.id), false)
					}),
					EditorView.theme({
						'&': { fontSize: '13.5px' },
						'.cm-content': { fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace', padding: '10px 0' },
						'&.cm-focused': { outline: 'none' }
					})
				]
			})
		});
		editorBuilt = true; // flips the template from the static stand-in to the editor
		// Dev-only debug handle; `cellarViews` is not a standard Window property.
		if (import.meta.env.DEV) ((window as any).cellarViews ??= {})[cell.id] = view;
		// The editor's real content height may now differ from the static render's,
		// so re-measure the auto-collapse cap - but only once the static stand-in has
		// left the DOM. Until the next flush the box holds BOTH renders, so a
		// measure here reads their sum: a 24-line cell then reads as tall, collapses,
		// and keeps a collapse toggle its own height never earns.
		void tick().then(measureEditor);
		return view;
	}

	/**
	 * Summon the editor and place the caret where the user clicked in the static
	 * render, then hand off — the click-to-edit path. The static stand-in and the
	 * empty CM mount both sit flush to the top of the scroll box (the mount is
	 * zero-height until built), so the click's viewport coordinates map onto the
	 * freshly built editor; `posAtCoords` (after a frame, once CM has laid out and
	 * the static node is gone) lands the caret near the clicked character.
	 */
	function summonEditorAt(e: PointerEvent) {
		if (e.button !== 0) return; // left button only; leave modifier/middle clicks alone
		e.preventDefault(); // no native text-selection on a node we're about to remove
		const x = e.clientX;
		const y = e.clientY;
		buildEditor();
		requestAnimationFrame(() => {
			if (!view) return;
			const pos = view.posAtCoords({ x, y });
			if (pos != null) view.dispatch({ selection: { anchor: pos } });
			view.focus();
		});
	}

	onMount(() => {
		// Register the imperative surface up front (before any editor exists) so the
		// notebook can focus/run/edit this cell immediately; every method that needs
		// the editor builds it on demand. `run` goes through `doRun` so it always uses
		// the editor's *live* text, even when the 500ms edit debounce has not fired.
		onRegister?.(cell.id, {
			focus: focusEditorOrCell,
			focusCell,
			// Leaving the editor hands focus to the cell, not to `document.body`:
			// command mode keeps acting on the cell you just left.
			blur: () => {
				view?.contentDOM.blur();
				focusCell();
			},
			enterEdit,
			editorOverlayOpen,
			startCompletion: requestCompletion,
			showKernelDocs: requestKernelDocs,
			run: doRun,
			// Flip a markdown cell to its rendered view. Markdown never executes on the
			// kernel, so "running" it (agent run_cell / add_and_run) means rendering it;
			// LiveNotebook invokes this from the server's `cell:rendered` event. View-only
			// (no persist, no run) so it never touches the .ipynb. No-op for code cells.
			showRendered: () => {
				if (!isMarkdown) return;
				liveSource = currentSource();
				setRawEdit(false);
			},
			isMarkdown: () => isMarkdown,
			// Primitives the notebook's cut/copy, heading and split actions compose.
			// `currentSource` is the live editor text (or `liveSource` with no editor),
			// and `cursorOffset` is where a split divides it — so it must be a REAL
			// offset, which means building the editor if the split targets a cell that
			// was never focused.
			currentSource,
			cursorOffset: () => {
				buildEditor();
				return view ? view.state.selection.main.head : 0;
			},
			replaceSource,
			applyFormatted,
			markSaved,
			// Persist a pending edit immediately (Cmd/Ctrl+S). Resolves once the
			// flushed PATCH settles; a clean cell resolves right away.
			flush: () => Promise.resolve(flushEdit())
		});
		// Measure content height so a tall cell auto-collapses — measured on the
		// scroll box, so it works for the static render too (no editor built). A
		// ResizeObserver re-measures on content growth AND on the hidden→visible
		// transition (a background tab measures 0 until shown), so the auto-cap
		// applies whenever the box is actually laid out. `measureEditor` reads
		// scrollHeight (unclamped) and only assigns when the value changes, so the
		// clamp it may trigger doesn't feed back into a loop.
		if (typeof ResizeObserver !== 'undefined' && scrollBoxEl) {
			editorResizeObserver = new ResizeObserver(() => measureEditor());
			editorResizeObserver.observe(scrollBoxEl);
		}
		measureEditor();
		// Report this card's rendered height into the notebook's virtualization
		// height cache (a spacer of this height later stands in for the cell when it
		// scrolls off-screen). Reads the observer's `borderBoxSize` — the same box as
		// `offsetHeight`, so it never forces a synchronous reflow. It stays unrounded so
		// the spacer matches the cell exactly. Passive: it only writes the cache;
		// nothing downstream acts on it while windowing is off.
		if (typeof ResizeObserver !== 'undefined' && cardEl && onMeasure) {
			cardResizeObserver = new ResizeObserver((entries) => {
				const box = entries[0]?.borderBoxSize?.[0];
				const px = box ? box.blockSize : cardEl?.offsetHeight;
				if (px && px > 0) onMeasure?.(cell.id, px);
			});
			cardResizeObserver.observe(cardEl);
		}
		// Closing the tab/window can fire before the 500ms debounce; flush on
		// `pagehide` so an in-progress edit is persisted (the PATCH uses
		// `keepalive` so it survives unload).
		const flushOnUnload = () => flushEdit({ keepalive: true });
		window.addEventListener('pagehide', flushOnUnload);
		return () => {
			// An UNRESOLVED stash ("changed on server", never loaded nor dismissed) lives
			// only on this instance, so windowing the cell out would drop the agent's edit
			// entirely: the cell would come back showing the pre-edit source while the
			// server holds the new one, and the next local edit would PATCH over it from
			// that stale base. Hand the marker back so the next instance can adopt it -
			// but ONLY while the user's own text has not diverged, since a restored marker
			// is applied unconditionally by a fresh instance and would clobber their
			// typing (checked BEFORE `flushEdit`, which moves `savedSource`).
			//
			// That same guard is what lets the MODEL be written here too: with no local
			// divergence there is no text of the user's to lose, and once this instance is
			// gone nothing owns `cell.source` - leaving it at the pre-edit text would run
			// and persist that over the agent's edit exactly as an unconsumed marker
			// would (see the notebook's `cell:edited` handler, which writes the model for
			// the same reason whenever no Cell is mounted).
			if (remoteChanged && pendingRemoteSource != null && currentSource() === savedSource) {
				cell.source = pendingRemoteSource;
				cell.remoteEdit = { source: pendingRemoteSource };
			}
			flushEdit();
			editorResizeObserver?.disconnect();
			cardResizeObserver?.disconnect();
			window.removeEventListener('pagehide', flushOnUnload);
			onRegister?.(cell.id, null);
			// Drop this cell's search-highlight ranges from the shared registry.
			clearSurface(K_SRC);
			clearSurface(K_MD);
			clearSurface(K_OUT);
			clearSurface(K_ID);
			view?.destroy();
		};
	});

	// ---- Find-in-page highlight (Search P4) --------------------------------------
	// Per-instance surface keys (never the cell id - ids repeat across the several
	// mounted notebooks). The source surface is the built editor (CM decorations) OR
	// the static stand-in (CSS Custom Highlight); markdown/output are always DOM.
	const hlBase = allocSurfaceKey();
	const K_SRC = `${hlBase}:src`;
	const K_MD = `${hlBase}:md`;
	const K_OUT = `${hlBase}:out`;
	// The id chip in the toolbar - the one surface that survives a full collapse.
	const K_ID = `${hlBase}:id`;
	// The last (query, opts, active) target we scrolled to, so we scroll on a genuine
	// navigation but NOT on incidental re-runs (a streaming output, a source edit).
	let lastScrollKey = '';

	/**
	 * Apply the current highlight state to this cell's visible surfaces. Runs after a
	 * `tick()` (so Svelte has rendered the surface for the current state) and reads
	 * live component state; the driving `$effect` establishes reactivity by reading
	 * the deps synchronously first. View-only: it paints Ranges / CM decorations and
	 * may scroll, but never touches `cell`.
	 *
	 * Those scrolls are the ONE known writer of the notebook's scroll pane that does
	 * not bump `LiveNotebook`'s per-pane `scrollGen` supersession guard, and they fire
	 * during the find-bar jump's own settle loop. Bounded, not a fight: they target the
	 * very cell that jump is scrolling to, so the two converge - but their ordering
	 * relative to the loop's passes is not guaranteed (see `scrollElementIntoView`).
	 */
	function applyHighlights() {
		if (!browser) return;
		const q = searchQuery;
		const active = searchHighlight?.active ?? null;
		const opts = { caseSensitive: searchCaseSensitive, wholeWord: searchWholeWord, regex: searchRegex };
		const scrollKey = `${q}|${searchCaseSensitive}|${searchWholeWord}|${searchRegex}|${active ? `${active.field}:${active.outputIndex ?? ''}:${active.ordinal}` : ''}`;
		const shouldScroll = !!active && scrollKey !== lastScrollKey;
		lastScrollKey = scrollKey;

		// A collapsed cell shows neither input nor output, so every surface CLEARS -
		// leaving ranges registered against a hidden (or, for markdown, detached) node
		// would keep this cell's entries in the shared registry with nothing to paint.
		const sourceVisible = !cellCollapsed && !(isMarkdown && mode === 'rendered') && !codeHidden;
		const sourceActive = active && (active.field === 'source' || active.field === 'markdown') ? active.ordinal : null;

		// --- source surface: the built editor, else the static stand-in ---
		if (sourceVisible && editorBuilt && view) {
			clearSurface(K_SRC);
			view.dispatch({
				effects: setCmSearch.of(q ? { query: q, caseSensitive: opts.caseSensitive, wholeWord: opts.wholeWord, regex: opts.regex, activeOrdinal: sourceActive } : null)
			});
			if (shouldScroll && sourceActive != null) {
				const m = activeCmMatch(view);
				if (m) view.dispatch({ effects: EditorView.scrollIntoView(m.from, { y: 'center' }) });
			}
		} else {
			if (view) view.dispatch({ effects: setCmSearch.of(null) });
			const el = sourceVisible ? (cardEl?.querySelector('[data-testid="static-code"] .cm-static-content') as Element | null) : null;
			paintDomSurface(K_SRC, el, q, opts, sourceActive, shouldScroll);
		}

		// --- rendered markdown ---
		const mdEl = !cellCollapsed && isMarkdown && mode === 'rendered' ? (cardEl?.querySelector('[data-testid="markdown-rendered"]') as Element | null) : null;
		const mdActive = active && active.field === 'markdown' ? active.ordinal : null;
		paintDomSurface(K_MD, mdEl, q, opts, mdActive, shouldScroll);

		// --- output ---
		const outEl = !cellCollapsed && !isMarkdown && outputs.length ? outputInner : null;
		const outActive = active && active.field === 'output' ? active.ordinal : null;
		paintDomSurface(K_OUT, outEl, q, opts, outActive, shouldScroll);

		// --- cell id chip ---
		// Deliberately NOT gated on `!cellCollapsed`: the toolbar (and its
		// `cell #xxxxxxxx` chip) is exactly what a collapsed cell keeps on screen, so
		// an id match on a collapsed cell is the one match a user can still SEE - the
		// opposite of the source/output surfaces, which have nothing to paint there.
		//
		// Gated on the ENGINE's own predicate rather than on the query merely
		// occurring in the chip: the chip reads `cell #<id-prefix>`, so an 8-char
		// query like `cell #ab` occurs in every cell's chip while matching no id at
		// all - painting it would show a highlight the count knows nothing about.
		const idEl = matchesCellId(cell.id, q, opts)
			? (cardEl?.querySelector('[data-testid="cell-id-copy"]') as Element | null)
			: null;
		const idActive = active && active.field === 'id' ? active.ordinal : null;
		// The chip shows only the first `shortId.length` characters of the id, so a
		// longer query (a fuller UUID) is painted over the part of it that is visible;
		// the rest of the match simply has no glyphs to underline.
		paintDomSurface(K_ID, idEl, q.slice(0, shortId.length), opts, idActive, shouldScroll);
	}

	/** Paint one DOM surface (or clear it when `el`/`query` is absent). */
	function paintDomSurface(
		key: string,
		el: Element | null,
		query: string,
		opts: { caseSensitive: boolean; wholeWord: boolean; regex?: boolean },
		activeOrdinal: number | null,
		shouldScroll: boolean
	) {
		if (!el || !query) {
			clearSurface(key);
			return;
		}
		// POSITIONAL: entry i is the i-th occurrence, `null` where it cannot be painted
		// (inside typeset math). Index by ordinal and tolerate the hole - compacting
		// would slide every later ordinal and emphasize the wrong occurrence.
		const ranges = buildTextRanges(el, query, opts, findOccurrences);
		const paintable = ranges.filter((r): r is Range => r !== null);
		if (!paintable.length) {
			clearSurface(key);
			return;
		}
		let activeRange: Range | null = null;
		if (activeOrdinal != null && activeOrdinal >= 0 && activeOrdinal < ranges.length) {
			activeRange = ranges[activeOrdinal];
		}
		const base = activeRange ? paintable.filter((r) => r !== activeRange) : paintable;
		setSurfaceRanges(key, base, activeRange ? [activeRange] : []);
		if (shouldScroll && activeRange) {
			const anchor =
				activeRange.startContainer.nodeType === Node.ELEMENT_NODE
					? (activeRange.startContainer as Element)
					: activeRange.startContainer.parentElement;
			anchor?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		}
	}

	// ---- Extract a rendered code block into a cell ---------------------------
	// Every `.cellar-md` this cell renders - a chat reply, a `display(Markdown())`
	// payload, and this cell's own rendered markdown - gets an extract control on
	// each of its code blocks. The rule lives in `$lib/codeBlockExtract`; this is
	// only the wiring, so the button route and the keyboard route (which resolves
	// its target in `LiveNotebook`) can never read a block differently.
	//
	// Decoration is imperative rather than emitted by the markdown renderer for two
	// reasons stated in that module: a control baked into the HTML STRING would also
	// appear in the `.md` file preview, which shares the engine but has no notebook
	// to extract into, and it would widen what the OUTPUT sanitizer must pass for a
	// control the model's own markdown must never be able to forge.
	//
	// It is DECLARED BEFORE the highlight effect below, and that order is
	// load-bearing: effects run in declaration order and both apply after the same
	// `tick`, so the blocks are decorated before find-in-page walks them for Ranges.
	// Decoration moves no node at all - the `<pre>` gains an attribute, a class and
	// one appended `<button>` - so a Range that already points into a block is
	// untouched either way (and the `{@html}` fragment this runs over stays intact
	// as a sibling chain, which is the reason for that rule; see the module).
	$effect(() => {
		// The same deps the highlight effect tracks for "what is shown", minus the
		// search inputs (which change no markup). A collapse DROPS the rendered
		// markdown via `{#if}`, so re-expanding needs a fresh pass.
		void segments;
		void outputs;
		void isMarkdown;
		void mode;
		void codeHidden;
		void cellCollapsed;
		// Tracked for the same reason as `cellCollapsed`, one level finer: an OUTER
		// fold hides a heading's BODY inside a cell that is still partly visible, and
		// that body is dropped by `{#if}` too - so unfolding re-creates the `{@html}`
		// content as fresh, undecorated DOM. Nothing else moves on a fold toggle
		// (`segments` reads only the source and the heading numbers), so without this
		// the block came back with no control at all.
		void segHidden;
		if (!browser) return;
		let cancelled = false;
		tick().then(() => {
			if (cancelled) return;
			for (const md of cardEl?.querySelectorAll('.cellar-md') ?? []) decorateCodeBlocks(md);
		});
		return () => {
			cancelled = true;
		};
	});

	// A rendered markdown cell is `role="button"` and enters raw source editing on a
	// double-click or on Enter, and Cellar's OWN chrome lives inside it - the fold
	// chevrons, and the extract control `decorateCodeBlocks` hangs on every code
	// block - so activating one of those bubbles out and flips the cell into the
	// editor, moving DOM focus into CodeMirror. That is exactly what extraction
	// promises not to do, and BOTH events have to be guarded: `stopPropagation` on a
	// `click` suppresses neither, and Enter on a focused control is the documented
	// no-pointer route to extract.
	//
	// A `<button>` inside this container can only ever be ours: `renderMarkdown` runs
	// markdown-it with `html:false` behind DOMPurify, so authored prose cannot carry
	// one. That is what makes the test exact rather than a heuristic over the user's
	// own content - double-clicking the prose, or the code block's body, still edits.
	const fromRenderedControl = (e: Event) => !!(e.target as HTMLElement | null)?.closest?.('button');

	function enterEditFromRendered(e: Event) {
		if (fromRenderedControl(e)) return;
		enterEdit();
	}

	// One delegated listener rather than a listener per injected control: the
	// controls are created and discarded with the rendered markdown, so anything
	// bound to them individually would have to be unbound again on every re-render.
	//
	// WHAT A CLICK HERE DOES TO THE SELECTION, stated exactly, because the two
	// routes are NOT equivalent and reading them as equivalent is how the claim went
	// wrong: `onCardPointerDown` exempts `button` only from its EXTEND/TOGGLE branch,
	// so a plain left press falls through to `onActivate?.(cell.id)` and this cell
	// becomes the active one, collapsing a multi-selection onto it - exactly as
	// clicking any other in-cell control does, and deliberately not special-cased
	// here (exempting `button` from the plain branch would change activation for
	// every control in every cell). The KEYBOARD route touches neither selection nor
	// focus. What BOTH routes guarantee is the thing extraction actually promises:
	// nothing scrolls, and the cell never enters its editor, so the reader keeps
	// their place either way.
	//
	// `stopPropagation` here covers the CLICK and nothing else: `dblclick` and
	// `keydown` are separate events, so the rendered-markdown container's own
	// double-click-and-Enter-to-edit is held off by `fromRenderedControl` above, not
	// by this.
	async function onCardClick(e: MouseEvent) {
		const btn = (e.target as HTMLElement | null)?.closest?.(`[data-testid="${EXTRACT_TESTID}"]`);
		if (!btn) return;
		e.preventDefault();
		e.stopPropagation();
		const block = readCodeBlock(btn.closest(`[${CODE_BLOCK_ATTR}]`));
		if (!block) return;
		// Confirm only once the cell really landed. A refused add resyncs the model,
		// so an optimistic check would sit on a control whose cell is not there - and
		// would then RENAME it to "click again for another cell", which is a claim
		// about a cell that was never created. The round trip is a few ms, so the
		// confirmation still reads as immediate.
		if (await onExtractCode?.(cell.id, block)) flashExtracted(btn);
	}

	// Drive highlighting. Reads every dep that changes WHAT is shown (so a surface
	// swap - editor built, markdown render/edit, code hidden, outputs streaming,
	// source edited - re-paints), then applies after a tick so the DOM reflects the
	// current render. Highlighting is bounded to this (mounted) cell; a windowed-out
	// cell has no instance, so it simply highlights when it mounts.
	$effect(() => {
		// Track the reactive inputs.
		void searchQuery;
		void searchCaseSensitive;
		void searchWholeWord;
		void searchRegex;
		void searchHighlight;
		void editorBuilt;
		void isMarkdown;
		void mode;
		void codeHidden;
		// Tracked because a full collapse DROPS the rendered-markdown block via `{#if}`,
		// detaching the very nodes this cell's registered Ranges point at: without it
		// nothing else changes on expand, so a re-expanded markdown cell painted no
		// highlights while the find bar still counted its match. (Code cells survive on
		// their own - editor and output are only `display:none`, so their nodes and
		// Ranges stay valid - but both still clear here while collapsed, which is why
		// this dep may not be "simplified" away.)
		void cellCollapsed;
		// The same failure one level finer, and PRE-EXISTING: an OUTER fold hides a
		// heading's BODY inside a cell that is still partly visible, and that body is
		// dropped by `{#if}` too - so unfolding re-creates it as fresh DOM and detaches
		// the Ranges this cell registered into it. Nothing else moves on a fold toggle,
		// so without this a re-expanded section painted no highlights while the find
		// bar still counted its match.
		void segHidden;
		void outputs;
		void liveSource;
		// The id chip swaps its text to "copied!" for ~1s, detaching the nodes an id
		// match's Range points at; tracked so it repaints when the id comes back.
		void copied;
		if (!browser) return;
		let cancelled = false;
		tick().then(() => {
			if (!cancelled) applyHighlights();
		});
		return () => {
			cancelled = true;
		};
	});
</script>

<!-- `tabindex="-1"` makes the cell itself focusable: in command mode the selected
     cell holds focus, so the notebook's key dispatcher always sees a keystroke
     aimed at the cell it is about to act on. Its own ring already marks the
     selection, so the browser's focus outline is suppressed. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
	bind:this={cardEl}
	tabindex="-1"
	class="card relative overflow-hidden border bg-(--cellar-surface-cell) shadow-sm outline-none transition-colors {showRunning
		? 'border-warning/60 ring-1 ring-warning/40'
		: isQueued
			? 'border-warning/30'
			: active
				? 'border-primary/50 ring-1 ring-primary/40'
				: selected
					? 'border-primary/30'
					: 'border-base-300'} {dragging ? 'opacity-40' : ''}"
	data-testid="cell"
	data-cell-id={cell.id}
	data-cell-type={cell.cell_type}
	data-active={active ? 'true' : undefined}
	data-selected={selected ? 'true' : undefined}
	data-running={showRunning ? 'true' : undefined}
	data-queued={isQueued ? 'true' : undefined}
	data-stale={isStale ? 'true' : undefined}
	role="presentation"
	onfocusin={() => onActivate?.(cell.id, { fromFocus: true })}
	onpointerdown={onCardPointerDown}
	onclick={onCardClick}
>
	<!-- Left accent bar (VS Code / Jupyter style); no layout shift. The running
	     accent deliberately outranks the selection accent and uses `warning` (the
	     same hue as the running indicator) so "what is executing" is never confused
	     with "what is selected" - the cue that makes an agent's run legible. A
	     queued cell gets the same hue at a fraction of the opacity and without the
	     pulse: same story ("the kernel"), lower voice. All three are daisyUI
	     semantic tokens, so light and dark themes stay coherent for free. -->
	<!-- A cell in the multi-selection that is NOT the primary keeps the same accent
	     rail, in the same hue, at reduced voice - so a contiguous block reads as one
	     continuous rail with the primary brightest inside it, and scattered members
	     each read as part of the same selection. It deliberately gets NO ring: the
	     ring is what makes a card "pop", so reserving it for the primary is what
	     keeps "the one cell I am acting through" distinguishable from "also in the
	     set" at a glance. Same `primary` vocabulary throughout, never a new colour -
	     the only thing being said here is "also selected". -->
	{#if showRunning}
		<div class="pointer-events-none absolute inset-y-0 left-0 z-10 w-1 animate-pulse bg-warning" data-testid="running-bar"></div>
	{:else if isQueued}
		<div class="pointer-events-none absolute inset-y-0 left-0 z-10 w-1 bg-warning/50" data-testid="queued-bar"></div>
	{:else if active}
		<div class="pointer-events-none absolute inset-y-0 left-0 z-10 w-1 bg-primary" data-testid="active-bar"></div>
	{:else if selected}
		<div class="pointer-events-none absolute inset-y-0 left-0 z-10 w-1 bg-primary/55" data-testid="selected-bar"></div>
	{/if}
	<div class="card-body gap-0 p-0">
		<!-- Cell toolbar. While the cell is FULLY COLLAPSED this row IS the cell, so it
		     drops its bottom divider (there is nothing below it to divide from) and a
		     click on its empty space expands - the disclosure convention. -->
		<!-- svelte-ignore a11y_click_events_have_key_events -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<!-- `flex-wrap` is the row's only concession to a narrow card, and it costs
		     NOTHING above the width where it is needed: the two groups are one flex
		     line until they genuinely do not fit, and only then does the right-hand
		     group drop to a second line (`ml-auto` keeps it right-aligned there, which
		     `justify-between` alone cannot do for a lone item on a line). Without it
		     the card's `overflow-hidden` CLIPS whatever runs past its edge, so the
		     controls at the right end - delete, the type toggle - become unreachable
		     rather than merely cramped. Measured with the sidebar open, that started
		     at a ~730px viewport BEFORE the two row toggles below and ~780px after
		     them, so wrapping both absorbs their 50px and fixes the pre-existing
		     clipping. -->
		<div
			class="flex flex-wrap items-center justify-between gap-y-1 px-2 py-1 {cellCollapsed ? 'cursor-pointer' : 'border-b border-base-300'}"
			onclick={onHeaderClick}
		>
			<div class="flex items-center gap-0.5">
				<!-- Full-cell collapse: hides the input AND the output, leaving this header.
				     A disclosure twisty, the same chevron (and rotation) the heading-fold
				     control uses, so the two collapse gestures read as one vocabulary. -->
				<button
					class="btn btn-ghost btn-xs btn-square text-base-content/40 hover:text-base-content/80"
					onclick={toggleCellCollapsed}
					title={cellCollapsed ? 'Expand cell (show input and output)' : 'Collapse cell (hide input and output)'}
					aria-label={cellCollapsed ? 'Expand cell' : 'Collapse cell'}
					aria-expanded={!cellCollapsed}
					data-testid="cell-collapse-toggle"
					data-collapsed={cellCollapsed ? 'true' : undefined}
				>
					<svg class="h-3.5 w-3.5 transition-transform {cellCollapsed ? '-rotate-90' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
				</button>
				<!-- The imports cell is no longer pinned, so every cell (imports included)
				     carries the same drag handle and can be reordered freely. -->
				<button
					class="btn btn-ghost btn-xs btn-square cursor-grab text-base-content/30 hover:text-base-content/70 active:cursor-grabbing"
					draggable="true"
					ondragstart={(e) => onDragStart?.(e, cell.id)}
					ondragend={onDragEnd}
					title="Drag to reorder cell"
					aria-label="Drag to reorder cell"
					data-testid="drag-handle"
				>
					<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6" /><circle cx="15" cy="6" r="1.6" /><circle cx="9" cy="12" r="1.6" /><circle cx="15" cy="12" r="1.6" /><circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="18" r="1.6" /></svg>
				</button>
				<!-- A raw cell has nothing to run and nothing to render, so it is offered
				     no Run button at all - the one control whose absence says "this cell
				     is not executed" more clearly than any badge. -->
				{#if !isRaw}
					<button
						class="btn btn-ghost btn-xs btn-square text-success"
						onclick={() => doRun(false)}
						disabled={running || isQueued}
						title={isMarkdown ? 'Render (⌘/Ctrl+Enter · Shift+Enter to advance)' : 'Run cell (⌘/Ctrl+Enter · Shift+Enter to advance)'}
						aria-label={isMarkdown ? 'Render cell' : 'Run cell'}
						data-testid="run"
					>
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>
					</button>
				{/if}
				{#if isRunnable}
					<!-- Run every code cell above this one (exclusive), in document order —
					     the Jupyter "Run All Above" convention. No-op / disabled on the first
					     cell (nothing above). Runs through the same bulk-run/queue path. -->
					<button
						class="btn btn-ghost btn-xs btn-square text-base-content/60 hover:text-success"
						onclick={() => onRunAbove?.(cell.id)}
						disabled={index === 0}
						title="Run all cells above"
						aria-label="Run all cells above"
						data-testid="run-above"
					>
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 15l-6-6-6 6" /><path d="M12 9v11" /></svg>
					</button>
				{/if}
				{#if isMarkdown}
					{#if mode === 'rendered'}
						<button class="btn btn-ghost btn-xs btn-square text-base-content/60" onclick={enterEdit} title="Edit markdown" aria-label="Edit markdown" data-testid="edit-md">
							<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
						</button>
					{/if}
				{:else if isRunnable}
					<button class="btn btn-ghost btn-xs btn-square text-base-content/60" onclick={() => onClear(cell.id)} title="Clear output" aria-label="Clear output" data-testid="clear">
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
							<path d="m7 21-4.3-4.3a1 1 0 0 1 0-1.4l9.3-9.3a1 1 0 0 1 1.4 0l5.6 5.6a1 1 0 0 1 0 1.4L13 21" /><path d="M22 21H7" /><path d="m5 11 9 9" />
						</svg>
					</button>
				{/if}
				{#if isFormattable}
					<!-- Format the cell's code (F in command mode). The spinner replaces the glyph
					     at the same size while the formatter runs, so the row never shifts. -->
					<button
						class="btn btn-ghost btn-xs btn-square text-base-content/60 hover:text-base-content/90"
						onclick={() => onFormat?.(cell.id)}
						disabled={formatting}
						title="Format cell (F in command mode)"
						aria-label="Format cell"
						data-testid="format-cell"
						data-formatting={formatting ? 'true' : undefined}
					>
						{#if formatting}
							<span class="loading loading-spinner h-3.5 w-3.5"></span>
						{:else}
							<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72" /><path d="m14 7 3 3" /><path d="M5 6v4" /><path d="M19 14v4" /><path d="M10 2v2" /><path d="M7 8H3" /><path d="M21 16h-4" /><path d="M11 3H9" /></svg>
						{/if}
					</button>
				{/if}
				<!-- Copy this cell's source. Always available (a cell always has source;
				     an empty one copies empty). Both copy buttons confirm by flipping
				     their glyph to a check for a moment - the lightest signal that fits
				     a btn-square toolbar, and the same one the cell-id copy uses. -->
				<button
					class="btn btn-ghost btn-xs btn-square {copiedFlash === 'input' ? 'text-success' : 'text-base-content/60 hover:text-base-content/90'}"
					onclick={copyInput}
					title={copiedFlash === 'input' ? 'Copied input' : 'Copy input'}
					aria-label={copiedFlash === 'input' ? 'Copied input' : 'Copy cell input'}
					data-testid="copy-input"
					data-copied={copiedFlash === 'input' ? 'true' : undefined}
				>
					{#if copiedFlash === 'input'}
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m20 6-11 11-5-5" /></svg>
					{:else}
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
					{/if}
				</button>
				{#if isRunnable}
					<!-- Copy a text form of the output, built from the cell MODEL (see
					     $lib/copyCell). Disabled when there is nothing textual to copy -
					     no outputs at all, or only pictures / charts / live widgets - so
					     the button is never a silent no-op. A disabled control receives
					     no pointer events, so its `title` can never be hovered: the
					     REASON therefore rides the aria-label, the one label both a
					     screen reader and the accessibility tree still report. -->
					<button
						class="btn btn-ghost btn-xs btn-square disabled:text-base-content/20 {copiedFlash === 'output'
							? 'text-success'
							: 'text-base-content/60 hover:text-base-content/90'}"
						onclick={copyOutput}
						disabled={!canCopyOutput}
						title={copiedFlash === 'output' ? 'Copied output' : canCopyOutput ? 'Copy output' : 'No output to copy'}
						aria-label={copiedFlash === 'output'
							? 'Copied output'
							: canCopyOutput
								? 'Copy cell output'
								: 'Copy cell output - no output to copy'}
						data-testid="copy-output"
						data-copied={copiedFlash === 'output' ? 'true' : undefined}
					>
						{#if copiedFlash === 'output'}
							<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m20 6-11 11-5-5" /></svg>
						{:else}
							<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /><rect x="8" y="2" width="8" height="4" rx="1" /><path d="M9 12h6" /><path d="M9 16h4" /></svg>
						{/if}
					</button>
				{/if}
				<!-- Two STATE toggles, deliberately in the row rather than the "⋮" menu and
				     given the copy buttons' exact treatment (`btn-ghost btn-xs btn-square`, a
				     3.5-unit icon): both are reached repeatedly while working, so a menu open
				     per flip is the whole cost being removed. Unlike the copy buttons they are
				     TOGGLES, so the state has to be readable without hovering - each one tints
				     and takes a soft background when ON, and carries `aria-pressed`.
				     Geometry is IDENTICAL in both states (only colour moves), which is what
				     keeps a flip from shifting the badges, the cell id and the run meta that
				     follow it - the same no-shift rule the reserved elapsed-clock box keeps at
				     the other end of the row. The export marker used to be a separate `badge`
				     here saying what this toggle now says; two controls for one fact meant the
				     row RE-LAID OUT on every mark, so they are one control. -->
				{#if exportOffered && (canExport || exportStranded)}
					<!-- nbdev-style export. Gated on a code cell whose LANGUAGE matches the
					     target's (`canExportCell` is the rule, asked directly; a
					     markdown/SQL/raw cell - or one carrying a foreign nbformat
					     `cell_type` - has no module source at all), so the control is ABSENT
					     where it cannot apply rather than permanently disabled. Presence
					     follows the cell TYPE, never the flag - with ONE exception, which is
					     about a flag that is already there: a STRANDED mark (`exportStranded`,
					     its own source disagrees with the notebook, or it was converted to a
					     type with no module source) renders
					     the toggle greyed beside a SHORT marker, so the key is visible in the
					     notebook and clearable in place instead of sitting invisible in the
					     committed `.ipynb`. The reason itself is a notebook-wide fact and is
					     stated once in the export bar, never once per cell. Every label names
					     the target's real module, and none names one when there is none. -->
					<button
						class="btn btn-ghost btn-xs btn-square {exportStranded
							? 'bg-base-content/5 text-base-content/35 hover:text-base-content/60'
							: isExport || exportOther
								? 'bg-accent/15 text-accent hover:bg-accent/25'
								: 'text-base-content/60 hover:text-base-content/90'}"
						onclick={toggleExport}
						aria-pressed={isExport || exportStranded || !!exportOther}
						title={exportStranded
							? EXPORT_STRANDED_CELL_TITLE
							: exportOtherTitle
								? exportOtherTitle
								: otherModule?.error
									? `Not exported - ${otherModule.error}`
									: exportMarkedBoth
										? 'Exported twice - by the "#| export" line in this cell AND by Cellar\'s own flag. Remove that line, then unmark it here to clear the flag'
										: exportByDirective
											? 'Exported by the "#| export" line in this cell - remove that line to stop exporting it'
											: isExport
												? `Exported to the notebook's ${exportModuleLabel} - click to unmark`
												: `Mark for export to the notebook's ${exportModuleLabel}`}
						aria-label={exportToggleName}
						data-directive-export={exportByDirective ? 'true' : undefined}
						data-export-stranded={exportStranded ? 'true' : undefined}
						data-testid="toggle-export"
					>
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12" /><path d="m8 11 4 4 4-4" /><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" /></svg>
					</button>
					{#if exportStranded}
						<!-- A SHORT marker beside the greyed control, so the stale mark is
						     visible on the cell without hovering. The WHY is a notebook-wide
						     fact and lives once in the export bar; a sentence here would be
						     reproduced on every previously marked cell, wrapping each toolbar
						     row to say the same thing (the Databricks runtime card renders its
						     reason once on the card, not once per control). Weight matched to
						     the sibling `main not exported` badge. -->
						<span class="text-xs text-base-content/50" data-testid="export-stranded-badge">{EXPORT_STRANDED_BADGE}</span>
					{/if}
					{#if exportOther}
						<!-- Where this cell's `#| export <module>` line sends it: another
						     notebook's module. Neutral, the badges' shape without their
						     warning hue - nothing is wrong. Truncated so a deep path cannot
						     push the row's controls out of the card. -->
						<span
							class="inline-flex max-w-56 items-center truncate rounded bg-base-content/5 px-1.5 py-0.5 font-mono text-[11px] text-base-content/70"
							data-testid="export-other-module-chip"
							title={exportOtherTitle}
						>→ {exportOther.target}</span>
					{/if}
				{/if}
				{#if mainToggleOffered}
					<!-- The `.rs` module's MAIN CELL: its statements go inside `fn main()`,
					     every other exported cell keeps only its items. One per notebook
					     (the server clears any other mark). Same shape and same ON tint as the
					     export toggle beside it, so the two read as one family; the flag
					     glyph says "this one", the label says what it means. -->
					<button
						class="btn btn-ghost btn-xs btn-square {isExportMain
							? 'bg-accent/15 text-accent hover:bg-accent/25'
							: 'text-base-content/60 hover:text-base-content/90'}"
						onclick={toggleExportMain}
						aria-pressed={isExportMain}
						title={rustMainToggleTitle(isExportMain)}
						aria-label={RUST_MAIN_TOGGLE_LABEL}
						data-testid="toggle-export-main"
					>
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V4" /><path d="M5 4h11l-2.5 4L16 12H5" /></svg>
					</button>
				{/if}
				<!-- Withhold this cell from every agent surface. The sparkle is Cellar's own
				     agent glyph (the `run-actor` badge uses it), struck through when hidden - so
				     the ON state reads as "the AI cannot see this" rather than as a second copy
				     of the menu's hide-CODE eye, which is a different feature and keeps its own
				     glyph. The hue is a DEDICATED token rather than `secondary`, the app's agent
				     colour: `dim` resolves that to hue 35.4 against `error`'s 33.8, so a filled
				     pill would read as danger beside the delete button (see `app.css`).
				     UNGATED: every cell type can be withheld. -->
				<button
					class="btn btn-ghost btn-xs btn-square {agentHidden
						? 'bg-(--cellar-agent-hidden-soft) text-(--cellar-agent-hidden) hover:bg-(--cellar-agent-hidden-strong)'
						: 'text-base-content/60 hover:text-base-content/90'}"
					onclick={toggleAgentHidden}
					aria-pressed={agentHidden}
					title={agentHidden
						? 'Hidden from AI agents - click to let them see it'
						: 'Visible to AI agents - click to hide it from them'}
					aria-label="Hide this cell from AI agents"
					data-testid="toggle-agent-hidden"
				>
					<!-- The strike is drawn TWICE, the under-stroke in the card's own colour,
					     so it cuts a visible gap through the sparkle instead of merging with
					     it. Measured at 4x against five alternatives: a bare line over this
					     shape reads as a dense asterisk, because a 4-point star's concave
					     vertices sit ON the diagonal the strike runs along. -->
					<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
						<path d="M12 4 14.12 9.88 20 12l-5.88 2.12L12 20l-2.12-5.88L4 12l5.88-2.12Z" />
						{#if agentHidden}
							<path d="M3.4 3.4 20.6 20.6" stroke="var(--cellar-surface-cell)" stroke-width="4.6" />
							<path d="M3.4 3.4 20.6 20.6" />
						{/if}
					</svg>
				</button>
				{#if isImports}
					<!-- The visual marker that THIS is the notebook's imports cell — a pin
					     glyph + label, no longer tied to the cell's position. -->
					<span
						class="badge badge-xs ml-1.5 flex items-center gap-1 badge-soft badge-primary font-medium"
						title="Imports cell — Consolidate imports, and imports an agent writes, are collected here. Use the ⋮ menu to move the designation to another cell."
						data-testid="imports-badge"
					>
						<svg class="h-2.5 w-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" /></svg>
						imports
					</span>
				{/if}
				{#if isSql}
					<!-- SQL indicator: this code cell holds a SQL query run against `spark`. -->
					<span
						class="badge badge-xs ml-1.5 badge-soft badge-info font-medium"
						title="SQL cell - runs against the connected Databricks spark session and shows the result as a table"
						data-testid="sql-badge">SQL</span
					>
				{/if}
				{#if isChat}
					<!-- Chat indicator: this cell asks the AI; running it sends the cells
					     above (minus hidden ones) and streams the reply in as output. -->
					<span
						class="badge badge-xs ml-1.5 badge-soft badge-secondary font-medium"
						title="Chat cell - running it sends the cells above (minus those hidden from AI) to Claude and shows the reply. Re-running always produces a new reply."
						data-testid="chat-badge">chat</span
					>
				{/if}
				{#if isRust}
					<!-- Rust indicator. Its tooltip says what differs from Python here. -->
					<span
						class="badge badge-xs ml-1.5 badge-soft badge-accent font-medium"
						title="Rust cell - runs on the Evcxr Jupyter kernel. Variables and definitions carry over between cells. Add a crate with `:dep name = &quot;version&quot;`."
						data-testid="rust-badge">rust</span
					>
				{/if}
				{#if isMojo}
					<!-- Mojo indicator. Tinted like SQL and chat - it IS an execution mode -
					     and its tooltip carries the one thing a Mojo user must know: each
					     cell is a fresh `mojo run` subprocess, so DECLARATIONS carry over
					     from cells that already ran (`$lib/mojoCarry`) and VALUES never do. -->
					<span
						class="badge badge-xs ml-1.5 badge-soft badge-accent font-medium"
						title="Mojo cell - run by `mojo run` in a subprocess, as its own program. Functions, structs, traits, comptime values and imports carry over from Mojo cells that already ran in this kernel session. Variables and other runtime values do not. A cell with no `def main():` only defines things."
						data-testid="mojo-badge">mojo</span
					>
				{/if}
				{#if isRaw}
					<!-- Raw indicator, deliberately NEUTRAL where the SQL badge is tinted:
					     raw is not an execution mode, it is the absence of one. Without it
					     a raw cell reads as a code cell that has lost its highlighting. -->
					<span
						class="badge badge-xs ml-1.5 badge-ghost font-medium"
						title="Raw cell - verbatim text, never executed or rendered (frontmatter/directives for a downstream tool)"
						data-testid="raw-badge">raw</span
					>
				{/if}
				<!-- Click-to-copy short cell id. Real button so it is keyboard-
				     focusable; stops propagation so copying never selects/activates
				     the cell. Flips to "copied!" for ~1s on success. -->
				<button
					type="button"
					class="ml-1.5 cursor-pointer rounded px-0.5 font-mono text-xs transition-colors hover:bg-base-content/10 focus-visible:outline focus-visible:outline-1 focus-visible:outline-primary {copied ? 'text-success' : 'text-base-content/50'}"
					aria-label="Copy cell id"
					title={copied ? 'Copied cell id' : 'Click to copy cell id'}
					onclick={copyCellId}
					data-testid="cell-id-copy"
				>
					{#if copied}
						<span>copied!</span>
					{:else}
						cell <span class="text-base-content/70">#{shortId}</span>
					{/if}
				</button>
				{#if isRunnable && lastRun && !showRunning}
					<span
						class="ml-2 flex items-center gap-1 text-[11px] text-base-content/45"
						data-testid="run-meta"
						title={`${ranText} · ${isAgentRun ? 'run by an agent (MCP)' : 'run by you (UI)'}`}
					>
						<span>{ranText}</span>
						<span class="opacity-50">·</span>
						<span
							class="inline-flex items-center gap-0.5 font-medium {isAgentRun ? 'text-secondary' : 'text-info'}"
							data-testid="run-actor"
							data-actor={lastRun.actor}
						>
							{#if isAgentRun}
								<!-- agent: sparkle -->
								<svg class="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l1.9 5.6L19.5 9l-4.6 1.7L12 16l-2.9-5.3L4.5 9l5.6-1.4L12 2z" /></svg>
								agent
							{:else}
								<!-- user: person -->
								<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
								user
							{/if}
						</span>
					</span>
				{/if}
				{#if isStale}
					<!-- Persistent amber "stale" chip: the cell ran, but an input changed
					     since. Its own token (`--cellar-stale`), not the `warning` hue the
					     transient running/queued affordances own, so the two never blur. -->
					<span
						class="ml-2 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium"
						style="color: var(--cellar-stale); background: var(--cellar-stale-soft);"
						data-testid="stale-badge"
						data-stale-state="stale"
						title={staleTitle}
					>
						<!-- circular arrows: out of date, re-run to refresh -->
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" /></svg>
						stale
					</span>
				{:else if notRunThisSession}
					<!-- Quieter than stale: the cell's saved output is from a PREVIOUS
					     kernel session, so nothing it defines exists in the kernel now. -->
					<span
						class="ml-2 inline-flex items-center gap-1 text-[11px] font-medium text-base-content/40"
						data-testid="not-run-badge"
						data-stale-state="not_run"
						title="This cell has not run in the current kernel session — its saved output is from a previous session."
					>
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 8v4" /><path d="M12 16h.01" /></svg>
						not run
					</span>
				{/if}
				{#if mainDropped}
					<!-- A `.mojo` export drops every exported cell's top-level `def main()`
					     but the LAST one's, because a Mojo module can define main only once
					     ($lib/mojoExport). The user has to see that on the CELL, while
					     editing - not only after opening the generated file - so this rides
					     the same always-visible toolbar row the stale chip does, which is
					     also the one thing a fully collapsed cell keeps on screen.

					     Warning-hued ICON, `base-content` copy: `text-warning` as body text
					     measures ~2:1 on the light card, so the hue carries the signal and
					     the words stay readable (the Git panel's own rule). The visible text
					     states WHAT, the title states WHY - the stale chip's split, and the
					     one wording ($lib/mojoExport's MAIN_DROPPED_REASON) that the
					     notebook-level hazard and any future surface also read. -->
					<span
						class="ml-2 inline-flex items-center gap-1 rounded bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-base-content/80"
						data-testid="main-dropped-badge"
						title={MAIN_DROPPED_REASON}
					>
						<svg class="h-3 w-3 text-warning" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>
						{MAIN_DROPPED_BADGE}
					</span>
				{/if}
				{#if otherModule?.error}
					<!-- A `#| export <module>` cell that goes into NO module: nothing owns
					     that module, it cannot be resolved, or this is not a Python
					     notebook. Same shape and colour rule as the badges beside it: the
					     text says WHAT, the title says WHY and what to change. -->
					<span
						class="ml-2 inline-flex items-center gap-1 rounded bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-base-content/80"
						data-testid="export-other-refused-badge"
						title={otherModule.error}
					>
						<svg class="h-3 w-3 text-warning" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>
						{otherModule.module} not exported
					</span>
				{/if}
				{#if rustDrop && rustDropText}
					<!-- What a `.rs` export leaves out of this exported cell: its statements
					     (only the main cell's go inside `fn main()`) or its own `fn main()`
					     (the generated one replaces it). Same shape and colour rule as the
					     Mojo badge above; the visible text says WHAT, the title says WHY. -->
					<span
						class="ml-2 inline-flex items-center gap-1 rounded bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-base-content/80"
						data-testid="rust-export-dropped-badge"
						title={rustDropReason(rustDrop, rustMainIsMarked)}
					>
						<svg class="h-3 w-3 text-warning" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>
						{rustDropText}
					</span>
				{/if}
			</div>
			<!-- Collapsed-only: a one-line source preview, so a stack of collapsed cells
			     is readable rather than a column of identical chrome. Rendered ONLY while
			     collapsed, so the expanded toolbar's layout is untouched; it is the flex
			     item that gives way (`flex-1 min-w-0`), so it truncates instead of pushing
			     the controls at either end out of the card. -->
			{#if cellCollapsed}
				<span
					class="mx-2 min-w-0 flex-1 truncate text-[11px] text-base-content/45 {isMarkdown ? '' : 'font-mono'}"
					data-testid="collapsed-preview"
					title={collapsePreview}
				>
					{collapsePreview}
				</span>
			{/if}
			<div class="ml-auto flex items-center gap-1">
				<!-- Mode indicator for the selected cell: pencil = edit, dot = command.
				     EVERY cell reserves its width, and both labels share one grid cell, so
				     the row is as wide selected or not, in either mode. Before, only the
				     selected cell had the badge, and in a row that just fit, it pushed the
				     right-hand group onto a second line. A click on another cell then moved
				     the selection on mouse down, the row lost that line, everything below
				     moved up 24px before mouse up, and the browser dropped the click. -->
				<span
					class="mr-1 grid justify-items-end text-[10px] font-medium uppercase tracking-wide {!active ? 'invisible' : editing ? 'text-success' : 'text-info'}"
					data-testid={active ? 'cell-mode' : undefined}
					data-mode={active ? keyMode : undefined}
					title={!active ? undefined : editing ? 'Edit mode - Esc for command mode' : 'Command mode - Enter to edit'}
					aria-hidden={active ? undefined : 'true'}
				>
					<span class="col-start-1 row-start-1 flex items-center gap-1 {editing ? '' : 'invisible'}">
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
						edit
					</span>
					<span class="col-start-1 row-start-1 flex items-center gap-1 {editing ? 'invisible' : ''}">
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="12" r="6" /></svg>
						cmd
					</span>
				</span>
				<!-- Insert a fresh code cell directly above / below this one. The per-cell
				     analogue of the hover-between "+" and the `a`/`b` shortcuts; all three
				     go through the one positional-insert path. Deliberately HARDWIRED to
				     'code' - these are the one-click fast path, like `a`/`b`; a typed
				     insert (markdown/chat) lives in the hover-between strip and the bottom
				     add row, so a type picker here would only slow the frequent action. -->
				<button class="btn btn-ghost btn-xs btn-square text-base-content/50 hover:text-base-content/80" onclick={() => onInsertCell('above', cell.id, 'code')} title="Insert cell above (a)" aria-label="Insert cell above" data-testid="cell-insert-above">
					<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16" /><path d="M12 10v9" /><path d="M8 14h8" /></svg>
				</button>
				<button class="btn btn-ghost btn-xs btn-square text-base-content/50 hover:text-base-content/80" onclick={() => onInsertCell('below', cell.id, 'code')} title="Insert cell below (b)" aria-label="Insert cell below" data-testid="cell-insert-below">
					<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19h16" /><path d="M12 5v9" /><path d="M8 10h8" /></svg>
				</button>
				<!-- Every cell — the imports cell included — moves freely now. -->
				<button class="btn btn-ghost btn-xs btn-square" onclick={() => onMove(cell.id, 'up')} disabled={index === 0} title="Move up" aria-label="Move cell up" data-testid="move-up">
					<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6" /></svg>
				</button>
				<button class="btn btn-ghost btn-xs btn-square" onclick={() => onMove(cell.id, 'down')} disabled={index === count - 1} title="Move down" aria-label="Move cell down" data-testid="move-down">
					<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
				</button>
				{#if isRunnable}
					<!-- Cell-actions menu: hide/show this code cell's input, and (for a plain
					     Python code cell) designate it the imports cell. Export and
					     hide-from-agent are NOT duplicated here - both are toggles reached
					     repeatedly, so they live in the row itself; leaving a copy behind would
					     be two controls for one fact. What stays is what is reached rarely
					     (designating the imports cell) or is already a whole-notebook default
					     with a per-cell override (hide code). -->
					<button
						bind:this={roleBtnEl}
						class="btn btn-ghost btn-xs btn-square {isImports || codeHidden ? 'text-primary' : 'text-base-content/50 hover:text-base-content/80'}"
						onclick={openRoleMenu}
						title="Cell actions"
						aria-label="Cell actions"
						data-testid="cell-actions"
					>
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="12" cy="19" r="1.7" /></svg>
					</button>
					<div
						bind:this={roleMenuEl}
						popover="auto"
						class="m-0 rounded-box border border-base-300 bg-base-100 p-1 text-sm shadow-lg"
						style="position: fixed; inset: auto; margin: 0;"
						data-testid="cell-actions-menu"
					>
						<div class="flex w-56 flex-col gap-0.5">
							<!-- Hide/show the code input (report view). Available on any code cell
							     (Python or SQL); markdown cells have no code to hide. -->
							<button
								class="flex items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-base-200 {codeHidden ? 'text-base-content' : 'text-primary'}"
								onclick={toggleHideInput}
								data-testid="toggle-hide-input"
							>
								{#if codeHidden}
									<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></svg>
									<span>Show code</span>
								{:else}
									<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" /><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" /><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" /><line x1="2" y1="2" x2="22" y2="22" /></svg>
									<span>Hide code</span>
								{/if}
							</button>
							{#if canBeImports}
							<button
								class="flex items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-base-200 {importsStranded ? 'text-base-content/50' : isImports ? 'text-base-content' : 'text-primary'}"
								onclick={toggleImportsRole}
								title={importsStranded ? IMPORTS_ROLE_STRANDED_TITLE : undefined}
								data-imports-stranded={importsStranded ? 'true' : undefined}
								data-testid="toggle-imports-role"
							>
								<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" /></svg>
								<span>{isImports ? 'Unmark as imports cell' : 'Mark as imports cell'}</span>
							</button>
							{/if}
						</div>
					</div>
				{/if}
				<button class="btn btn-ghost btn-xs btn-square text-error/70 hover:text-error" onclick={() => onDelete(cell.id)} disabled={count === 1} title="Delete cell" aria-label="Delete cell" data-testid="delete">
					<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m-1 0v14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V6" /></svg>
				</button>
				<!-- Far-right slot: running indicator, queue position (code), or the
				     cell-type toggle. -->
				<span class="ml-1 flex min-w-[76px] items-center justify-end gap-1">
					{#if showRunning}
						<span class="flex items-center gap-1 text-[11px] text-warning" data-testid="running-indicator">
							<span class="loading loading-spinner loading-xs"></span> running
							<!-- Live elapsed, ticking once a second. The slot is `justify-end`, so this
							     group grows LEFTWARD and every control before it (delete, the ⋮ menu)
							     moves as the digits do: measured in a browser, an UNRESERVED clock shifts
							     them 7px at 9s → 10s — inside the first ten seconds of every run — and
							     34px over an hour. A reserved, `tabular-nums` box holds them dead still
							     from `0s` through `9m 59s` (the row's own slack absorbs the little past
							     that). Reserving it HERE rather than on the whole group is what keeps the
							     spinner and the word still too: only the digits move, inside their own
							     box. Left-aligned so the number reads with its label and the slack falls
							     before the stop button — a control boundary — rather than splitting the
							     phrase. -->
							{#if elapsedText}
								<span class="min-w-[2.75rem] text-left tabular-nums" data-testid="running-elapsed">{elapsedText}</span>
							{/if}
						</span>
						<!-- Stop control: interrupts this notebook's kernel (KeyboardInterrupt),
						     which halts its currently-executing cell. Same handler as the
						     Kernels sidebar's Interrupt button; shown only while running. A
						     chat cell holds no kernel, so `interruptKernel` also aborts this
						     notebook's live chat runs - which signals each run's whole process
						     group (see `signalRunTree` in chat/claude-cli.ts). -->
						<button
							class="btn btn-ghost btn-xs h-5 min-h-0 w-5 p-0 text-error hover:bg-error/10 hover:text-error"
							onclick={() => onInterrupt?.()}
							title="Interrupt kernel"
							aria-label="Interrupt kernel"
							data-testid="cell-interrupt"
						>
							<svg class="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" /></svg>
						</button>
					{:else if isQueued}
						<!-- Two-tone, like the run-meta badge beside it: the clock carries the
						     kernel's `warning` hue (tying it to the running indicator), the label
						     stays on `base-content` so it is legible on a light theme, where a
						     dimmed `warning` washes out to nearly nothing. -->
						<span
							class="flex items-center gap-1 text-[11px] text-base-content/70"
							data-testid="queued-indicator"
							data-queue-position={queuedPosition}
							title={`Waiting for this notebook's kernel — ${queuedPosition === 1 ? 'next to run' : `${queuedPosition! - 1} run${queuedPosition === 2 ? '' : 's'} ahead`}`}
						>
							<!-- clock: waiting, not working -->
							<svg class="h-3 w-3 text-warning" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
							queued · {queuedPosition}
						</span>
					{:else}
						<button
							bind:this={typeBtnEl}
							class="btn btn-ghost btn-xs flex h-5 min-h-0 items-center gap-0.5 px-1.5 font-mono text-[11px] font-normal text-base-content/40 hover:text-base-content/80"
							onclick={openTypeMenu}
							title="Change cell type (Python · SQL · Mojo · Chat · Markdown · Raw)"
							data-testid="type-toggle"
						>
							{typeLabel}
							<svg class="h-2.5 w-2.5 opacity-70" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
						</button>
						<!-- Popover (top layer, so the card's overflow-hidden never clips it).
							 The popover element must NOT carry a `display` (no `menu`/`flex`
							 class): a `display` rule overrides the UA
							 `[popover]:not(:popover-open){display:none}` and the menu renders
							 open on every cell. Layout lives on the inner wrapper below. -->
						<div
							bind:this={typeMenuEl}
							popover="auto"
							class="m-0 rounded-box border border-base-300 bg-base-100 p-1 text-sm shadow-lg"
							style="position: fixed; inset: auto; margin: 0;"
							data-testid="type-menu"
						>
							<div class="flex w-36 flex-col gap-0.5">
								{#each typeOptions as opt}
									<button
										class="flex items-center justify-between rounded px-2 py-1 text-left hover:bg-base-200 {logicalType === opt.v ? 'font-semibold text-primary' : 'text-base-content'}"
										onclick={() => chooseType(opt.v)}
										data-testid="type-option-{opt.v}"
										aria-current={logicalType === opt.v}
									>
										<span>{opt.label}</span>
										<span class="font-mono text-[10px] text-base-content/40">{opt.hint}</span>
									</button>
								{/each}
							</div>
						</div>
					{/if}
				</span>
			</div>
		</div>

		<!-- Rendered markdown (double-click or the edit button to edit). Every heading
		     carries its own fold chevron - a cell may hold several headings, and each
		     one owns the section that runs until the next same-or-higher heading,
		     wherever that lives. A folded heading keeps its own line (tinted, with a
		     hidden-cell count) so a collapsed section reads as collapsed at a glance;
		     its body and everything under it disappears. `segHidden` is what an OUTER
		     fold hides inside this cell. -->
		<!-- A FULL COLLAPSE hides every block below the toolbar, by one of two
		     mechanisms, chosen per block rather than uniformly: a block whose content is
		     purely derived (this one, the show-code bar) is dropped from the DOM with
		     `{#if}`, so a collapsed cell costs nothing to render; a block holding view
		     state a re-mount would reset - the editor (CodeMirror's cursor, undo and
		     scroll) and the output (a DataFrame grid's sort/filter/page, an image's
		     fit-to-width, an HtmlOutput iframe that would RELOAD) - is merely
		     `display:none`, so expanding gives back exactly what was collapsed. -->
		{#if isMarkdown && mode === 'rendered' && !cellCollapsed}
			<div
				class="cellar-md px-4 py-3"
				data-testid="markdown-rendered"
				role="button"
				tabindex="0"
				title="Double-click to edit"
				ondblclick={enterEditFromRendered}
				onkeydown={(e) => (e.key === 'Enter' ? enterEditFromRendered(e) : null)}
			>
				{#if hasMarkdown}
					{#each segments as seg (seg.index)}
						{#if seg.level != null && !segHidden.headings.has(seg.index)}
							{@const folded = foldedIds.has(seg.key)}
							{@const hiddenCount = foldCounts[seg.key] ?? 0}
							<div
								class="md-heading -mx-1.5 flex items-center gap-1 rounded px-1.5 {folded ? 'bg-base-200/80 ring-1 ring-base-300' : ''}"
								data-testid="heading-row"
								data-folded={folded ? 'true' : undefined}
							>
								<button
									class="shrink-0 text-base-content/40 hover:text-base-content"
									onclick={(e) => {
										e.stopPropagation();
										onToggleFold?.(seg.key);
									}}
									ondblclick={(e) => e.stopPropagation()}
									title={folded ? 'Expand section' : 'Collapse section'}
									aria-label={folded ? 'Expand section' : 'Collapse section'}
									aria-expanded={!folded}
									data-testid="fold-toggle"
									data-fold-key={seg.key}
									data-folded={folded ? 'true' : undefined}
								>
									<svg class="h-3.5 w-3.5 transition-transform {folded ? '-rotate-90' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
								</button>
								<div class="min-w-0 flex-1">{@html seg.headingHtml}</div>
								{#if folded}
									<span class="shrink-0 whitespace-nowrap rounded bg-base-300/70 px-1.5 py-0.5 text-[11px] font-normal text-base-content/60" data-testid="fold-hidden-count">
										…{hiddenCount > 0 ? ` ${hiddenCount} ${hiddenCount === 1 ? 'cell' : 'cells'} hidden` : ''}
									</span>
								{/if}
							</div>
						{/if}
						{#if seg.bodyHtml && !segHidden.bodies.has(seg.index)}
							<div class="md-body">{@html seg.bodyHtml}</div>
						{/if}
					{/each}
				{:else}
					<span class="text-base-content/30">Empty markdown cell - double-click to edit</span>
				{/if}
			</div>
		{/if}

		<!-- "Changed on server" affordance: a remote (agent / other-tab) edit
		     arrived while you were editing this cell, so it was held back rather
		     than clobbering your typing. Load applies it to the editor.

		     Collapse-guarded like every sibling block below the toolbar: a collapsed
		     cell is strictly the toolbar row, which is what makes the header-only
		     `COLLAPSED_CELL_PX` the window plans against true - a banner rendering
		     there would overflow that estimate AND offer a Load button acting on an
		     editor the user cannot see. Hiding it is safe because it holds no state:
		     the stash lives in `remoteChanged`/`pendingRemoteSource`, which collapse
		     never touches, so expanding shows the same banner and a teardown still
		     hands the marker back (see the destroy handler). The `{#if}` form is
		     right for the same reason `markdown-rendered` and `show-code` use it -
		     the content is purely derived, so a re-mount resets nothing. -->
		{#if remoteChanged && !cellCollapsed}
			<div class="flex items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-3 py-1 text-[11px] text-warning" data-testid="remote-changed">
				<span>Changed on server while you were editing.</span>
				<button class="btn btn-ghost btn-xs h-5 min-h-0 px-2 text-warning hover:bg-warning/20" onclick={loadRemote} data-testid="remote-changed-load">Load</button>
			</div>
		{/if}

		<!-- "Show code" affordance: replaces the editor when a code cell's input is
		     hidden (per-cell choice or the notebook-wide report view). A slim,
		     discoverable bar; clicking reveals the editor in place. The output below
		     (and the toolbar's run controls / run-status) stay visible. -->
		{#if codeHidden && !cellCollapsed}
			<button
				class="flex w-full items-center gap-1.5 border-b border-base-300 bg-base-200/40 px-3 py-1 text-left text-[11px] text-base-content/45 transition-colors hover:bg-base-200/80 hover:text-base-content/70"
				onclick={toggleHideInput}
				title="Show code input"
				data-testid="show-code"
				aria-expanded="false"
			>
				<svg class="h-3 w-3 shrink-0 -rotate-90" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
				<svg class="h-3 w-3 shrink-0 opacity-70" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 18 6-6-6-6" /><path d="m8 6-6 6 6 6" /></svg>
				<span class="font-medium">show code</span>
			</button>
		{/if}

		<!-- Editor (hidden while a markdown cell shows its rendered view, or when a
		     code cell's input is hidden as a report view). A code editor can be
		     collapsed to a fixed-height scroll box (mirrors the scrollable-outputs
		     toggle); the choice is persisted runtime-only. A markdown edit view keeps
		     its original cap unchanged. -->
		<div class="relative {(isMarkdown && mode === 'rendered') || codeHidden || cellCollapsed ? 'hidden' : ''}">
			{#if canCollapse}
				<!-- Collapse-editor toggle (mirrors the "Enable Scrolling for Outputs" control). -->
				<button
					class="btn btn-ghost btn-xs absolute top-1 z-10 h-5 min-h-0 gap-1 px-1.5 text-[10px] font-normal text-base-content/40 hover:text-base-content/80"
					style:right={scrollbarClearRight(editorScrollbarW)}
					onclick={toggleEditorCollapsed}
					title={collapsed ? 'Expand editor (show full height)' : 'Collapse editor (contract to a fixed height)'}
					data-testid="editor-collapse-toggle"
					aria-pressed={collapsed}
				>
					{#if collapsed}
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 15l5 5 5-5M7 9l5-5 5 5" /></svg>
						expand
					{:else}
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 8l-5-5-5 5M17 16l-5 5-5-5" /></svg>
						collapse
					{/if}
				</button>
			{/if}
			<!-- The height-clamp / overflow box wraps BOTH the CodeMirror mount and the
			     static stand-in, so `measureEditor` (which reads its scrollHeight) and
			     the collapse cap apply whether or not an editor has been built. The CM
			     mount is a zero-height empty div until `buildEditor()` fills it; the
			     static render is shown until then, sitting flush at the box's top so a
			     click's coordinates map onto the editor that replaces it. -->
			<div
				bind:this={scrollBoxEl}
				aria-label="cell source"
				class="overflow-auto {isMarkdown ? 'max-h-96' : collapsed ? 'max-h-[36rem]' : ''}"
				data-testid="editor-scroll"
				data-collapsed={collapsed ? 'true' : undefined}
			>
				<div bind:this={editorEl}></div>
				{#if !editorBuilt}
					<!-- `overflow-anchor: none`: the stand-in must never be the pane's
					     scroll anchor. `buildEditor()` puts the editor ABOVE it, so for one
					     layout the box holds both renders. If the anchor was a static line
					     (the cell's top scrolled out above the pane), Chrome moved the pane
					     down by the editor's height to keep that line in place. The stand-in
					     then left the DOM, and the view sat on a later cell. -->
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div onpointerdown={summonEditorAt} style:overflow-anchor="none" data-testid="static-code">
						<StaticCode source={liveSource} lang={staticLang} {debugLine} />
					</div>
				{/if}
			</div>
		</div>

		<!-- Output (code cells only) -->
		<!-- Room for the scroll toggle, which floats over the output's top-right
		     corner. Floated INSIDE the first text block, so only its first line wraps
		     around the toggle and every other line keeps the full width. Empty and
		     aria-hidden, so it adds nothing to the text a reader or a copy sees. -->
		{#snippet chipClearance()}<span class="float-right h-4 w-16" aria-hidden="true" data-testid="output-toggle-clearance"></span>{/snippet}
		{#if isRunnable && outputs.length}
			<div class="relative border-t border-base-300 bg-(--cellar-surface-output) {cellCollapsed ? 'hidden' : ''}" data-testid="output">
				<!-- Scroll-outputs toggle (Jupyter "Enable Scrolling for Outputs"). The
				     DataFrame grid and a full-size image own their own scroll, so the
				     toggle is hidden for them. -->
				{#if !ownsScroll}
				<button
					class="btn btn-ghost btn-xs absolute top-1 z-10 h-5 min-h-0 gap-1 px-1.5 text-[10px] font-normal text-base-content/40 hover:text-base-content/80"
					style:right={scrollbarClearRight(outputScrollbarW)}
					onclick={toggleScrolled}
					title={scrolled ? 'Expand output (show full height)' : 'Scroll output (contract to a fixed height)'}
					data-testid="output-scroll-toggle"
					aria-pressed={scrolled}
				>
					{#if scrolled}
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 15l5 5 5-5M7 9l5-5 5 5" /></svg>
						expand
					{:else}
						<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 8l-5-5-5 5M17 16l-5 5-5-5" /></svg>
						scroll
					{/if}
				</button>
				{/if}
				<div bind:this={outputScrollEl} class="{scrolled ? 'max-h-[22rem] overflow-y-auto' : ''}" data-testid="output-scroll" data-scrolled={scrolled ? 'true' : undefined}>
					<div bind:this={outputInner} class="space-y-0.5 py-2">
						{#each outputs as o, i}
							{#if o.dataframe}
								<div class="px-3 py-1" data-testid="output-dataframe">
									<DataFrameGrid payload={o.dataframe} />
								</div>
							{:else if o.widget != null}
								<div class="px-3 py-1" data-testid="output-widget">
									<WidgetOutput modelId={o.widget} />
								</div>
							{:else if o.plotly}
								<div class="px-3 py-1" data-testid="output-plotly-wrap">
									<PlotlyOutput figure={o.plotly} />
								</div>
							{:else if o.html != null}
								<div class="px-3 py-1" data-testid="output-html-wrap">
									<HtmlOutput html={o.html} />
								</div>
							{:else if o.image}
								{@const full = fullImages.has(i)}
								<div
									class="px-3 py-1 {full ? 'max-h-[80vh] overflow-auto' : ''}"
									data-testid="output-image-wrap"
									data-fullsize={full ? 'true' : undefined}
								>
									<img
										class="{full ? 'max-w-none' : 'max-w-full'}"
										src={o.image}
										alt="cell image output"
										data-testid="output-image"
										title={full ? 'Double-click to fit to width' : 'Double-click for full size'}
										ondblclick={() => toggleFullImage(i)}
									/>
								</div>
							{:else if o.markdownHtml != null}
								<!-- A chat reply / Markdown() display: rendered prose, same
								     container class as a rendered markdown cell. -->
								<div class="cellar-md px-3 py-2" data-testid="output-markdown">
									{@html o.markdownHtml}
								</div>
							{:else if o.segments}
								{#each o.segments as seg, si}
									{#if seg.type === 'table'}
										<div class="cellar-output-table overflow-x-auto px-3 py-1" data-testid="output-table">{@html seg.html}</div>
									{:else if seg.text.trim()}
										<pre class="overflow-x-auto whitespace-pre-wrap break-words border-l-2 py-1 pl-3 font-mono text-sm {toneClass[o.tone]}">{#if i === 0 && si === 0 && !ownsScroll}{@render chipClearance()}{/if}{seg.text}</pre>
									{/if}
								{/each}
							{:else}
								<pre class="overflow-x-auto whitespace-pre-wrap break-words border-l-2 py-1 pl-3 font-mono text-sm {toneClass[o.tone]}">{#if i === 0 && !ownsScroll}{@render chipClearance()}{/if}{o.text}</pre>
							{/if}
						{/each}
					</div>
				</div>
			</div>
		{/if}
		{#if showStdin && !cellCollapsed && onAnswerInput}
			<!-- The kernel waits for a line from this cell (input(), getpass, pdb).
			     Under the output, so the prompt sits right after what it follows. -->
			<StdinPanel input={stdinInput} debug={debugState} paused={debugPaused} onAnswer={onAnswerInput} />
		{/if}
	</div>
</div>
