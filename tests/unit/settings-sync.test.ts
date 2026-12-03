import { describe, it, expect, beforeEach } from 'vitest';
import { createClientStore } from '../../src/lib/clientStore';
import { applySettingsChange, onRemoteSettingsChange } from '../../src/lib/settingsSync';
import { originId } from '../../src/lib/events-client';
import { getUi, hydrateUiState } from '../../src/lib/uiState';
import { getUserSettingFlag, hydrateUserSettings, onUserSettingsChange } from '../../src/lib/userSettings';
import { THEME_KEY } from '../../src/lib/settingsJson';
import { CHAT_WEB_SEARCH_KEY } from '../../src/lib/chatCell';

/**
 * **A window takes settings changed elsewhere** (`$lib/settingsSync.ts` and
 * `ClientStore.applyRemote`).
 *
 * A settings.json save, another window or an outside edit moves a value in
 * this window's store, and the surfaces that seeded from it re-read. Two
 * things must never happen: an echo of this window's own Settings UI write
 * re-applied (it could undo a newer keystroke), and a local write still
 * waiting to be sent overwritten by an older server value.
 */

describe('ClientStore.applyRemote', () => {
	it('sets, deletes and reports a change only when a value moved', () => {
		const store = createClientStore('/api/x');
		store.hydrate({ a: 1, b: 2, layout: 9 });
		expect(store.applyRemote(['a', 'b'], { a: 1, b: 2 })).toBe(false);
		expect(store.applyRemote(['a', 'b'], { a: 5 })).toBe(true);
		expect(store.get('a', 0)).toBe(5);
		expect(store.has('b')).toBe(false);
		// Keys outside the list are never touched.
		expect(store.get('layout', 0)).toBe(9);
	});

	it('keeps a local value still waiting to be sent', () => {
		const store = createClientStore('/api/x');
		store.hydrate({ a: 1 });
		store.set('a', 2);
		expect(store.applyRemote(['a'], { a: 1 })).toBe(false);
		expect(store.get('a', 0)).toBe(2);
	});

	it('with replace, drops the waiting local write so it cannot undo a save', () => {
		const store = createClientStore('/api/x');
		store.hydrate({ a: 1 });
		store.set('a', 1);
		expect(store.applyRemote(['a'], { a: 5 }, true)).toBe(true);
		expect(store.get('a', 0)).toBe(5);
		// Nothing left to send: a later local write of the same key starts fresh.
		expect(store.applyRemote(['a'], { a: 6 })).toBe(true);
	});
});

describe('applySettingsChange', () => {
	let remote: string[] = [];
	beforeEach(() => {
		hydrateUiState({ [THEME_KEY]: 'dim', 'cellar-sidebar-width': 300 });
		hydrateUserSettings({});
		remote = [];
	});

	it('applies a JSON save to the project store and notifies', () => {
		const off = onRemoteSettingsChange((scope) => remote.push(scope));
		const document = JSON.stringify({ [THEME_KEY]: 'cellar-light' });
		expect(applySettingsChange({ type: 'settings:changed', scope: 'project', document, origin: originId, via: 'json' })).toBe(true);
		off();
		expect(getUi(THEME_KEY, '')).toBe('cellar-light');
		expect(getUi('cellar-sidebar-width', 0)).toBe(300);
		expect(remote).toEqual(['project']);
	});

	it('skips the echo of this window’s own Settings UI write', () => {
		const document = JSON.stringify({ [THEME_KEY]: 'cellar-light' });
		expect(applySettingsChange({ type: 'settings:changed', scope: 'project', document, origin: originId, via: 'ui' })).toBe(false);
		expect(getUi(THEME_KEY, '')).toBe('dim');
	});

	it('applies another window’s Settings UI write', () => {
		const document = JSON.stringify({ [THEME_KEY]: 'cellar-light' });
		expect(applySettingsChange({ type: 'settings:changed', scope: 'project', document, origin: 'other-window', via: 'ui' })).toBe(true);
	});

	it('reaches user-settings subscribers such as the Databricks panel', () => {
		let notified = 0;
		const off = onUserSettingsChange(() => notified++);
		const document = JSON.stringify({ [CHAT_WEB_SEARCH_KEY]: true });
		applySettingsChange({ type: 'settings:changed', scope: 'user', document, origin: null, via: 'external' });
		off();
		expect(getUserSettingFlag(CHAT_WEB_SEARCH_KEY)).toBe(true);
		expect(notified).toBe(1);
	});

	it('ignores a document that is not an object', () => {
		expect(applySettingsChange({ type: 'settings:changed', scope: 'user', document: '[]', origin: null, via: 'external' })).toBe(false);
	});
});
