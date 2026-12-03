/**
 * Settings as JSON, server half: read a settings document, save one, and tell
 * every window when one changes.
 *
 * A document is a VIEW of a store (`settingsJson.ts` says which keys), not a
 * file of its own. The user document reads `~/.cellar/settings.json` and the
 * project document reads `<workspace>/.cellar/ui-state.json`, which also holds
 * UI state that a document never shows and a save never touches.
 *
 * Three things can change a document, and each publishes `settings:changed`
 * with the new text:
 *
 * - a JSON save (`via: 'json'`), validated in full and written at once;
 * - a Settings UI write through `/api/user-settings` or `/api/ui-state`
 *   (`via: 'ui'`);
 * - an edit to the store file outside Cellar (`via: 'external'`), seen by a
 *   directory watch that starts when a settings tab first reads the document.
 *
 * Publishing compares against the last text sent for that store, so the
 * watcher seeing Cellar's own write later sends nothing twice.
 */

import { watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, relative, sep } from 'node:path';
import {
	settingKeys,
	settingsDocument,
	settingsPatch,
	validateSettingsJson,
	type SettingsJsonError,
	type SettingsScope
} from '$lib/settingsJson';
import { commitUserSettings, getUserSettings, userSettingsPath } from '$lib/server/user-settings';
import { commitUiState, getUiState, uiStatePath } from '$lib/server/ui-state';
import { workspaceRoot } from '$lib/server/fstree';
import { publishGlobal } from '$lib/server/events';

export type SettingsChangeVia = 'json' | 'ui' | 'external';

/** The `settings:changed` wire shape. */
export interface SettingsChangedEvent {
	type: 'settings:changed';
	scope: SettingsScope;
	document: string;
	/** The window that made the change, or null when no window did. */
	origin: string | null;
	via: SettingsChangeVia;
}

/** Quiet time after a directory event before the store is re-read. */
export const SETTINGS_SETTLE_MS = 120;

function storePathFor(scope: SettingsScope): string {
	return scope === 'user' ? userSettingsPath() : uiStatePath();
}

function storedFor(scope: SettingsScope): Record<string, unknown> {
	return scope === 'user' ? getUserSettings() : getUiState();
}

/**
 * The store file as a person would name it: the project file relative to the
 * workspace, the user file as `~/…` when it sits under home.
 */
export function displayPathFor(scope: SettingsScope): string {
	const abs = storePathFor(scope);
	const base = scope === 'project' ? workspaceRoot() : homedir();
	if (!abs.startsWith(base + sep)) return abs;
	const rel = relative(base, abs).split(sep).join('/');
	return scope === 'project' ? rel : '~/' + rel;
}

/** The document text for `scope`, read through the store (which reloads a file changed on disk). */
export function readSettingsDocument(scope: SettingsScope): string {
	return settingsDocument(scope, storedFor(scope));
}

/** The last document sent per store file, so a repeat is never published. */
const lastSent = new Map<string, string>();

/**
 * Publish the current document of `scope` if it differs from the last one
 * sent. Returns whether it published.
 */
export function publishSettingsChange(scope: SettingsScope, via: SettingsChangeVia, origin: string | null = null): boolean {
	const document = readSettingsDocument(scope);
	const id = storePathFor(scope);
	if (lastSent.get(id) === document) return false;
	lastSent.set(id, document);
	const event: SettingsChangedEvent = { type: 'settings:changed', scope, document, origin, via };
	publishGlobal(event as unknown as Record<string, unknown>);
	return true;
}

/**
 * A Settings UI write landed in a store. Publishes only when the patch touched
 * a setting key, so tab and width writes cost nothing here.
 */
export function noteStoreWrite(scope: SettingsScope, patch: unknown, origin: string | null): void {
	if (!patch || typeof patch !== 'object') return;
	const keys = new Set(settingKeys(scope));
	if (!Object.keys(patch).some((k) => keys.has(k))) return;
	publishSettingsChange(scope, 'ui', origin);
}

export type SaveSettingsResult =
	| { ok: true; document: string }
	| { ok: false; errors: SettingsJsonError[] }
	| { ok: false; writeError: string };

/**
 * Validate `text` and, only when every key and value is valid, make the
 * store's settings of `scope` exactly what it says and write the file now.
 * UI-state keys in the same file are left as they are. An invalid document
 * or a failed write changes nothing.
 */
export function saveSettingsDocument(scope: SettingsScope, text: string, origin: string | null): SaveSettingsResult {
	const result = validateSettingsJson(scope, text);
	if (!result.ok) return result;
	const patch = settingsPatch(scope, result.values);
	try {
		if (scope === 'user') commitUserSettings(patch);
		else commitUiState(patch);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		return { ok: false, writeError: `Could not write ${displayPathFor(scope)}${code ? ` (${code})` : ''}. Nothing was changed.` };
	}
	publishSettingsChange(scope, 'json', origin);
	return { ok: true, document: readSettingsDocument(scope) };
}

// ---- Watching the store files ------------------------------------------------

interface DirWatch {
	watcher: FSWatcher;
	/** Store file name in this directory → the scopes stored under it. */
	files: Map<string, Set<SettingsScope>>;
}

const dirs = new Map<string, DirWatch>();
const timers = new Map<SettingsScope, ReturnType<typeof setTimeout>>();

function schedule(scope: SettingsScope): void {
	clearTimeout(timers.get(scope));
	const t = setTimeout(() => {
		timers.delete(scope);
		publishSettingsChange(scope, 'external');
	}, SETTINGS_SETTLE_MS);
	if (typeof t.unref === 'function') t.unref();
	timers.set(scope, t);
}

/**
 * Watch the store file of `scope` for edits made outside Cellar. Watches the
 * DIRECTORY, never the file: an atomic writer replaces the file's inode, and a
 * per-file watch goes silent at the first such write (see `fileWatch.ts`).
 *
 * Called when a settings tab reads the document. Idempotent. When the
 * directory does not exist yet there is nothing to watch, and the tab's
 * focus revalidation covers it.
 */
export function watchSettingsFile(scope: SettingsScope): void {
	const file = storePathFor(scope);
	const dir = dirname(file);
	const name = basename(file);
	// Seed what this store looks like now, so the first settle after an
	// unrelated directory event does not publish an unchanged document.
	if (!lastSent.has(file)) lastSent.set(file, readSettingsDocument(scope));
	let entry = dirs.get(dir);
	if (!entry) {
		let watcher: FSWatcher;
		try {
			watcher = watch(dir, { persistent: false }, (_event, filename) => onDirEvent(dir, filename));
		} catch {
			return;
		}
		watcher.on('error', () => {
			watcher.close();
			dirs.delete(dir);
		});
		entry = { watcher, files: new Map() };
		dirs.set(dir, entry);
	}
	const scopes = entry.files.get(name) ?? new Set<SettingsScope>();
	scopes.add(scope);
	entry.files.set(name, scopes);
}

function onDirEvent(dir: string, filename: string | Buffer | null): void {
	const entry = dirs.get(dir);
	if (!entry) return;
	const name = filename == null ? null : filename.toString();
	for (const [file, scopes] of entry.files) {
		// No name means the platform could not say which file moved: check them all.
		if (name !== null && name !== file) continue;
		for (const scope of scopes) schedule(scope);
	}
}

/** Stop every watch and forget what was sent. Tests only. */
export function __resetSettingsJson(): void {
	for (const entry of dirs.values()) entry.watcher.close();
	dirs.clear();
	for (const t of timers.values()) clearTimeout(t);
	timers.clear();
	lastSent.clear();
}
