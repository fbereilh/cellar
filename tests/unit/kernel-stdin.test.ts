/**
 * stdin: `input()`, `getpass()`, `pdb.set_trace()` and `breakpoint()` in a cell.
 *
 * THE BUG. `@jupyterlab/services` sends every execute with `allow_stdin: true`
 * unless told otherwise, and Cellar never answered an `input_request`. So a cell
 * that called `pdb.set_trace()` made the kernel wait for a reply that never came:
 * the cell read RUNNING forever and every later run queued behind it.
 *
 * These drive the REAL run-queue, executeCellRun, kernel.ts and MCP service, with
 * only the Jupyter layer faked. The fake kernel asks for input the way ipykernel
 * does: an `input_request` on the stdin channel, then nothing until an
 * `input_reply` arrives. Its pdb also behaves like ipykernel's: SIGINT makes it
 * leave the debugger and run the REST of the cell, while EOF (Ctrl-D) quits.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Reply = { content: { status: string; execution_count: number } };

const h = vi.hoisted(() => {
	let reqSeq = 0;
	interface FakeFuture {
		onIOPub: ((msg: unknown) => void) | null;
		onReply: ((msg: unknown) => void) | null;
		onStdin: ((msg: unknown) => void) | null;
		done: Promise<Reply>;
		dispose: ReturnType<typeof vi.fn>;
		sendInputReply: ReturnType<typeof vi.fn>;
		msg: { header: { msg_id: string } };
		resolve: (status?: string) => void;
		out: (text: string) => void;
		error: (ename: string, evalue?: string) => void;
		ask: (prompt: string, password?: boolean) => void;
		settled: boolean;
	}

	function makeFuture(): FakeFuture {
		let resolveDone: (v: Reply) => void = () => {};
		const f: FakeFuture = {
			onIOPub: null,
			onReply: null,
			onStdin: null,
			done: undefined as unknown as Promise<Reply>,
			dispose: vi.fn(),
			sendInputReply: vi.fn(),
			msg: { header: { msg_id: `exec-${++reqSeq}` } },
			settled: false,
			resolve: (status = 'ok') => {
				if (f.settled) return;
				f.settled = true;
				resolveDone({ content: { status, execution_count: 1 } });
			},
			out: (text) =>
				f.onIOPub?.({ header: { msg_type: 'stream' }, parent_header: {}, content: { name: 'stdout', text } }),
			error: (ename, evalue = '') =>
				f.onIOPub?.({ header: { msg_type: 'error' }, parent_header: {}, content: { ename, evalue, traceback: [ename] } }),
			ask: (prompt, password = false) =>
				f.onStdin?.({
					header: { msg_type: 'input_request', msg_id: `req-${++reqSeq}` },
					parent_header: {},
					content: { prompt, password }
				})
		};
		f.done = new Promise((res) => {
			resolveDone = res;
		});
		return f;
	}

	/** What a cell does with each answer, per marker in its code. */
	function behave(f: FakeFuture, code: string, allowStdin: boolean) {
		if (!/# (ASK|SECRET|PDB|STUBBORN)/.test(code)) {
			queueMicrotask(() => f.resolve('ok'));
			return;
		}
		// ipykernel with allow_stdin false: input() raises at once.
		if (!allowStdin) {
			queueMicrotask(() => {
				f.error('StdinNotImplementedError', 'raw_input was called, but this frontend does not support input requests.');
				f.resolve('error');
			});
			return;
		}
		const pdb = /# (PDB|STUBBORN)/.test(code);
		const prompt = pdb ? '(Pdb) ' : code.includes('# SECRET') ? 'Password: ' : 'Name? ';
		let inPdb = pdb;
		f.sendInputReply.mockImplementation((content: { value: string }) => {
			const v = content.value;
			if (v === '\x04') {
				// EOF: pdb quits and input() raises EOFError. A stubborn cell catches it
				// and keeps running until SIGINT.
				if (code.includes('# STUBBORN')) {
					h.hanging.push(f);
					return;
				}
				queueMicrotask(() => {
					f.error(inPdb ? 'BdbQuit' : 'EOFError');
					f.resolve('error');
				});
				return;
			}
			// pdb runs code that calls input(): Continue, or Next over that line.
			if (inPdb && code.includes('# THEN_ASK') && (v === 'c' || v === 'n')) {
				inPdb = false;
				queueMicrotask(() => {
					f.out('continued\n');
					f.ask('Name? ');
				});
				return;
			}
			if (inPdb && v !== 'c') {
				queueMicrotask(() => {
					f.out(`ran ${v}\n`);
					f.ask(prompt);
				});
				return;
			}
			queueMicrotask(() => {
				f.out(inPdb ? 'continued\n' : `hi ${v.length}\n`);
				f.resolve('ok');
			});
		});
		h.waiting.push(f);
		queueMicrotask(() => f.ask(prompt, code.includes('# SECRET')));
	}

	/** ipykernel's pdb answers SIGINT by leaving the debugger and running on. */
	function sigint() {
		for (const f of [...h.waiting, ...h.hanging]) {
			if (f.settled) continue;
			f.out('--KeyboardInterrupt--\n');
			f.resolve('ok');
		}
	}

	function makeFakeKernel() {
		const k = {
			id: 'kernel-stdin',
			name: 'python3',
			status: 'idle' as const,
			connectionStatus: 'connected' as string,
			commsOverSubshells: undefined as unknown,
			registerCommTarget: vi.fn((name: string, handler: (comm: unknown, msg: unknown) => void) => {
				h.targets.set(name, handler);
			}),
			statusChanged: { connect: vi.fn(), disconnect: vi.fn() },
			iopubMessage: { connect: vi.fn(), disconnect: vi.fn() },
			requestExecute: (args: { code?: string; allow_stdin?: boolean }) => {
				const code = typeof args?.code === 'string' ? args.code : '';
				h.sent.push({ code, allow_stdin: args.allow_stdin });
				const f = makeFuture();
				behave(f, code, args.allow_stdin === true);
				return f;
			},
			restart: vi.fn(async () => {}),
			interrupt: vi.fn(async () => sigint()),
			shutdown: vi.fn(async () => {}),
			reconnect: vi.fn(async () => {}),
			dispose: vi.fn()
		};
		return k;
	}

	return {
		makeFakeKernel,
		startNew: vi.fn(async () => makeFakeKernel()),
		targets: new Map<string, (comm: unknown, msg: unknown) => void>(),
		sent: [] as { code: string; allow_stdin?: boolean }[],
		waiting: [] as FakeFuture[],
		hanging: [] as FakeFuture[],
		getKernelModel: vi.fn(async () => ({ execution_state: 'busy' })),
		// `POST /api/kernels/<id>/interrupt`: the signal reaches the kernel.
		interruptKernel: vi.fn(async () => sigint())
	};
});

