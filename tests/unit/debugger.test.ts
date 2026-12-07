/**
 * The pure stdin/pdb rules (`$lib/debugger`) and the Python debugger hook
 * (`server/debugHook.ts`), the latter run against the REAL stdlib pdb in python3.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	DEBUG_LOCALS_MAX,
	DEBUG_VALUE_MAX,
	EOF_REPLY,
	PASSWORD_MASK,
	PDB_COMMANDS,
	debugLocation,
	inputEcho,
	parseDebugState
} from '../../src/lib/debugger';
import { DEBUGGER_HOOK_CODE } from '../../src/lib/server/debugHook';

describe('stdin rules', () => {
	it('echoes the prompt and the answer, masking a password', () => {
		expect(inputEcho('Name? ', 'Ada', false)).toBe('Name? Ada\n');
		expect(inputEcho('Password: ', 'hunter2', true)).toBe(`Password: ${PASSWORD_MASK}\n`);
		expect(inputEcho('(Pdb) ', '', false)).toBe('(Pdb) \n');
	});

	it('sends the pdb commands the buttons name, and EOF as Ctrl-D', () => {
		expect(PDB_COMMANDS).toEqual({ next: 'n', step: 's', continue: 'c', quit: 'q' });
		expect(EOF_REPLY).toBe('\u0004');
	});
});

describe('parseDebugState', () => {
	const base = { op: 'debug', file: '/tmp/ipykernel_1/123.py', line: 3, func: '<module>', in_cell: true, locals: [], prompt: 'ipdb> ' };

	it('accepts a well-formed report', () => {
		expect(parseDebugState({ ...base, locals: [{ name: 'x', type: 'int', value: '1' }] })).toEqual({
			file: '/tmp/ipykernel_1/123.py',
			line: 3,
			func: '<module>',
			inCell: true,
			locals: [{ name: 'x', type: 'int', value: '1' }],
			localsTruncated: false,
			prompt: 'ipdb> '
		});
	});

	it('rejects what is not a debug report', () => {
		for (const bad of [null, 'debug', { op: 'restart' }, { ...base, line: 0 }, { ...base, line: 2.5 }, { ...base, line: '3' }, { ...base, file: 3 }, { ...base, func: null }, { ...base, prompt: undefined }]) {
			expect(parseDebugState(bad)).toBeNull();
		}
	});

	it('caps what code in the kernel can send to a client', () => {
		const many = Array.from({ length: DEBUG_LOCALS_MAX + 5 }, (_, i) => ({ name: `v${i}`, type: 'int', value: 'x'.repeat(DEBUG_VALUE_MAX * 2) }));
		const s = parseDebugState({ ...base, locals: [...many, { name: 1, type: 'int', value: '1' }] })!;
		expect(s.locals).toHaveLength(DEBUG_LOCALS_MAX);
		expect(s.localsTruncated).toBe(true);
		expect(s.locals[0].value.length).toBe(DEBUG_VALUE_MAX);
		expect(s.locals[0].value.endsWith('…')).toBe(true);
	});

	it('drops a malformed local and only reads in_cell when it is exactly true', () => {
		const s = parseDebugState({ ...base, in_cell: 'yes', locals: [{ name: 'ok', type: 'int', value: '1' }, { name: 'bad', type: 'int' }] })!;
		expect(s.inCell).toBe(false);
		expect(s.locals.map((l) => l.name)).toEqual(['ok']);
	});
});

describe('debugLocation', () => {
	const at = (over: Partial<Parameters<typeof debugLocation>[0]>) =>
		debugLocation({ file: '/x/site-packages/lib/mod.py', line: 7, func: '<module>', inCell: true, locals: [], localsTruncated: false, prompt: '(Pdb) ', ...over });
	it('names a line of the cell, and the function when it is not the top level', () => {
		expect(at({})).toBe('line 7');
		expect(at({ func: 'area' })).toBe('area(), line 7');
	});
	it('names the file for a frame outside the cell', () => {
		expect(at({ inCell: false, func: 'helper' })).toBe('helper() in mod.py:7');
	});
});

/**
 * The hook against the real stdlib pdb. The script runs a "cell" the way IPython
 * does - each top-level statement compiled as its own module and executed by a
 * function named `run_code` - and feeds pdb its commands on stdin. A fake `comm`
 * module records what the hook reports.
 */
