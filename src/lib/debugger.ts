/**
 * Cellar - stdin and the pdb debugger: the pure rules shared by server and UI.
 *
 * A cell that calls `input()`, `getpass()`, `pdb.set_trace()` or `breakpoint()`
 * makes the kernel send an `input_request` on its stdin channel and block until a
 * frontend answers it. Cellar shows that request as an input box under the cell,
 * and sends the typed line back as the `input_reply`. When the request comes from
 * pdb, the debugger hook (`server/debugHook.ts`) also reports where pdb stopped
 * and the frame's local variables, which the UI shows as a debugger panel.
 *
 * Everything here is browser-safe and kernel-free, so it is unit-tested directly.
 * See docs/dev-notes/kernel.md "stdin and the debugger".
 */

/** A pending stdin request of the running cell, as the run-queue snapshot carries it. */
export interface InputRequestView {
	/** The kernel's `input_request` msg_id. An answer must name it, so a stale answer is refused. */
	id: string;
	/** The prompt the kernel sent, for example `(Pdb) ` or `Name? `. */
	prompt: string;
	/** True for `getpass()`: the UI hides what is typed, and the echo masks it. */
	password: boolean;
}

/** One local variable of the frame pdb stopped in. */
export interface DebugLocal {
	name: string;
	type: string;
	/** A short, bounded `repr` of the value. */
	value: string;
}

/** Where pdb stopped, as the debugger hook reports it. */
export interface DebugStateView {
	/** The frame's file, as Python names it (a cell is a temp file under ipykernel). */
	file: string;
	/** 1-based line in that file. */
	line: number;
	/** The frame's function name, `<module>` for the cell's top level. */
	func: string;
	/**
	 * True when the frame is the RUNNING cell's own code (its top level, or a
	 * function the cell itself defines), so `line` is a line of that cell.
	 */
	inCell: boolean;
	locals: DebugLocal[];
	/** True when the frame had more locals than the hook reports. */
	localsTruncated: boolean;
	/**
	 * pdb's prompt, for example `ipdb> `. A stdin request with another prompt is
	 * not pdb's (an `input()` the debugged code called), so pdb is not paused.
	 */
	prompt: string;
}

/**
 * The input reply that ipykernel turns into `EOFError` (Ctrl-D). pdb treats EOF as
 * `quit`, and `input()` raises, so it is how Interrupt stops a cell that waits for
 * input. A plain SIGINT does not: ipykernel's pdb catches it, leaves the debugger
 * and runs the rest of the cell.
 */
export const EOF_REPLY = '\x04';

/** What the echo shows in place of a password. Matches JupyterLab. */
export const PASSWORD_MASK = '········';

/** The pdb command each debugger button sends. */
export const PDB_COMMANDS = {
	next: 'n',
	step: 's',
	continue: 'c',
	quit: 'q'
} as const;

export type PdbAction = keyof typeof PDB_COMMANDS;

/** Caps on what the hook may report, enforced again here on the wire payload. */
export const DEBUG_LOCALS_MAX = 40;
export const DEBUG_VALUE_MAX = 200;
const DEBUG_TEXT_MAX = 500;

/**
 * The line the cell's output gets once an input request is answered: the prompt
 * and what was typed, as a terminal shows it. A password shows as a mask.
 */
export function inputEcho(prompt: string, value: string, password: boolean): string {
	return `${prompt}${password ? PASSWORD_MASK : value}\n`;
}

function text(v: unknown, max: number): string | null {
	if (typeof v !== 'string') return null;
	return v.length > max ? v.slice(0, max - 1) + '…' : v;
}

/**
 * Validate a debugger-hook payload (`{op:'debug', ...}` from the `cellar.control`
 * comm) into a `DebugStateView`, or null when it is not one. The payload comes
 * from code in the user's kernel, so every field is checked and every string is
 * capped before it reaches a client.
 */
export function parseDebugState(data: unknown): DebugStateView | null {
	if (!data || typeof data !== 'object') return null;
	const d = data as Record<string, unknown>;
	if (d.op !== 'debug') return null;
	const file = text(d.file, DEBUG_TEXT_MAX);
	const func = text(d.func, DEBUG_TEXT_MAX);
	const line = d.line;
	const prompt = text(d.prompt, DEBUG_TEXT_MAX);
	if (file === null || func === null || prompt === null || typeof line !== 'number' || !Number.isInteger(line) || line < 1) return null;
	const locals: DebugLocal[] = [];
	const raw = Array.isArray(d.locals) ? d.locals : [];
	for (const item of raw) {
		if (locals.length >= DEBUG_LOCALS_MAX) break;
		if (!item || typeof item !== 'object') continue;
		const l = item as Record<string, unknown>;
		const name = text(l.name, DEBUG_TEXT_MAX);
		const type = text(l.type, DEBUG_TEXT_MAX);
		const value = text(l.value, DEBUG_VALUE_MAX);
		if (name === null || type === null || value === null) continue;
		locals.push({ name, type, value });
	}
	return {
		file,
		line,
		func,
		inCell: d.in_cell === true,
		locals,
		localsTruncated: d.truncated === true || raw.length > locals.length,
		prompt
	};
}

/** The short place pdb stopped at, for the debugger panel's title. */
export function debugLocation(state: DebugStateView): string {
	if (state.inCell) return state.func === '<module>' ? `line ${state.line}` : `${state.func}(), line ${state.line}`;
	const base = state.file.split(/[\\/]/).pop() || state.file;
	return `${state.func}() in ${base}:${state.line}`;
}
