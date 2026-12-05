import { json } from '@sveltejs/kit';
import { getCell, getNotebookLanguage, resolveNotebookPath } from '$lib/server/notebook';
import { getUserSettings } from '$lib/server/user-settings';
import { formatCellSources } from '$lib/server/formatter';
import { isPythonCodeCell } from '$lib/cellLanguage';
import { FORMATTER_KEY, normalizeFormatter } from '$lib/formatSettings';

/**
 * Format Python code cells with the user's formatter (black by default).
 *
 * Body: `{ nb, cells: [{ id, source }] }`. `source` is the editor's live text,
 * because the user formats what they see. Answers
 * `{ ok, formatter, results: FormatCellResult[] }`, one result per cell, in
 * order.
 *
 * It WRITES NOTHING. The client applies a `formatted` result as one undoable
 * editor edit and saves it through the ordinary edit or run path, so a format
 * never races the user's typing and never bypasses the editor's history.
 *
 * Only a Python code cell of a Python notebook is formatted (`isPythonCodeCell`,
 * the rule every Python engine asks). Any other cell is refused with a reason,
 * never sent to the formatter.
 */
export async function POST({ request }) {
	const body = await request.json().catch(() => null);
	const list = Array.isArray(body?.cells)
		? body.cells.filter((c) => c && typeof c.id === 'string' && typeof c.source === 'string')
		: [];
	if (!list.length) return json({ ok: false, reason: 'no-cells' }, { status: 400 });
	const nb = resolveNotebookPath(body.nb);
	const lang = getNotebookLanguage(nb);
	const formatter = normalizeFormatter(getUserSettings()[FORMATTER_KEY]);

	const eligible = [];
	const refused = new Map();
	for (const c of list) {
		const cell = getCell(c.id, nb);
		if (!cell) refused.set(c.id, 'the cell no longer exists');
		else if (!isPythonCodeCell(cell, lang)) refused.set(c.id, 'only Python code cells are formatted');
		else eligible.push({ id: c.id, source: c.source });
	}
	const formatted = new Map((await formatCellSources(nb, eligible, formatter)).map((r) => [r.id, r]));
	const results = list.map(
		(c) => formatted.get(c.id) ?? { id: c.id, status: 'refused', reason: refused.get(c.id) ?? 'not formatted' }
	);
	return json({ ok: true, formatter, results });
}