vi.mock('@jupyterlab/services', () => ({
	KernelManager: class {
		ready = Promise.resolve();
		startNew = h.startNew;
		runningChanged = { connect: vi.fn() };
		running() {
			return [][Symbol.iterator]();
		}
		dispose = vi.fn();
	},
	ServerConnection: { makeSettings: (o: unknown) => o },
	CommsOverSubshells: { Disabled: 'disabled' },
	KernelAPI: { getKernelModel: h.getKernelModel, interruptKernel: h.interruptKernel }
}));

vi.mock('../../src/lib/server/dataflow', async () => {
	const { currentSessionId } = await import('../../src/lib/server/kernel');
	return {
		getNotebookStaleness: async (nb?: string | null) => ({ sid: currentSessionId(nb), cells: {} }),
		analyzeDataflow: async () => ({})
	};
});

vi.mock('../../src/lib/server/logs', () => ({
	logInfo: vi.fn(),
	logWarn: vi.fn(),
	logError: vi.fn()
}));

let nbmod: typeof import('../../src/lib/server/notebook');
let queue: typeof import('../../src/lib/server/run-queue');
let runmod: typeof import('../../src/lib/server/run');
let kernelmod: typeof import('../../src/lib/server/kernel');
let svc: typeof import('../../src/lib/server/mcp/service');

