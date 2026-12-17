import { test, expect } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootCellar, killCellar, removeWorkspace, runtimeAvailable } from './harness';

/**
 * A kernel still starts after the `python3` kernelspec file has been deleted.
 *
 * Built from a real outage: the launcher wrote the spec once, into a folder in
 * the OS temp dir, and macOS's daily temp cleanup deleted `kernel.json` after
 * about a week of uptime. Every kernel start then failed with HTTP 500 "No such
 * kernel named python3" and the cell showed "Unhandled error" until Cellar was
 * restarted. This spec deletes the file the way the cleanup did and asks for a
 * new kernel. It also pins where the folder lives and that shutdown removes it.
 */

test.skip(!runtimeAvailable(), 'needs uv + python3 + the cached Jupyter host venv');

/** A one-cell notebook file, so a run in it asks Jupyter for a NEW kernel. */
function writeNotebook(ws: string, name: string, cellId: string): void {
	const nb = {
		cells: [{ cell_type: 'code', execution_count: null, id: cellId, metadata: {}, outputs: [], source: [] }],
		metadata: {},
		nbformat: 4,
		nbformat_minor: 5
	};
	writeFileSync(join(ws, name), JSON.stringify(nb, null, 1) + '\n');
}

test.describe('the python3 kernelspec', () => {
	let ws: string | undefined;
	let launcher: ChildProcess | undefined;

	test.afterEach(() => {
		if (launcher) killCellar(launcher);
		removeWorkspace(ws);
		ws = launcher = undefined;
	});

	test('lives under ~/.cellar, is rewritten when deleted, and is removed at shutdown', async ({ request }) => {
		ws = mkdtempSync(join(tmpdir(), 'cellar-e2e-kspec-'));
		writeNotebook(ws, 'first.ipynb', 'first-cell');
		writeNotebook(ws, 'second.ipynb', 'second-cell');
		let output = '';
		const booted = await bootCellar(ws);
		launcher = booted.proc;
		const collect = (d: Buffer) => (output += d.toString());
		launcher.stdout?.on('data', collect);
		launcher.stderr?.on('data', collect);
		const exited = new Promise<void>((r) => launcher!.once('exit', () => r()));

		// The spec is in this instance's own folder in $HOME, keyed by launcher pid.
		const folder = join(homedir(), '.cellar', 'jupyter', String(launcher.pid));
		const spec = join(folder, 'kernels', 'python3', 'kernel.json');
		expect(existsSync(spec), `no kernel spec at ${spec}`).toBe(true);
		expect(JSON.parse(readFileSync(spec, 'utf8')).argv[0]).toContain(ws);

		const run = async (nb: string, cellId: string) => {
			const res = await request.post(`${booted.url}/api/cells/${cellId}/run`, {
				data: { source: 'print(6 * 7)', nb },
				timeout: 60_000
			});
			expect(res.ok()).toBe(true);
			return res.text();
		};
		expect(await run('first.ipynb', 'first-cell')).toContain('42');

		// What the temp cleanup did: the file goes while Cellar keeps running.
		rmSync(spec);
		// A new notebook needs a new kernel, which reads the spec.
		const body = await run('second.ipynb', 'second-cell');
		expect(body).not.toContain('kernel_unavailable');
		expect(body).toContain('42');
		expect(existsSync(spec)).toBe(true);
		expect(output).toContain(`kernel spec ${spec} was missing; rewrote it`);

		// A clean shutdown removes the folder.
		killCellar(launcher);
		await exited;
		launcher = undefined;
		expect(existsSync(folder), `${folder} outlived its instance`).toBe(false);
	});
});
