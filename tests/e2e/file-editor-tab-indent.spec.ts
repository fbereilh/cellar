import { test, expect } from '@playwright/test';
import { type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeAvailable, bootCellar, killCellar, removeWorkspace } from './harness';

/**
 * Tab and Shift+Tab in the file editor tab: Tab indents by the file language's
 * unit and keeps focus in the editor, Shift+Tab dedents, and Escape then Tab -
 * CodeMirror's own tab-focus gesture - still moves focus out.
 *
 * Notebook cells are covered in `kernel-introspection.spec.ts`. The file editor
 * is a separate surface with its own keymap, so it needs its own proof.
 */

let launcher: ChildProcess | null = null;
let workspace = '';
let baseURL = '';

test.beforeAll(async () => {
	test.skip(!runtimeAvailable(), 'kernel runtime (uv + python3 + host-venv) not available — E2E is local-only');
	workspace = mkdtempSync(join(tmpdir(), 'cellar-file-indent-e2e-'));
	writeFileSync(join(workspace, 'mod.py'), 'def g():\nreturn 1\n');
	const booted = await bootCellar(workspace);
	launcher = booted.proc;
	baseURL = booted.url;
});

test.afterAll(async () => {
	if (launcher) killCellar(launcher);
	launcher = null;
	if (workspace && existsSync(workspace)) {
		try {
			removeWorkspace(workspace);
		} catch {
			/* best effort */
		}
	}
});

test('Tab indents a .py file by four spaces, Shift+Tab dedents, and Escape then Tab leaves', async ({ page }) => {
	await page.goto(`${baseURL}/?ws=${encodeURIComponent(workspace)}`);
	await page.locator('[data-testid="tree-file"][data-path="mod.py"]').click();

	const editor = page.locator('.cm-content').filter({ hasText: 'def g():' });
	await expect(editor).toBeVisible();
	const text = () =>
		editor.locator('.cm-line').evaluateAll((lines) => lines.map((l) => l.textContent ?? '').join('\n'));

	// The caret at the start of `return 1`.
	await editor.locator('.cm-line').nth(1).click();
	await page.keyboard.press('Home');
	await page.keyboard.press('Tab');
	await expect.poll(text).toBe('def g():\n    return 1\n');
	await expect(editor).toBeFocused();

	await page.keyboard.press('Shift+Tab');
	await expect.poll(text).toBe('def g():\nreturn 1\n');
	await expect(editor).toBeFocused();

	// A selection indents every line it touches.
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.press('Tab');
	await expect.poll(text).toBe('    def g():\n    return 1\n');

	// The keyboard way out, from a plain caret. With a selection, CodeMirror's
	// first Escape only collapses it.
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Escape');
	await page.keyboard.press('Tab');
	await expect(editor).not.toBeFocused();
});
