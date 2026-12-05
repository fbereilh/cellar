// The one source of truth for notebook keyboard shortcuts.
//
// Every keystroke the notebook reacts to is declared once in DEFAULT_SHORTCUTS
// and dispatched from a single mode-aware handler (`LiveNotebook.onKeydown`),
// so the Settings panel can list (and rebind) exactly what the notebook
// actually does. Nothing else may bind a notebook key: adding a shortcut means
// adding a registry entry plus an action in LiveNotebook's `actions` map.
//
// A few SHELL-level chords are declared here too and dispatched elsewhere,
// because they must fire with no notebook focused: `command-palette`,
// `save-notebook`, `open-find` and `jump-to-running-cell` from `+page.svelte`'s
// window handler, and `move-tab-left`/`move-tab-right` from the focused tab in
// `Navbar.svelte`.
// They are still declared HERE so Settings lists and rebinds them like any other
// shortcut - the registry stays the one source of truth even where the
// dispatcher is not LiveNotebook's.
//
// Modes mirror Jupyter:
//   'edit'    - the cell's CodeMirror editor has focus; you are typing.
//   'command' - a cell is selected but not focused; keystrokes are commands.
//   'global'  - fires in both modes.
//
// A binding is a *chord* string: modifiers in the canonical order
// `Mod-Ctrl/Meta-Alt-Shift-<key>`, where `Mod` is ⌘ on macOS and Ctrl
// elsewhere, and `<key>` is a lowercased single character or a DOM key name
// (`Enter`, `Escape`, `ArrowUp`, …). This is deliberately CodeMirror's chord
// syntax, so a binding reads the same wherever it is used.
//
// A binding may also be a *sequence* of chords separated by a space (`d d`,
// Jupyter's delete-cell). The dispatcher holds the leading chords as a pending
// prefix for `SEQUENCE_TIMEOUT_MS` and fires only on the full match; a lone `d`
// times out and does nothing. Sequences of any length work, so Jupyter's `i i`
// and `0 0` can be added later without touching this file.

import { browser } from '$app/environment';

const STORAGE_KEY = 'cellar-shortcuts';

export const isMac = browser && /Mac|iP(hone|ad|od)/.test(navigator.platform || navigator.userAgent);

/** How long the dispatcher waits for the next chord of a key sequence. */
export const SEQUENCE_TIMEOUT_MS = 600;

/** The chords of a binding: `'d d'` → `['d','d']`; `'Shift-Enter'` → `['Shift-Enter']`. */
export function chordSequence(binding: string): string[] {
	return binding.split(' ').filter(Boolean);
}

// JupyterLab spells the split-cell binding `Ctrl Shift -` on every platform, so
// it names the physical Ctrl key - which is `Ctrl` in our chord vocabulary on
// macOS (where `Mod` is ⌘) and `Mod` everywhere else.
const SPLIT_CELL_CHORD = isMac ? 'Ctrl-Shift--' : 'Mod-Shift--';

/** The three Jupyter-style modes a binding can be active in. */
export type ShortcutMode = 'command' | 'edit' | 'global';

/** One declared keyboard shortcut in the registry. */
export interface Shortcut {
	id: string;
	keys: string[];
	mode: ShortcutMode;
	description: string;
	category: string;
}

/** A shortcut resolved through the store: defaults with any user rebinding applied. */
export type EffectiveShortcut = Shortcut & { customized: boolean };

