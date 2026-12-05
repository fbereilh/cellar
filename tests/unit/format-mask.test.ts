import { describe, it, expect } from 'vitest';
import { prepareForFormat, RESTORE_REFUSED_REASON, type PreparedFormat } from '../../src/lib/server/format-mask';

const T = (n: number) => `__cellar_ipy_t_${n}__`;

function python(p: PreparedFormat) {
	if (p.kind !== 'python') throw new Error(`expected python, got ${p.kind}`);
	return p;
}

/** A stand-in formatter: `=` gets spaces, two-space indents become four, and a newline ends the file. */
function fakeFormat(text: string): string {
	return (
		text
			.split('\n')
			.map((l) => l.replace(/^( +)/, (s) => ' '.repeat(s.length * 2)).replace(/\s*=\s*/, ' = '))
			.join('\n') + '\n'
	);
}

describe('prepareForFormat masking', () => {
	it('passes plain Python through unchanged', () => {
		const p = python(prepareForFormat('x=1\ny = 2', 't'));
		expect(p.text).toBe('x=1\ny = 2');
		expect(p.lineOffset).toBe(0);
	});

	it('masks whole-line magics, shell escapes and help lines at their indentation', () => {
		const src = '%matplotlib inline\n!pip install x\nif a:\n  !echo hi\ndf?\n??np.load\nnp.*load*?';
		const p = python(prepareForFormat(src, 't'));
		expect(p.text).toBe(`${T(0)}\n${T(1)}\nif a:\n  ${T(2)}\n${T(3)}\n${T(4)}\n${T(5)}`);
	});

	it('masks only the right-hand side of a magic assignment', () => {
		const p = python(prepareForFormat('files = !ls -la\na, b = %timeit -o f()', 't'));
		expect(p.text).toBe(`files = ${T(0)}\na, b = ${T(1)}`);
	});

	it('keeps a magic backslash continuation in one placeholder', () => {
		const p = python(prepareForFormat('%pip install \\\n  numpy\nx=1', 't'));
		expect(p.text).toBe(`${T(0)}\nx=1`);
		expect(p.restore(p.text).ok && (p.restore(p.text) as { source: string }).source).toBe('%pip install \\\n  numpy\nx=1');
	});

	it('never reads a % or ! inside brackets, strings or a continuation as a magic', () => {
		const src = 'x = (a\n% b)\ns = """\n!not a shell\n%not a magic\n"""\ny = a \\\n  % b\nz = x != y';
		const p = python(prepareForFormat(src, 't'));
		expect(p.text).toBe(src);
	});

	it('does not let an unbalanced quote in a shell line swallow the lines after it', () => {
		const p = python(prepareForFormat("!echo it's here\nx=1\ny?", 't'));
		expect(p.text).toBe(`${T(0)}\nx=1\n${T(1)}`);
	});

	it('does not read a ? in a comment or a string as help syntax', () => {
		const src = "x = 1  # why?\ns = 'what?'";
		expect(python(prepareForFormat(src, 't')).text).toBe(src);
	});

	it('picks placeholder names the cell does not already use', () => {
		const p = python(prepareForFormat(`${T(0)} = 1\n%time f()`, 't'));
		expect(p.text.startsWith(`${T(0)} = 1\n__cellar_ipy_`)).toBe(true);
		expect(p.text).not.toContain(`\n${T(0)}`);
	});
});

describe('prepareForFormat restore', () => {
	it('puts every magic back, re-indented with the code around it', () => {
		const src = '%matplotlib inline\nfiles=!ls\nif a:\n  !echo hi\n  x=1\ndf?';
		const p = python(prepareForFormat(src, 't'));
		const r = p.restore(fakeFormat(p.text));
		expect(r).toEqual({ ok: true, source: '%matplotlib inline\nfiles = !ls\nif a:\n    !echo hi\n    x = 1\ndf?' });
	});

	it('takes the trailing semicolon off before formatting and puts it back after', () => {
		const p = python(prepareForFormat('plt.plot(x);', 't'));
		expect(p.text).toBe('plt.plot(x)');
		expect(p.restore('plt.plot(\n    x\n)\n')).toEqual({ ok: true, source: 'plt.plot(\n    x\n);' });
	});

	it('keeps the semicolon before a trailing comment', () => {
		const p = python(prepareForFormat('x=1;  # quiet\n# done', 't'));
		expect(p.text).toBe('x=1  # quiet\n# done');
		expect(p.restore('x = 1  # quiet\n# done\n')).toEqual({ ok: true, source: 'x = 1;  # quiet\n# done' });
	});

	it('leaves a semicolon inside a last-line magic to the magic', () => {
		const p = python(prepareForFormat('x=1\nout = !ls;', 't'));
		expect(p.text).toBe(`x=1\nout = ${T(0)}`);
		expect(p.restore(`x = 1\nout = ${T(0)}\n`)).toEqual({ ok: true, source: 'x = 1\nout = !ls;' });
	});

	it('refuses when a placeholder does not come back exactly once', () => {
		const p = python(prepareForFormat('%time f()\nx=1', 't'));
		expect(p.restore('x = 1\n')).toEqual({ ok: false, reason: RESTORE_REFUSED_REASON });
		expect(p.restore(`${T(0)}\n${T(0)}\n`)).toEqual({ ok: false, reason: RESTORE_REFUSED_REASON });
	});

	it('drops the trailing newline a formatter adds', () => {
		const p = python(prepareForFormat('x=1', 't'));
		expect(p.restore('x = 1\n\n')).toEqual({ ok: true, source: 'x = 1' });
	});
});

describe('prepareForFormat cell magics', () => {
	it('formats the body of a Python cell magic and keeps its header verbatim', () => {
		const p = python(prepareForFormat('%%timeit -n 10\nx=f( 1 )\n%time g()', 't'));
		expect(p.text).toBe(`x=f( 1 )\n${T(0)}`);
		expect(p.lineOffset).toBe(1);
		expect(p.restore(`x = f(1)\n${T(0)}\n`)).toEqual({ ok: true, source: '%%timeit -n 10\nx = f(1)\n%time g()' });
	});

	it('leaves a cell magic whose body is not Python alone, with a reason', () => {
		expect(prepareForFormat('%%bash\necho  hi')).toEqual({
			kind: 'skip',
			reason: 'this is a %%bash cell, and its body is not Python'
		});
		expect(prepareForFormat('\n%%html\n<b>x</b>').kind).toBe('skip');
	});

	it('has nothing to format in an empty cell or a bare Python cell magic', () => {
		expect(prepareForFormat('  \n\n').kind).toBe('empty');
		expect(prepareForFormat('%%time\n').kind).toBe('empty');
	});
});
