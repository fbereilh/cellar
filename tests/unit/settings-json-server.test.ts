import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { subscribe } from '../../src/lib/server/events';
import { __resetUserSettingsCache, getUserSettings } from '../../src/lib/server/user-settings';
import { __resetUiStateCache, getUiState, setUiState } from '../../src/lib/server/ui-state';
import {
	SETTINGS_SETTLE_MS,
	__resetSettingsJson,
	displayPathFor,
	noteStoreWrite,
	readSettingsDocument,
	saveSettingsDocument,
	watchSettingsFile
} from '../../src/lib/server/settings-json';
import { THEME_KEY } from '../../src/lib/settingsJson';
import { CHAT_MODEL_KEY, CHAT_WEB_SEARCH_KEY } from '../../src/lib/chatCell';
import { VIRTUALIZE_PREF_KEY } from '../../src/lib/virtualizePref';

/**
 * **Settings as JSON, server half** (`$lib/server/settings-json.ts`).
 *
 * A save writes the whole valid document at once, or nothing. The project
 * document shares its file with UI state, which a save must leave alone. Every
 * change, whatever made it, reaches open tabs and windows as one
 * `settings:changed` event.
 */

let ws = '';
let userFile = '';
let projectFile = '';
const envBefore = { ws: process.env.CELLAR_WORKSPACE, user: process.env.CELLAR_USER_SETTINGS };
let events: Record<string, unknown>[] = [];
let unsubscribe: () => void = () => {};

beforeEach(() => {
	ws = mkdtempSync(join(tmpdir(), 'cellar-settings-json-'));
	userFile = join(ws, 'home', '.cellar', 'settings.json');
	projectFile = join(ws, '.cellar', 'ui-state.json');
	process.env.CELLAR_WORKSPACE = ws;
	process.env.CELLAR_USER_SETTINGS = userFile;
	__resetUserSettingsCache();
	__resetUiStateCache();
	__resetSettingsJson();
	events = [];
	unsubscribe = subscribe((ev) => {
		if ((ev as { type?: string }).type === 'settings:changed') events.push(ev as Record<string, unknown>);
	});
});

afterEach(() => {
	unsubscribe();
	__resetSettingsJson();
	__resetUserSettingsCache();
	__resetUiStateCache();
	rmSync(ws, { recursive: true, force: true });
	for (const [k, v] of [['CELLAR_WORKSPACE', envBefore.ws], ['CELLAR_USER_SETTINGS', envBefore.user]] as const) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Arm a watch and let the platform install it. On macOS a write issued in the
 * same tick as `fs.watch` returns can be lost outright (see `file-watch.test.ts`).
 * Real use arms the watch when a tab opens, long before any outside edit.
 */
async function arm(scope: 'user' | 'project') {
	watchSettingsFile(scope);
	await wait(100);
}

/** Poll until `n` events arrived, to a generous deadline that idles cheaply. */
async function eventsAfter(n: number, timeout = 10_000) {
	const started = Date.now();
	while (events.length < n && Date.now() - started < timeout) await wait(15);
	return events;
}

describe('saveSettingsDocument', () => {
	it('writes a valid user document now, and publishes it', () => {
		const r = saveSettingsDocument('user', `{"${CHAT_MODEL_KEY}": "opus"}`, 'window-1');
		expect(r).toEqual({ ok: true, document: `{\n  "${CHAT_MODEL_KEY}": "opus"\n}\n` });
		expect(read(userFile)).toEqual({ [CHAT_MODEL_KEY]: 'opus' });
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ scope: 'user', via: 'json', origin: 'window-1', document: r.ok && r.document });
	});

	it('replaces the settings exactly: a key left out is deleted', () => {
		saveSettingsDocument('user', `{"${CHAT_MODEL_KEY}": "opus", "${CHAT_WEB_SEARCH_KEY}": true}`, null);
		saveSettingsDocument('user', `{"${CHAT_WEB_SEARCH_KEY}": true}`, null);
		expect(read(userFile)).toEqual({ [CHAT_WEB_SEARCH_KEY]: true });
	});

	it('leaves UI state in the project file alone', () => {
		mkdirSync(join(ws, '.cellar'), { recursive: true });
		writeFileSync(projectFile, JSON.stringify({ 'cellar-sidebar-width': 320, [THEME_KEY]: 'dim' }));
		const r = saveSettingsDocument('project', `{"${THEME_KEY}": "cellar-light", "${VIRTUALIZE_PREF_KEY}": false}`, null);
		expect(r.ok).toBe(true);
		expect(read(projectFile)).toEqual({
			'cellar-sidebar-width': 320,
			[THEME_KEY]: 'cellar-light',
			[VIRTUALIZE_PREF_KEY]: false
		});
		expect(getUiState()[THEME_KEY]).toBe('cellar-light');
	});

	it('refuses an invalid document and writes nothing', () => {
		saveSettingsDocument('user', `{"${CHAT_MODEL_KEY}": "opus"}`, null);
		const before = readFileSync(userFile, 'utf8');
		events = [];
		const r = saveSettingsDocument('user', `{"${CHAT_MODEL_KEY}": "haiku", "${CHAT_WEB_SEARCH_KEY}": "on"}`, null);
		expect(r.ok).toBe(false);
		expect('errors' in r && r.errors[0].line).toBe(1);
		expect(readFileSync(userFile, 'utf8')).toBe(before);
		expect(getUserSettings()[CHAT_MODEL_KEY]).toBe('opus');
		expect(events).toHaveLength(0);
	});

	it('reports a failed write as a failure and changes nothing', () => {
		// A directory where the file belongs: the atomic rename cannot land.
		mkdirSync(userFile, { recursive: true });
		const r = saveSettingsDocument('user', `{"${CHAT_MODEL_KEY}": "opus"}`, null);
		expect(r.ok).toBe(false);
		expect('writeError' in r && r.writeError).toMatch(/^Could not write .*settings\.json.*Nothing was changed\.$/);
		expect(getUserSettings()[CHAT_MODEL_KEY]).toBeUndefined();
		expect(events).toHaveLength(0);
	});
});