export const DEFAULT_SHORTCUTS: Shortcut[] = [
	// ---- Application -------------------------------------------------------
	{
		id: 'command-palette',
		keys: ['Mod-k'],
		mode: 'global',
		category: 'Application',
		description: 'Open the command palette'
	},
	{
		// Owned by the shell (`+page.svelte`), not by any one view, and it answers
		// for BOTH tab kinds: the active notebook (flush pending edits) or the
		// active file tab (save the file). The id stays `save-notebook` so an
		// existing user rebinding keeps working.
		id: 'save-notebook',
		keys: ['Mod-s'],
		mode: 'global',
		category: 'Application',
		description: 'Save the active tab (notebook or file)'
	},
	{
		// The find-bar's entry points. `Mod-f` (Ctrl/Cmd+F) is the primary one: P5
		// intercepts the browser's native find and opens cellar Search instead (the
		// shell `preventDefault`s it and, when the bar is already open, re-seeds
		// rather than closing). `Mod-Shift-f` is the original find-in-files-style
		// chord, kept so the bar still opens even if a user rebinds `Mod-f` away.
		id: 'open-find',
		keys: ['Mod-f', 'Mod-Shift-f'],
		mode: 'global',
		category: 'Application',
		description: 'Find in notebook (floating find bar)'
	},
	{
		// The keyboard route to the tab strip's run spinner. That spinner is a
		// control INSIDE a tab and is deliberately out of the document's Tab order
		// (the roving-tabindex pattern buys the strip exactly one Tab stop), so
		// without a chord of its own "jump to the running cell" would be reachable
		// by pointer only.
		//
		// Dispatched by `+page.svelte`'s window handler, like the palette and save,
		// so it fires with NO tab and no notebook focused - it acts on the notebook
		// that is BUSY, not on whatever has focus, which is exactly why it cannot be
		// a focused-tab binding the way the reorder chords are. With nothing running
		// it takes no keystroke at all.
		//
		// `Mod-Shift-Enter` reads as the companion of `Mod-Enter` (run this cell):
		// same key, one modifier further, "show me the cell that IS running". It
		// carries a real modifier, so it shadows no typable character in edit mode.
		id: 'jump-to-running-cell',
		keys: ['Mod-Shift-Enter'],
		mode: 'global',
		category: 'Application',
		description: 'Jump to the running cell'
	},
	{
		// Reorder the open-file tab strip without a pointer. Dispatched by
		// `Navbar.svelte` from the FOCUSED TAB's own keydown, not by a window
		// handler: the gate is then structural - the event target IS the tab - so
		// these chords can only fire while a tab has focus and can never shadow a
		// notebook binding. Deliberately the horizontal echo of `move-cell-up`/
		// `move-cell-down`, so `Mod-Shift-<arrow>` reads as "move the focused
		// thing" everywhere in the app.
		id: 'move-tab-left',
		keys: ['Mod-Shift-ArrowLeft'],
		mode: 'global',
		category: 'Application',
		description: 'Move the focused tab one place left'
	},
	{
		id: 'move-tab-right',
		keys: ['Mod-Shift-ArrowRight'],
		mode: 'global',
		category: 'Application',
		description: 'Move the focused tab one place right'
	},

	// ---- Modes -------------------------------------------------------------
	{
		id: 'command-mode',
		keys: ['Escape', 'Mod-.'],
		mode: 'edit',
		category: 'Modes',
		description: 'Leave the editor and enter command mode'
	},
	{
		id: 'edit-mode',
		keys: ['Enter'],
		mode: 'command',
		category: 'Modes',
		description: 'Edit the selected cell'
	},

	// ---- Running -----------------------------------------------------------
	{
		id: 'run-cell',
		keys: ['Mod-Enter'],
		mode: 'global',
		category: 'Running',
		description: 'Run the selected cell in place'
	},
	{
		id: 'run-advance',
		keys: ['Shift-Enter'],
		mode: 'global',
		category: 'Running',
		description: 'Run the selected cell and advance to the next'
	},
	{
		id: 'run-insert-below',
		keys: ['Alt-Enter'],
		mode: 'global',
		category: 'Running',
		description: 'Run the selected cell and insert a new cell below'
	},

	// ---- Navigation (command mode) -----------------------------------------
	{
		id: 'select-prev',
		keys: ['ArrowUp', 'k'],
		mode: 'command',
		category: 'Navigation',
		description: 'Select the cell above'
	},
	{
		id: 'select-next',
		keys: ['ArrowDown', 'j'],
		mode: 'command',
		category: 'Navigation',
		description: 'Select the cell below'
	},
	// Multi-cell selection. The head moves one cell; the contiguous range from the
	// anchor to the head becomes the selection ($lib/cellSelection). `Shift-j` /
	// `Shift-k` shadow a typable character, but only in command mode - exactly where
	// bare letters belong - so `typingHazards` correctly reports none.
	{
		id: 'extend-select-prev',
		keys: ['Shift-ArrowUp', 'Shift-k'],
		mode: 'command',
		category: 'Navigation',
		description: 'Extend the selection to the cell above'
	},
	{
		id: 'extend-select-next',
		keys: ['Shift-ArrowDown', 'Shift-j'],
		mode: 'command',
		category: 'Navigation',
		description: 'Extend the selection to the cell below'
	},
	{
		id: 'select-all-cells',
		keys: ['Mod-a'],
		mode: 'command',
		category: 'Navigation',
		description: 'Select every cell'
	},
	{
		// Command mode's Escape. `command-mode` also binds Escape but in EDIT mode, and
		// two modes that cannot be active together cannot collide (`modesOverlap`).
		// The action declines the keystroke (returns NOT HANDLED) when there is no
		// multi-selection to collapse, so Escape still reaches the app's other
		// listeners - the notebook dispatcher is a capture-phase window listener.
		id: 'clear-selection',
		keys: ['Escape'],
		mode: 'command',
		category: 'Navigation',
		description: 'Collapse a multi-cell selection to the selected cell'
	},
	{
		id: 'fold-section',
		keys: ['ArrowLeft', 'h'],
		mode: 'command',
		category: 'Navigation',
		description: "Collapse the selected heading's section"
	},
	{
		id: 'unfold-section',
		keys: ['ArrowRight', 'l'],
		mode: 'command',
		category: 'Navigation',
		description: "Expand the selected heading's section"
	},
	{
		id: 'collapse-all-headings',
		keys: ['Shift-ArrowLeft'],
		mode: 'command',
		category: 'Navigation',
		description: 'Collapse every heading section'
	},
	{
		id: 'expand-all-headings',
		keys: ['Shift-ArrowRight'],
		mode: 'command',
		category: 'Navigation',
		description: 'Expand every heading section'
	},

	// ---- Structure ---------------------------------------------------------
	{
		id: 'move-cell-up',
		keys: ['Mod-Shift-ArrowUp'],
		mode: 'global',
		category: 'Structure',
		description: 'Move the selection up'
	},
	{
		id: 'move-cell-down',
		keys: ['Mod-Shift-ArrowDown'],
		mode: 'global',
		category: 'Structure',
		description: 'Move the selection down'
	},
	{
		id: 'insert-above',
		keys: ['a'],
		mode: 'command',
		category: 'Structure',
		description: 'Insert a code cell above'
	},
	{
		id: 'insert-below',
		keys: ['b'],
		mode: 'command',
		category: 'Structure',
		description: 'Insert a code cell below'
	},
	{
		id: 'to-markdown',
		keys: ['m'],
		mode: 'command',
		category: 'Structure',
		description: 'Change the selected cell(s) to Markdown'
	},
	{
		id: 'to-code',
		keys: ['y'],
		mode: 'command',
		category: 'Structure',
		description: 'Change the selected cell(s) to code'
	},
	{
		// Jupyter's own chord for this. A raw cell is verbatim text Cellar never
		// executes or renders (Quarto/nbdev frontmatter, nbconvert directives).
		id: 'to-raw',
		keys: ['r'],
		mode: 'command',
		category: 'Structure',
		description: 'Change the selected cell(s) to raw'
	},
	{
		// The fourth member of the change-type family, and the one with no Jupyter
		// chord to inherit: a chat cell is Cellar's own kind, so the key is a
		// judgement rather than a convention.
		//
		// `t` is the only letter of "chat" still free in command mode - `c` is
		// copy-cell, `h` is fold-section and `a` is insert-above - so it is the one
		// mnemonic choice left. It is also unbound in Jupyter's own command mode,
		// which DOES claim several of the letters Cellar has not taken (`f`,
		// `i i`, `o`, `q`, `s`, `0 0`), so taking `t` forecloses no future parity
		// binding - which is exactly why the other free letters, mnemonic for
		// nothing here, are the worse pick.
		id: 'to-chat',
		keys: ['t'],
		mode: 'command',
		category: 'Structure',
		description: 'Change the selected cell(s) to chat'
	},

	// ---- Editing -----------------------------------------------------------
	{
		id: 'delete-cell',
		keys: ['d d'],
		mode: 'command',
		category: 'Editing',
		description: 'Delete the selected cell(s) (press d twice)'
	},
	{
		id: 'undo-delete',
		keys: ['z'],
		mode: 'command',
		category: 'Editing',
		description: 'Undo the last cell delete'
	},
	{
		id: 'cut-cell',
		keys: ['x'],
		mode: 'command',
		category: 'Editing',
		description: 'Cut the selected cell(s)'
	},
	{
		id: 'copy-cell',
		keys: ['c'],
		mode: 'command',
		category: 'Editing',
		description: 'Copy the selected cell(s)'
	},
	{
		id: 'paste-below',
		keys: ['v'],
		mode: 'command',
		category: 'Editing',
		description: 'Paste the copied cell below'
	},
	{
		id: 'paste-above',
		keys: ['Shift-v'],
		mode: 'command',
		category: 'Editing',
		description: 'Paste the copied cell above'
	},
	{
		id: 'split-cell',
		keys: [SPLIT_CELL_CHORD],
		mode: 'edit',
		category: 'Editing',
		description: 'Split the cell at the cursor'
	},

	// ---- Kernel introspection ----------------------------------------------
	// Both are EDIT-mode by construction - they act on the caret in a cell's
	// editor - and both are declared here rather than as a CodeMirror keymap
	// because that is this repo's one rule for notebook keys (see the header, and
	// the "no keymap here on purpose" note in `Cell.svelte`'s `buildEditor`).
	//
	// Neither shadows a typable character (`typesACharacter` is false for a key
	// name longer than one character), so Settings raises no hazard for them.
	{
		// Jupyter's completion key, and the indent key wherever completion does not
		// apply. It completes only in a plain Python code cell with live-kernel
		// completion, no selection, and something before the caret on its line.
		// Everywhere else it indents: the selected lines, or one indent unit at the
		// caret. Escape, which leaves edit mode, is the keyboard way out of the editor.
		// See `requestCompletion` in `Cell.svelte`.
		id: 'kernel-complete',
		keys: ['Tab'],
		mode: 'edit',
		category: 'Kernel',
		description: 'Complete at the cursor, or indent where there is nothing to complete'
	},
	{
		// Jupyter's docs key: signature + docstring, then the full documentation on a
		// second press. Escape dismisses it, handled by the editor itself exactly as
		// it dismisses the completion popup. Where Tab would indent rather than
		// complete, this dedents instead.
		id: 'kernel-docs',
		keys: ['Shift-Tab'],
		mode: 'edit',
		category: 'Kernel',
		description: 'Show documentation for the object at the cursor, or dedent'
	},
	{
		// TWO entries, one action, deliberately - a binding carries a single `mode`
		// and these differ, so this cannot be one entry with two chords.
		//
		// This is the PRIMARY route: a bare letter in command mode, which is where
		// the user's hands are while READING a reply and hovering a block. It also
		// has to exist because its sibling below is unreachable in one browser -
		// `Mod-Shift-e` is Ctrl+Shift+E on Windows/Linux, which Firefox binds to the
		// Network Monitor, and a devtools chord is not cancellable by page JS. `e` is
		// free in command mode and prefixes no sequence (`d d` is the only one).
		id: 'extract-code-block',
		keys: ['e'],
		mode: 'command',
		category: 'Editing',
		description: 'Extract the hovered code block into a new cell below'
	},
	{
		// The same action, reachable while the caret is inside a cell's EDITOR - the
		// block it acts on is the one under the POINTER (see `$lib/codeBlockExtract`),
		// which is just as likely while typing elsewhere as with a cell merely
		// selected. Modified, so it is no typing hazard in edit mode.
		//
		// Deliberately NOT `Mod-Alt-e`: Option+e is the acute-accent dead key on
		// macOS, the primary platform, and `typingHazards` would not catch it (it only
		// asks whether a chord carries a modifier at all).
		id: 'extract-code-block-anywhere',
		keys: ['Mod-Shift-e'],
		mode: 'global',
		category: 'Editing',
		description: 'Extract the hovered code block, also while typing in a cell'
	},
	{
		// VS Code's Format Document chord, in both modes: while typing it formats the
		// cell being edited, and in command mode it formats every selected Python
		// code cell. On macOS Option changes the character a key types, so the
		// dispatcher reads a letter under Alt from the physical key (`chordFromEvent`).
		id: 'format-cell',
		keys: ['Alt-Shift-f'],
		mode: 'global',
		category: 'Editing',
		description: 'Format the selected Python code cell(s)'
	},

	// ---- Headings ----------------------------------------------------------
	// One command per level, so each is rebindable on its own and the registry
	// keeps its "one id, one command" shape.
	...[1, 2, 3, 4, 5, 6].map(
		(level): Shortcut => ({
			id: `heading-${level}`,
			keys: [String(level)],
			mode: 'command',
			category: 'Headings',
			description: `Make the selected cell a Markdown heading (H${level})`
		})
	)
];

