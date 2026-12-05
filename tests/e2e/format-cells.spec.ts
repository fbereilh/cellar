import { test, expect, type Page } from '@playwright/test';
import { type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeAvailable, bootCellar, killCellar, removeWorkspace } from './harness';

/**
 * Formatting Python code cells with black.
 *
 * The masking rules and the formatter process are unit-tested
 * (`tests/unit/format-mask.test.ts`, `tests/unit/formatter.test.ts`). What only
 * the real app proves is the wiring: that the Format button and the shortcut
 * reach the real black, that the result lands in the editor and on disk, that
 * one undo takes the whole format back, that a refused format leaves the cell
 * alone and says why, and that format on run formats what runs - or runs the
 * cell unformatted, with a notice, when black refuses it.
 *
 * Black comes from Cellar's own formatter env, which
 * `scripts/ensure-e2e-runtime.js` provisions before the suite starts.
 *
 * Boots the REAL launcher, so it SKIPS when that runtime is missing.
 */

let launcher: ChildProcess | null = null;
let workspace = '';
let baseURL = '';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

const NB = {
	button: 'button.ipynb',
	refused: 'refused.ipynb',
	all: 'all.ipynb',
	shortcut: 'shortcut.ipynb',
	onRun: 'on-run.ipynb',
	mojo: 'mojo.ipynb'
} as const;

type CellSpec = { type: 'code' | 'markdown'; source: string };

/** nbformat 4.5 notebook from ordered cell specs; ids are `c0`, `c1`, ... */
function buildNotebook(specs: CellSpec[], metadata: Record<string, unknown> = {}): string {
	const cells = specs.map((s, i) => {
		const base = { cell_type: s.type, id: `c${i}`, metadata: {}, source: [s.source] };
		return s.type === 'code' ? { ...base, execution_count: null, outputs: [] } : base;
	});
	return JSON.stringify({
		cells,
		metadata: { kernelspec: { name: 'python3', display_name: 'python3' }, ...metadata },
		nbformat: 4,
		nbformat_minor: 5
	});
}

const MESSY = "%matplotlib inline\nx={  'a':37,'b':42}\nfiles = !ls\nprint( x );";
const TIDY = '%matplotlib inline\nx = {"a": 37, "b": 42}\nfiles = !ls\nprint(x);';
const BROKEN = 'def f(:\n  pass';

/** The source of cell `id` in `file`, read from the `.ipynb` ON DISK. */
function sourceOnDisk(file: string, id: string): string {
	const cells = JSON.parse(readFileSync(join(workspace, file), 'utf8')).cells as { id: string; source: string[] | string }[];
	const cell = cells.find((c) => c.id === id);
	return Array.isArray(cell?.source) ? cell.source.join('') : (cell?.source ?? '');
}

/**
 * Cell `id` of the notebook on screen. Cell ids repeat across notebooks, and the
 * tab session keeps earlier tests' notebooks open in hidden panes.
 */
function cell(page: Page, id: string) {
	return page.locator(`[data-cell-id="${id}"]`).filter({ visible: true });
}

async function openNotebook(page: Page, file: string): Promise<void> {
	await page.goto(baseURL);
	await page.getByTestId('tree-file').filter({ hasText: file }).first().click();
	await expect(page.getByTestId('notebook-toolbar').filter({ visible: true })).toBeVisible({ timeout: 30_000 });
	await expect(cell(page, 'c0')).toBeVisible({ timeout: 30_000 });
}

test.beforeAll(async () => {
	test.skip(!runtimeAvailable(), 'kernel runtime (uv + python3 + host-venv) not available — E2E is local-only');
	workspace = mkdtempSync(join(tmpdir(), 'cellar-format-'));
	writeFileSync(
		join(workspace, NB.button),
		buildNotebook([
			{ type: 'code', source: MESSY },
			{ type: 'markdown', source: '# Not   code' }
		])
	);
	writeFileSync(join(workspace, NB.refused), buildNotebook([{ type: 'code', source: BROKEN }]));
	writeFileSync(
		join(workspace, NB.all),
		buildNotebook([
			{ type: 'code', source: 'a=1' },
			{ type: 'markdown', source: 'b=2' },
			{ type: 'code', source: 'c=[1,2,\n3]' },
			{ type: 'code', source: 'done = True' },
			{ type: 'code', source: '%%bash\necho  hi' }
		])
	);
	writeFileSync(join(workspace, NB.shortcut), buildNotebook([{ type: 'code', source: 'y=( 1 )' }]));
	writeFileSync(
		join(workspace, NB.onRun),
		buildNotebook([
			{ type: 'code', source: "ran=dict(a = 1)\nprint( 'ran', ran['a'] )" },
			{ type: 'code', source: BROKEN }
		])
	);
	writeFileSync(
		join(workspace, NB.mojo),
		buildNotebook([{ type: 'code', source: 'def main():\n    print("hi")' }], { cellar: { language: 'mojo' } })
	);
	const booted = await bootCellar(workspace);
	launcher = booted.proc;
	baseURL = booted.url;
});

