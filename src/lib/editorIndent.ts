/**
 * Tab and Shift+Tab as indent keys, shared by every code editor in the app:
 * notebook cells (through the notebook's `kernel-complete` / `kernel-docs`
 * actions) and the file editor tab (through its own CodeMirror keymap).
 *
 * The rule follows Jupyter's: with a selection, Tab indents and Shift+Tab dedents
 * every line the selection touches. With no selection, Tab inserts one indent unit
 * at the caret and Shift+Tab dedents the caret's line. Python, Mojo and Rust use
 * four spaces (`FOUR_SPACE_INDENT`), every other language keeps CodeMirror's
 * default unit.
 *
 * A view that cannot be edited answers NOT HANDLED, so Tab keeps its browser
 * meaning there and still moves focus on.
 */
import { indentLess, indentMore } from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';
import { EditorSelection, type EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

/** The indent unit for Python and the languages that follow its convention. */
export const FOUR_SPACE_INDENT: Extension = indentUnit.of('    ');

/** True when any selection range covers at least one character. */
export function hasSelection(state: EditorState): boolean {
	return state.selection.ranges.some((r) => !r.empty);
}

function editable(view: EditorView): boolean {
	return !view.state.readOnly && view.state.facet(EditorView.editable);
}

/**
 * Tab: indent the selected lines, or insert one indent unit at each caret.
 * Returns false when the view cannot be edited.
 */
export function indentAtCaret(view: EditorView): boolean {
	if (!editable(view)) return false;
	if (hasSelection(view.state)) return indentMore(view);
	const unit = view.state.facet(indentUnit);
	view.dispatch(
		view.state.changeByRange((range) => ({
			changes: { from: range.from, insert: unit },
			range: EditorSelection.cursor(range.from + unit.length)
		})),
		{ scrollIntoView: true, userEvent: 'input.indent' }
	);
	return true;
}

/**
 * Shift+Tab: dedent the caret's line, or every selected line.
 * Returns false when the view cannot be edited.
 */
export function dedentLines(view: EditorView): boolean {
	if (!editable(view)) return false;
	return indentLess(view);
}
