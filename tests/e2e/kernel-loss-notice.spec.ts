import { test, expect, type Locator, type Page } from '@playwright/test';
import { type ChildProcess } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeAvailable, bootCellar, killCellar, removeWorkspace } from './harness';

/**
 * END-TO-END: a notebook says why its variables vanished when the user did not
 * ask for it.
 *
 * Before this, Jupyter's idle cull and a kernel process death were written only
 * to the Logs panel. The cells just read "not run this session", and a user took
 * a 2-hour idle cull for a crash. Now the notebook shows a notice for each, kept
 * until dismissed and read back after a reload.
 *
 * Both events are real: the kernel kills itself with SIGKILL, so Jupyter
 * autorestarts it, and the cull is Jupyter's own culler driven to a short timeout
 * through the same env the launcher reads.
 *
 * Needs the full runtime (uv + python3 + host-venv), so it SKIPS when absent.
 */

const IDLE_TIMEOUT_S = 30;

let launcher: ChildProcess | null = null;
let workspace = '';
let baseURL = '';

test.beforeAll(async () => {
	test.skip(!runtimeAvailable(), 'kernel runtime (uv + python3 + host-venv) not available - E2E is local-only');
	workspace = mkdtempSync(join(tmpdir(), 'cellar-e2e-kernel-loss-'));
	const booted = await bootCellar(workspace, {
		CELLAR_KERNEL_IDLE_TIMEOUT: String(IDLE_TIMEOUT_S),
		CELLAR_KERNEL_CULL_INTERVAL: '5'
	});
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

/** Type `source` into a cell's editor (building the lazy CodeMirror editor first). */
async function typeInto(cell: Locator, page: Page, source: string) {
	await cell.getByTestId('editor-scroll').click();
	const editor = cell.locator('.cm-content');
	await editor.click();
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.type(source);
	await expect(editor).toContainText(source.split('\n')[0].slice(0, 12));
}

test('a kernel death and an idle cull each show a notice that survives a reload until dismissed', async ({ page }) => {
	test.setTimeout(180_000);
	await page.goto(`${baseURL}/?ws=${encodeURIComponent(workspace)}`);
	await page.getByTestId('empty-open-notebook').click();
	const cell = page.getByTestId('cell').first();
	await expect(cell).toBeVisible();
	const notice = page.getByTestId('kernel-loss-notice');

	// Start the kernel with a variable in it.
	await typeInto(cell, page, 'x = 41; print("READY", x + 1)');
	await cell.getByTestId('run').click();
	await expect(cell.getByTestId('output-scroll')).toContainText('READY 42', { timeout: 60_000 });
	await expect(notice).toHaveCount(0);

	// The kernel process dies; Jupyter restarts it with an empty namespace.
	await typeInto(cell, page, 'import os, signal; os.kill(os.getpid(), signal.SIGKILL)');
	await cell.getByTestId('run').click();
	await expect(notice).toBeVisible({ timeout: 30_000 });
	await expect(notice).toHaveAttribute('data-kind', 'died');
	await expect(notice).toContainText('The kernel process stopped at');
	await expect(notice).toContainText('Jupyter restarted it. Its variables were cleared.');

	// Server state, so a reload shows it again.
	await page.reload();
	await expect(page.getByTestId('cell').first()).toBeVisible();
	await expect(notice).toHaveAttribute('data-kind', 'died');

	// Dismissing clears it for good: a reload does not bring it back.
	await page.getByTestId('kernel-loss-dismiss').click();
	await expect(notice).toHaveCount(0);
	await page.reload();
	await expect(page.getByTestId('cell').first()).toBeVisible();
	await expect(notice).toHaveCount(0);

	// Left idle past the timeout, the restarted kernel is culled by Jupyter.
	await expect(notice).toBeVisible({ timeout: (IDLE_TIMEOUT_S + 60) * 1000 });
	await expect(notice).toHaveAttribute('data-kind', 'culled');
	await expect(notice).toContainText(`after ${IDLE_TIMEOUT_S} s idle. Its variables were cleared.`);
	await expect(notice).toContainText('Jupyter shut this kernel down at');
});
