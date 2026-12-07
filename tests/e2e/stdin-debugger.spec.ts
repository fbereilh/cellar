import { test, expect, type Page } from '@playwright/test';
import { type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { scrollToBottom } from './notebook-scroll';
import { runtimeAvailable, bootCellar, killCellar, REPO, removeWorkspace, MCP_CALL_TIMEOUT_MS } from './harness';

/**
 * E2E: debugging in a cell - `pdb.set_trace()`, `breakpoint()`, `input()` and
 * `getpass()` - against the real launcher, kernel and browser.
 *
 * THE BUG this reproduces: a cell with `import pdb; pdb.set_trace()` blocked the
 * kernel for good. The kernel sent an `input_request` that Cellar never answered,
 * so the cell read RUNNING forever and every later run queued behind it.
 *
 * Now the prompt shows as an input box under the cell, and while pdb is paused a
 * debugger panel adds step buttons, the frame's locals and a highlight on the
 * paused line. Interrupt, restart and other runs never leave the kernel or the UI
 * stuck, and an agent's run never waits on a prompt it cannot answer.
 */

let launcher: ChildProcess | null = null;
let client: Client | null = null;
let workspace = '';
let baseURL = '';

const NB = 'debug.ipynb';
const SHOTS = process.env.CELLAR_E2E_SHOTS || '';

const code = (id: string, source: string) => ({ cell_type: 'code', id, metadata: {}, source, outputs: [], execution_count: null });
const NOTEBOOK = {
	nbformat: 4,
	nbformat_minor: 5,
	metadata: { kernelspec: { name: 'python3', display_name: 'python3' } },
	cells: [
		code(
			'stepper',
			['def area(w, h):', '    a = w * h', '    return a', '', "name = 'room'", 'sizes = [3, 4]', 'breakpoint()', 'total = area(*sizes)', 'print(name, total)'].join('\n')
		),
		code('asker', ['import getpass', "who = input('Name? ')", "pw = getpass.getpass('Password: ')", "print('hi', who, len(pw))"].join('\n')),
		code('looper', ['import pdb; pdb.set_trace()', 'import time', 'for _ in range(400):', '    time.sleep(0.05)', 'looper_finished = True'].join('\n')),
		code('marker', 'marker_ran = 42'),
		code('stepin', ['breakpoint()', "who = input('Who? ')", "print('got', who)"].join('\n')),
		code('contin', ['breakpoint()', 'x = 1', "pet = input('Pet? ')", "print('pet', pet)"].join('\n')),
		code('folded', ['import pdb; pdb.set_trace()', "print('folded done')"].join('\n'))
	]
};

const cell = (page: Page, id: string) => page.locator(`[data-cell-id="${id}"]`);
const local = (page: Page, name: string) => page.locator(`[data-testid="debugger-local"][data-name="${name}"]`);
const panel = (page: Page, id: string) => cell(page, id).getByTestId('stdin-panel');

async function open(page: Page) {
	await page.goto(`${baseURL}/?ws=${encodeURIComponent(workspace)}`);
	const openBtn = page.locator(`[data-testid="tree-file"][data-path="${NB}"]`);
	await expect(openBtn.or(cell(page, 'stepper')).first()).toBeVisible({ timeout: 30_000 });
	if (!(await cell(page, 'stepper').isVisible())) await openBtn.click();
	await expect(cell(page, 'stepper')).toBeVisible({ timeout: 30_000 });
}

async function run(page: Page, id: string) {
	await cell(page, id).getByTestId('run').click();
}

/** Names defined in the kernel right now (the Variables inspector's own route). */
async function kernelNames(page: Page): Promise<string[]> {
	return page.evaluate(async (nb) => {
		const res = await fetch(`/api/kernel/variables?path=${encodeURIComponent(nb)}`);
		if (!res.ok) return [];
		const body = await res.json();
		return (body.variables ?? []).map((v: { name: string }) => v.name);
	}, NB);
}

async function setTheme(page: Page, id: 'dim' | 'cellar-light') {
	await page.getByTestId('app-menu').click();
	await page.getByTestId('open-settings').click();
	await expect(page.getByTestId('settings-modal')).toBeVisible();
	await page.getByTestId(`theme-${id}`).click();
	await page.getByTestId('settings-close').click();
	await expect(page.getByTestId('settings-modal')).toBeHidden();
	await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(id);
}

async function shot(page: Page, id: string, name: string) {
	if (!SHOTS) return;
	// The running indicator shows after a short debounce; the picture should have it.
	await expect(cell(page, id).getByTestId('running-indicator')).toBeVisible();
	mkdirSync(SHOTS, { recursive: true });
	await cell(page, id).screenshot({ path: join(SHOTS, name) });
}

/** Wait until the kernel is idle again, so one test's run cannot leak into the next. */
async function settle(page: Page) {
	await expect(page.getByTestId('running-bar')).toHaveCount(0, { timeout: 30_000 });
}

test.beforeAll(async () => {
	test.skip(!runtimeAvailable(), 'kernel runtime (uv + python3 + host-venv) not available - E2E is local-only');
	workspace = mkdtempSync(join(tmpdir(), 'cellar-stdin-e2e-'));
	writeFileSync(join(workspace, NB), JSON.stringify(NOTEBOOK));
	const booted = await bootCellar(workspace);
	launcher = booted.proc;
	baseURL = booted.url;
});

test.afterAll(async () => {
	await client?.close().catch(() => {});
	client = null;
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

for (const theme of ['dim', 'cellar-light'] as const) {
	test(`${theme}: step through a cell with the debugger panel`, async ({ page }) => {
		test.setTimeout(150_000);
		await open(page);
		await setTheme(page, theme);
		await run(page, 'stepper');

		const p = panel(page, 'stepper');
		const status = p.getByTestId('debugger-status');
		await expect(status).toHaveText('Paused at line 7', { timeout: 60_000 });
		// The paused line is highlighted in the cell's own source.
		await expect(cell(page, 'stepper').getByTestId('debug-line')).toHaveText('breakpoint()');
		// A name the dark run left in the namespace (`total`) may be listed too.
		await expect(local(page, 'name')).toHaveText(/name\s*str\s*'room'/);
		await expect(local(page, 'sizes')).toHaveText(/sizes\s*list\s*\[3, 4\]/);
		await expect(p.getByTestId('stdin-prompt')).toHaveText('ipdb>');
		await shot(page, 'stepper', `debugger-paused-${theme}.png`);

		// A tab that loads while pdb waits still gets the panel: it rides the
		// run-queue snapshot, not an event this tab could have missed.
		await page.reload();
		await expect(panel(page, 'stepper').getByTestId('debugger-status')).toHaveText('Paused at line 7', { timeout: 30_000 });

		await p.getByTestId('debugger-next').click();
		await expect(status).toHaveText('Paused at line 8');
		await expect(cell(page, 'stepper').getByTestId('debug-line')).toHaveText('total = area(*sizes)');

		await p.getByTestId('debugger-step').click();
		await expect(status).toHaveText('Paused at area(), line 1');
		await expect(p.getByTestId('debugger-local')).toHaveText([/w\s*int\s*3/, /h\s*int\s*4/]);

		// Any pdb command can be typed, and its answer streams into the output.
		await p.getByTestId('stdin-input').fill('p w * h');
		await p.getByTestId('stdin-input').press('Enter');
		await expect(cell(page, 'stepper').getByTestId('output')).toContainText('ipdb> p w * h\n12');
		// The transcript is now taller than the output box, which contracts to a
		// scroll box. It stays on its newest line, so the answer is in view.
		const scroller = cell(page, 'stepper').getByTestId('output-scroll');
		await expect(scroller).toHaveAttribute('data-scrolled', 'true');
		await expect
			.poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
			.toBeLessThan(4);
		await shot(page, 'stepper', `debugger-stepped-${theme}.png`);

		await p.getByTestId('debugger-continue').click();
		await expect(cell(page, 'stepper').getByTestId('output')).toContainText('room 12', { timeout: 30_000 });
		await expect(p).toBeHidden();
		await expect(cell(page, 'stepper').getByTestId('debug-line')).toHaveCount(0);
		await settle(page);
	});
}

test('input() and getpass() take their answers from the box under the cell', async ({ page }) => {
	test.setTimeout(120_000);
	await open(page);
	await run(page, 'asker');
	const p = panel(page, 'asker');
	const box = p.getByTestId('stdin-input');
	await expect(p.getByTestId('stdin-prompt')).toHaveText('Name?', { timeout: 60_000 });
	// The prompt takes focus, as Jupyter's does.
	await expect(box).toBeFocused();
	await expect(p.getByTestId('debugger')).toHaveCount(0);
	await page.keyboard.type('Ada');
	await page.keyboard.press('Enter');

	await expect(p.getByTestId('stdin-prompt')).toHaveText('Password:');
	await expect(box).toHaveAttribute('type', 'password');
	await shot(page, 'asker', 'stdin-password.png');
	await box.fill('hunter2');
	await box.press('Enter');

	const out = cell(page, 'asker').getByTestId('output');
	await expect(out).toContainText('hi Ada 7', { timeout: 30_000 });
	await expect(out).toContainText('Name? Ada');
	await expect(out).toContainText('Password: ········');
	await expect(out).not.toContainText('hunter2');
	await expect(p).toBeHidden();
	await settle(page);
});

test('Interrupt while pdb waits stops the cell, and the kernel runs the next cell', async ({ page }) => {
	test.setTimeout(120_000);
	await open(page);
	await run(page, 'looper');
	await expect(panel(page, 'looper').getByTestId('debugger-status')).toHaveText('Paused at line 1', { timeout: 60_000 });

	await cell(page, 'looper').getByTestId('cell-interrupt').click();
	await expect(panel(page, 'looper')).toBeHidden({ timeout: 15_000 });
	await settle(page);
	// Stopped, not continued: ipykernel's pdb answers a bare SIGINT by running the
	// rest of the cell, which is why Interrupt sends EOF to the prompt first.
	expect(await kernelNames(page)).not.toContain('looper_finished');

	await run(page, 'marker');
	await expect.poll(() => kernelNames(page), { timeout: 30_000 }).toContain('marker_ran');
	await settle(page);
});

test('a cell run while another waits for input queues, and runs once the prompt is answered', async ({ page }) => {
	test.setTimeout(120_000);
	await open(page);
	await run(page, 'asker');
	const p = panel(page, 'asker');
	await expect(p.getByTestId('stdin-prompt')).toHaveText('Name?', { timeout: 60_000 });

	await run(page, 'marker');
	await expect(cell(page, 'marker').getByTestId('queued-indicator')).toBeVisible();
	// The waiting prompt stays usable while the other run is queued behind it.
	await p.getByTestId('stdin-input').fill('Bo');
	await p.getByTestId('stdin-input').press('Enter');
	await expect(p.getByTestId('stdin-prompt')).toHaveText('Password:');
	await p.getByTestId('stdin-input').fill('x');
	await p.getByTestId('stdin-input').press('Enter');

	await expect(cell(page, 'marker').getByTestId('queued-indicator')).toBeHidden({ timeout: 30_000 });
	await settle(page);
	// The Variables sidebar refreshes after each run, and the route answers busy
	// while that probe runs, so poll.
	await expect.poll(() => kernelNames(page), { timeout: 30_000 }).toContain('marker_ran');
});

test('Restart while pdb waits clears the prompt and leaves a working kernel', async ({ page }) => {
	test.setTimeout(120_000);
	await open(page);
	await run(page, 'stepper');
	await expect(panel(page, 'stepper').getByTestId('debugger-status')).toHaveText('Paused at line 7', { timeout: 60_000 });

	const ok = await page.evaluate(async (nb) => {
		const res = await fetch('/api/kernel/restart', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ path: nb })
		});
		return res.ok;
	}, NB);
	expect(ok).toBe(true);
	await expect(panel(page, 'stepper')).toBeHidden({ timeout: 30_000 });
	await settle(page);

	await run(page, 'marker');
	await expect.poll(() => kernelNames(page), { timeout: 30_000 }).toContain('marker_ran');
	await settle(page);
});

