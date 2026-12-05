import { test, expect, type Page } from '@playwright/test';
import { type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeAvailable, bootCellar, killCellar, removeWorkspace } from './harness';
import { paneMetric, setScrollTop } from './notebook-scroll';

/**
 * Clicking into a code cell to edit it must not move the page.
 *
 * A cell shows a static render of its source until the first click builds the
 * CodeMirror editor. `buildEditor()` mounts the editor above the static render,
 * so for one layout the box holds both. When the clicked cell's top was scrolled
 * out above the pane, Chrome's scroll anchor was a line of that static render: it
 * moved down by the editor's height, so the pane scrolled by the same amount, and
 * the static render then left the DOM. The user saw another cell under the
 * pointer and the caret landed on the cell's last line. The same moment also
 * measured both renders as one, so a 24-line cell grew a collapse toggle.
 *
 * Each test places a cell with its top above the pane, clicks a line of its static
 * render, and proves that the pane did not scroll, that the same line is still
 * under the pointer, and that the caret is on that line. The notebook is large
 * enough that windowing is active at the shipped default.
 */

let launcher: ChildProcess | null = null;
let workspace = '';
let baseURL = '';

const CELLS = 60;
const TALL_LINES = 70; // taller than the 576px editor cap, so it auto-collapses
const MEDIUM_LINES = 24; // between half the cap and the cap
const kindOf = (i: number) => (i % 3 === 0 ? 'tall' : i % 3 === 1 ? 'medium' : 'short');
const idOf = (i: number) => `c-${String(i).padStart(3, '0')}-${kindOf(i)}`;

function notebookJson(): string {
	const cells = Array.from({ length: CELLS }, (_, i) => {
		const n = kindOf(i) === 'tall' ? TALL_LINES : kindOf(i) === 'medium' ? MEDIUM_LINES : 3;
		const source = Array.from({ length: n }, (_, k) => `c${i}_line_${k} = ${k}` + (k === n - 1 ? '' : '\n'));
		return { cell_type: 'code', id: idOf(i), metadata: {}, execution_count: null, source, outputs: [] };
	});
	return JSON.stringify({
		nbformat: 4,
		nbformat_minor: 5,
		metadata: { kernelspec: { name: 'python3', display_name: 'python3' } },
		cells
	});
}

test.beforeAll(async () => {
	test.skip(!runtimeAvailable(), 'kernel runtime (uv + python3 + host-venv) not available - E2E is local-only');
	workspace = mkdtempSync(join(tmpdir(), 'cellar-click-edit-e2e-'));
	writeFileSync(join(workspace, 'notebook.ipynb'), notebookJson());
	const booted = await bootCellar(workspace);
	launcher = booted.proc;
	baseURL = booted.url;
});

test.afterAll(async () => {
	if (launcher) killCellar(launcher);
	launcher = null;
	if (workspace && existsSync(workspace)) removeWorkspace(workspace);
});

async function openNotebook(page: Page): Promise<void> {
	await page.setViewportSize({ width: 1400, height: 900 });
	await page.goto(`${baseURL}/?ws=${encodeURIComponent(workspace)}`);
	const openButton = page.getByTestId('empty-open-notebook');
	await expect(openButton.or(page.getByTestId('cell').first())).toBeVisible();
	if (await openButton.isVisible().catch(() => false)) await openButton.click();
	await expect(page.getByTestId('cell').first()).toBeVisible({ timeout: 30_000 });
	// The precondition this spec is about: windowing is on, so cells off screen
	// are spacers whose heights are estimates until they mount.
	await expect.poll(() => page.getByTestId('cell-spacer').count(), { timeout: 30_000 }).toBeGreaterThan(0);
}

