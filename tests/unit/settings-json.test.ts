import { describe, it, expect } from 'vitest';
import {
	SETTINGS,
	THEME_KEY,
	lineColumn,
	pickSettings,
	sameSettings,
	settingKeys,
	settingsDocument,
	settingsPatch,
	validateSettingsJson,
	type SettingsJsonResult
} from '../../src/lib/settingsJson';
import { CHAT_MODEL_KEY, CHAT_WEB_SEARCH_KEY } from '../../src/lib/chatCell';
import { CUSTOM_INSTRUCTIONS_CHAT_KEY, CUSTOM_INSTRUCTIONS_MAX_CHARS } from '../../src/lib/customInstructions';
import { UPLOAD_POSTFIX_KEY, UPLOAD_PREFIX_DEFAULT_KEY, UPLOAD_PREFIX_KEY } from '../../src/lib/uploadDefaults';
import { VIRTUALIZE_PREF_KEY } from '../../src/lib/virtualizePref';
import { TREE_AUTO_REVEAL_KEY } from '../../src/lib/treeExpansion';

/**
 * **Settings as JSON: the registry, the strict parser and the validator**
 * (`$lib/settingsJson.ts`).
 *
 * A save is refused, never repaired: invalid JSON, an unknown key or a wrong
 * value type yields NO values at all, so the caller cannot write part of a
 * document. Every problem carries the line and column the person must fix.
 */

function errorsOf(r: SettingsJsonResult) {
	if (r.ok) throw new Error('expected a refusal, got values ' + JSON.stringify(r.values));
	return r.errors;
}

describe('the registry', () => {
	it('lists each key once, in one scope', () => {
		const keys = SETTINGS.map((s) => s.key);
		expect(new Set(keys).size).toBe(keys.length);
		for (const k of settingKeys('user')) expect(settingKeys('project')).not.toContain(k);
	});

	it('keeps layout state out', () => {
		const all = SETTINGS.map((s) => s.key);
		for (const uiKey of ['cellar-sidebar-width', 'cellar-sidebar-order', 'cellar-logs-open', 'cellar-tabs:/ws']) {
			expect(all).not.toContain(uiKey);
		}
	});
});

describe('settingsDocument', () => {
	it('shows only the setting keys of its scope, in registry order', () => {
		const stored = {
			'cellar-sidebar-width': 300,
			[VIRTUALIZE_PREF_KEY]: false,
			[THEME_KEY]: 'cellar-light',
			[CHAT_MODEL_KEY]: 'opus'
		};
		expect(settingsDocument('project', stored)).toBe(
			`{\n  "${THEME_KEY}": "cellar-light",\n  "${VIRTUALIZE_PREF_KEY}": false\n}\n`
		);
		expect(settingsDocument('user', stored)).toBe(`{\n  "${CHAT_MODEL_KEY}": "opus"\n}\n`);
	});

	it('is {} for a store with no settings', () => {
		expect(settingsDocument('user', { 'cellar-sidebar-open': {} })).toBe('{}\n');
	});
});

describe('settingsPatch', () => {
	it('sets present keys and deletes absent ones, and only setting keys', () => {
		const patch = settingsPatch('project', { [THEME_KEY]: 'dim' });
		expect(patch[THEME_KEY]).toBe('dim');
		expect(patch[VIRTUALIZE_PREF_KEY]).toBeNull();
		expect(Object.keys(patch).sort()).toEqual(settingKeys('project').sort());
	});
});

describe('sameSettings', () => {
	it('ignores key order and compares values', () => {
		expect(sameSettings({ a: 1, b: true }, { b: true, a: 1 })).toBe(true);
		expect(sameSettings({ a: 1 }, { a: 2 })).toBe(false);
		expect(sameSettings({ a: 1 }, { a: 1, b: 2 })).toBe(false);
	});
});

describe('validateSettingsJson: accepted documents', () => {
	it('returns exactly the values written', () => {
		const text = `{\n  "${THEME_KEY}": "cellar-light",\n  "${VIRTUALIZE_PREF_KEY}": false\n}\n`;
		expect(validateSettingsJson('project', text)).toEqual({
			ok: true,
			values: { [THEME_KEY]: 'cellar-light', [VIRTUALIZE_PREF_KEY]: false }
		});
	});

	it('accepts an empty object, whitespace and a byte order mark', () => {
		expect(validateSettingsJson('user', '{}')).toEqual({ ok: true, values: {} });
		expect(validateSettingsJson('user', '﻿ \n{ }\n\n')).toEqual({ ok: true, values: {} });
	});

	it('decodes string escapes the way JSON.parse does', () => {
		const value = 'line one\nline "two" é \\ /';
		const text = JSON.stringify({ [CUSTOM_INSTRUCTIONS_CHAT_KEY]: value }, null, 2);
		const r = validateSettingsJson('user', text);
		expect(r).toEqual({ ok: true, values: { [CUSTOM_INSTRUCTIONS_CHAT_KEY]: value } });
	});

	it('accepts text at the length limit', () => {
		const text = JSON.stringify({ [CUSTOM_INSTRUCTIONS_CHAT_KEY]: 'x'.repeat(CUSTOM_INSTRUCTIONS_MAX_CHARS) });
		expect(validateSettingsJson('user', text).ok).toBe(true);
	});

	it('accepts an upload prefix with date tokens', () => {
		const text = JSON.stringify({ [UPLOAD_PREFIX_DEFAULT_KEY]: '{YYYY}-{MM}_' });
		expect(validateSettingsJson('user', text).ok).toBe(true);
	});

	it('accepts this project\'s upload affixes, keeping "" as an answer', () => {
		const text = JSON.stringify({ [UPLOAD_PREFIX_KEY]: '{YYYY}-{MM}_', [UPLOAD_POSTFIX_KEY]: '' });
		const r = validateSettingsJson('project', text);
		expect(r.ok && r.values).toEqual({ 'cellar-databricks-upload-prefix': '{YYYY}-{MM}_', 'cellar-databricks-upload-postfix': '' });
	});
});

