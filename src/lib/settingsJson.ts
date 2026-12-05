/**
 * Settings as JSON: the registry of what a settings.json may hold, the strict
 * parser and validator a save goes through, and the document a tab shows.
 *
 * Browser-safe and pure, so the server (which validates every save) and the
 * editor tab (which offers key completion) read one list.
 *
 * The JSON keys ARE the store keys. The user document is the setting keys of
 * `~/.cellar/settings.json`, and the project document is the setting keys of
 * `<workspace>/.cellar/ui-state.json`. A key belongs here when a settings
 * control edits it (the Settings modal, or the Databricks panel's per-project
 * upload affixes), so the JSON and that control are two views of the same values.
 * Everything else in those files is UI state (tabs, widths, folds, section
 * order) and never appears in a document.
 */

import { CHAT_LEARNING_MODE_KEY, CHAT_MODEL_DEFAULT, CHAT_MODEL_KEY, CHAT_MODELS, CHAT_OTHER_NOTEBOOKS_KEY, CHAT_WEB_SEARCH_KEY, CHAT_WORKSPACE_READS_KEY } from '$lib/chatCell';
import {
	CUSTOM_INSTRUCTIONS_CHAT_KEY,
	CUSTOM_INSTRUCTIONS_MAX_CHARS,
	CUSTOM_INSTRUCTIONS_MCP_KEY,
	CUSTOM_INSTRUCTIONS_MERGED_KEY,
	CUSTOM_INSTRUCTIONS_SHARED_KEY
} from '$lib/customInstructions';
import { isStorableAffix } from '$lib/databricksUploadName';
import { FORMAT_ON_RUN_KEY, FORMATTER_DEFAULT, FORMATTER_KEY, FORMATTERS } from '$lib/formatSettings';
import { WORKTREE_AGENT_CONFIG_KEY } from '$lib/notebookRoot';
import { TREE_AUTO_REVEAL_KEY } from '$lib/treeExpansion';
import { UPLOAD_POSTFIX_DEFAULT_KEY, UPLOAD_POSTFIX_KEY, UPLOAD_PREFIX_DEFAULT_KEY, UPLOAD_PREFIX_KEY } from '$lib/uploadDefaults';
import { VIRTUALIZE_PREF_KEY } from '$lib/virtualizePref';

export type SettingsScope = 'user' | 'project';

export const SETTINGS_SCOPES: readonly SettingsScope[] = ['user', 'project'];

/** The theme ids the app ships. The Settings modal's theme buttons use these too. */
export const THEME_KEY = 'cellar-theme';
export const THEME_IDS = ['dim', 'cellar-light'] as const;

/** The code root bar preference. `+page.svelte` reads and writes it. */
export const SHOW_CODE_ROOT_KEY = 'cellar-show-code-root';

export interface SettingDef {
	key: string;
	scope: SettingsScope;
	type: 'boolean' | 'string';
	/** The only strings accepted, when the setting is a choice. */
	values?: readonly string[];
	maxLength?: number;
	/** Extra rule for a string. Returns the reason it is refused, or null. */
	check?: (value: string) => string | null;
	/** What the app does when the key is absent. Shown in completion. */
	default: string;
	/** The user setting whose value applies while this project key is absent. */
	userDefaultKey?: string;
	description: string;
}

function affixCheck(value: string): string | null {
	return isStorableAffix(value)
		? null
		: 'contains a character a Databricks file name cannot hold: "/", "\\" or a control character';
}