/**
 * The DISPLAY ORDER Settings groups the shortcut list by.
 *
 * It is a hand-written order rather than a derived one because the order is a
 * judgement (Application first, Headings last), not a fact about the data - but it
 * must never be the thing that decides WHETHER a shortcut is listed. Read directly,
 * a category absent from here was silently dropped from Settings, which is how a
 * whole group of shortcuts became unlistable AND unrebindable while the keys
 * themselves worked. `shortcutCategories()` is what every reader must use.
 */
export const CATEGORY_ORDER = ['Application', 'Modes', 'Running', 'Kernel', 'Navigation', 'Structure', 'Editing', 'Headings'];

/**
 * Every category present in `shortcuts`, in `CATEGORY_ORDER` where that names one
 * and appended in first-seen order where it does not.
 *
 * Fail-safe by construction: adding a shortcut in a NEW category lists it (at the
 * end) instead of hiding it, so forgetting to touch the order above costs
 * placement rather than the whole group. The invariant is pinned by test, which is
 * what keeps "at the end" from quietly becoming the permanent home of a group that
 * deserves a place in the order.
 */
export function shortcutCategories(list: readonly Shortcut[]): string[] {
	const present = new Set(list.map((s) => s.category));
	const ordered = CATEGORY_ORDER.filter((c) => present.has(c));
	const rest = [...present].filter((c) => !CATEGORY_ORDER.includes(c));
	return [...ordered, ...rest];
}


