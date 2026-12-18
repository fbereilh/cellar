import { json } from '@sveltejs/kit';
import { dismissKernelLoss } from '$lib/server/kernel-loss';
import { resolveNotebookPath } from '$lib/server/notebook';

/**
 * Dismiss a notebook's kernel-loss notice in every open tab. `path` is the
 * notebook (workspace-relative or absolute). `at` is the time of the loss the
 * user dismissed, so a click on an old notice never removes a newer loss.
 */
export async function POST({ request }) {
	const { path, at } = await request.json().catch(() => ({}));
	if (typeof path !== 'string' || !path) return json({ ok: false, message: 'path is required' }, { status: 400 });
	try {
		const dismissed = dismissKernelLoss(resolveNotebookPath(path), typeof at === 'number' ? at : null);
		return json({ ok: true, dismissed });
	} catch (err) {
		return json({ ok: false, message: String(err?.message ?? err) }, { status: 400 });
	}
}
