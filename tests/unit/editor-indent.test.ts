// @vitest-environment jsdom
/**
 * Tab and Shift+Tab as indent keys (`editorIndent.ts`), driven against a REAL
 * `EditorView` in jsdom. Whether the notebook routes the key here at all is an
 * e2e question (`tests/e2e/kernel-introspection.spec.ts`).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { EditorSelection, EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { FOUR_SPACE_INDENT, dedentLines, hasSelection, indentAtCaret } from '../../src/lib/editorIndent';

const views: EditorView[] = [];
afterEach(() => {
	for (const v of views.splice(0)) v.destroy();
});

function mount(doc: string, selection: EditorSelection, extensions: Extension[] = [FOUR_SPACE_INDENT]) {
	const view = new EditorView({ state: EditorState.create({ doc, selection, extensions }) });
	views.push(view);
	return view;
}

describe('indentAtCaret (Tab)', () => {
	it('inserts one four-space unit at an empty caret and moves the caret past it', () => {
		const view = mount('def f():\nx = 1', EditorSelection.single(9));
		expect(indentAtCaret(view)).toBe(true);
		expect(view.state.doc.toString()).toBe('def f():\n    x = 1');
		expect(view.state.selection.main.head).toBe(13);
	});

	it("uses the editor's own unit where no four-space unit is set", () => {
		const view = mount('- item', EditorSelection.single(0), []);
		indentAtCaret(view);
		expect(view.state.doc.toString()).toBe('  - item');
	});

	it('indents every line a multi-line selection touches, without replacing the text', () => {
		const view = mount('a = 1\nb = 2\nc = 3', EditorSelection.single(2, 9));
		expect(indentAtCaret(view)).toBe(true);
		expect(view.state.doc.toString()).toBe('    a = 1\n    b = 2\nc = 3');
	});

	it('declines in a read-only view, so the browser keeps Tab', () => {
		const view = mount('x', EditorSelection.single(0), [FOUR_SPACE_INDENT, EditorState.readOnly.of(true)]);
		expect(indentAtCaret(view)).toBe(false);
		expect(view.state.doc.toString()).toBe('x');
	});

	it('declines in a view that is not editable', () => {
		const view = mount('x', EditorSelection.single(0), [FOUR_SPACE_INDENT, EditorView.editable.of(false)]);
		expect(indentAtCaret(view)).toBe(false);
	});
});

describe('dedentLines (Shift+Tab)', () => {
	it("dedents the caret's line by one unit", () => {
		const view = mount('if x:\n        y', EditorSelection.single(14));
		expect(dedentLines(view)).toBe(true);
		expect(view.state.doc.toString()).toBe('if x:\n    y');
	});

	it('dedents every selected line', () => {
		const view = mount('    a\n    b', EditorSelection.single(0, 11));
		dedentLines(view);
		expect(view.state.doc.toString()).toBe('a\nb');
	});

	it('declines in a read-only view', () => {
		const view = mount('    x', EditorSelection.single(4), [FOUR_SPACE_INDENT, EditorState.readOnly.of(true)]);
		expect(dedentLines(view)).toBe(false);
	});
});

describe('hasSelection', () => {
	it('is false for carets and true once any range covers text', () => {
		expect(hasSelection(EditorState.create({ doc: 'ab', selection: EditorSelection.single(1) }))).toBe(false);
		expect(hasSelection(EditorState.create({ doc: 'ab', selection: EditorSelection.single(0, 1) }))).toBe(true);
	});
});