const NB = 'stdin.ipynb';
const abs = () => nbmod.resolveNotebookPath(NB);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GRACE_MS = 150;

function newCell(source: string): string {
	return nbmod.addCell(null, 'code', abs(), null, source).id;
}

/** Start a user run the way the UI route does, holding its ticket. */
function startRun(cellId: string, source: string, actor: 'user' | 'agent' = 'user') {
	const nb = abs();
	const ticket = queue.enqueueRun({ nb, cellId, actor, source });
	if (ticket.duplicate) throw new Error('unreachable: fresh ticket expected');
	return ticket.wait().then(() =>
		runmod.executeCellRun({ nb, cellId, actor, source: ticket.source() }).finally(() => ticket.done())
	);
}

async function until(fn: () => boolean, what: string, budgetMs = 3000) {
	const deadline = Date.now() + budgetMs;
	while (!fn() && Date.now() < deadline) await sleep(5);
	if (!fn()) throw new Error(`timed out after ${budgetMs}ms waiting for: ${what}`);
}

const running = () => queue.queueStateFor(abs()).running;
const outputText = (outputs: unknown[]) =>
	outputs.map((o) => {
		const out = o as { text?: string | string[]; ename?: string };
		return out.ename ? `<${out.ename}>` : Array.isArray(out.text) ? out.text.join('') : (out.text ?? '');
	}).join('');

beforeAll(async () => {
	const ws = mkdtempSync(join(tmpdir(), 'cellar-stdin-'));
	process.env.CELLAR_WORKSPACE = ws;
	process.env.CELLAR_KERNEL_IDLE_TIMEOUT_MS = '60000';
	process.env.CELLAR_KERNEL_INTERRUPT_GRACE_MS = String(GRACE_MS);
	nbmod = await import('../../src/lib/server/notebook');
	queue = await import('../../src/lib/server/run-queue');
	runmod = await import('../../src/lib/server/run');
	kernelmod = await import('../../src/lib/server/kernel');
	svc = await import('../../src/lib/server/mcp/service');
	nbmod.createNotebook(NB, null, { focus: false });
	nbmod.setActiveNotebook(NB);
});

beforeEach(() => {
	h.sent.length = 0;
	h.waiting.length = 0;
	h.hanging.length = 0;
	h.interruptKernel.mockClear();
});

