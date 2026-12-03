import { test, expect, type Page } from '@playwright/test';
import { type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeAvailable, bootCellar, killCellar, removeWorkspace } from './harness';

/**
 * The user picks which sidebar sections show.
 *
 * Two ways in reach one menu: the Sections button at the foot of the sidebar,
 * and a right-click on a section header, which adds "Hide <section>". The
 * choice persists in the per-project UI-state store like collapse state and
 * order do, a hidden section loads nothing, and showing it again puts it back
 * in its old place because hiding never touches the saved order.
 */

let launcher: ChildProcess | null = null;
let workspace = '';
let baseURL = '';

const sections = (page: Page) => page.locator('[data-testid="sidebar-section"]');
const sectionKeys = (page: Page) =>
	sections(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-section') ?? ''));
const menu = (page: Page) => page.getByTestId('sidebar-sections-menu');
const sectionsButton = (page: Page) => page.getByTestId('sidebar-sections-button');

/** The hidden list as the SERVER store holds it, so a reload is sure to read it. */
function savedHidden(): unknown {
	try {
		const store = JSON.parse(readFileSync(join(workspace, '.cellar', 'ui-state.json'), 'utf8'));
		return store['cellar-sidebar-hidden'] ?? null;
	} catch {
		return null;
	}
}

async function openSectionsMenu(page: Page) {
	if (!(await menu(page).isVisible())) await sectionsButton(page).click();
	await expect(menu(page)).toBeVisible();
}

async function closeSectionsMenu(page: Page) {
	await page.keyboard.press('Escape');
	await expect(menu(page)).toHaveCount(0);
}

test.beforeAll(async () => {
	test.skip(!runtimeAvailable(), 'kernel runtime (uv + python3 + host-venv) not available - E2E is local-only');
	workspace = mkdtempSync(join(tmpdir(), 'cellar-sidebar-hide-'));
	const booted = await bootCellar(workspace);
	launcher = booted.proc;
	baseURL = booted.url;
});

test.afterAll(async () => {
	if (launcher) killCellar(launcher);
	launcher = null;
	removeWorkspace(workspace);
});

test('a hidden section stays hidden across a reload, loads nothing, and returns to its old place', async ({ page }) => {
	test.setTimeout(120_000);
	await page.goto(baseURL);
	await expect(page.getByTestId('section-files')).toBeVisible({ timeout: 30_000 });
	const before = await sectionKeys(page);
	expect(before).toContain('kernels');
	expect(before).toContain('files');

	// Right-click a header: "Hide Kernels" sits above the checkbox list.
	await page.getByTestId('section-kernels').click({ button: 'right' });
	await expect(menu(page)).toBeVisible();
	await expect(page.getByTestId('sections-menu-hide')).toHaveText('Hide Kernels');
	await page.getByTestId('sections-menu-hide').click();
	await expect(menu(page)).toHaveCount(0);
	await expect(page.getByTestId('section-kernels')).toHaveCount(0);

	// The footer menu hides two more, by checkbox.
	await openSectionsMenu(page);
	await expect(page.getByTestId('sections-menu-toggle-kernels')).not.toBeChecked();
	await page.getByTestId('sections-menu-toggle-files').uncheck();
	await page.getByTestId('sections-menu-toggle-vars').uncheck();
	await closeSectionsMenu(page);
	await expect(page.getByTestId('section-files')).toHaveCount(0);
	await expect(page.getByTestId('section-vars')).toHaveCount(0);
	await expect(page.getByTestId('sidebar-hidden-count')).toHaveText('· 3 hidden');
	await expect.poll(savedHidden).toEqual(['files', 'kernels', 'vars']);

	// Reload: still hidden, and neither the file tree nor the variables probe loads.
	const loads: string[] = [];
	page.on('request', (r) => {
		const path = new URL(r.url()).pathname;
		if (path === '/api/fs/tree' || path === '/api/fs/git' || path === '/api/kernel/variables') loads.push(path);
	});
	await page.reload();
	await expect(page.getByTestId('section-git')).toBeVisible({ timeout: 30_000 });
	expect(await sectionKeys(page)).toEqual(before.filter((k) => !['files', 'kernels', 'vars'].includes(k)));
	await expect(page.getByTestId('sidebar-hidden-count')).toHaveText('· 3 hidden');
	// Give a mount-time load every chance to fire before asserting none did. The
	// page holds an SSE stream open, so it never reaches `networkidle`.
	await page.waitForTimeout(2_000);
	expect(loads).toEqual([]);

	// Show them again: each returns to exactly its old position, and Files loads.
	await openSectionsMenu(page);
	await page.getByTestId('sections-menu-toggle-kernels').check();
	await page.getByTestId('sections-menu-toggle-vars').check();
	const treeLoad = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/fs/tree');
	await page.getByTestId('sections-menu-toggle-files').check();
	await treeLoad;
	await closeSectionsMenu(page);
	await expect.poll(() => sectionKeys(page)).toEqual(before);
	await expect(page.getByTestId('sidebar-hidden-count')).toHaveCount(0);
	await expect.poll(savedHidden).toEqual([]);

	// Shown again, Files refreshes as before: a window focus re-reads git status...
	const gitLoad = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/fs/git');
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await gitLoad;

	// ...and a file made from the header's New File button lands in the tree.
	await page.getByTestId('files-new-file').click();
	const field = page.getByTestId('tree-entry-field');
	await expect(field).toBeVisible();
	await field.fill('after-show.txt');
	await field.press('Enter');
	await expect(page.getByTestId('tree-file').filter({ hasText: 'after-show.txt' })).toBeVisible();
});

test('with every section hidden, the Sections button is still the way back', async ({ page }) => {
	test.setTimeout(120_000);
	await page.goto(baseURL);
	await expect(page.getByTestId('section-files')).toBeVisible({ timeout: 30_000 });
	const before = await sectionKeys(page);

	await openSectionsMenu(page);
	for (const key of before) await page.getByTestId(`sections-menu-toggle-${key}`).uncheck();
	await closeSectionsMenu(page);
	await expect(sections(page)).toHaveCount(0);
	await expect(page.getByTestId('sidebar-all-hidden')).toBeVisible();
	await expect.poll(() => (savedHidden() as string[] | null)?.length).toBe(before.length);

	await page.reload();
	await expect(sectionsButton(page)).toBeVisible({ timeout: 30_000 });
	await expect(sections(page)).toHaveCount(0);
	await expect(page.getByTestId('sidebar-all-hidden')).toBeVisible();

	await openSectionsMenu(page);
	await page.getByTestId('sections-menu-toggle-search').check();
	await closeSectionsMenu(page);
	await expect(page.getByTestId('section-search')).toBeVisible();
	await expect(page.getByTestId('sidebar-all-hidden')).toHaveCount(0);

	// Leave the sidebar as found for any later spec sharing this instance.
	await openSectionsMenu(page);
	for (const key of before) await page.getByTestId(`sections-menu-toggle-${key}`).check();
	await closeSectionsMenu(page);
	await expect.poll(() => sectionKeys(page)).toEqual(before);
});
