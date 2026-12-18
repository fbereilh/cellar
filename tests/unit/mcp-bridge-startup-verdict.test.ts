import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMcpBridge } from '../../src/lib/server/mcp-bridge.js';
import { writeRuntime, awaitInstanceAnswer } from '../../src/lib/server/runtime.js';

/**
 * `cellar mcp` startup verdict: say "not running" only when that was observed.
 *
 * The bug: the bridge probed the MCP port once with a 1.5 s timeout. When a live
 * Cellar was busy for longer than that, its event loop blocked, the bridge said
 * "no Cellar instance is running" and exited, and agents reported a crash that
 * never happened. The process-alive check had just passed.
 *
 * The fake instance here is a real child process that listens and then blocks
 * its own event loop. The kernel still accepts the TCP connection, so the probe
 * hangs rather than being refused: the same shape as a Cellar stuck in a long
 * synchronous write.
 */

/** Start a child that serves the MCP port, then blocks its event loop for `blockMs` (Infinity: forever). */
async function startBlockingInstance(blockMs: number): Promise<{ child: ChildProcess; port: number }> {
	const block = Number.isFinite(blockMs) ? `const end = Date.now() + ${blockMs}; while (Date.now() < end) {}` : 'for (;;) {}';
	const script = `
		const http = require('node:http');
		const s = http.createServer((req, res) => { res.statusCode = 400; res.end('{}'); });
		s.listen(0, '127.0.0.1', () => {
			process.stdout.write(s.address().port + '\\n', () => { ${block} });
		});
	`;
	const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
	const port = await new Promise<number>((resolve, reject) => {
		let buf = '';
		child.stdout!.on('data', (d) => {
			buf += d;
			if (buf.includes('\n')) resolve(Number(buf.trim()));
		});
		child.once('exit', (code) => reject(new Error(`fake instance exited early (${code})`)));
	});
	return { child, port };
}

/** A port nothing listens on: bound once, then released. */
async function closedPort(): Promise<number> {
	const srv = http.createServer();
	await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
	const { port } = srv.address() as { port: number };
	await new Promise<void>((r) => srv.close(() => r()));
	return port;
}

/** A pid that existed and has exited. */
async function deadPid(): Promise<number> {
	const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
	await new Promise((r) => child.once('exit', r));
	return child.pid!;
}

function fakeStdio() {
	let started = false;
	const transport = {
		onmessage: undefined as unknown,
		onclose: undefined as undefined | (() => void),
		onerror: undefined as unknown,
		start: async () => {
			started = true;
		},
		send: async () => {},
		close: async () => {}
	};
	return { transport, started: () => started };
}

describe('cellar mcp startup verdict', () => {
	let ws: string;
	const children: ChildProcess[] = [];
	let stopBridge: (() => void) | undefined;

	beforeEach(() => {
		ws = mkdtempSync(join(tmpdir(), 'cellar-verdict-'));
	});
	afterEach(() => {
		stopBridge?.();
		stopBridge = undefined;
		for (const c of children.splice(0)) c.kill('SIGKILL');
		rmSync(ws, { recursive: true, force: true });
	});

	/** Run the bridge's startup against `ws` and report how it ended. */
	async function startBridge(startupWait?: Parameters<typeof awaitInstanceAnswer>[1]) {
		const lines: string[] = [];
		const stdio = fakeStdio();
		let fatal: number | undefined;
		const began = Date.now();
		const ended = runMcpBridge({
			workspace: ws,
			makeStdio: () => stdio.transport as never,
			onFatal: (code: number) => {
				fatal = code;
			},
			log: (m: string) => void lines.push(m),
			...(startupWait ? { startupWait } : {})
		});
		stopBridge = () => stdio.transport.onclose?.();
		while (!stdio.started() && fatal === undefined) await new Promise((r) => setTimeout(r, 10));
		const elapsedMs = Date.now() - began;
		if (fatal !== undefined) await ended;
		return { lines, fatal, started: stdio.started(), elapsedMs };
	}

	it('says Cellar is running, never "not running", when a live instance stays silent', async () => {
		const { child, port } = await startBlockingInstance(Infinity);
		children.push(child);
		writeRuntime(ws, { mcpPort: port, appPort: port + 1, pid: child.pid });

		const r = await startBridge({ waitMs: 1200, probeTimeoutMs: 300, pauseMs: 50 });

		expect(r.fatal).toBe(1);
		const text = r.lines.join('\n');
		expect(text).toMatch(new RegExp(`Cellar is running in .* \\(pid ${child.pid}\\) but did not answer within \\d+ s\\.`));
		expect(text).not.toMatch(/not running/);
	});

	it('attaches once a live instance answers after a stall longer than one probe', async () => {
		// 3 s is well past the old single 1.5 s probe, so the old bridge gave up here.
		const { child, port } = await startBlockingInstance(3000);
		children.push(child);
		writeRuntime(ws, { mcpPort: port, appPort: port + 1, pid: child.pid });

		const r = await startBridge({ waitMs: 20000, probeTimeoutMs: 300, pauseMs: 50 });

		expect(r.fatal).toBeUndefined();
		expect(r.started).toBe(true);
		expect(r.lines.join('\n')).toMatch(new RegExp(`Cellar \\(pid ${child.pid}\\) did not answer on MCP port ${port}; waiting`));
	}, 45000);

	it('says Cellar is running, never "not running", when a live process keeps refusing', async () => {
		const port = await closedPort();
		writeRuntime(ws, { mcpPort: port, appPort: port + 1, pid: process.pid });

		const r = await startBridge({ waitMs: 800, probeTimeoutMs: 300, pauseMs: 50 });

		expect(r.fatal).toBe(1);
		const text = r.lines.join('\n');
		expect(text).toMatch(new RegExp(`Cellar is running in .* \\(pid ${process.pid}\\) but its MCP port ${port} is not listening`));
		expect(text).not.toMatch(/not running/);
		expect(r.elapsedMs).toBeGreaterThanOrEqual(800);
	});

	it('attaches to an instance that starts listening while it boots', async () => {
		// The launcher records its live pid before the app listens: the port refuses first.
		const port = await closedPort();
		writeRuntime(ws, { mcpPort: port, appPort: port + 1, pid: process.pid });
		const srv = http.createServer((_req, res) => {
			res.statusCode = 400;
			res.end('{}');
		});
		const listening = new Promise<void>((resolve) =>
			setTimeout(() => srv.listen(port, '127.0.0.1', () => resolve()), 1000)
		);
		try {
			const r = await startBridge({ waitMs: 20000, probeTimeoutMs: 300, pauseMs: 50 });
			await listening;

			expect(r.fatal).toBeUndefined();
			expect(r.started).toBe(true);
			expect(r.elapsedMs).toBeGreaterThanOrEqual(900);
		} finally {
			stopBridge?.();
			stopBridge = undefined;
			await new Promise<void>((res) => srv.close(() => res()));
		}
	}, 45000);

	it('says "not running" at once when the recorded process is gone', async () => {
		const port = await closedPort();
		writeRuntime(ws, { mcpPort: port, appPort: port + 1, pid: await deadPid() });

		const r = await startBridge();

		expect(r.fatal).toBe(1);
		expect(r.lines[0]).toBe(`no Cellar instance is running in ${ws}.`);
		expect(r.elapsedMs).toBeLessThan(10000);
	});

	it('says "not running" when no instance was ever recorded', async () => {
		const r = await startBridge();

		expect(r.fatal).toBe(1);
		expect(r.lines[0]).toBe(`no Cellar instance is running in ${ws}.`);
	});
});