describe('a user run answers input from the UI', () => {
	it('shows the prompt in the run-queue snapshot and sends the answer back', async () => {
		const c = newCell('name = input("Name? ")  # ASK');
		const runP = startRun(c, 'name = input("Name? ")  # ASK');
		await until(() => !!running()?.input, 'the input request to reach the snapshot');

		// The reproduction: the run asked with stdin allowed, and now WAITS - nothing
		// answers it on its own.
		expect(h.sent.at(-1)!.allow_stdin).toBe(true);
		const input = running()!.input!;
		expect(input).toMatchObject({ prompt: 'Name? ', password: false });

		expect(kernelmod.answerInput(abs(), input.id, 'Ada')).toBe(true);
		const reply = h.waiting.at(-1)!.sendInputReply.mock.calls[0];
		expect(reply[0]).toEqual({ status: 'ok', value: 'Ada' });
		expect(reply[1]).toMatchObject({ msg_id: input.id, msg_type: 'input_request' });

		const run = await runP;
		expect(run.status).toBe('ok');
		// The transcript reads as a terminal: prompt, answer, then what followed.
		expect(outputText(run.outputs)).toBe('Name? Ada\nhi 3\n');
		expect(running()).toBeNull();
	});

	it('masks a password in the echo and never stores it', async () => {
		const c = newCell('pw = getpass()  # SECRET');
		const runP = startRun(c, 'pw = getpass()  # SECRET');
		await until(() => !!running()?.input, 'the password request');
		expect(running()!.input!.password).toBe(true);
		kernelmod.answerInput(abs(), running()!.input!.id, 'hunter2');
		const run = await runP;
		const text = outputText(run.outputs);
		expect(text).toBe('Password: ········\nhi 7\n');
		expect(text).not.toContain('hunter2');
	});

	it('refuses an answer for a prompt that has gone', async () => {
		const c = newCell('name = input()  # ASK');
		const runP = startRun(c, 'name = input()  # ASK');
		await until(() => !!running()?.input, 'the input request');
		const id = running()!.input!.id;
		expect(kernelmod.answerInput(abs(), 'req-stale', 'x')).toBe(false);
		expect(h.waiting.at(-1)!.sendInputReply).not.toHaveBeenCalled();
		expect(kernelmod.answerInput(abs(), id, 'one')).toBe(true);
		// The same prompt cannot be answered twice.
		expect(kernelmod.answerInput(abs(), id, 'two')).toBe(false);
		await runP;
		expect(kernelmod.answerInput(abs(), id, 'late')).toBe(false);
	});

	it('steps pdb one command at a time, each a fresh prompt', async () => {
		const c = newCell('import pdb; pdb.set_trace()  # PDB');
		const runP = startRun(c, 'import pdb; pdb.set_trace()  # PDB');
		for (const cmd of ['n', 'p x', 's']) {
			await until(() => !!running()?.input, `the pdb prompt before ${cmd}`);
			const id = running()!.input!.id;
			expect(kernelmod.answerInput(abs(), id, cmd)).toBe(true);
			await until(() => running()?.input?.id !== id, 'the prompt to move on');
		}
		await until(() => !!running()?.input, 'the last prompt');
		kernelmod.answerInput(abs(), running()!.input!.id, 'c');
		const run = await runP;
		expect(outputText(run.outputs)).toBe('(Pdb) n\nran n\n(Pdb) p x\nran p x\n(Pdb) s\nran s\n(Pdb) c\ncontinued\n');
	});

	it('routes where pdb stopped to the running cell, and clears it when the run ends', async () => {
		const c = newCell('breakpoint()  # PDB');
		const runP = startRun(c, 'breakpoint()  # PDB');
		await until(() => !!running()?.input, 'the pdb prompt');
		const control = h.targets.get('cellar.control')!;
		control({}, { content: { data: { op: 'debug', file: '/tmp/cell.py', line: 3, func: '<module>', in_cell: true, locals: [{ name: 'x', type: 'int', value: '1' }], prompt: '(Pdb) ' } } });
		expect(running()!.debug).toEqual({
			file: '/tmp/cell.py',
			line: 3,
			func: '<module>',
			inCell: true,
			locals: [{ name: 'x', type: 'int', value: '1' }],
			localsTruncated: false,
			prompt: '(Pdb) '
		});
		// A malformed report is dropped, never forwarded.
		control({}, { content: { data: { op: 'debug', line: 'three' } } });
		expect(running()!.debug!.line).toBe(3);

		kernelmod.answerInput(abs(), running()!.input!.id, 'c');
		await runP;
		expect(running()).toBeNull();
		// A late report with no run to own it reaches nobody.
		control({}, { content: { data: { op: 'debug', file: '/tmp/cell.py', line: 4, func: '<module>', in_cell: true, locals: [], prompt: '(Pdb) ' } } });
		expect(running()).toBeNull();
	});

	it('drops the pdb state when Next runs a line that calls input(), so its prompt is not shown as pdb', async () => {
		const code = 'breakpoint()  # PDB # THEN_ASK';
		const runP = startRun(newCell(code), code);
		await until(() => !!running()?.input, 'the pdb prompt');
		h.targets.get('cellar.control')!({}, { content: { data: { op: 'debug', file: '/tmp/cell.py', line: 2, func: '<module>', in_cell: true, locals: [], prompt: '(Pdb) ' } } });
		const pdbPrompt = running()!.input!.id;
		// pdb sends nothing for a step: the only sign is the prompt of the request.
		kernelmod.answerInput(abs(), pdbPrompt, 'n');
		await until(() => !!running()?.input && running()!.input!.id !== pdbPrompt, 'the input() prompt');
		expect(running()!.input!.prompt).toBe('Name? ');
		expect(running()!.debug).toBeUndefined();
		kernelmod.answerInput(abs(), running()!.input!.id, 'Ada');
		const run = await runP;
		expect(outputText(run.outputs)).toBe('(Pdb) n\ncontinued\nName? Ada\nhi 3\n');
	});

	it('clears the pdb state when pdb continues, so a later input() prompt has no debugger', async () => {
		const code = 'breakpoint()  # PDB # THEN_ASK';
		const runP = startRun(newCell(code), code);
		await until(() => !!running()?.input, 'the pdb prompt');
		const control = h.targets.get('cellar.control')!;
		control({}, { content: { data: { op: 'debug', file: '/tmp/cell.py', line: 1, func: '<module>', in_cell: true, locals: [], prompt: '(Pdb) ' } } });
		expect(running()!.debug!.line).toBe(1);
		const pdbPrompt = running()!.input!.id;
		kernelmod.answerInput(abs(), pdbPrompt, 'c');
		// The hook reports that pdb left its prompt for good, before the cell runs on.
		control({}, { content: { data: { op: 'debug_end' } } });
		await until(() => !!running()?.input && running()!.input!.id !== pdbPrompt, 'the input() prompt');
		expect(running()!.input!.prompt).toBe('Name? ');
		expect(running()!.debug).toBeUndefined();
		kernelmod.answerInput(abs(), running()!.input!.id, 'Ada');
		const run = await runP;
		expect(outputText(run.outputs)).toBe('(Pdb) c\ncontinued\nName? Ada\nhi 3\n');
	});
});

