import { test, expect, type Page } from '@playwright/test';
import { type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeAvailable, bootCellar, killCellar, removeWorkspace } from './harness';
import { CHAT_MODEL_KEY, CHAT_WEB_SEARCH_KEY } from '../../src/lib/chatCell';
import { THEME_KEY } from '../../src/lib/settingsJson';
import { TREE_AUTO_REVEAL_KEY } from '../../src/lib/treeExpansion';
import { UPLOAD_POSTFIX_KEY, UPLOAD_PREFIX_DEFAULT_KEY, UPLOAD_PREFIX_KEY } from '../../src/lib/uploadDefaults';

/**
 * Settings as JSON: VS Code's "Open Settings (JSON)". One tab per scope shows
 * the settings of `~/.cellar/settings.json` (user) or `.cellar/ui-state.json`
 * (project). The JSON and the Settings modal are two views of the same values:
 * a save applies live, a modal change shows in the JSON, and an invalid save is
 * refused with its line and column and writes nothing.
 *
 * `bootCellar` redirects `CELLAR_USER_SETTINGS` into the throwaway workspace, so
 * nothing here touches the developer's own settings.
 */

let launcher: ChildProcess | null = null;
let workspace = '';
let baseURL = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
	if (!runtimeAvailable()) return;
	workspace = mkdtempSync(join(tmpdir(), 'cellar-settings-json-'));
	const boot = await bootCellar(workspace);
	launcher = boot.proc;
	baseURL = boot.url;
});

test.afterAll(() => {
	if (launcher) killCellar(launcher);
	launcher = null;
	removeWorkspace(workspace);
});

test.beforeEach(() => {
	test.skip(!runtimeAvailable(), 'kernel runtime (uv + python3 + host-venv) not available');
});

const userFile = () => join(workspace, '.cellar', 'user-settings.json');
const tab = (page: Page, scope: 'user' | 'project') =>
	page.locator(`[data-testid=settings-json-tab][data-scope=${scope}]`);
const editor = (page: Page, scope: 'user' | 'project') => tab(page, scope).locator('.cm-content');

async function serverSettings(page: Page): Promise<Record<string, unknown>> {
	const res = await page.request.get(`${baseURL}/api/user-settings`);
	expect(res.ok()).toBe(true);
	return (await res.json()) as Record<string, unknown>;
}

async function openSettings(page: Page): Promise<void> {
	await page.getByTestId('app-menu').click();
	await page.getByTestId('open-settings').click();
	await expect(page.getByTestId('settings-modal')).toBeVisible();
}

/** Open (or focus) a settings.json tab through the command palette, on a fresh page. */
async function openJson(page: Page, scope: 'user' | 'project'): Promise<void> {
	await page.goto(baseURL);
	await expect(page.getByTestId('open-settings')).toBeAttached();
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByTestId('command-palette-input').fill(`${scope} settings (json)`);
	await page.keyboard.press('Enter');
	await expect(editor(page, scope)).toBeVisible();
	// Loaded: the document is in the editor.
	await expect(editor(page, scope)).toContainText('{');
}

/** Replace the whole editor text. `insertText` skips the editor's bracket closing and auto-indent. */
async function replaceText(page: Page, scope: 'user' | 'project', text: string): Promise<void> {
	await editor(page, scope).click();
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.insertText(text);
}

/** The editor text, without the trailing newline CodeMirror's DOM adds. */
async function editorText(page: Page, scope: 'user' | 'project'): Promise<string> {
	return (await editor(page, scope).evaluate((el) => (el as HTMLElement).innerText)).replace(/\n+$/, '');
}

test('the Settings modal opens the user settings.json, labeled as user', async ({ page }) => {
	const put = await page.request.put(`${baseURL}/api/user-settings`, {
		data: { [CHAT_MODEL_KEY]: 'haiku', 'cellar-not-a-setting': 1 }
	});
	expect(put.ok()).toBe(true);
	await page.goto(baseURL);
	await openSettings(page);
	await page.getByTestId('settings-open-json-user').click();

	await expect(page.getByTestId('settings-modal')).toBeHidden();
	const strip = page.locator('[data-testid=tab][data-tab-id="settings:user"]');
	await expect(strip).toContainText('settings.json');
	await expect(strip.getByTestId('tab-detail')).toHaveText('User');
	await expect(tab(page, 'user').getByTestId('settings-json-title')).toHaveText('User settings');
	await expect(tab(page, 'user').getByTestId('settings-json-file')).toContainText('user-settings.json');
	// Only settings are shown, never other keys of the same file.
	await expect.poll(() => editorText(page, 'user')).toBe(`{\n  "${CHAT_MODEL_KEY}": "haiku"\n}`);
});