describe('noteStoreWrite', () => {
	it('publishes a Settings UI change to a setting key, with its origin', () => {
		setUiState({ [THEME_KEY]: 'cellar-light' });
		noteStoreWrite('project', { [THEME_KEY]: 'cellar-light' }, 'window-2');
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ scope: 'project', via: 'ui', origin: 'window-2' });
		expect(events[0].document).toBe(`{\n  "${THEME_KEY}": "cellar-light"\n}\n`);
	});

	it('stays quiet for UI state and for a change already sent', () => {
		setUiState({ 'cellar-sidebar-width': 300 });
		noteStoreWrite('project', { 'cellar-sidebar-width': 300 }, null);
		setUiState({ [THEME_KEY]: 'dim' });
		noteStoreWrite('project', { [THEME_KEY]: 'dim' }, null);
		noteStoreWrite('project', { [THEME_KEY]: 'dim' }, null);
		expect(events).toHaveLength(1);
	});
});

describe('readSettingsDocument and displayPathFor', () => {
	it('reads only settings, and names the project file relative to the workspace', () => {
		setUiState({ 'cellar-logs-open': '1', [VIRTUALIZE_PREF_KEY]: true });
		expect(readSettingsDocument('project')).toBe(`{\n  "${VIRTUALIZE_PREF_KEY}": true\n}\n`);
		expect(displayPathFor('project')).toBe('.cellar/ui-state.json');
		// Outside home here, so the full path: only a file under home reads as `~/…`.
		expect(displayPathFor('user')).toBe(userFile.startsWith(homedir()) ? '~/' + userFile.slice(homedir().length + 1) : userFile);
	});
});

describe('watchSettingsFile', () => {
	it('publishes an edit made outside Cellar, once', async () => {
		mkdirSync(join(ws, 'home', '.cellar'), { recursive: true });
		writeFileSync(userFile, '{}\n');
		await arm('user');
		writeFileSync(userFile, JSON.stringify({ [CHAT_MODEL_KEY]: 'haiku', other: 1 }));
		await eventsAfter(1);
		await wait(SETTINGS_SETTLE_MS * 3);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ scope: 'user', via: 'external', origin: null });
		expect(events[0].document).toBe(`{\n  "${CHAT_MODEL_KEY}": "haiku"\n}\n`);
	});

	it('does not echo a JSON save back as an outside edit', async () => {
		mkdirSync(join(ws, 'home', '.cellar'), { recursive: true });
		writeFileSync(userFile, '{}\n');
		await arm('user');
		saveSettingsDocument('user', `{"${CHAT_MODEL_KEY}": "opus"}`, 'w');
		await wait(SETTINGS_SETTLE_MS * 5);
		expect(events.map((e) => e.via)).toEqual(['json']);
	});

	it('ignores a change to a non-setting key in the same file', async () => {
		mkdirSync(join(ws, '.cellar'), { recursive: true });
		writeFileSync(projectFile, '{}\n');
		await arm('project');
		writeFileSync(projectFile, JSON.stringify({ 'cellar-sidebar-width': 200 }));
		await wait(SETTINGS_SETTLE_MS * 5);
		expect(events).toHaveLength(0);
	});
});