describe('the user can always get out', () => {
	it('Interrupt answers a waiting pdb with EOF, which stops the cell without a signal', async () => {
		const c = newCell('import pdb; pdb.set_trace()  # PDB');
		const runP = startRun(c, 'import pdb; pdb.set_trace()  # PDB');
		await until(() => !!running()?.input, 'the pdb prompt');

		const res = await kernelmod.interruptKernel(abs());
		const run = await runP;

		expect(h.waiting.at(-1)!.sendInputReply).toHaveBeenCalledWith({ status: 'ok', value: '\x04' }, expect.anything());
		// SIGINT is what made ipykernel's pdb run the REST of the cell; it was not needed.
		expect(h.interruptKernel).not.toHaveBeenCalled();
		expect(res.stopped).toBe('kernel');
		expect(run.status).toBe('error');
		// No echo for the EOF: the user typed nothing.
		expect(outputText(run.outputs)).toBe('<BdbQuit>');
		expect(running()).toBeNull();
	});

	it('Interrupt on input() raises EOFError in the cell', async () => {
		const c = newCell('name = input()  # ASK');
		const runP = startRun(c, 'name = input()  # ASK');
		await until(() => !!running()?.input, 'the input request');
		await kernelmod.interruptKernel(abs());
		const run = await runP;
		expect(outputText(run.outputs)).toBe('<EOFError>');
		expect(h.interruptKernel).not.toHaveBeenCalled();
	});

	it('falls back to the signal when EOF does not end the run', async () => {
		const c = newCell('loop_on_input()  # STUBBORN');
		const runP = startRun(c, 'loop_on_input()  # STUBBORN');
		await until(() => !!running()?.input, 'the prompt');
		const res = await kernelmod.interruptKernel(abs());
		await runP;
		expect(h.interruptKernel).toHaveBeenCalledTimes(1);
		expect(res.stopped).toBe('kernel');
		expect(running()).toBeNull();
	});

	it('after an interrupt, a prompt the same run makes again is answered with EOF', async () => {
		const c = newCell('pdb loop  # STUBBORN');
		const runP = startRun(c, 'pdb loop  # STUBBORN');
		await until(() => !!running()?.input, 'the prompt');
		const f = h.waiting.at(-1)!;
		const interrupted = kernelmod.interruptKernel(abs());
		await until(() => f.sendInputReply.mock.calls.length === 1, 'the EOF');
		// The cell asks again inside the grace window: no box, just EOF.
		f.ask('(Pdb) ');
		expect(f.sendInputReply).toHaveBeenCalledTimes(2);
		expect(f.sendInputReply.mock.calls[1][0]).toEqual({ status: 'ok', value: '\x04' });
		expect(running()?.input).toBeUndefined();
		await interrupted;
		await runP;
	});

	it('a run queued behind a waiting cell runs once the prompt is answered', async () => {
		const a = newCell('x = input()  # ASK');
		const b = newCell('print(1)');
		const runA = startRun(a, 'x = input()  # ASK');
		await until(() => !!running()?.input, 'the prompt');
		const runB = startRun(b, 'print(1)');
		expect(queue.queueStateFor(abs()).queue.map((e) => e.cellId)).toEqual([b]);
		// The prompt stays answerable while another run waits behind it.
		expect(kernelmod.answerInput(abs(), running()!.input!.id, 'go')).toBe(true);
		await runA;
		expect((await runB).status).toBe('ok');
	});
});