/** Viewport rect of the pane and of a mounted cell's source box (null when unmounted). */
async function rects(page: Page, id: string) {
	return page.evaluate((cellId) => {
		let pane = document.querySelector('[data-testid="cell"]') as HTMLElement | null;
		while (pane) {
			const s = getComputedStyle(pane);
			if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && pane.scrollHeight > pane.clientHeight) break;
			pane = pane.parentElement;
		}
		const cell = document.querySelector(`[data-cell-id="${CSS.escape(cellId)}"]`) as HTMLElement | null;
		const box = cell?.querySelector('[data-testid="editor-scroll"]') as HTMLElement | null;
		if (!pane || !cell || !box) return null;
		const p = pane.getBoundingClientRect();
		const c = cell.getBoundingClientRect();
		const b = box.getBoundingClientRect();
		return { paneTop: p.top, paneBottom: p.bottom, cellTop: c.top, boxTop: b.top, boxBottom: b.bottom, boxLeft: b.left };
	}, id);
}

/**
 * Scroll until the cell's top sits `above` px over the pane's top edge. Each pass
 * re-reads the cell, because the cells it scrolls past mount and replace their
 * estimated heights with measured ones.
 */
async function placeTopAbovePane(page: Page, id: string, above: number): Promise<void> {
	for (let pass = 0; pass < 10; pass++) {
		const r = await rects(page, id);
		const top = await paneMetric(page, 'scrollTop');
		if (r && Math.abs(r.cellTop - (r.paneTop - above)) < 1) return;
		await setScrollTop(page, r ? top + r.cellTop - (r.paneTop - above) : top + 2000);
		await page.waitForTimeout(200);
	}
	throw new Error(`could not place ${id} ${above}px above the pane top`);
}

/** Walk the pane down from the top in steps shorter than the view, so every cell above `id` mounts and is measured. */
async function measureEverythingAbove(page: Page, id: string): Promise<void> {
	await setScrollTop(page, 0);
	for (let step = 0; step < 200 && !(await rects(page, id)); step++) {
		await setScrollTop(page, (await paneMetric(page, 'scrollTop')) + 600);
		await page.waitForTimeout(80);
	}
}

/** The cell and the source line under a viewport point, from the static render or the editor. */
async function spotAt(page: Page, x: number, y: number) {
	return page.evaluate(
		({ x, y }) => {
			const el = document.elementFromPoint(x, y);
			const line = el?.closest('.cm-static-line, .cm-line');
			return { cell: el?.closest('[data-cell-id]')?.getAttribute('data-cell-id') ?? null, line: line?.textContent ?? null };
		},
		{ x, y }
	);
}

/** The text of the editor line that holds the caret, or null when no editor has focus. */
async function caretLine(page: Page): Promise<string | null> {
	return page.evaluate(() => {
		const node = window.getSelection()?.focusNode;
		const el = node && (node.nodeType === 1 ? (node as Element) : node.parentElement);
		return el?.closest('.cm-editor.cm-focused .cm-line')?.textContent ?? null;
	});
}

type Where = 'top' | 'middle' | 'bottom';

/** Click a line of the cell's static render and prove the page held still. */
async function clickAndExpectNoJump(page: Page, id: string, where: Where): Promise<void> {
	const r = await rects(page, id);
	expect(r, `${id} is mounted`).not.toBeNull();
	if (!r) return;
	await expect(page.locator(`[data-cell-id="${id}"] [data-testid="static-code"]`)).toBeVisible();
	// Clear of the sticky notebook toolbar at the pane's top.
	const y0 = r.paneTop + 120;
	const y1 = Math.min(r.boxBottom, r.paneBottom) - 20;
	expect(y1, 'the source box reaches well into the view').toBeGreaterThan(y0 + 100);
	const y = Math.round(where === 'top' ? y0 : where === 'middle' ? (y0 + y1) / 2 : y1);
	const x = Math.round(r.boxLeft + 160);
	expect(r.cellTop, 'the cell top is scrolled out above the pane').toBeLessThan(r.paneTop);

	const before = await spotAt(page, x, y);
	expect(before.cell).toBe(id);
	expect(before.line).toMatch(/^c\d+_line_\d+ = \d+$/);
	const scrollBefore = await paneMetric(page, 'scrollTop');

	await page.mouse.click(x, y);
	await expect(page.locator(`[data-cell-id="${id}"] .cm-editor`)).toBeVisible();
	await expect.poll(() => caretLine(page), { message: 'the caret is on the clicked line' }).toBe(before.line);
	// Two frames, so a late scroll from the swap would have landed.
	await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

	expect(Math.abs((await paneMetric(page, 'scrollTop')) - scrollBefore), 'the pane did not scroll').toBeLessThanOrEqual(1);
	expect(await spotAt(page, x, y), 'the clicked line is still under the pointer').toEqual(before);
}

