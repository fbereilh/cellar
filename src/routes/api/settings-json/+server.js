import { json } from '@sveltejs/kit';
import { SETTINGS_SCOPES } from '$lib/settingsJson';
import {
	displayPathFor,
	readSettingsDocument,
	saveSettingsDocument,
	watchSettingsFile
} from '$lib/server/settings-json';

/** @param {unknown} raw */
function scopeOf(raw) {
	return SETTINGS_SCOPES.includes(/** @type {any} */ (raw)) ? /** @type {'user' | 'project'} */ (raw) : null;
}

/**
 * The settings document for `?scope=user|project`, as a settings tab shows it.
 * Reading it is what starts watching the store file for edits made outside
 * Cellar (see `$lib/server/settings-json.ts`).
 */
export function GET({ url }) {
	const scope = scopeOf(url.searchParams.get('scope'));
	if (!scope) return json({ message: 'scope must be "user" or "project"' }, { status: 400 });
	watchSettingsFile(scope);
	return json({ scope, document: readSettingsDocument(scope), file: displayPathFor(scope) });
}

/**
 * Save `{ scope, content }`. Refused with 422 and every problem located in the
 * text when the JSON is invalid, a key is unknown, or a value has the wrong
 * type. Nothing is written unless the whole document is valid.
 */
export async function PUT({ request }) {
	const body = await request.json().catch(() => null);
	const scope = scopeOf(body?.scope);
	if (!scope || typeof body?.content !== 'string') {
		return json({ message: 'expected { scope: "user" | "project", content: string }' }, { status: 400 });
	}
	const origin = request.headers.get('x-cellar-origin');
	const result = saveSettingsDocument(scope, body.content, origin);
	if (result.ok) return json(result);
	if ('writeError' in result) return json({ ok: false, message: result.writeError }, { status: 500 });
	return json(result, { status: 422 });
}
