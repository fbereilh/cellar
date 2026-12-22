import { test, expect } from '@playwright/test';
import { type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeAvailable, bootCellar, killCellar, removeWorkspace, openSidebarSection } from './harness';

/**
 * The one-time split of an OLD single-file checkpoint index, seen from the History panel.
 *
 * An older Cellar kept every notebook's history in one pretty-printed
 * `.cellar/checkpoints.json`, with outputs stored inline. This boots the real launcher
 * on a workspace holding such a file, with an output budget small enough that the
 * oldest checkpoint's outputs do not fit, and checks what the user gets: every old
 * checkpoint listed, the one over the budget marked "outputs trimmed" with its
 * Restore button still inside its card, a restore that brings back a moved output,
 * the old file kept byte for byte as `checkpoints.json.backup`, and a log line that
 * says how many outputs were dropped.
 *
 * The Restore button check is a regression: the row's time line did not wrap, so
 * "· outputs trimmed" pushed the button past the card and out of the sidebar.
 */

let launcher: ChildProcess | null = null;
let workspace = '';
let baseURL = '';
let original = '';

const HOUR = 3_600_000;

const stream = (text: string) => [{ output_type: 'stream', name: 'stdout', text }];
const cells = (src: string, out: string) => [
	{ id: 'a-md', cell_type: 'markdown', source: '# Notebook A', outputs: [], metadata: {} },
	{ id: 'a-code', cell_type: 'code', source: src, outputs: stream(out), metadata: {} }
];

function seedWorkspace(ws: string): string {
	const nb = {
		cells: [
			{ cell_type: 'markdown', id: 'a-md', metadata: {}, source: '# Notebook A' },
			{ cell_type: 'code', execution_count: null, id: 'a-code', metadata: {}, outputs: stream('CURRENT_A\n'), source: 'print("now")' }
		],
		metadata: {},
		nbformat: 4,
		nbformat_minor: 5
	};
	writeFileSync(join(ws, 'a.ipynb'), JSON.stringify(nb, null, 1) + '\n');
	const now = Date.now();
	const entry = (id: string, hoursAgo: number, trigger: string, label: string, src: string, out: string) => ({
		id,
		at: now - hoursAgo * HOUR,
		trigger,
		label,
		cellCount: 2,
		cells: cells(src, out)
	});
	// The oldest output is ~200 KB, so the 100 KB budget below keeps only the two newer ones.
	const store = {
		'a.ipynb': [
			entry('legacy-a1', 5, 'agent', 'Before agent action (oldest)', 'print("v1")', 'OLD_A_1 ' + 'x'.repeat(200_000) + '\n'),
			entry('legacy-a2', 4, 'agent', 'Before agent action (middle)', 'print("v2")', 'OLD_A_2\n'),
			entry('legacy-a3', 3, 'manual', 'Manual checkpoint (newest)', 'print("v3")', 'OLD_A_3\n')
		]
	};
	mkdirSync(join(ws, '.cellar'), { recursive: true });
	const text = JSON.stringify(store, null, 2);
	writeFileSync(join(ws, '.cellar', 'checkpoints.json'), text);
	return text;
}

test.beforeAll(async () => {
	test.skip(!runtimeAvailable(), 'kernel runtime (uv + python3 + host-venv) not available — E2E is local-only');
	workspace = mkdtempSync(join(tmpdir(), 'cellar-e2e-cp-split-'));
	original = seedWorkspace(workspace);
	const booted = await bootCellar(workspace, { CELLAR_CHECKPOINT_OUTPUT_BUDGET_BYTES: '100000' });
	launcher = booted.proc;
	baseURL = booted.url;
});

test.afterAll(async () => {
	if (launcher) killCellar(launcher);
	launcher = null;
	removeWorkspace(workspace);
});

test('an old single-file index is split, listed in History, restorable, and kept as a backup', async ({ page }) => {
	await page.goto(`${baseURL}/?ws=${encodeURIComponent(workspace)}`);
	await page.locator('[data-testid="tree-file"][data-path="a.ipynb"]').click();
	const cell = page.getByTestId('cell').nth(1);
	await expect(cell).toBeVisible({ timeout: 30_000 });
	await expect(cell.getByTestId('output-scroll')).toContainText('CURRENT_A');

	await openSidebarSection(page, 'history', 'checkpoints-body');
	const rows = page.getByTestId('checkpoint-row');
	await expect(rows).toHaveCount(3);
	const oldest = rows.filter({ hasText: 'Before agent action (oldest)' });
	const middle = rows.filter({ hasText: 'Before agent action (middle)' });
	await expect(oldest.getByTestId('checkpoint-meta')).toContainText('outputs trimmed');
	await expect(middle.getByTestId('checkpoint-meta')).not.toContainText('outputs trimmed');
	await expect(rows.filter({ hasText: 'Manual checkpoint (newest)' }).getByTestId('checkpoint-meta')).not.toContainText('outputs trimmed');

	// The longest time line must not push its Restore button out of the card.
	const card = await oldest.boundingBox();
	const button = await oldest.getByTestId('checkpoint-restore').boundingBox();
	expect(card && button).toBeTruthy();
	expect(button!.x + button!.width).toBeLessThanOrEqual(card!.x + card!.width);
	expect(button!.x).toBeGreaterThanOrEqual(card!.x);

	// The split's files: one folder for the notebook, the old file kept byte for byte.
	const cellar = join(workspace, '.cellar');
	expect(existsSync(join(cellar, 'checkpoints.json'))).toBe(false);
	expect(readFileSync(join(cellar, 'checkpoints.json.backup'), 'utf8')).toBe(original);
	const folders = readdirSync(join(cellar, 'checkpoints'));
	expect(folders).toHaveLength(1);
	const index = JSON.parse(readFileSync(join(cellar, 'checkpoints', folders[0], 'index.json'), 'utf8'));
	expect(index.notebook).toBe('a.ipynb');
	expect(readdirSync(join(cellar, 'checkpoints', folders[0], 'outputs')).sort()).toEqual(['legacy-a2.json', 'legacy-a3.json']);

	const logs = (await (await page.request.get(`${baseURL}/api/logs`)).json()) as { logs: { source: string; message: string }[] };
	const line = logs.logs.find((e) => e.source === 'checkpoints' && e.message.startsWith('Moved the checkpoint history'))?.message ?? '';
	expect(line).toContain('1 old checkpoint output was dropped; .cellar/checkpoints.json.backup still holds it.');

	// A moved output comes back on restore; the trimmed one restores its sources only.
	await middle.getByTestId('checkpoint-restore').click();
	await middle.getByTestId('checkpoint-restore-confirm').click();
	await expect(cell.getByTestId('output-scroll')).toContainText('OLD_A_2');
	await expect(cell).toContainText('print("v2")');

	await oldest.getByTestId('checkpoint-restore').click();
	await oldest.getByTestId('checkpoint-restore-confirm').click();
	await expect(cell).toContainText('print("v1")');
	await expect(cell).not.toContainText('OLD_A');
});