test.afterAll(async () => {
	if (launcher) killCellar(launcher);
	removeWorkspace(workspace);
});

test('the Format button formats around IPython syntax, saves, and one undo takes it back', async ({ page }) => {
	await openNotebook(page, NB.button);
	// Only a Python code cell offers the button.
	await expect(cell(page, 'c1').getByTestId('format-cell')).toHaveCount(0);

	await cell(page, 'c0').getByTestId('format-cell').click();
	await expect.poll(() => sourceOnDisk(NB.button, 'c0'), { timeout: 30_000 }).toBe(TIDY);
	await expect(cell(page, 'c0').locator('.cm-content')).toContainText('x = {"a": 37, "b": 42}');
	await expect(page.getByTestId('app-notice')).toHaveText(/Black formatted this cell\./);

	// One undo restores the whole cell, and the restored text is saved again.
	await cell(page, 'c0').locator('.cm-content').click();
	await page.keyboard.press(`${MOD}+z`);
	await expect.poll(() => sourceOnDisk(NB.button, 'c0'), { timeout: 30_000 }).toBe(MESSY);
});

test('a cell black cannot parse is left unchanged, with the reason', async ({ page }) => {
	await openNotebook(page, NB.refused);
	await cell(page, 'c0').getByTestId('format-cell').click();
	await expect(page.getByTestId('app-notice')).toHaveText(
		/Black did not format this cell: cannot parse: line 1, column 6/,
		{ timeout: 30_000 }
	);
	expect(sourceOnDisk(NB.refused, 'c0')).toBe(BROKEN);
	await expect(cell(page, 'c0').locator('.cm-content, [data-testid="static-code"]').first()).toContainText('def f(:');
});

test('Format all formats every Python code cell and skips the rest', async ({ page }) => {
	await openNotebook(page, NB.all);
	await page.getByTestId('app-menu').click();
	await page.getByTestId('format-all').click();
	await expect.poll(() => sourceOnDisk(NB.all, 'c0'), { timeout: 30_000 }).toBe('a = 1');
	expect(sourceOnDisk(NB.all, 'c2')).toBe('c = [1, 2, 3]');
	expect(sourceOnDisk(NB.all, 'c1')).toBe('b=2');
	expect(sourceOnDisk(NB.all, 'c4')).toBe('%%bash\necho  hi');
	await expect(page.getByTestId('app-notice')).toContainText(
		'Black formatted 2 cells, 1 cell needed no changes. 1 cell not formatted - this is a %%bash cell, and its body is not Python.'
	);
});

test('F in command mode formats the selected cell', async ({ page }) => {
	await openNotebook(page, NB.shortcut);
	await cell(page, 'c0').locator('.cm-content, [data-testid="static-code"]').first().click();
	await page.keyboard.press('Escape');
	await page.keyboard.press('f');
	await expect.poll(() => sourceOnDisk(NB.shortcut, 'c0'), { timeout: 30_000 }).toBe('y = 1');
});

test('format on run runs the formatted code, and runs a refused cell unformatted', async ({ page }) => {
	await openNotebook(page, NB.onRun);
	await page.keyboard.press(`${MOD}+k`);
	await page.getByTestId('command-palette-input').fill('Open settings');
	await page.getByTestId('command-palette-input').press('Enter');
	await expect(page.getByTestId('settings-modal')).toBeVisible();
	await page.getByTestId('format-settings-control').scrollIntoViewIfNeeded();
	await expect(page.getByTestId('settings-formatter')).toHaveValue('black');
	await page.getByTestId('settings-format-on-run').check();
	await page.getByTestId('settings-close').click();
	await expect(page.getByTestId('settings-modal')).toHaveCount(0);

	await cell(page, 'c0').getByTestId('run').click();
	await expect(cell(page, 'c0')).toContainText('ran 1', { timeout: 90_000 });
	expect(sourceOnDisk(NB.onRun, 'c0')).toBe('ran = dict(a=1)\nprint("ran", ran["a"])');

	await cell(page, 'c1').getByTestId('run').click();
	await expect(page.getByTestId('app-notice')).toHaveText(
		/Formatting skipped, the cell ran unformatted: cannot parse: line 1, column 6/,
		{ timeout: 30_000 }
	);
	await expect(cell(page, 'c1')).toContainText('SyntaxError', { timeout: 60_000 });
	expect(sourceOnDisk(NB.onRun, 'c1')).toBe(BROKEN);
});

test('a Mojo notebook offers no Format button and cannot Format all', async ({ page }) => {
	await openNotebook(page, NB.mojo);
	await page.getByTestId('app-menu').click();
	await expect(page.getByTestId('format-all')).toBeDisabled();
	await expect(cell(page, 'c0').getByTestId('format-cell')).toHaveCount(0);
});
