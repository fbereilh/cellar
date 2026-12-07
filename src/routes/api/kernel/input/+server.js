import { json } from '@sveltejs/kit';
import { answerInput } from '$lib/server/kernel';
import { resolveNotebookPath } from '$lib/server/notebook';

/**
 * Answer the stdin request a notebook's running cell waits on: a line for
 * `input()`, a password for `getpass()`, or a pdb command. `path` is the notebook,
 * `id` the request's id from the run-queue snapshot, `value` the line without its
 * newline.
 *
 * 409 when that request is no longer pending: it was answered in another tab, or
 * its run ended. The answer is then dropped rather than fed to a later prompt.
 */
export async function POST({ request }) {
	const body = await request.json().catch(() => null);
	const { path, id, value } = body ?? {};
	if (typeof id !== 'string' || typeof value !== 'string') {
		return json({ ok: false, message: 'id and value must be strings' }, { status: 400 });
	}
	const answered = answerInput(path ? resolveNotebookPath(path) : null, id, value);
	if (!answered) {
		return json({ ok: false, message: 'the cell no longer waits for this input' }, { status: 409 });
	}
	return json({ ok: true });
}
