/**
 * The Python formatter settings and the result shape of a format request.
 *
 * Browser-safe and pure, so the Settings pane, the settings.json registry, the
 * notebook (format on run) and the server's `/api/cells/format` route read one
 * vocabulary. Both settings are person-level, so they live in the cross-project
 * user store (`~/.cellar/settings.json`).
 */

/** Which formatter Cellar runs. Absent means black. */
export const FORMATTER_KEY = 'cellar-formatter';

/** Format a Python code cell right before it runs. Absent means off. */
export const FORMAT_ON_RUN_KEY = 'cellar-format-on-run';

/** The formatters Cellar can run, in the order the Settings pane lists them. */
export const FORMATTERS = [
	{ id: 'black', label: 'Black' },
	{ id: 'ruff', label: 'Ruff' }
] as const;

export type FormatterId = (typeof FORMATTERS)[number]['id'];

export const FORMATTER_DEFAULT: FormatterId = 'black';

/** The formatter a stored value names, or the default for anything else. */
export function normalizeFormatter(value: unknown): FormatterId {
	return FORMATTERS.some((f) => f.id === value) ? (value as FormatterId) : FORMATTER_DEFAULT;
}

/** The display name of a formatter. */
export function formatterLabel(id: FormatterId): string {
	return FORMATTERS.find((f) => f.id === id)?.label ?? id;
}

/**
 * What a format request did to one cell.
 *
 *  - `formatted`: the formatter changed the code, and `source` holds the result.
 *  - `unchanged`: the formatter ran and changed nothing (or the cell is empty).
 *  - `refused`: the cell was not formatted, and `reason` says why.
 *
 * A format request never writes the notebook. The caller applies `source`.
 */
export type FormatCellResult =
	| { id: string; status: 'formatted'; source: string }
	| { id: string; status: 'unchanged' }
	| { id: string; status: 'refused'; reason: string };