export const MODE_LABEL: Record<ShortcutMode, string> = {
	command: 'Command mode',
	edit: 'Edit mode',
	global: 'Anywhere'
};

// ---- Chords ----------------------------------------------------------------

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Dead']);

/** DOM key → the canonical chord token for it. */
function normKey(key: string): string {
	if (key === ' ' || key === 'Spacebar') return 'Space';
	// A printable character is stored lowercase so `Shift-a` (not `Shift-A`) is
	// the single spelling of that chord, whatever the keyboard reports.
	return key.length === 1 ? key.toLowerCase() : key;
}

// Physical keys whose character changes under Shift. A *command* chord names the
// unshifted key (`Ctrl-Shift--`, exactly as JupyterLab writes it), but the
// browser reports `e.key === '_'` for that keystroke - so when Shift is held
// together with a real modifier, the key token comes from the physical `e.code`.
// Confined to modifier combinations, it can never affect plain typing.
const SHIFTED_BASE_KEY: Record<string, string> = { Minus: '-' };

/**
 * On macOS Option turns a letter key into another character (Option+Shift+F
 * types `Ï`), so an `Alt-` chord named by its letter could never match. Under
 * Alt the letter comes from the physical key instead, the way the chord names
 * it. Only letters: digits and punctuation keep what the keyboard reports.
 */