/** Every setting a settings.json may hold, in document order. */
export const SETTINGS: readonly SettingDef[] = [
	{
		key: TREE_AUTO_REVEAL_KEY,
		scope: 'user',
		type: 'boolean',
		default: 'true',
		description: 'Reveal the active tab’s file in the file tree.'
	},
	{
		key: UPLOAD_PREFIX_DEFAULT_KEY,
		scope: 'user',
		type: 'string',
		check: affixCheck,
		default: 'none',
		description: 'Default Databricks upload name prefix for projects without their own. Date tokens such as {YYYY} are expanded.'
	},
	{
		key: UPLOAD_POSTFIX_DEFAULT_KEY,
		scope: 'user',
		type: 'string',
		check: affixCheck,
		default: 'none',
		description: 'Default Databricks upload name postfix for projects without their own. Date tokens such as {YYYY} are expanded.'
	},
	{
		key: FORMATTER_KEY,
		scope: 'user',
		type: 'string',
		values: FORMATTERS.map((f) => f.id),
		default: JSON.stringify(FORMATTER_DEFAULT),
		description: 'The formatter for Python code cells. Cellar installs it in its own environment, and it reads the project’s own config.'
	},
	{
		key: FORMAT_ON_RUN_KEY,
		scope: 'user',
		type: 'boolean',
		default: 'false',
		description: 'Format a Python code cell right before it runs.'
	},
	{
		key: CHAT_MODEL_KEY,
		scope: 'user',
		type: 'string',
		values: CHAT_MODELS.map((m) => m.id),
		default: JSON.stringify(CHAT_MODEL_DEFAULT),
		description: 'The model chat cells use.'
	},
	{
		key: CHAT_WEB_SEARCH_KEY,
		scope: 'user',
		type: 'boolean',
		default: 'false',
		description: 'Let chat cells search the web.'
	},
	{
		key: CHAT_WORKSPACE_READS_KEY,
		scope: 'user',
		type: 'boolean',
		default: 'false',
		description: 'Let chat cells read files in the workspace.'
	},
	{
		key: CHAT_OTHER_NOTEBOOKS_KEY,
		scope: 'user',
		type: 'boolean',
		default: 'false',
		description: 'With workspace reads on, also let chat cells read other notebooks.'
	},
	{
		key: CHAT_LEARNING_MODE_KEY,
		scope: 'user',
		type: 'boolean',
		default: 'false',
		description: 'Chat cells teach step by step instead of handing over answers.'
	},
	{
		key: CUSTOM_INSTRUCTIONS_MERGED_KEY,
		scope: 'user',
		type: 'boolean',
		default: 'false',
		description: 'Use one shared custom instruction text for chat cells and MCP agents.'
	},
	{
		key: CUSTOM_INSTRUCTIONS_SHARED_KEY,
		scope: 'user',
		type: 'string',
		maxLength: CUSTOM_INSTRUCTIONS_MAX_CHARS,
		default: 'none',
		description: 'Custom instructions for chat cells and MCP agents, used while merged is true.'
	},
	{
		key: CUSTOM_INSTRUCTIONS_CHAT_KEY,
		scope: 'user',
		type: 'string',
		maxLength: CUSTOM_INSTRUCTIONS_MAX_CHARS,
		default: 'none',
		description: 'Custom instructions for chat cells.'
	},
	{
		key: CUSTOM_INSTRUCTIONS_MCP_KEY,
		scope: 'user',
		type: 'string',
		maxLength: CUSTOM_INSTRUCTIONS_MAX_CHARS,
		default: 'none',
		description: 'Custom instructions for MCP agents.'
	},
	{
		key: THEME_KEY,
		scope: 'project',
		type: 'string',
		values: THEME_IDS,
		default: '"dim"',
		description: 'Color theme: "dim" is dark, "cellar-light" is light.'
	},
	{
		key: VIRTUALIZE_PREF_KEY,
		scope: 'project',
		type: 'boolean',
		default: 'true',
		description: 'Render only the cells near the viewport, for speed in long notebooks.'
	},
	{
		key: SHOW_CODE_ROOT_KEY,
		scope: 'project',
		type: 'boolean',
		default: 'false',
		description: 'Show the code root bar on notebooks without a declared root.'
	},
	{
		key: WORKTREE_AGENT_CONFIG_KEY,
		scope: 'project',
		type: 'boolean',
		default: 'true',
		description: 'Write agent config into an adopted git worktree.'
	},
	{
		key: UPLOAD_PREFIX_KEY,
		scope: 'project',
		type: 'string',
		check: affixCheck,
		default: 'the user default',
		userDefaultKey: UPLOAD_PREFIX_DEFAULT_KEY,
		description: 'This project’s Databricks upload name prefix. Overrides the user default, and "" means no prefix. Date tokens such as {YYYY} are expanded.'
	},
	{
		key: UPLOAD_POSTFIX_KEY,
		scope: 'project',
		type: 'string',
		check: affixCheck,
		default: 'the user default',
		userDefaultKey: UPLOAD_POSTFIX_DEFAULT_KEY,
		description: 'This project’s Databricks upload name postfix. Overrides the user default, and "" means no postfix. Date tokens such as {YYYY} are expanded.'
	}
];