describe('runs nobody can answer never wait for input', () => {
	it('an agent run is sent without stdin, so input() fails at once', async () => {
		const c = newCell('name = input()  # ASK');
		const run = await startRun(c, 'name = input()  # ASK', 'agent');
		expect(h.sent.at(-1)!.allow_stdin).toBe(false);
		expect(run.status).toBe('error');
		expect(outputText(run.outputs)).toBe('<StdinNotImplementedError>');
	});

	it('MCP run_cell names what happened and what the user can do', async () => {
		const c = newCell('import pdb; pdb.set_trace()  # PDB');
		const r = (await svc.runCell(c, abs()))!;
		expect(r.status).toBe('error');
		expect(r.note).toBe(svc.STDIN_REFUSED_NOTE);
		expect(String(r.note)).toMatch(/Ask the user to run the cell in Cellar/);
	});

	it('a Cellar probe is sent without stdin', async () => {
		await kernelmod.execute(abs(), 'probe()', () => {}, { internal: true, allowStdin: true });
		expect(h.sent.at(-1)!.allow_stdin).toBe(false);
	});

	it('run_queue tells an agent a cell waits for input, and nothing of the debugger', async () => {
		const c = newCell('breakpoint()  # PDB');
		const runP = startRun(c, 'breakpoint()  # PDB');
		await until(() => !!running()?.input, 'the pdb prompt');
		h.targets.get('cellar.control')!({}, { content: { data: { op: 'debug', file: '/tmp/c.py', line: 1, func: '<module>', in_cell: true, locals: [{ name: 'secret', type: 'str', value: "'s3'" }], prompt: '(Pdb) ' } } });
		await until(() => !!running()?.debug, 'the debug state');

		const q = svc.getRunQueue();
		const mine = Object.values(q.notebooks)[0].running as Record<string, unknown>;
		expect(mine.waiting_for_input).toBe(true);
		expect(mine).not.toHaveProperty('input');
		expect(mine).not.toHaveProperty('debug');
		expect(JSON.stringify(q)).not.toContain('s3');

		kernelmod.answerInput(abs(), running()!.input!.id, 'c');
		await runP;
	});
});