describe('validateSettingsJson: refused documents', () => {
	it('locates a missing comma at the next key', () => {
		const text = `{\n  "${THEME_KEY}": "dim"\n  "${VIRTUALIZE_PREF_KEY}": true\n}`;
		const [e] = errorsOf(validateSettingsJson('project', text));
		expect(e.line).toBe(3);
		expect(e.column).toBe(3);
		expect(e.message).toBe(`Invalid JSON: Expected "," or "}" after the value of "${THEME_KEY}" but found """.`);
	});

	it('names a trailing comma', () => {
		const text = `{\n  "${THEME_KEY}": "dim",\n}`;
		const [e] = errorsOf(validateSettingsJson('project', text));
		expect(e.message).toContain('Remove the comma before "}"');
		expect(e.line).toBe(2);
	});

	it('refuses comments, since the file is plain JSON', () => {
		const text = `{\n  // my theme\n  "${THEME_KEY}": "dim"\n}`;
		const [e] = errorsOf(validateSettingsJson('project', text));
		expect(e.message).toContain('Comments are not allowed');
		expect([e.line, e.column]).toEqual([2, 3]);
	});

	it('refuses single quotes, an unclosed string and a raw line break in a string', () => {
		expect(errorsOf(validateSettingsJson('project', `{'${THEME_KEY}': 'dim'}`))[0].message).toContain('double quotes');
		expect(errorsOf(validateSettingsJson('project', `{"${THEME_KEY}": "dim}`))[0].message).toContain('never closed');
		expect(errorsOf(validateSettingsJson('project', `{"${THEME_KEY}": "di\nm"}`))[0].message).toContain('cannot span lines');
	});

	it('refuses a key written twice, at the second one', () => {
		const text = `{\n  "${THEME_KEY}": "dim",\n  "${THEME_KEY}": "cellar-light"\n}`;
		const [e] = errorsOf(validateSettingsJson('project', text));
		expect(e.message).toBe(`Invalid JSON: "${THEME_KEY}" appears more than once.`);
		expect(e.line).toBe(3);
	});

	it('refuses an empty document and anything after the object', () => {
		expect(errorsOf(validateSettingsJson('user', '  '))[0].message).toContain('empty');
		expect(errorsOf(validateSettingsJson('user', '{} {}'))[0].message).toContain('after the end of the JSON');
	});

	it('refuses a document that is not an object', () => {
		const [e] = errorsOf(validateSettingsJson('user', '[1, 2]'));
		expect(e.message).toContain('must be a JSON object');
		expect(e.message).toContain('not a list');
	});

	it('refuses an unknown key and lists the valid ones', () => {
		const text = `{\n  "cellar-theem": "dim"\n}`;
		const [e] = errorsOf(validateSettingsJson('project', text));
		expect(e.message).toContain('Unknown setting "cellar-theem"');
		expect(e.message).toContain(THEME_KEY);
		expect([e.line, e.column]).toEqual([2, 3]);
		expect(text.slice(e.from, e.to)).toBe('"cellar-theem"');
	});

	it('refuses layout state, which is not a setting', () => {
		const [e] = errorsOf(validateSettingsJson('project', '{"cellar-sidebar-width": 300}'));
		expect(e.message).toContain('Unknown setting "cellar-sidebar-width"');
	});

	it('names the other file for a key of the other scope', () => {
		const [e] = errorsOf(validateSettingsJson('user', `{"${THEME_KEY}": "dim"}`));
		expect(e.message).toBe(`"${THEME_KEY}" is a project setting. Move it to the project settings.json.`);
	});

	it('refuses a wrong type and locates the value', () => {
		const text = `{\n  "${CHAT_WEB_SEARCH_KEY}": "yes"\n}`;
		const [e] = errorsOf(validateSettingsJson('user', text));
		expect(e.message).toBe(`"${CHAT_WEB_SEARCH_KEY}" must be true or false, not the text "yes".`);
		expect(text.slice(e.from, e.to)).toBe('"yes"');
		expect(e.line).toBe(2);
	});

	it('refuses null rather than reading it as "unset"', () => {
		const [e] = errorsOf(validateSettingsJson('user', `{"${TREE_AUTO_REVEAL_KEY}": null}`));
		expect(e.message).toContain('cannot be null. Delete the line to use the default.');
	});

	it('refuses a value outside a closed list and names the allowed ones', () => {
		const [e] = errorsOf(validateSettingsJson('user', `{"${CHAT_MODEL_KEY}": "gpt"}`));
		expect(e.message).toBe(`"${CHAT_MODEL_KEY}" must be one of "haiku", "sonnet", "opus", "fable", not the text "gpt".`);
	});

	it('refuses a number or a nested value where text belongs', () => {
		expect(errorsOf(validateSettingsJson('project', `{"${THEME_KEY}": 1}`))[0].message).toContain('not the number 1');
		expect(errorsOf(validateSettingsJson('project', `{"${THEME_KEY}": {"a": 1}}`))[0].message).toContain('not an object');
	});

	it('refuses text past the length limit', () => {
		const text = JSON.stringify({ [CUSTOM_INSTRUCTIONS_CHAT_KEY]: 'x'.repeat(CUSTOM_INSTRUCTIONS_MAX_CHARS + 1) });
		const [e] = errorsOf(validateSettingsJson('user', text));
		expect(e.message).toContain('4,001 characters long. The limit is 4,000.');
	});

	it('refuses an upload prefix with a path separator', () => {
		const [e] = errorsOf(validateSettingsJson('user', JSON.stringify({ [UPLOAD_PREFIX_DEFAULT_KEY]: 'a/b' })));
		expect(e.message).toContain('a Databricks file name cannot hold');
	});

	it('refuses a separator in the user default and the project affix alike', () => {
		for (const [scope, key] of [
			['user', UPLOAD_PREFIX_DEFAULT_KEY],
			['project', UPLOAD_PREFIX_KEY]
		] as const) {
			for (const bad of ['team/', 'a\\b', 'x\u0007']) {
				const [e] = errorsOf(validateSettingsJson(scope, JSON.stringify({ [key]: bad })));
				expect(e.message).toContain('a Databricks file name cannot hold');
			}
		}
	});

	it('refuses a project upload affix with a separator', () => {
		const [e] = errorsOf(validateSettingsJson('project', JSON.stringify({ [UPLOAD_POSTFIX_KEY]: '_a\\b' })));
		expect(e.message).toContain('a Databricks file name cannot hold');
	});

	it('names the project file for a project upload affix put in the user document', () => {
		const [e] = errorsOf(validateSettingsJson('user', JSON.stringify({ [UPLOAD_PREFIX_KEY]: 'x_' })));
		expect(e.message).toBe('"cellar-databricks-upload-prefix" is a project setting. Move it to the project settings.json.');
	});

	it('reports every problem at once and yields no values', () => {
		const text = `{\n  "${CHAT_WEB_SEARCH_KEY}": 1,\n  "${CHAT_MODEL_KEY}": "opus",\n  "nope": true\n}`;
		const r = validateSettingsJson('user', text);
		expect(r.ok).toBe(false);
		expect('values' in r).toBe(false);
		expect(errorsOf(r).map((e) => e.line)).toEqual([2, 4]);
	});
});