test('saving valid JSON applies it, and the Settings modal shows it', async ({ page }) => {
	await openJson(page, 'user');
	await replaceText(
		page,
		'user',
		`{\n  "${CHAT_MODEL_KEY}": "opus",\n  "${TREE_AUTO_REVEAL_KEY}": false\n}\n`
	);
	await expect(page.locator('[data-tab-id="settings:user"] [data-testid=tab-dirty]')).toBeVisible();
	await page.keyboard.press('ControlOrMeta+s');
	await expect(page.locator('[data-tab-id="settings:user"] [data-testid=tab-dirty]')).toHaveCount(0);

	const s = await serverSettings(page);
	expect(s[CHAT_MODEL_KEY]).toBe('opus');
	expect(s[TREE_AUTO_REVEAL_KEY]).toBe(false);
	// The non-setting key in the same file is left alone.
	expect(s['cellar-not-a-setting']).toBe(1);

	await openSettings(page);
	await expect(page.getByTestId('settings-chat-model')).toHaveValue('opus');
	await expect(page.getByTestId('settings-tree-auto-reveal')).not.toBeChecked();
});

test('a change in the Settings modal shows in the open JSON', async ({ page }) => {
	await openJson(page, 'user');
	await openSettings(page);
	await page.getByTestId('settings-chat-web-search').check();
	await page.getByTestId('settings-close').click();
	await expect.poll(() => editorText(page, 'user')).toContain(`"${CHAT_WEB_SEARCH_KEY}": true`);
});

test('an invalid save is refused with where and why, and writes nothing', async ({ page }) => {
	await openJson(page, 'user');
	// The modal's last change is written on a short debounce. Wait for the file to
	// hold what the server holds, so the snapshot below is the settled file.
	const settled = JSON.stringify(await serverSettings(page));
	await expect.poll(() => JSON.stringify(JSON.parse(readFileSync(userFile(), 'utf8')))).toBe(settled);
	// Save the buffer as it is first, so the refused save below follows a good one
	// while its "saved" still shows.
	await tab(page, 'user').getByTestId('settings-json-save').click();
	await expect(tab(page, 'user').getByTestId('settings-json-saved')).toBeVisible();
	const before = readFileSync(userFile(), 'utf8');
	await replaceText(page, 'user', `{\n  "${CHAT_MODEL_KEY}": "gpt",\n  "${THEME_KEY}": "dim"\n}\n`);
	await tab(page, 'user').getByTestId('settings-json-save').click();

	const problems = tab(page, 'user').getByTestId('settings-json-problem');
	await expect(problems).toHaveCount(2);
	// A refused save never shows the previous save's "saved".
	// Checked once, not polled: the flash fades on its own after a moment.
	expect(await tab(page, 'user').getByTestId('settings-json-saved').count()).toBe(0);
	await expect(problems.nth(0)).toContainText('Ln 2, Col 24');
	await expect(problems.nth(0)).toContainText(`"${CHAT_MODEL_KEY}" must be one of "haiku", "sonnet", "opus", "fable", not the text "gpt".`);
	await expect(problems.nth(1)).toContainText('Ln 3, Col 3');
	await expect(problems.nth(1)).toContainText(`"${THEME_KEY}" is a project setting. Move it to the project settings.json.`);
	await expect(tab(page, 'user').locator('.cm-settings-problem')).toHaveCount(2);
	expect(readFileSync(userFile(), 'utf8')).toBe(before);
	expect((await serverSettings(page))[CHAT_MODEL_KEY]).toBe('opus');

	// Broken JSON is refused the same way.
	await replaceText(page, 'user', `{\n  "${CHAT_MODEL_KEY}": "haiku"\n  "${CHAT_WEB_SEARCH_KEY}": false\n}\n`);
	await page.keyboard.press('ControlOrMeta+s');
	await expect(problems).toHaveCount(1);
	await expect(problems.first()).toContainText('Ln 3, Col 3');
	await expect(problems.first()).toContainText('Invalid JSON: Expected "," or "}"');
	expect(readFileSync(userFile(), 'utf8')).toBe(before);
});

test('the project settings.json from the palette applies the theme live', async ({ page }) => {
	await openJson(page, 'project');

	await expect(page.locator('[data-tab-id="settings:project"] [data-testid=tab-detail]')).toHaveText('Project');
	await expect(tab(page, 'project').getByTestId('settings-json-file')).toHaveText('.cellar/ui-state.json');
	const light = (await page.locator('html').getAttribute('data-theme')) === 'cellar-light';
	const next = light ? 'dim' : 'cellar-light';
	// The tab session is written on a debounce. Wait for it, so the save below
	// has layout state to keep.
	const uiFile = join(workspace, '.cellar', 'ui-state.json');
	const uiState = () => (existsSync(uiFile) ? JSON.parse(readFileSync(uiFile, 'utf8')) : {});
	await expect.poll(() => Object.keys(uiState()).some((k) => k.startsWith('cellar-tabs:'))).toBe(true);
	await replaceText(page, 'project', `{\n  "${THEME_KEY}": "${next}"\n}\n`);
	await page.keyboard.press('ControlOrMeta+s');
	await expect(page.locator('html')).toHaveAttribute('data-theme', next);
	// Layout state in the same file survives the save.
	const ui = uiState();
	expect(ui[THEME_KEY]).toBe(next);
	expect(Object.keys(ui).some((k) => k.startsWith('cellar-tabs:'))).toBe(true);
});

