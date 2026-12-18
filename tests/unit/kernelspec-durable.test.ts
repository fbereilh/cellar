/**
 * The `python3` kernelspec must outlive a long session.
 *
 * The bug this pins: the launcher wrote the spec once, into a `mkdtemp` folder
 * in the OS temp dir. macOS's daily temp cleanup deleted `kernel.json` from it
 * after about a week of uptime, and from then on every kernel start failed with
 * "No such kernel named python3" until Cellar restarted. The fix has three parts,
 * each pinned here: the folder lives under `~/.cellar/jupyter/<launcher pid>`,
 * a missing `kernel.json` is rewritten before a Python kernel starts, and the
 * dead-instance prune removes a folder only when no live instance owns it.
 *
 * $HOME is redirected to a temp folder for the whole file, so nothing here reads
 * or removes the developer's real registry or spec folders.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	instanceJupyterDir,
	jupyterDirsRoot,
	pruneDeadInstances,
	pruneDeadJupyterDirs,
	readInstance,
	registerInstance,
	unregisterInstance
} from '../../src/lib/server/instances';
import { pidAlive } from '../../src/lib/server/runtime';
import { ensurePythonKernelspec } from '../../src/lib/server/venv-bind';

/** Pids far above any real one on macOS or Linux, so they are always dead. */
const DEAD_A = 2147480101;
const DEAD_B = 2147480102;
const DEAD_C = 2147480103;

let home: string;
let realHome: string | undefined;

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), 'cellar-kernelspec-home-'));
	realHome = process.env.HOME;
	process.env.HOME = home;
});

afterAll(() => {
	if (realHome === undefined) delete process.env.HOME;
	else process.env.HOME = realHome;
	rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
	rmSync(join(home, '.cellar'), { recursive: true, force: true });
});

/** Make an instance's folder with a spec in it, the shape the launcher writes. */
function seedFolder(pid: number): string {
	const dir = instanceJupyterDir(pid);
	mkdirSync(join(dir, 'kernels', 'python3'), { recursive: true });
	writeFileSync(join(dir, 'kernels', 'python3', 'kernel.json'), '{}\n');
	return dir;
}

describe('where the instance Jupyter folder lives', () => {
	it('is under ~/.cellar/jupyter, keyed by launcher pid', () => {
		expect(jupyterDirsRoot()).toBe(join(home, '.cellar', 'jupyter'));
		expect(instanceJupyterDir(4242)).toBe(join(home, '.cellar', 'jupyter', '4242'));
		expect(instanceJupyterDir()).toBe(join(home, '.cellar', 'jupyter', String(process.pid)));
	});
});

describe('ensurePythonKernelspec', () => {
	let specDir: string;
	let file: string;
	const python = '/proj/.venv/bin/python';

	beforeEach(() => {
		specDir = join(instanceJupyterDir(DEAD_A), 'kernels', 'python3');
		file = join(specDir, 'kernel.json');
	});

	it('rewrites a missing kernel.json for the bound interpreter, and says so', () => {
		const env = { CELLAR_KERNELSPEC_DIR: specDir, CELLAR_PROJECT_VENV: python };
		expect(ensurePythonKernelspec(env)).toBe(true);
		const spec = JSON.parse(readFileSync(file, 'utf8'));
		expect(spec.argv).toEqual([python, '-m', 'ipykernel_launcher', '-f', '{connection_file}']);
		expect(spec.language).toBe('python');
	});

	it('leaves a present kernel.json alone', () => {
		mkdirSync(specDir, { recursive: true });
		writeFileSync(file, 'as written by bindVenv\n');
		expect(ensurePythonKernelspec({ CELLAR_KERNELSPEC_DIR: specDir, CELLAR_PROJECT_VENV: python })).toBe(false);
		expect(readFileSync(file, 'utf8')).toBe('as written by bindVenv\n');
	});

	it('writes nothing without a launcher-provided folder and interpreter', () => {
		expect(ensurePythonKernelspec({ CELLAR_PROJECT_VENV: python })).toBe(false);
		expect(ensurePythonKernelspec({ CELLAR_KERNELSPEC_DIR: specDir })).toBe(false);
		expect(existsSync(file)).toBe(false);
	});
});

describe('pruneDeadJupyterDirs', () => {
	it('removes a dead launcher folder and keeps a live one, a kept one, and foreign names', () => {
		const dead = seedFolder(DEAD_A);
		const live = seedFolder(process.pid);
		const kept = seedFolder(DEAD_B);
		const foreign = join(jupyterDirsRoot(), 'not-a-pid');
		mkdirSync(foreign, { recursive: true });

		const removed = pruneDeadJupyterDirs({ keep: new Set([DEAD_B]) });

		expect(removed).toEqual([dead]);
		expect(existsSync(dead)).toBe(false);
		expect(existsSync(live)).toBe(true);
		expect(existsSync(kept)).toBe(true);
		expect(existsSync(foreign)).toBe(true);
	});

	it('does nothing when no folder was ever made', () => {
		expect(pruneDeadJupyterDirs()).toEqual([]);
	});
});

describe('pruneDeadInstances reaps leaked spec folders', () => {
	let orphanApp: ChildProcess | null = null;

	afterAll(() => {
		if (orphanApp?.pid && pidAlive(orphanApp.pid)) orphanApp.kill('SIGKILL');
	});

	it('removes the folder of a fully dead instance and of an unregistered dead launcher', async () => {
		registerInstance({ launcherPid: DEAD_A, appPid: DEAD_B, workspace: '/gone', startedAt: Date.now() });
		const registered = seedFolder(DEAD_A);
		const unregistered = seedFolder(DEAD_C);

		const pruned = await pruneDeadInstances();

		expect(pruned.map((e) => e.launcherPid)).toEqual([DEAD_A]);
		expect(readInstance(DEAD_A)).toBeNull();
		expect(existsSync(registered)).toBe(false);
		expect(existsSync(unregistered)).toBe(false);
	});

	it('keeps the folder while the instance it belongs to still has a live app', async () => {
		orphanApp = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
		// The launcher pid is dead but its app is not: the entry stays, so does its folder.
		registerInstance({ launcherPid: DEAD_A, appPid: orphanApp.pid, workspace: '/w', startedAt: Date.now() });
		const dir = seedFolder(DEAD_A);
		try {
			await pruneDeadInstances();
			expect(readInstance(DEAD_A)).not.toBeNull();
			expect(existsSync(dir)).toBe(true);
		} finally {
			unregisterInstance(DEAD_A);
		}
	});
});
