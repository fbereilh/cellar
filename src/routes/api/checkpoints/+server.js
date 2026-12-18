import { json, error } from '@sveltejs/kit';
import {
	listCheckpoints,
	createCheckpoint,
	restoreCheckpoint,
	undoLastAgentAction,
	CheckpointIndexUnreadableError
} from '$lib/server/checkpoints';

/**
 * Notebook checkpoints — the human-facing snapshot/restore surface.
 *
 * GET  ?path=      → { checkpoints } (newest first, metadata only) for a notebook.
 * POST { path, action, ... }:
 *   - action:'create'  { label? }        → take a manual checkpoint now.
 *   - action:'restore' { id, originId }  → restore the notebook to a checkpoint.
 *   - action:'undo-agent' { originId }   → restore the newest pre-agent-run checkpoint.
 *
 * Every response echoes the fresh `checkpoints` list so the UI updates in one round
 * trip. `path` is a workspace-relative notebook path (defaults to the active one).
 *
 * A checkpoint history that cannot be read - the notebook's own index under
 * `.cellar/checkpoints/`, or an older Cellar's `.cellar/checkpoints.json` that is
 * not yet split - answers 500 with the reason, so the History panel shows it
 * instead of an empty history.
 */

/** The SvelteKit error for a failed checkpoint call. */
function failure(err) {
	if (err instanceof CheckpointIndexUnreadableError) return error(500, err.message);
	return error(400, String(err?.message ?? err));
}

export function GET({ url }) {
	const path = url.searchParams.get('path') || undefined;
	try {
		return json({ checkpoints: listCheckpoints(path) });
	} catch (err) {
		throw failure(err);
	}
}

export async function POST({ request }) {
	const { path, action, id, label, originId } = await request.json().catch(() => ({}));
	try {
		if (action === 'create') {
			const created = createCheckpoint(path, { trigger: 'manual', label });
			return json({ ok: true, created, checkpoints: listCheckpoints(path) });
		}
		if (action === 'restore') {
			const result = restoreCheckpoint(path, id, originId);
			if (!result.ok) throw error(404, 'checkpoint not found');
			return json({ ...result, checkpoints: listCheckpoints(path) });
		}
		if (action === 'undo-agent') {
			const result = undoLastAgentAction(path, originId);
			return json({ ...result, checkpoints: listCheckpoints(path) });
		}
		throw error(400, 'unknown action');
	} catch (err) {
		if (err?.status) throw err; // a SvelteKit error() - preserve its status
		throw failure(err);
	}
}