test('the project settings.json stores this project\'s upload affixes, "" included', async ({ page }) => {
	await openJson(page, 'project');
	const uiFile = join(workspace, '.cellar', 'ui-state.json');
	const uiState = () => (existsSync(uiFile) ? JSON.parse(readFileSync(uiFile, 'utf8')) : {});
	const theme = uiState()[THEME_KEY];
	const keep = typeof theme === 'string' ? `  "${THEME_KEY}": "${theme}",\n` : '';
	await replaceText(page, 'project', `{\n${keep}  "${UPLOAD_PREFIX_KEY}": "{YYYY}_",\n  "${UPLOAD_POSTFIX_KEY}": ""\n}\n`);
	await page.keyboard.press('ControlOrMeta+s');
	await expect(tab(page, 'project').getByTestId('settings-json-saved')).toBeVisible();
	const ui = uiState();
	expect(ui[UPLOAD_PREFIX_KEY]).toBe('{YYYY}_');
	expect(ui[UPLOAD_POSTFIX_KEY]).toBe('');

	await replaceText(page, 'project', `{\n${keep}  "${UPLOAD_PREFIX_KEY}": "",\n  "${UPLOAD_POSTFIX_KEY}": ""\n}\n`);
	await page.keyboard.press('ControlOrMeta+s');
	await expect.poll(() => uiState()[UPLOAD_PREFIX_KEY]).toBe('');
	expect(uiState()[UPLOAD_POSTFIX_KEY]).toBe('');
});

test('a refused default affix in the Settings modal survives a save of another user setting', async ({ page }) => {
	const seed = await page.request.put(`${baseURL}/api/user-settings`, { data: { [UPLOAD_PREFIX_DEFAULT_KEY]: 'team_' } });
	expect(seed.ok()).toBe(true);
	await page.goto(baseURL);
	await openSettings(page);
	const field = page.getByTestId('settings-upload-prefix');
	await expect(field).toHaveValue('team_');
	await field.fill('team/');
	const reason = page.getByTestId('settings-upload-error');
	await expect(reason).toBeVisible();

	const doc = await page.request.get(`${baseURL}/api/settings-json?scope=user`);
	const values = JSON.parse(((await doc.json()) as { document: string }).document) as Record<string, unknown>;
	expect(values[UPLOAD_PREFIX_DEFAULT_KEY]).toBe('team_');
	const next = values[CHAT_MODEL_KEY] === 'haiku' ? 'opus' : 'haiku';
	const save = await page.request.put(`${baseURL}/api/settings-json`, {
		data: { scope: 'user', content: JSON.stringify({ ...values, [CHAT_MODEL_KEY]: next }) }
	});
	expect(save.status()).toBe(200);
	await expect(page.getByTestId('settings-chat-model')).toHaveValue(next);
	await expect(field).toHaveValue('team/');
	await expect(reason).toBeVisible();
	expect((await serverSettings(page))[UPLOAD_PREFIX_DEFAULT_KEY]).toBe('team_');

	await page.request.put(`${baseURL}/api/user-settings`, { data: { [UPLOAD_PREFIX_DEFAULT_KEY]: null } });
});

test('an edit outside Cellar reaches a clean tab, and waits behind a banner on a dirty one', async ({ page }) => {
	await openJson(page, 'user');
	// Start from a saved, clean buffer.
	await replaceText(page, 'user', `{\n  "${CHAT_MODEL_KEY}": "opus"\n}\n`);
	await page.keyboard.press('ControlOrMeta+s');
	await expect(page.locator('[data-tab-id="settings:user"] [data-testid=tab-dirty]')).toHaveCount(0);

	const write = (data: Record<string, unknown>) => {
		const temp = userFile() + '.tmp';
		writeFileSync(temp, JSON.stringify(data, null, 2));
		renameSync(temp, userFile());
	};
	write({ [CHAT_MODEL_KEY]: 'fable' });
	await expect.poll(() => editorText(page, 'user')).toBe(`{\n  "${CHAT_MODEL_KEY}": "fable"\n}`);

	await editor(page, 'user').click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.insertText(' ');
	write({ [CHAT_MODEL_KEY]: 'haiku' });
	const banner = tab(page, 'user').getByTestId('file-disk-changed');
	await expect(banner).toBeVisible();
	await expect(editor(page, 'user')).toContainText('"fable"');
	await banner.getByTestId('file-disk-reload').click();
	await expect.poll(() => editorText(page, 'user')).toBe(`{\n  "${CHAT_MODEL_KEY}": "haiku"\n}`);
	await expect(banner).toBeHidden();
});