test('an agent run that asks for input ends at once and says why', async ({ page }) => {
	test.setTimeout(120_000);
	client = new Client({ name: 'e2e-agent', version: '0' });
	await client.connect(
		new StdioClientTransport({
			command: 'node',
			args: [join(REPO, 'bin', 'cellar.js'), 'mcp'],
			cwd: workspace,
			env: { ...process.env } as Record<string, string>
		})
	);
	await open(page);

	const started = Date.now();
	const r = (await client.callTool({ name: 'run_cell', arguments: { id: 'asker', notebook: NB } }, undefined, { timeout: MCP_CALL_TIMEOUT_MS })) as {
		content: Array<{ text: string }>;
	};
	const result = JSON.parse(r.content[0].text);
	expect(Date.now() - started).toBeLessThan(30_000);
	expect(result.status).toBe('error');
	expect(result.note).toMatch(/asked for user input/);
	expect(JSON.stringify(result.outputs)).toContain('StdinNotImplementedError');
	// Nothing waits: the UI shows no prompt, and the kernel is free.
	await expect(panel(page, 'asker')).toHaveCount(0);
	await settle(page);
});

test('a plain input() reached from pdb shows no debugger panel, after Next or Continue', async ({ page }) => {
	test.setTimeout(150_000);
	await open(page);

	// Next over a line that calls input(): pdb runs the line, so the prompt is input()'s own.
	await run(page, 'stepin');
	const p = panel(page, 'stepin');
	await expect(p.getByTestId('debugger-status')).toHaveText('Paused at line 1', { timeout: 60_000 });
	await p.getByTestId('debugger-next').click();
	await expect(p.getByTestId('debugger-status')).toHaveText('Paused at line 2');
	await p.getByTestId('debugger-next').click();
	await expect(p.getByTestId('stdin-prompt')).toHaveText('Who?', { timeout: 30_000 });
	await expect(p.getByTestId('debugger-next')).toHaveCount(0);
	await expect(p.getByText(/Paused at/)).toHaveCount(0);
	await expect(cell(page, 'stepin').getByTestId('debug-line')).toHaveCount(0);
	await shot(page, 'stepin', 'input-after-next.png');
	await p.getByTestId('stdin-input').fill('Ada');
	await p.getByTestId('stdin-input').press('Enter');
	// pdb pauses again on the next line, and the panel comes back.
	await expect(p.getByTestId('debugger-status')).toHaveText('Paused at line 3', { timeout: 30_000 });
	await p.getByTestId('debugger-continue').click();
	await expect(cell(page, 'stepin').getByTestId('output')).toContainText('got Ada', { timeout: 30_000 });
	await expect(p).toBeHidden();
	await settle(page);

	// Continue, then a later input(): the old pdb state must not come back.
	await run(page, 'contin');
	const q = panel(page, 'contin');
	await expect(q.getByTestId('debugger-status')).toHaveText('Paused at line 1', { timeout: 60_000 });
	await q.getByTestId('debugger-continue').click();
	await expect(q.getByTestId('stdin-prompt')).toHaveText('Pet?', { timeout: 30_000 });
	await expect(q.getByTestId('debugger-next')).toHaveCount(0);
	await expect(q.getByTestId('debugger-local')).toHaveCount(0);
	await expect(cell(page, 'contin').getByTestId('debug-line')).toHaveCount(0);
	await shot(page, 'contin', 'input-after-continue.png');
	await q.getByTestId('stdin-input').fill('cat');
	await q.getByTestId('stdin-input').press('Enter');
	await expect(cell(page, 'contin').getByTestId('output')).toContainText('pet cat', { timeout: 30_000 });
	await expect(q).toBeHidden();
	await settle(page);
});

test('a collapsed cell opens when it asks for input, and stays open after the run', async ({ page }) => {
	test.setTimeout(120_000);
	await open(page);
	// The last cell: earlier tests' outputs can push it out of the rendered window.
	await scrollToBottom(page);
	const card = cell(page, 'folded');
	const toggle = card.getByTestId('cell-collapse-toggle');
	await toggle.click();
	await expect(toggle).toHaveAttribute('data-collapsed', 'true');

	await run(page, 'folded');
	await expect(toggle).toHaveAttribute('aria-expanded', 'true', { timeout: 60_000 });
	const p = panel(page, 'folded');
	await expect(p.getByTestId('stdin-prompt')).toBeVisible();
	await expect(p.getByTestId('debugger-status')).toHaveText(/Paused at line [12]/);
	await expect(card.getByTestId('debug-line')).toBeVisible();

	await p.getByTestId('debugger-continue').click();
	await expect(card.getByTestId('output')).toContainText('folded done', { timeout: 30_000 });
	await expect(p).toBeHidden();
	await expect(toggle).toHaveAttribute('aria-expanded', 'true');
	await settle(page);
});