function optionLetter(code: string): string | undefined {
	const m = /^Key([A-Z])$/.exec(code ?? '');
	return m ? m[1].toLowerCase() : undefined;
}

/**
 * The chord a keydown event represents, or null when it carries no real key
 * (a bare modifier press, or an IME composition).
 */
export function chordFromEvent(e: KeyboardEvent): string | null {
	if (!e?.key || e.isComposing || MODIFIER_KEYS.has(e.key)) return null;
	const mod = isMac ? e.metaKey : e.ctrlKey;
	const other = isMac ? e.ctrlKey : e.metaKey; // the *non*-primary control key
	const parts = [];
	if (mod) parts.push('Mod');
	if (other) parts.push(isMac ? 'Ctrl' : 'Meta');
	if (e.altKey) parts.push('Alt');
	if (e.shiftKey) parts.push('Shift');
	const base =
		(e.shiftKey && (mod || other || e.altKey) ? SHIFTED_BASE_KEY[e.code] : undefined) ??
		(isMac && e.altKey ? optionLetter(e.code) : undefined);
	parts.push(base ?? normKey(e.key));
	return parts.join('-');
}

/**
 * A chord split into its modifier tokens and its key token.
 * `Mod--` → `{mods:['Mod'], key:'-'}`; `-` → `{mods:[], key:'-'}`; `k` → `{mods:[], key:'k'}`.
 */