export function settingsFor(scope: SettingsScope): SettingDef[] {
	return SETTINGS.filter((s) => s.scope === scope);
}

/** The keys a document of `scope` holds. */
export function settingKeys(scope: SettingsScope): string[] {
	return settingsFor(scope).map((s) => s.key);
}

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** The settings of `scope` present in a raw store map, in registry order. */
export function pickSettings(scope: SettingsScope, stored: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of settingKeys(scope)) if (hasOwn(stored, key)) out[key] = stored[key];
	return out;
}

/** The text a settings tab shows: the picked settings, two-space JSON, trailing newline. */
export function settingsDocument(scope: SettingsScope, stored: Record<string, unknown>): string {
	return JSON.stringify(pickSettings(scope, stored), null, 2) + '\n';
}

/**
 * The store patch that makes the store's settings of `scope` exactly `values`:
 * each present key is set, and each absent key is deleted (`null`).
 */
export function settingsPatch(scope: SettingsScope, values: Record<string, unknown>): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	for (const key of settingKeys(scope)) patch[key] = hasOwn(values, key) ? values[key] : null;
	return patch;
}

/** Same settings, key order ignored. Values are scalars, so `===` decides. */
export function sameSettings(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
	const ka = Object.keys(a);
	if (ka.length !== Object.keys(b).length) return false;
	return ka.every((k) => hasOwn(b, k) && a[k] === b[k]);
}

// ---- Strict JSON parsing with positions -----------------------------------

/** One problem with a settings document, located in the text. Lines and columns are 1-based. */
export interface SettingsJsonError {
	message: string;
	from: number;
	to: number;
	line: number;
	column: number;
}

export type SettingsJsonResult =
	| { ok: true; values: Record<string, unknown> }
	| { ok: false; errors: SettingsJsonError[] };

interface Entry {
	key: string;
	keyFrom: number;
	keyTo: number;
	value: unknown;
	valueFrom: number;
	valueTo: number;
}

class SyntaxProblem extends Error {
	constructor(
		message: string,
		readonly at: number
	) {
		super(message);
	}
}

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * A strict JSON parser that also reports where each top-level property sits.
 * `JSON.parse` gives no positions for keys and values, keeps the last of two
 * duplicate keys without a word, and words its syntax errors differently per
 * engine. Strings and numbers are still decoded by `JSON.parse`, so their
 * meaning cannot drift from it.
 */
