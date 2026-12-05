/**
 * Cellar - hide IPython syntax from a Python formatter, and put it back after.
 *
 * A notebook cell is IPython, not Python: `%matplotlib inline`, `!pip install x`,
 * `files = !ls`, `df?` and a leading `%%time` are all errors to black or ruff.
 * jupyter-black and nbQA solve this by MASKING: each piece of IPython syntax is
 * swapped for a placeholder name that is valid Python, the formatter runs, and
 * the placeholders are swapped back. This module is that round trip.
 *
 *  - A whole-line magic, shell escape or help line becomes a bare placeholder
 *    name, at the same indentation. The formatter may re-indent that line, and
 *    the original text comes back at the new indentation.
 *  - The assignment form (`files = !ls`, `t = %timeit -o f()`) keeps its
 *    left-hand side, and only the right-hand side becomes a placeholder.
 *  - A `%%name` cell magic whose body is Python (`PYTHON_BODY_CELL_MAGICS`,
 *    shared with the dataflow normalizer) keeps its header line verbatim and
 *    formats the body. Any other cell magic (`%%bash`, `%%html`, ...) is left
 *    alone, with a reason.
 *  - A trailing `;` on the last statement suppresses the cell's displayed
 *    result in Jupyter, and a formatter deletes it as redundant. It is taken off
 *    before formatting and put back on the last statement after.
 *
 * Detection is per LOGICAL line: a `%`, `!` or `?` inside an open bracket, a
 * string or a backslash continuation is part of the Python around it, never a
 * magic. The magic text itself is never tokenized as Python, so an unbalanced
 * quote in `!echo it's` cannot swallow the lines after it.
 *
 * Restore refuses instead of guessing: when a placeholder does not come back
 * exactly once, the cell is not formatted.
 *
 * Pure (no subprocess, no document), so the unit suite covers it directly.
 */
import { cellMagicName } from '../cellMagic';
import { PYTHON_BODY_CELL_MAGICS } from './magics';

/** What `prepareForFormat` decided about a cell. */
export type PreparedFormat =
	/** Only whitespace: there is nothing to format. */
	| { kind: 'empty' }
	/** A cell the formatter must not touch, and why. */
	| { kind: 'skip'; reason: string }
	/**
	 * Send `text` to the formatter, then hand its output to `restore`.
	 * `lineOffset` is how many lines of the cell sit above `text` (a kept
	 * `%%time` header), so a formatter's line number can be made the cell's.
	 */
	| { kind: 'python'; text: string; lineOffset: number; restore: (formatted: string) => RestoreResult };

export type RestoreResult = { ok: true; source: string } | { ok: false; reason: string };

/** Why a restore refuses. Shown to the user as the reason the cell was left alone. */
export const RESTORE_REFUSED_REASON =
	'the formatter moved IPython syntax (a magic, shell or help line) in a way Cellar cannot put back';

type LineKind = 'python' | 'magic' | 'assign-magic';

interface LogicalLine {
	/** Offset of the line's first character. */
	start: number;
	/** Offset just past the line's last character, before its newline. */
	end: number;
	kind: LineKind;
	/** For `assign-magic`: offset where the magic right-hand side starts. */
	rhsStart?: number;
	/** For `python`: offset of the last character that is code, or -1 for none. */
	lastCode: number;
}