export function parseChord(chord: string): { mods: string[]; key: string } {
	const parts = chord.split('-');
	// A trailing '-' key (e.g. `Mod--`, or the bare `-`) leaves an empty last part.
	const key = parts.pop() || '-';
	return { mods: parts.filter(Boolean), key };
}

/**
 * True when a binding starts with a keystroke that would otherwise type a
 * character into a text editor. Binding one to a shortcut that fires outside
 * command mode makes that character untypable in every cell. Settings warns
 * loudly, but still lets the user do it (they may well have remapped the mode
 * keys to suit). Only the *first* chord matters: it is the one the dispatcher
 * swallows unconditionally, whether or not the sequence goes on to complete.
 */
export function typesACharacter(binding: string): boolean {
	const first = chordSequence(binding)[0];
	if (!first) return false;
	const { mods, key } = parseChord(first);
	if (mods.some((m) => m !== 'Shift')) return false; // Shift-a still types "A"
	return key.length === 1 || key === 'Space';
}

/** The bindings of `shortcut` that shadow a typable character (empty when none). */
export function typingHazards(shortcut: Shortcut): string[] {
	if (shortcut.mode === 'command') return []; // command mode is exactly where bare letters belong
	return shortcut.keys.filter(typesACharacter);
}

const MAC_MODS: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃', Meta: '⌘' };
const PC_MODS: Record<string, string> = { Mod: 'Ctrl', Shift: 'Shift', Alt: 'Alt', Ctrl: 'Ctrl', Meta: 'Win' };
const KEY_LABELS: Record<string, string> = {
	Enter: '⏎',
	Escape: 'Esc',
	ArrowUp: '↑',
	ArrowDown: '↓',
	ArrowLeft: '←',
	ArrowRight: '→',
	Backspace: '⌫',
	Delete: 'Del',
	Tab: '⇥'
};

/** One chord's display tokens: `Shift-Enter` → ['⇧','⏎']. */
function tokensOfChord(chord: string): string[] {
	const labels = isMac ? MAC_MODS : PC_MODS;
	const { mods, key } = parseChord(chord);
	return [...mods.map((m) => labels[m] ?? m), KEY_LABELS[key] ?? key];
}

/** A binding as display tokens, one per `<kbd>`: `d d` → ['d','d']. */
export function chordTokens(binding: string): string[] {
	return chordSequence(binding).flatMap(tokensOfChord);
}

/** A binding as one readable string, for titles and aria labels. */
export function formatChord(binding: string): string {
	return chordSequence(binding)
		.map((c) => tokensOfChord(c).join(isMac ? '' : '+'))
		.join(' ');
}

/** Two shortcuts can collide only when their modes can be active together. */
export function modesOverlap(a: ShortcutMode, b: ShortcutMode): boolean {
	return a === b || a === 'global' || b === 'global';
}

/**
 * True when two bindings cannot coexist: they are identical, or one is the
 * prefix of the other's sequence (`d` would fire before `d d` ever completes).
 */
