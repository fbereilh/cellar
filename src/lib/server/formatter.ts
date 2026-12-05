/**
 * Cellar - format Python code cells with black or ruff.
 *
 * The formatter runs from Cellar's own formatter env (`ensureFormatter` in
 * `venv.js`), never from the project venv, so a project needs nothing installed.
 * Each cell is one formatter process reading stdin. That costs about 60 ms for
 * black and a few ms for ruff, and in exchange the formatter's own command line
 * resolves the project's config exactly as it does in a terminal:
 * `--stdin-filename` names a file in the notebook's folder, so black finds
 * `[tool.black]` and ruff finds `[tool.ruff]` / `ruff.toml` above it, and both
 * honor their own exclude and required-version rules.
 *
 * IPython syntax is masked first (`format-mask.ts`). Nothing here writes the
 * notebook: the result goes back to the caller, which applies it as an edit.
 *
 * Refuse, never degrade: every cell that is not formatted carries the reason,
 * taken from what the formatter itself printed.
 */
import { spawn } from 'node:child_process';
import { basename, dirname, extname, join } from 'node:path';
import { ensureFormatter } from './venv.js';
import { prepareForFormat } from './format-mask';
import { formatterLabel, type FormatCellResult, type FormatterId } from '../formatSettings';

/** A formatter process that runs longer than this is stopped, and the cell refused. */
export const FORMAT_TIMEOUT_MS = 30_000;

/** How many formatter processes one request runs at once. */
const CONCURRENCY = 4;

/** One in-flight install per tool, so parallel first uses share one `uv pip install`. */
const installs = new Map<FormatterId, Promise<string>>();

/** The formatter's executable, installing it on first use. Rejects with the reason it is unavailable. */
function formatterBin(tool: FormatterId): Promise<string> {
	let pending = installs.get(tool);
	if (!pending) {
		pending = ensureFormatter(tool).then(
			(r: { bin: string }) => r.bin,
			(err: unknown) => {
				installs.delete(tool); // a later request may retry, for example after uv is installed
				throw err;
			}
		);
		installs.set(tool, pending);
	}
	return pending;
}

/** The path the formatter is told it reads: a `.py` file beside the notebook. */
export function stdinFilename(nbPath: string): string {
	const stem = basename(nbPath, extname(nbPath));
	return join(dirname(nbPath), `${stem}.py`);
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The reason a formatter gave for failing, made readable: no colour codes, no
 * emoji banner, no `error:` prefix, and the stand-in file name replaced by the
 * cell's own line numbers (`lineOffset` adds a kept `%%time` header back).
 */
export function describeFailure(output: string, stdinName: string, lineOffset = 0): string {
	const clean = output
		.replace(/\x1b\[[0-9;]*m/g, '')
		.replace(/Oh no!(?:\s*[💥💔])+\s*/gu, '')
		.trim();
	const name = escapeRegExp(stdinName);
	const at = (l: string, c: string) => `line ${Number(l) + lineOffset}, column ${c}`;
	const lines = clean
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean);
	const first = (lines[0] ?? '').replace(/^error:\s*/i, '');
	const located = first
		.replace(new RegExp(`${name}:(\\d+):(\\d+):?\\s*`), (_m, l, c) => `${at(l, c)}: `)
		.replace(/:\s*$/, '');
	// black puts the parser's own word on a later line (`ParseError: bad input`).
	const detail = lines.slice(1).find((l) => /^\w*Error:/.test(l));
	const text = (detail && !located.includes(detail) ? `${located} (${detail})` : located)
		.replace(new RegExp(name, 'g'), 'the cell')
		.replace(/\bFailed to parse\b/, 'cannot parse');
	const reason = text || 'the formatter failed without saying why';
	return reason.length > 300 ? `${reason.slice(0, 297)}...` : reason;
}

function commandFor(tool: FormatterId, bin: string, stdinName: string): [string, string[]] {
	return tool === 'ruff'
		? [bin, ['format', '--stdin-filename', stdinName, '-']]
		: [bin, ['--quiet', '--stdin-filename', stdinName, '-']];
}

/** Run the formatter on `text`. Resolves to its stdout, or to the reason it failed. */
function runFormatter(
	tool: FormatterId,
	bin: string,
	nbPath: string,
	text: string,
	lineOffset: number
): Promise<{ ok: true; out: string } | { ok: false; reason: string }> {
	const stdinName = stdinFilename(nbPath);
	const [cmd, args] = commandFor(tool, bin, stdinName);
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			cwd: dirname(nbPath),
			env: { ...process.env, NO_COLOR: '1' },
			stdio: ['pipe', 'pipe', 'pipe']
		});
		let out = '';
		let err = '';
		let done = false;
		const finish = (r: { ok: true; out: string } | { ok: false; reason: string }) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(r);
		};
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			finish({ ok: false, reason: `${formatterLabel(tool)} did not finish within ${FORMAT_TIMEOUT_MS / 1000} seconds` });
		}, FORMAT_TIMEOUT_MS);
		child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
		child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
		child.on('error', (e) => finish({ ok: false, reason: `could not start ${formatterLabel(tool)}: ${e.message}` }));
		child.on('close', (code) => {
			// Only the exit code decides: black echoes the input to stdout on failure.
			if (code === 0) finish({ ok: true, out });
			else finish({ ok: false, reason: describeFailure(err || out, stdinName, lineOffset) });
		});
		child.stdin.on('error', () => {}); // a formatter that exits early closes stdin; `close` reports it
		child.stdin.end(text.endsWith('\n') ? text : `${text}\n`);
	});
}

/** Format one cell's source. */
async function formatOne(
	tool: FormatterId,
	bin: string,
	nbPath: string,
	cell: { id: string; source: string }
): Promise<FormatCellResult> {
	const prepared = prepareForFormat(cell.source);
	if (prepared.kind === 'empty') return { id: cell.id, status: 'unchanged' };
	if (prepared.kind === 'skip') return { id: cell.id, status: 'refused', reason: prepared.reason };
	const run = await runFormatter(tool, bin, nbPath, prepared.text, prepared.lineOffset);
	if (!run.ok) return { id: cell.id, status: 'refused', reason: run.reason };
	const restored = prepared.restore(run.out);
	if (!restored.ok) return { id: cell.id, status: 'refused', reason: restored.reason };
	return restored.source === cell.source
		? { id: cell.id, status: 'unchanged' }
		: { id: cell.id, status: 'formatted', source: restored.source };
}

/**
 * Format the given Python cell sources of the notebook at `nbPath` (absolute)
 * with `tool`. The caller has already checked that each cell is a Python code
 * cell. Returns one result per cell, in order.
 */
export async function formatCellSources(
	nbPath: string,
	cells: readonly { id: string; source: string }[],
	tool: FormatterId
): Promise<FormatCellResult[]> {
	if (!cells.length) return [];
	let bin: string;
	try {
		bin = await formatterBin(tool);
	} catch (err) {
		const why = (err instanceof Error ? err.message : String(err)).split('\n')[0];
		const reason = `${formatterLabel(tool)} is not available: ${why}`;
		return cells.map((c) => ({ id: c.id, status: 'refused', reason }));
	}
	const results: FormatCellResult[] = new Array(cells.length);
	let next = 0;
	const worker = async () => {
		while (next < cells.length) {
			const i = next++;
			results[i] = await formatOne(tool, bin, nbPath, cells[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, cells.length) }, worker));
	return results;
}