function parseDocument(text: string): { value: unknown; entries: Entry[] | null } {
	let i = 0;

	function ws() {
		while (i < text.length) {
			const c = text[i];
			if (c === ' ' || c === '\t' || c === '\n' || c === '\r') i++;
			else if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
				throw new SyntaxProblem('Comments are not allowed. Settings JSON is plain JSON.', i);
			} else break;
		}
	}

	function describeAt(at: number): string {
		if (at >= text.length) return 'the end of the text';
		const c = text[at];
		return c === '\n' || c === '\r' ? 'a line break' : `"${c}"`;
	}

	function string(): string {
		const start = i;
		i++; // opening quote
		while (i < text.length) {
			const c = text.charCodeAt(i);
			if (c === 0x22) {
				i++;
				return JSON.parse(text.slice(start, i)) as string;
			}
			if (c === 0x5c) {
				const e = text[i + 1];
				if (e === 'u') {
					if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
						throw new SyntaxProblem('A \\u escape needs four hex digits.', i);
					}
					i += 6;
				} else if (e !== undefined && '"\\/bfnrt'.includes(e)) {
					i += 2;
				} else {
					throw new SyntaxProblem(`"\\${e ?? ''}" is not a valid escape in a JSON string.`, i);
				}
				continue;
			}
			if (c < 0x20) {
				throw new SyntaxProblem(
					c === 0x0a || c === 0x0d
						? 'A string cannot span lines. Write a line break as \\n.'
						: 'A string cannot hold a raw control character. Escape it.',
					i
				);
			}
			i++;
		}
		throw new SyntaxProblem('This string is never closed with a double quote.', start);
	}

	function value(): unknown {
		ws();
		const c = text[i];
		if (c === '{') return object(null);
		if (c === '[') {
			i++;
			const out: unknown[] = [];
			ws();
			if (text[i] === ']') {
				i++;
				return out;
			}
			for (;;) {
				out.push(value());
				ws();
				if (text[i] === ',') {
					i++;
					ws();
					if (text[i] === ']') throw new SyntaxProblem('Remove the comma before "]". JSON allows no trailing comma.', i - 1);
					continue;
				}
				if (text[i] === ']') {
					i++;
					return out;
				}
				throw new SyntaxProblem(`Expected "," or "]" but found ${describeAt(i)}.`, i);
			}
		}
		if (c === '"') return string();
		for (const [word, v] of [['true', true], ['false', false], ['null', null]] as const) {
			if (text.startsWith(word, i)) {
				i += word.length;
				return v;
			}
		}
		NUMBER.lastIndex = i;
		const m = NUMBER.exec(text);
		if (m && m[0] !== '-') {
			i += m[0].length;
			return JSON.parse(m[0]) as number;
		}
		if (c === "'") throw new SyntaxProblem('Use double quotes. JSON does not allow single-quoted strings.', i);
		throw new SyntaxProblem(`Expected a value but found ${describeAt(i)}.`, i);
	}

	function object(entries: Entry[] | null): Record<string, unknown> {
		const out: Record<string, unknown> = {};
		const seen = new Set<string>();
		i++; // {
		ws();
		if (text[i] === '}') {
			i++;
			return out;
		}
		for (;;) {
			ws();
			if (text[i] !== '"') {
				throw new SyntaxProblem(
					text[i] === "'"
						? 'Use double quotes. JSON does not allow single-quoted property names.'
						: `Expected a property name in double quotes but found ${describeAt(i)}.`,
					i
				);
			}
			const keyFrom = i;
			const key = string();
			const keyTo = i;
			if (seen.has(key)) throw new SyntaxProblem(`"${key}" appears more than once.`, keyFrom);
			seen.add(key);
			ws();
			if (text[i] !== ':') throw new SyntaxProblem(`Expected ":" after "${key}" but found ${describeAt(i)}.`, i);
			i++;
			ws();
			const valueFrom = i;
			const v = value();
			const valueTo = i;
			out[key] = v;
			entries?.push({ key, keyFrom, keyTo, value: v, valueFrom, valueTo });
			ws();
			if (text[i] === ',') {
				i++;
				ws();
				if (text[i] === '}') throw new SyntaxProblem('Remove the comma before "}". JSON allows no trailing comma.', i - 1);
				continue;
			}
			if (text[i] === '}') {
				i++;
				return out;
			}
			throw new SyntaxProblem(`Expected "," or "}" after the value of "${key}" but found ${describeAt(i)}.`, i);
		}
	}

	if (text.charCodeAt(0) === 0xfeff) i = 1;
	ws();
	if (i >= text.length) throw new SyntaxProblem('The document is empty. Write {} for no settings.', i);
	let entries: Entry[] | null = null;
	let result: unknown;
	if (text[i] === '{') {
		entries = [];
		result = object(entries);
	} else {
		result = value();
	}
	ws();
	if (i < text.length) throw new SyntaxProblem(`Unexpected ${describeAt(i)} after the end of the JSON.`, i);
	return { value: result, entries };
}