for (const [where, target] of [
	['top', 15],
	['middle', 18],
	['bottom', 21]
] as [Where, number][]) {
	test(`a tall collapsed cell clicked near its ${where} keeps the page still (cells above measured)`, async ({ page }) => {
		await openNotebook(page);
		const id = idOf(target);
		await measureEverythingAbove(page, id);
		await placeTopAbovePane(page, id, 250);
		await clickAndExpectNoJump(page, id, where);
		await expect(page.locator(`[data-cell-id="${id}"] [data-testid="editor-scroll"]`)).toHaveAttribute('data-collapsed', 'true');
	});
}

test('a tall cell keeps the page still when the cells above it were never measured', async ({ page }) => {
	await openNotebook(page);
	// One direct jump deep into the notebook: the cells it skips stay spacers with
	// estimated heights. Then take the first tall cell that mounted on screen.
	await setScrollTop(page, Math.round((await paneMetric(page, 'scrollHeight')) * 0.6));
	await page.waitForTimeout(400);
	const id = await page.evaluate(() => {
		const tall = Array.from(document.querySelectorAll('[data-cell-id$="-tall"]')) as HTMLElement[];
		return tall.find((el) => el.getBoundingClientRect().top > 0)?.dataset.cellId ?? null;
	});
	expect(id, 'a tall cell mounted near the jump').not.toBeNull();
	if (!id) return;
	const index = Number(id.slice(2, 5));
	expect(await page.locator(`[data-cell-id="${idOf(index - 8)}"]`).count(), 'cells well above are still spacers').toBe(0);
	await placeTopAbovePane(page, id, 250);
	await clickAndExpectNoJump(page, id, 'middle');
});

test('a 24-line cell keeps the page still and does not grow a collapse toggle', async ({ page }) => {
	await openNotebook(page);
	const id = idOf(25);
	await measureEverythingAbove(page, id);
	await expect(page.locator(`[data-cell-id="${id}"] [data-testid="editor-collapse-toggle"]`)).toHaveCount(0);
	await placeTopAbovePane(page, id, 200);
	await clickAndExpectNoJump(page, id, 'middle');
	// Give a stray re-measure time to land before proving it did not.
	await page.waitForTimeout(300);
	await expect(page.locator(`[data-cell-id="${id}"] [data-testid="editor-collapse-toggle"]`)).toHaveCount(0);
	await expect(page.locator(`[data-cell-id="${id}"] [data-testid="editor-scroll"]`)).not.toHaveAttribute('data-collapsed', 'true');
});

// This case did not jump before the fix either. It stays as coverage for the
// other shape a tall cell takes.
test('an expanded tall cell keeps the page still', async ({ page }) => {
	await openNotebook(page);
	const id = idOf(33);
	await measureEverythingAbove(page, id);
	const box = page.locator(`[data-cell-id="${id}"] [data-testid="editor-scroll"]`);
	// The choice persists per project, so a repeat run finds it already expanded.
	if ((await box.getAttribute('data-collapsed')) === 'true') {
		const toggle = page.locator(`[data-cell-id="${id}"] [data-testid="editor-collapse-toggle"]`);
		await toggle.scrollIntoViewIfNeeded();
		await toggle.click();
	}
	await expect(box).not.toHaveAttribute('data-collapsed', 'true');
	// Drop focus from the toggle. Chrome prefers a focused element as its scroll
	// anchor, so a focused toggle in this cell would hide the jump.
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await placeTopAbovePane(page, id, 600);
	await clickAndExpectNoJump(page, id, 'middle');
});