function runHook(cell: string, commands: string[], { breakpointhook = false } = {}) {
	const py = spawnSync('python3', ['--version'], { encoding: 'utf8' });
	if (py.status !== 0) return null;
	const dir = mkdtempSync(join(tmpdir(), 'cellar-dbghook-'));
	const cellFile = join(dir, 'cell.py');
	writeFileSync(cellFile, cell);
	const script = `
import sys, io, json, ast, types, linecache
reports = []
comm = types.ModuleType('comm')
class _C:
    def close(self): pass
def create_comm(target_name=None, data=None):
    reports.append(data)
    return _C()
comm.create_comm = create_comm
sys.modules['comm'] = comm
# IPython sets sys.ps1 in every kernel. Python 3.14's pdb asks to confirm a quit
# that would end the process only when sys.ps1 is missing, so the kernel never asks.
sys.ps1 = 'In : '
def debugpy_breakpointhook(*a, **k):
    print('DEBUGPY')
if ${breakpointhook ? 'True' : 'False'}:
    sys.breakpointhook = debugpy_breakpointhook
exec(compile(${JSON.stringify(DEBUGGER_HOOK_CODE)}, '<cellar-startup>', 'exec'), {'__name__': '__main__'})
print('HOOK', sys.breakpointhook is sys.__breakpointhook__)
sys.stdin = io.StringIO(${JSON.stringify(commands.join('\n') + '\n')})
fname = ${JSON.stringify(cellFile)}
src = open(fname).read()
ns = {'__name__': '__main__', '_hidden': 1}
def run_code(code_obj):
    exec(code_obj, ns)
import bdb
try:
    for node in ast.parse(src).body:
        run_code(compile(ast.Module([node], []), fname, 'exec'))
except bdb.BdbQuit:
    print('QUIT')
print('REPORTS', json.dumps([[r['func'], r['line'], r['in_cell'], [l['name'] for l in r['locals']]] for r in reports if r['op'] == 'debug']))
print('OPS', json.dumps([r['op'] for r in reports]))
print('PROMPTS', json.dumps(sorted(set(r['prompt'] for r in reports if r['op'] == 'debug'))))
`;
	const run = spawnSync('python3', ['-c', script], { encoding: 'utf8', timeout: 20_000 });
	const out = run.stdout + run.stderr;
	// The line can follow a `(Pdb) ` prompt that pdb printed without a newline.
	const m = /REPORTS (.*)$/m.exec(out);
	const ops = /OPS (.*)$/m.exec(out);
	const prompts = /PROMPTS (.*)$/m.exec(out);
	return {
		out,
		reports: m ? (JSON.parse(m[1]) as [string, number, boolean, string[]][]) : null,
		ops: ops ? (JSON.parse(ops[1]) as string[]) : null,
		prompts: prompts ? (JSON.parse(prompts[1]) as string[]) : null
	};
}

describe('the debugger hook in real pdb', () => {
	it('steps a cell line by line, reports each stop, and steps into a cell function', () => {
		const cell = ['def area(w, h):', '    a = w * h', '    return a', 'x = 3', 'import pdb; pdb.set_trace()', 'y = area(x, 4)', 'z = y + 1', ''].join('\n');
		// Python 3.13 stops ON the set_trace() line, earlier versions on the next one.
		const probe = runHook(cell, ['c']);
		if (!probe) return; // no python3 on this machine
		expect(probe.reports, probe.out).not.toBeNull();
		const onTraceLine = probe.reports![0][1] === 5;
		const r = runHook(cell, [...(onTraceLine ? ['n'] : []), 's', 'n', 'n', 'n', 'n', 'c'])!;
		// Each stop is a line the user wrote. Plain pdb would stop at a --Return-- and
		// a --Call-- between two statements, and walk into run_code: the hook hides
		// those, so `n` from one statement lands on the next.
		expect(r.reports!.map(([func, line, inCell]) => [func, line, inCell])).toEqual([
			...(onTraceLine ? [['<module>', 5, true]] : []),
			['<module>', 6, true],
			['area', 1, true],
			['area', 2, true],
			['area', 3, true],
			['area', 3, true],
			['<module>', 7, true]
		]);
		expect(r.out).not.toContain('run_code');
		// Locals of the cell's top level hide functions and private names.
		expect(r.reports![0][3]).toEqual(['x']);
		expect(r.reports!.find(([func]) => func === 'area')![3]).toEqual(['w', 'h']);
	});

	it('reports again after a command that keeps pdb at its prompt', () => {
		const r = runHook(['x = 1', 'import pdb; pdb.set_trace()', 'y = 2', ''].join('\n'), ['p x', 'c']);
		if (!r) return;
		const lines = r.reports!.map(([, line]) => line);
		expect(lines).toHaveLength(2);
		expect(lines[1]).toBe(lines[0]);
		// The stdin prompt pdb asks with, so a request with another prompt is not pdb's.
		expect(r.prompts).toEqual(['(Pdb) ']);
	});

	it('reports the end of the debug session when pdb continues or quits, and a later stop again', () => {
		const cell = ['x = 1', 'import pdb; pdb.set_trace()', 'y = 2', 'import pdb; pdb.set_trace()', 'z = 3', ''].join('\n');
		const r = runHook(cell, ['c', 'p x', 'c']);
		if (!r) return;
		// The second stop reports again, after the first one ended.
		expect(r.ops, r.out).toEqual(['debug', 'debug_end', 'debug', 'debug', 'debug_end']);
		const q = runHook(['x = 1', 'import pdb; pdb.set_trace()', 'y = 2', ''].join('\n'), ['q']);
		expect(q!.ops, q!.out).toEqual(['debug', 'debug_end']);
	});

	it("gives breakpoint() back to pdb when ipykernel pointed it at debugpy", () => {
		const r = runHook(['x = 1', 'breakpoint()', 'y = 2', ''].join('\n'), ['c'], { breakpointhook: true });
		if (!r) return;
		expect(r.out).toContain('HOOK True');
		expect(r.out).not.toContain('DEBUGPY');
		expect(r.reports!.map(([, , inCell]) => inCell)).toEqual([true]);
	});
});
