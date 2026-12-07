/**
 * CodeMirror decoration for the line pdb is paused on, in the running cell's
 * built editor. The static stand-in (`StaticCode.svelte`) paints the same
 * `cellar-debug-line` class, so the highlight looks the same whether or not the
 * cell's editor has been built. Styled in app.css (`--cellar-debug-line`).
 *
 * Driven by {@link setDebugLine}: a 1-based line number, or null to clear. A line
 * past the end of the document (the cell was edited while paused) paints nothing.
 */
import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';

export const setDebugLine = StateEffect.define<number | null>();

const lineDeco = Decoration.line({ class: 'cellar-debug-line', attributes: { 'data-testid': 'debug-line' } });

const debugLineField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(deco, tr) {
		let next: number | null | undefined;
		for (const e of tr.effects) if (e.is(setDebugLine)) next = e.value;
		if (next === undefined) return deco.map(tr.changes);
		if (next === null || next < 1 || next > tr.state.doc.lines) return Decoration.none;
		return Decoration.set([lineDeco.range(tr.state.doc.line(next).from)]);
	},
	provide: (f) => EditorView.decorations.from(f)
});

/** The extension a cell editor installs once; `setDebugLine` drives it. */
export const cmDebugLine: Extension = debugLineField;