export function bindingsCollide(a: string, b: string): boolean {
	return a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
}

// ---- Store -----------------------------------------------------------------

// User rebindings, merged over the defaults and persisted to localStorage:
// `{ [shortcutId]: string[] }`. Only ids present here are customized, so a
// later change to a default binding reaches every user who never touched it.
class ShortcutStore {
	overrides = $state<Record<string, string[]>>({});

	/** The effective shortcut list: defaults with any user rebinding applied. */
	get list(): EffectiveShortcut[] {
		return DEFAULT_SHORTCUTS.map((s) => {
			const custom = this.overrides[s.id];
			return { ...s, keys: custom ?? s.keys, customized: !!custom };
		});
	}

	/** Shortcut ids whose bindings collide with another shortcut in the same mode. */
	get conflicts(): Set<string> {
		const bad = new Set<string>();
		const all = this.list;
		for (let i = 0; i < all.length; i++) {
			for (let j = i + 1; j < all.length; j++) {
				if (!modesOverlap(all[i].mode, all[j].mode)) continue;
				if (all[i].keys.some((k) => all[j].keys.some((o) => bindingsCollide(k, o)))) {
					bad.add(all[i].id);
					bad.add(all[j].id);
				}
			}
		}
		return bad;
	}

	/** Every shortcut active in `mode` (its own, plus the global ones). */
	#active(mode: ShortcutMode): EffectiveShortcut[] {
		return this.list.filter((s) => s.mode === 'global' || s.mode === mode);
	}

	/** The shortcut `binding` (a chord, or a whole chord sequence) triggers in `mode`. */
	lookup(mode: ShortcutMode, binding: string): EffectiveShortcut | undefined {
		return this.#active(mode).find((s) => s.keys.includes(binding));
	}

	/**
	 * True when `chords` is the start of some longer sequence bound in `mode` -
	 * i.e. the dispatcher should hold them and wait for the next keystroke.
	 */
	isPrefix(mode: ShortcutMode, chords: string[]): boolean {
		const prefix = `${chords.join(' ')} `;
		return this.#active(mode).some((s) => s.keys.some((k) => k.startsWith(prefix)));
	}

	/** Every shortcut (other than `id`) already bound to `chord` in an overlapping mode. */
	conflictsFor(id: string, chord: string): EffectiveShortcut[] {
		const self = this.list.find((s) => s.id === id);
		if (!self) return [];
		return this.list.filter((s) => s.id !== id && modesOverlap(s.mode, self.mode) && s.keys.some((k) => bindingsCollide(k, chord)));
	}

	/** Rebind the binding at `index` of shortcut `id` to `chord`. */
	rebind(id: string, index: number, chord: string): void {
		const current = this.list.find((s) => s.id === id);
		if (!current) return;
		const keys = [...current.keys];
		if (keys.includes(chord) && keys[index] !== chord) return; // already one of this shortcut's own bindings
		keys[index] = chord;
		this.overrides = { ...this.overrides, [id]: keys };
		this.#save();
	}

	reset(id: string): void {
		const { [id]: _dropped, ...rest } = this.overrides;
		this.overrides = rest;
		this.#save();
	}

	resetAll() {
		this.overrides = {};
		this.#save();
	}

	load(): void {
		if (!browser) return;
		try {
			const raw = localStorage.getItem(STORAGE_KEY);
			const parsed: unknown = raw ? JSON.parse(raw) : {};
			// Drop entries for shortcuts that no longer exist, and any malformed value.
			const known = new Set(DEFAULT_SHORTCUTS.map((s) => s.id));
			const next: Record<string, string[]> = {};
			for (const [id, keys] of Object.entries(parsed as Record<string, unknown>)) {
				if (known.has(id) && Array.isArray(keys) && keys.length > 0 && keys.every((k) => typeof k === 'string' && k)) {
					next[id] = keys as string[];
				}
			}
			this.overrides = next;
		} catch {
			this.overrides = {};
		}
	}

	#save(): void {
		if (!browser) return;
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(this.overrides));
		} catch {}
	}
}

export const shortcuts = new ShortcutStore();
shortcuts.load();
