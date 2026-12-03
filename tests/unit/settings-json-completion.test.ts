import { describe, it, expect } from 'vitest';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { settingsKeyCompletions } from '../../src/lib/settingsJsonCompletion';
import { CHAT_MODEL_KEY, CHAT_WEB_SEARCH_KEY } from '../../src/lib/chatCell';
import { THEME_KEY } from '../../src/lib/settingsJson';
import { UPLOAD_PREFIX_DEFAULT_KEY, UPLOAD_PREFIX_KEY } from '../../src/lib/uploadDefaults';
import { hydrateUserSettings } from '../../src/lib/userSettings';

/**
 * **Key completion in a settings.json tab** (`$lib/settingsJsonCompletion.ts`).
 * A quote where a property name belongs offers the settings of that scope not
 * yet written, and accepting one inserts the key with its default value.
 */

/** Run the source with the caret at `|` in `doc`. */
function complete(scope: 'user' | 'project', doc: string): CompletionResult | null {
	const pos = doc.indexOf('|');
	const state = EditorState.create({ doc: doc.replace('|', '') });
	const result = settingsKeyCompletions(scope)(new CompletionContext(state, pos, false));
	return result as CompletionResult | null;
}

describe('settingsKeyCompletions', () => {
	it('offers the scope’s keys after an opening quote, replacing the auto-closed quote', () => {
		const r = complete('user', '{\n  "cellar-ch|"\n}');
		expect(r).not.toBeNull();
		const labels = r!.options.map((o) => o.label);
		expect(labels).toContain(CHAT_MODEL_KEY);
		expect(labels).not.toContain(THEME_KEY);
		// The filter text is what follows the quote, so the range stops at the caret.
		expect(r!.from).toBe('{\n  "'.length);
		expect(r!.to ?? r!.from + 'cellar-ch'.length).toBe('{\n  "cellar-ch'.length);
	});

	it('inserts the key and its default value over the auto-closed quote', () => {
		const doc = '{\n  "cellar-ch"\n}';
		// The apply function only reads `state` and calls `dispatch`, so a stand-in
		// view is enough and needs no DOM.
		const stand = {
			state: EditorState.create({ doc }),
			dispatch(spec: TransactionSpec) {
				stand.state = stand.state.update(spec).state;
			}
		};
		const view = stand as unknown as EditorView;
		const from = '{\n  "'.length;
		const r = complete('user', '{\n  "cellar-ch|"\n}')!;
		const model = r.options.find((o) => o.label === CHAT_MODEL_KEY)!;
		(model.apply as (v: EditorView, c: typeof model, f: number, t: number) => void)(view, model, from, from + 'cellar-ch'.length);
		expect(view.state.doc.toString()).toBe(`{\n  "${CHAT_MODEL_KEY}": "sonnet"\n}`);
	});

	it('fills a project upload affix with the current user default, so accepting it changes nothing', () => {
		const insert = () => {
			const doc = '{\n  "cellar-databricks-upload-pre"\n}';
			const stand = {
				state: EditorState.create({ doc }),
				dispatch(spec: TransactionSpec) {
					stand.state = stand.state.update(spec).state;
				}
			};
			const view = stand as unknown as EditorView;
			const from = '{\n  "'.length;
			const r = complete('project', '{\n  "cellar-databricks-upload-pre|"\n}')!;
			const opt = r.options.find((o) => o.label === UPLOAD_PREFIX_KEY)!;
			(opt.apply as (v: EditorView, c: typeof opt, f: number, t: number) => void)(
				view,
				opt,
				from,
				from + 'cellar-databricks-upload-pre'.length
			);
			return view.state.doc.toString();
		};
		hydrateUserSettings({ [UPLOAD_PREFIX_DEFAULT_KEY]: 'team_' });
		expect(insert()).toBe(`{\n  "${UPLOAD_PREFIX_KEY}": "team_"\n}`);
		hydrateUserSettings({});
		expect(insert()).toBe(`{\n  "${UPLOAD_PREFIX_KEY}": ""\n}`);
	});

	it('leaves out keys already in the document', () => {
		const r = complete('user', `{\n  "${CHAT_WEB_SEARCH_KEY}": true,\n  "|"\n}`);
		expect(r!.options.map((o) => o.label)).not.toContain(CHAT_WEB_SEARCH_KEY);
	});

	it('offers nothing in a value position', () => {
		expect(complete('project', `{\n  "${THEME_KEY}": "|"\n}`)).toBeNull();
	});
});