/** `name = !cmd` / `a, b = %magic ...` - the left-hand side, then the magic. */
const ASSIGN_MAGIC = /^(\s*[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*\s*=\s*)[%!]/;

const OPEN = '([{';
const CLOSE = ')]}';

/** Offset of the newline that ends the physical line holding `i`, or the length. */
function physicalEnd(src: string, i: number): number {
	const nl = src.indexOf('\n', i);
	return nl === -1 ? src.length : nl;
}

/**
 * The end of a magic line, following IPython's backslash continuations: a magic
 * line ending in `\` goes on to the next physical line.
 */
function magicEnd(src: string, start: number): number {
	let end = physicalEnd(src, start);
	while (end < src.length && src.slice(0, end).replace(/\r$/, '').endsWith('\\')) {
		end = physicalEnd(src, end + 1);
	}
	return end;
}

/**
 * Scan one logical line of Python from `start`: brackets, strings (triple
 * quoted ones span lines) and comments, so a newline inside any of them does
 * not end the line. A single-quoted string stops at an unescaped newline, which
 * keeps a mid-edit or unusual literal from running into the lines after it.
 * Returns the offset of the line's end and of its last code character.
 */
function scanPython(src: string, start: number): { end: number; lastCode: number } {
	let k = start;
	let depth = 0;
	let lastCode = -1;
	while (k < src.length) {
		const ch = src[k];
		if (ch === '#') {
			while (k < src.length && src[k] !== '\n') k++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const triple = src.startsWith(ch.repeat(3), k);
			const quote = triple ? ch.repeat(3) : ch;
			k += quote.length;
			while (k < src.length) {
				if (src[k] === '\\') {
					k += 2;
					continue;
				}
				if (src.startsWith(quote, k)) {
					k += quote.length;
					break;
				}
				if (!triple && src[k] === '\n') break;
				k++;
			}
			lastCode = Math.min(k, src.length) - 1;
			continue;
		}
		if (ch === '\\' && (src[k + 1] === '\n' || (src[k + 1] === '\r' && src[k + 2] === '\n'))) {
			k += src[k + 1] === '\r' ? 3 : 2;
			continue;
		}
		if (ch === '\n') {
			if (depth > 0) {
				k++;
				continue;
			}
			break;
		}
		if (OPEN.includes(ch)) depth++;
		else if (CLOSE.includes(ch) && depth > 0) depth--;
		if (ch !== ' ' && ch !== '\t' && ch !== '\r') lastCode = k;
		k++;
	}
	return { end: k, lastCode };
}

/** Split a cell into logical lines and say which ones are IPython syntax. */
function logicalLines(src: string): LogicalLine[] {
	const out: LogicalLine[] = [];
	let i = 0;
	while (i < src.length) {
		const lineEnd = physicalEnd(src, i);
		const physical = src.slice(i, lineEnd);
		const first = physical.trimStart()[0];
		if (first === '%' || first === '!' || first === '?') {
			const end = magicEnd(src, i);
			out.push({ start: i, end, kind: 'magic', lastCode: -1 });
			i = end + 1;
			continue;
		}
		const assign = ASSIGN_MAGIC.exec(physical);
		if (assign) {
			const end = magicEnd(src, i);
			out.push({ start: i, end, kind: 'assign-magic', rhsStart: i + assign[1].length, lastCode: -1 });
			i = end + 1;
			continue;
		}
		const { end, lastCode } = scanPython(src, i);
		// `obj?` / `obj??`: Python has no `?` outside a string or comment, so a line
		// whose code ends with one is IPython's help syntax.
		const help = lastCode >= 0 && src[lastCode] === '?';
		out.push({ start: i, end, kind: help ? 'magic' : 'python', lastCode: help ? -1 : lastCode });
		i = end + 1;
	}
	return out;
}

/** The offset of the last code character in plain Python, or -1. */
function lastCodeOffset(src: string): number {
	let last = -1;
	for (const line of logicalLines(src)) if (line.lastCode >= 0) last = line.lastCode;
	return last;
}

function randomNonce(): string {
	return Math.random().toString(36).slice(2, 10);
}

/** Mask a cell body that holds no `%%` header. */
function preparePython(source: string, lineOffset: number, nonce: string): PreparedFormat {
	if (source.trim() === '') return { kind: 'empty' };
	let tag = nonce;
	while (source.includes(`__cellar_ipy_${tag}_`)) tag = randomNonce();

	const originals = new Map<string, string>();
	let masked = '';
	let cursor = 0;
	let lastLine: LogicalLine | null = null;
	for (const line of logicalLines(source)) {
		if (source.slice(line.start, line.end).trim() !== '') lastLine = line;
		if (line.kind === 'python') continue;
		const text = source.slice(line.start, line.end);
		const from = line.kind === 'assign-magic' ? line.rhsStart! : line.start + (text.length - text.trimStart().length);
		const token = `__cellar_ipy_${tag}_${originals.size}__`;
		originals.set(token, source.slice(from, line.end).replace(/\r$/, ''));
		masked += source.slice(cursor, from) + token;
		cursor = line.end;
	}
	masked += source.slice(cursor);

	// The display-suppressing `;` on the last statement. Only a Python last line
	// carries one here: a magic keeps its own `;` inside its masked text.
	let semicolon = false;
	if (lastLine?.kind === 'python') {
		const at = lastCodeOffset(masked);
		if (at >= 0 && masked[at] === ';') {
			masked = masked.slice(0, at) + masked.slice(at + 1);
			semicolon = true;
		}
	}

	const restore = (formatted: string): RestoreResult => {
		let out = formatted.replace(/\s+$/, '');
		if (semicolon) {
			const at = lastCodeOffset(out);
			if (at >= 0) out = out.slice(0, at + 1) + ';' + out.slice(at + 1);
		}
		for (const [token, text] of originals) {
			const parts = out.split(token);
			if (parts.length !== 2) return { ok: false, reason: RESTORE_REFUSED_REASON };
			out = parts[0] + text + parts[1];
		}
		return { ok: true, source: out };
	};
	return { kind: 'python', text: masked, lineOffset, restore };
}

/**
 * Decide how to format one cell's source, and mask its IPython syntax.
 * `nonce` makes the placeholder names deterministic for tests.
 */
export function prepareForFormat(source: string, nonce: string = randomNonce()): PreparedFormat {
	const magic = cellMagicName(source);
	if (magic === null) return preparePython(source, 0, nonce);
	if (!PYTHON_BODY_CELL_MAGICS.has(magic)) {
		return { kind: 'skip', reason: `this is a %%${magic} cell, and its body is not Python` };
	}
	// Keep everything up to the end of the `%%name ...` line verbatim.
	const headerStart = source.indexOf('%%');
	const headerEnd = physicalEnd(source, headerStart);
	const header = source.slice(0, headerEnd).replace(/\r$/, '');
	const body = source.slice(headerEnd + 1);
	const lineOffset = header.split('\n').length;
	const inner = preparePython(body, lineOffset, nonce);
	if (inner.kind !== 'python') return inner;
	return {
		...inner,
		restore: (formatted) => {
			const r = inner.restore(formatted);
			return r.ok ? { ok: true, source: r.source === '' ? header : `${header}\n${r.source}` } : r;
		}
	};
}