describe('awaitInstanceAnswer', () => {
	const alive = () => true;

	it('keeps the total wait within its budget when every probe times out', async () => {
		// A fake clock, so the bound is exact and machine load cannot move it.
		vi.useFakeTimers();
		try {
			const began = Date.now();
			const pending = awaitInstanceAnswer(() => ({ mcpPort: 1, pid: 1 }), {
				waitMs: 1000,
				probeTimeoutMs: 400,
				pauseMs: 250,
				isPidAlive: alive,
				probe: (_port: number, timeoutMs: number) => new Promise((res) => setTimeout(() => res('timeout'), timeoutMs))
			});
			await vi.runAllTimersAsync();
			const r = await pending;
			expect(r.verdict).toBe('silent');
			// Probes at 0, 650 and 1000 ms: the last one is cut to the time left.
			expect(Date.now() - began).toBe(1000);
			expect(r.waitedMs).toBe(1000);
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps a refusal as the verdict when the last probe is cut short by the deadline', async () => {
		vi.useFakeTimers();
		try {
			const budgets: number[] = [];
			const pending = awaitInstanceAnswer(() => ({ mcpPort: 1, pid: 1 }), {
				waitMs: 1000,
				probeTimeoutMs: 400,
				pauseMs: 850,
				isPidAlive: alive,
				probe: (_port: number, timeoutMs: number) => {
					budgets.push(timeoutMs);
					// Refusal takes 100 ms; a probe given less than that times out first.
					return new Promise((res) =>
						setTimeout(() => res(timeoutMs < 100 ? 'timeout' : 'refused'), Math.min(timeoutMs, 100))
					);
				}
			});
			await vi.runAllTimersAsync();
			const r = await pending;
			// The probe at 0 ms refuses; the one at 950 ms gets 50 ms and times out at the deadline.
			expect(budgets).toEqual([400, 50]);
			expect(r.verdict).toBe('refused');
		} finally {
			vi.useRealTimers();
		}
	});

	it('follows a restart during the wait to the new instance', async () => {
		let reads = 0;
		const r = await awaitInstanceAnswer(() => (++reads < 3 ? { mcpPort: 1, pid: 1 } : { mcpPort: 2, pid: 2 }), {
			waitMs: 5000,
			pauseMs: 1,
			isPidAlive: alive,
			probe: async (port: number) => (port === 2 ? 'answered' : 'timeout')
		});
		expect(r).toMatchObject({ verdict: 'answered', rt: { mcpPort: 2, pid: 2 } });
	});

	it('stops waiting when the silent process dies', async () => {
		let probes = 0;
		const r = await awaitInstanceAnswer(() => ({ mcpPort: 1, pid: 1 }), {
			waitMs: 5000,
			pauseMs: 1,
			isPidAlive: () => probes < 2,
			probe: async () => {
				probes++;
				return 'timeout';
			}
		});
		expect(r.verdict).toBe('gone');
	});

	it('warns once, after the first probe that got no answer', async () => {
		const warned: number[] = [];
		await awaitInstanceAnswer(() => ({ mcpPort: 1, pid: 1 }), {
			waitMs: 100,
			pauseMs: 5,
			isPidAlive: alive,
			probe: async () => 'failed',
			onSilence: (_rt: unknown, waitMs: number) => void warned.push(waitMs)
		});
		expect(warned).toEqual([100]);
	});
});