/** 1-based line and column of offset `at`. */
export function lineColumn(text: string, at: number): { line: number; column: number } {
	let line = 1;
	let lineStart = 0;
	for (let k = 0; k < at && k < text.length; k++) {
		if (text[k] === '\n') {
			line++;
			lineStart = k + 1;
		}
	}
	return { line, column: at - lineStart + 1 };
}

function problem(text: string, message: string, from: number, to: number): SettingsJsonError {
	return { message, from, to: Math.max(to, from), ...lineColumn(text, from) };
}

function describeValue(v: unknown): string {
	if (v === null) return 'null';
	if (Array.isArray(v)) return 'a list';
	if (typeof v === 'object') return 'an object';
	if (typeof v === 'string') return `the text ${JSON.stringify(v.length > 40 ? v.slice(0, 40) + '…' : v)}`;
	return `${typeof v === 'number' ? 'the number ' : ''}${String(v)}`;
}

function otherScope(scope: SettingsScope): SettingsScope {
	return scope === 'user' ? 'project' : 'user';
}

/** Why `value` is refused for `def`, or null when it is accepted. */
function valueProblem(def: SettingDef, value: unknown): string | null {
	const name = `"${def.key}"`;
	if (value === null) return `${name} cannot be null. Delete the line to use the default.`;
	if (def.type === 'boolean') {
		return typeof value === 'boolean' ? null : `${name} must be true or false, not ${describeValue(value)}.`;
	}
	if (typeof value !== 'string') return `${name} must be text in double quotes, not ${describeValue(value)}.`;
	if (def.values && !def.values.includes(value)) {
		return `${name} must be one of ${def.values.map((v) => `"${v}"`).join(', ')}, not ${describeValue(value)}.`;
	}
	if (def.maxLength !== undefined && value.length > def.maxLength) {
		return `${name} is ${value.length.toLocaleString('en-US')} characters long. The limit is ${def.maxLength.toLocaleString('en-US')}.`;
	}
	const reason = def.check?.(value);
	return reason ? `${name} ${reason}.` : null;
}

/**
 * Parse and validate a settings document for `scope`. Every problem is
 * reported with its position. A document with any problem yields no values,
 * so a caller can never write part of it.
 */
export function validateSettingsJson(scope: SettingsScope, text: string): SettingsJsonResult {
	let parsed: ReturnType<typeof parseDocument>;
	try {
		parsed = parseDocument(text);
	} catch (err) {
		if (!(err instanceof SyntaxProblem)) throw err;
		return { ok: false, errors: [problem(text, `Invalid JSON: ${err.message}`, err.at, err.at + 1)] };
	}
	if (!parsed.entries) {
		const start = text.length - text.trimStart().length;
		return {
			ok: false,
			errors: [problem(text, `Settings must be a JSON object such as {"${THEME_KEY}": "dim"}, not ${describeValue(parsed.value)}.`, start, text.trimEnd().length)]
		};
	}
	const defs = new Map(settingsFor(scope).map((d) => [d.key, d]));
	const elsewhere = new Set(settingKeys(otherScope(scope)));
	const errors: SettingsJsonError[] = [];
	const values: Record<string, unknown> = {};
	for (const e of parsed.entries) {
		const def = defs.get(e.key);
		if (!def) {
			const msg = elsewhere.has(e.key)
				? `"${e.key}" is a ${otherScope(scope)} setting. Move it to the ${otherScope(scope)} settings.json.`
				: `Unknown setting "${e.key}". The ${scope} settings are: ${settingKeys(scope).join(', ')}.`;
			errors.push(problem(text, msg, e.keyFrom, e.keyTo));
			continue;
		}
		const reason = valueProblem(def, e.value);
		if (reason) {
			errors.push(problem(text, reason, e.valueFrom, e.valueTo));
			continue;
		}
		values[e.key] = e.value;
	}
	return errors.length ? { ok: false, errors } : { ok: true, values };
}
