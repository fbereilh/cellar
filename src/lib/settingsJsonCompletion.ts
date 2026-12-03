/**
 * Key completion for a settings.json tab: typing a quote where a property name
 * belongs offers the settings of that scope not yet in the document, each with
 * its type, description and default. Accepting one inserts the key and its
 * default value, like VS Code's settings.json. A project key that overrides a
 * user default gets the current user default, so accepting it changes nothing.
 */

import { pickedCompletion, type Completion, type CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import { settingsFor, type SettingDef, type SettingsScope } from '$lib/settingsJson';
import { getUserSettingText } from '$lib/userSettings';

/** Default value text inserted after a completed key. */
function valueSnippet(def: SettingDef): string {
	if (def.type === 'boolean') return def.default === 'true' ? 'true' : 'false';
	if (def.values) return def.default.startsWith('"') ? def.default : `"${def.values[0]}"`;
	if (def.userDefaultKey) return JSON.stringify(getUserSettingText(def.userDefaultKey));
	return '""';
}

function presentKeys(text: string): Set<string> {
	const out = new Set<string>();
	for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"\s*:/g)) out.add(m[1]);
	return out;
}

/**
 * Insert `key": value`, also replacing the closing quote the editor added after
 * the opening one. That quote cannot sit inside the result's range: the range
 * is also the text the options are filtered by.
 */
function applyKey(text: string) {
	return (view: EditorView, completion: Completion, from: number, to: number) => {
		const end = view.state.sliceDoc(to, to + 1) === '"' ? to + 1 : to;
		view.dispatch({
			changes: { from, to: end, insert: text },
			selection: { anchor: from + text.length },
			annotations: pickedCompletion.of(completion),
			userEvent: 'input.complete',
			scrollIntoView: true
		});
	};
}

export function settingsKeyCompletions(scope: SettingsScope): CompletionSource {
	return (ctx: CompletionContext): CompletionResult | null => {
		const typed = ctx.matchBefore(/"[A-Za-z0-9-]*/);
		if (!typed) return null;
		// A property name follows "{" or ",". Anywhere else the quote opens a value.
		const before = ctx.state.sliceDoc(0, typed.from).trimEnd();
		if (!before.endsWith('{') && !before.endsWith(',')) return null;
		const have = presentKeys(ctx.state.doc.toString());
		const options = settingsFor(scope)
			.filter((d) => !have.has(d.key))
			.map((d) => ({
				label: d.key,
				detail: d.values ? d.values.map((v) => `"${v}"`).join(' | ') : d.type,
				info: `${d.description} Default: ${d.default}.`,
				apply: applyKey(`${d.key}": ${valueSnippet(d)}`),
				type: 'property'
			}));
		if (!options.length) return null;
		return {
			// After the opening quote, so the typed letters filter the labels.
			from: typed.from + 1,
			options,
			validFor: /^[A-Za-z0-9-]*$/
		};
	};
}