describe('the parser agrees with JSON.parse on what it accepts', () => {
	const samples = [
		'{}',
		'{"a": 1}',
		'{"a": [1, 2.5, -3e2, true, false, null, "x"]}',
		'{"a": {"b": {"c": []}}}',
		'{"a": "\\u00e9\\t\\"q\\""}',
		' { "a" : -0.5E-3 } '
	];
	for (const text of samples) {
		it(text, () => {
			const r = validateSettingsJson('user', text);
			// Unknown keys are refused, but only for being unknown: never a syntax error.
			if (!r.ok) for (const e of r.errors) expect(e.message).not.toContain('Invalid JSON');
			expect(() => JSON.parse(text)).not.toThrow();
		});
	}

	for (const text of ['{"a": 01}', '{"a": .5}', '{"a": -}', '{"a": tru}', '{"a": "\\x"}', '{"a" 1}', '{a: 1}']) {
		it(`refuses ${text} like JSON.parse`, () => {
			expect(() => JSON.parse(text)).toThrow();
			expect(errorsOf(validateSettingsJson('user', text))[0].message).toContain('Invalid JSON');
		});
	}
});

describe('lineColumn', () => {
	it('is 1-based', () => {
		expect(lineColumn('ab\ncd', 0)).toEqual({ line: 1, column: 1 });
		expect(lineColumn('ab\ncd', 4)).toEqual({ line: 2, column: 2 });
	});
});

describe('pickSettings', () => {
	it('keeps only own setting keys', () => {
		expect(pickSettings('user', { [CHAT_MODEL_KEY]: 'opus', other: 1 })).toEqual({ [CHAT_MODEL_KEY]: 'opus' });
	});
});
