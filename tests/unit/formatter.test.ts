import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeFailure, formatCellSources, stdinFilename } from '../../src/lib/server/formatter';
import { formatterBinary } from '../../src/lib/server/venv.js';
import { normalizeFormatter, FORMATTER_DEFAULT } from '../../src/lib/formatSettings';
import { validateSettingsJson } from '../../src/lib/settingsJson';

describe('describeFailure', () => {
	const name = '/work/nb.py';

	it('turns black\'s parse error into the cell\'s line and column', () => {
		const out = `error: cannot parse: ${name}:1:6\n    def f(:\n         ^\nParseError: bad input\n`;
		expect(describeFailure(out, name)).toBe('cannot parse: line 1, column 6 (ParseError: bad input)');
	});

	it('turns ruff\'s parse error into the cell\'s line and column', () => {
		const out = `error: Failed to parse ${name}:2:7: Expected a parameter or the end of the parameter list\n`;
		expect(describeFailure(out, name)).toBe('cannot parse line 2, column 7: Expected a parameter or the end of the parameter list');
	});

	it('adds the lines of a kept cell magic header back', () => {
		expect(describeFailure(`error: cannot parse: ${name}:1:2\n`, name, 1)).toBe('cannot parse: line 2, column 2');
	});

	it('drops the banner and colour codes, and keeps what the formatter said', () => {
		const out = '\x1b[31mOh no! 💥 💔 💥 The required version `22` does not match the running version `26.1`!\x1b[0m\n';
		expect(describeFailure(out, name)).toBe('The required version `22` does not match the running version `26.1`!');
	});

	it('never answers with an empty reason', () => {
		expect(describeFailure('', name)).toBe('the formatter failed without saying why');
	});
});

describe('stdinFilename', () => {
	it('names a .py file beside the notebook, so the project config is found', () => {
		expect(stdinFilename('/work/sub/analysis.ipynb')).toBe('/work/sub/analysis.py');
		expect(stdinFilename('/work/script.py')).toBe('/work/script.py');
	});
});

describe('formatter settings', () => {
	it('reads anything but a known formatter as black', () => {
		expect(normalizeFormatter('ruff')).toBe('ruff');
		expect(normalizeFormatter('yapf')).toBe(FORMATTER_DEFAULT);
		expect(normalizeFormatter(undefined)).toBe('black');
	});

	it('accepts the two keys in the user settings JSON and refuses a formatter it cannot run', () => {
		expect(validateSettingsJson('user', '{"cellar-formatter": "ruff", "cellar-format-on-run": true}').ok).toBe(true);
		expect(validateSettingsJson('user', '{"cellar-formatter": "yapf"}').ok).toBe(false);
	});
});

/**
 * The process half, against a stand-in `black` in a throwaway formatter env: it
 * logs its arguments and working folder, fails on `BAD`, and otherwise puts
 * spaces around `=`. The ready marker makes `ensureFormatter` use it as is.
 */
describe('formatCellSources', () => {
	let dir: string;
	let nbDir: string;
	let log: string;
	const prev = process.env.CELLAR_FORMATTER_VENV;

	beforeAll(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), 'cellar-fmt-')));
		const venv = join(dir, 'venv');
		nbDir = join(dir, 'project');
		mkdirSync(nbDir);
		log = join(dir, 'args.log');
		process.env.CELLAR_FORMATTER_VENV = venv;
		const bin = formatterBinary('black', venv);
		mkdirSync(join(bin, '..'), { recursive: true });
		writeFileSync(
			bin,
			[
				'#!/bin/sh',
				`echo "$PWD $@" >> '${log}'`,
				'input=$(cat)',
				'case "$input" in',
				'  *BAD*) echo "error: cannot parse: $3:1:4" >&2; printf "%s\\n" "$input"; exit 123;;',
				'esac',
				'printf "%s\\n" "$input" | sed "s/ *= */ = /"'
			].join('\n')
		);
		chmodSync(bin, 0o755);
		writeFileSync(join(venv, '.cellar-black-ready'), 'ok');
	});

	afterAll(() => {
		if (prev === undefined) delete process.env.CELLAR_FORMATTER_VENV;
		else process.env.CELLAR_FORMATTER_VENV = prev;
		rmSync(dir, { recursive: true, force: true });
	});

	it('formats, reports no change, refuses with the reason, and leaves non-Python cell magics alone', async () => {
		const nb = join(nbDir, 'nb.ipynb');
		const results = await formatCellSources(
			nb,
			[
				{ id: 'a', source: '%matplotlib inline\nx=1' },
				{ id: 'b', source: 'y = 2' },
				{ id: 'c', source: 'BAD=(' },
				{ id: 'd', source: '%%bash\necho a=b' },
				{ id: 'e', source: '   ' }
			],
			'black'
		);
		expect(results).toEqual([
			{ id: 'a', status: 'formatted', source: '%matplotlib inline\nx = 1' },
			{ id: 'b', status: 'unchanged' },
			{ id: 'c', status: 'refused', reason: 'cannot parse: line 1, column 4' },
			{ id: 'd', status: 'refused', reason: 'this is a %%bash cell, and its body is not Python' },
			{ id: 'e', status: 'unchanged' }
		]);
	});

	it('runs in the notebook folder and names a file there, so the project config applies', async () => {
		const nb = join(nbDir, 'analysis.ipynb');
		await formatCellSources(nb, [{ id: 'a', source: 'z=3' }], 'black');
		const last = readFileSync(log, 'utf8').trim().split('\n').pop()!;
		expect(last).toBe(`${nbDir} --quiet --stdin-filename ${join(nbDir, 'analysis.py')} -`);
	});

	it('refuses every cell with the reason when the formatter cannot be installed', async () => {
		const saved = process.env.PATH;
		process.env.PATH = '/nonexistent';
		try {
			const results = await formatCellSources(join(nbDir, 'nb.ipynb'), [{ id: 'a', source: 'x=1' }], 'ruff');
			expect(results).toEqual([
				{ id: 'a', status: 'refused', reason: 'Ruff is not available: uv is required but was not found on PATH.' }
			]);
		} finally {
			process.env.PATH = saved;
		}
	});
});
