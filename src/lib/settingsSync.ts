/**
 * Keeps this window's setting stores in step with settings changed elsewhere:
 * a settings.json save, another window's Settings UI, or an edit to the store
 * file outside Cellar. The server publishes each as `settings:changed`
 * (`$lib/server/settings-json.ts`).
 *
 * This window's own Settings UI writes come back as `via: 'ui'` with its own
 * origin. Those are skipped: the store already holds them, and re-applying an
 * older echo could undo a newer keystroke. A save or outside edit also drops a
 * local write of the same key that is still waiting to be sent, which would
 * otherwise land after the save and undo it.
 *
 * Surfaces that seed from a store once (the shell's theme, the Settings modal)
 * re-read through `onRemoteSettingsChange`. It fires only for these remote
 * changes, never for a local write, so a field is never re-seeded under the
 * person typing in it.
 */

import { originId, subscribeEvents } from '$lib/events-client';
import { settingKeys, type SettingsScope } from '$lib/settingsJson';
import { applyRemoteUi } from '$lib/uiState';
import { applyRemoteUserSettings } from '$lib/userSettings';

/** The client view of the server's `SettingsChangedEvent`. */
export interface SettingsChangedMessage {
	type: 'settings:changed';
	scope: SettingsScope;
	document: string;
	origin: string | null;
	via: 'json' | 'ui' | 'external';
}

export function isSettingsChanged(ev: unknown): ev is SettingsChangedMessage {
	const e = ev as Partial<SettingsChangedMessage> | null;
	return (
		!!e &&
		e.type === 'settings:changed' &&
		(e.scope === 'user' || e.scope === 'project') &&
		typeof e.document === 'string'
	);
}

const listeners = new Set<(scope: SettingsScope) => void>();

/** Run `fn(scope)` after a remote change moved a value in this window's store. */
export function onRemoteSettingsChange(fn: (scope: SettingsScope) => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

/**
 * Apply one change. `replace` says whether it beats a local write still
 * waiting to be sent (see `ClientStore.applyRemote`). Exported for tests.
 */
export function applySettingsChange(ev: SettingsChangedMessage, replace = ev.via !== 'ui'): boolean {
	if (ev.via === 'ui' && ev.origin === originId) return false;
	let values: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(ev.document);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
		values = parsed as Record<string, unknown>;
	} catch {
		return false;
	}
	const keys = settingKeys(ev.scope);
	// A settings.json save or an outside edit replaces the settings outright, so
	// it also wins over a local write still waiting to be sent. Another window's
	// UI write does not: the waiting local write is the newer one.
	const changed =
		ev.scope === 'user' ? applyRemoteUserSettings(keys, values, replace) : applyRemoteUi(keys, values, replace);
	if (changed) for (const fn of listeners) fn(ev.scope);
	return changed;
}

let started = false;

/** Start following `settings:changed`. Called once by the shell. */
export function startSettingsSync(): void {
	if (started) return;
	started = true;
	subscribeEvents((ev) => {
		// The bus does not replay what was published while the stream was down,
		// so a reconnect re-reads both stores. The first open finds nothing new.
		if ((ev as { type?: string }).type === 'sse:open') void resync();
		else if (isSettingsChanged(ev)) applySettingsChange(ev);
	});
}

async function resync(): Promise<void> {
	for (const [scope, endpoint] of [
		['user', '/api/user-settings'],
		['project', '/api/ui-state']
	] as const) {
		try {
			const res = await fetch(endpoint);
			if (!res.ok) continue;
			const values = (await res.json()) as Record<string, unknown>;
			const document = JSON.stringify(values);
			// A read is no newer than a local write still waiting to be sent.
			applySettingsChange({ type: 'settings:changed', scope, document, origin: null, via: 'external' }, false);
		} catch {
			// A failed read changes nothing. The next reconnect tries again.
		}
	}
}
