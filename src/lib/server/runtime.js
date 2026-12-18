/**
 * Cellar — per-workspace runtime discovery + zero-config agent wiring.
 *
 * A `cellar` instance's MCP port can move between runs (a folder now prefers the
 * port it had last time - see ports.js - but that preference yields to anything
 * holding it, and an isolated / `--new` launch is always ephemeral), so a static
 * `http://127.0.0.1:<port>/mcp` URL in an agent's MCP config is not something to
 * rely on. To make connecting an agent zero-config, we instead:
 *
 *   1. write `<workspace>/.cellar/runtime.json` on launch, recording the live
 *      instance's { mcpPort, appPort, pid } so `cellar mcp` (the stdio bridge)
 *      can discover the running server; and
 *   2. point each agent harness at that stdio bridge by writing/merging its own
 *      config (Claude Code's `.mcp.json`, Codex's `.codex/config.toml`, …) with
 *      a `cellar` server entry that runs `cellar mcp` — the port never appears
 *      in config, so it never goes stale. That half lives entirely in
 *      `harness.js`, the single source of truth for where those files are and
 *      how they are merged; nothing here writes them.
 *
 * ## This file is a LIVE-INSTANCE record, not a preference
 *
 * `clearRuntime` deletes it on exit, precisely so a dead instance can never be
 * discovered. That is the opposite of what a durable per-folder setting needs,
 * which is why the remembered-port preference lives in its own
 * `.cellar/ports.json` (ports.js) rather than being folded in here.
 *
 * ## What discovery alone does NOT fix
 *
 * Discovery only covers finding the instance at CONNECT time. A `cellar mcp`
 * bridge already running when the instance is replaced holds a session no new
 * server recognises, and it must re-read this file and re-handshake to recover -
 * see the header of `mcp-bridge.js`, which is where that lives.
 *
 * Node builtins + global fetch only, so this is importable by both the CLI
 * launcher (`../src/lib/server/runtime.js`) and, if ever needed, the SvelteKit
 * server (`$lib`). Nothing here throws on the happy path; callers stay simple.
 */
import { join } from 'node:path';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
	rmSync,
	linkSync,
	unlinkSync
} from 'node:fs';

/** Absolute path of the runtime discovery file for a workspace. */
export function runtimeFilePath(workspace) {
	return join(workspace, '.cellar', 'runtime.json');
}

/** Absolute path of the single-instance lockfile for a workspace. */
export function instanceLockPath(workspace) {
	return join(workspace, '.cellar', 'instance.lock');
}

/**
 * Record the live instance so `cellar mcp` can find it. Writes
 * `<workspace>/.cellar/runtime.json` with at least { mcpPort, appPort, pid }.
 *
 * @param {string} workspace
 * @param {{ mcpPort?: number, appPort?: number, jupyterPort?: number, pid?: number }} [info]
 */
export function writeRuntime(workspace, { mcpPort, appPort, jupyterPort, pid = process.pid } = {}) {
	const dir = join(workspace, '.cellar');
	mkdirSync(dir, { recursive: true });
	const info = { pid, mcpPort, appPort, jupyterPort, workspace };
	writeFileSync(runtimeFilePath(workspace), JSON.stringify(info, null, 2) + '\n');
	return info;
}

/** Read `<workspace>/.cellar/runtime.json`, or null if missing/unparseable. */
export function readRuntime(workspace) {
	const file = runtimeFilePath(workspace);
	if (!existsSync(file)) return null;
	try {
		return JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		return null;
	}
}

/**
 * Remove the runtime discovery file (best effort), but only if it still points
 * at us. Two `cellar` instances in the same workspace share one runtime.json
 * (last writer wins); the first to exit must not delete a file the surviving
 * instance now owns, or `cellar mcp` could no longer discover it.
 */
export function clearRuntime(workspace, pid = process.pid) {
	const current = readRuntime(workspace);
	if (current && current.pid !== pid) return;
	try {
		rmSync(runtimeFilePath(workspace), { force: true });
	} catch {}
}

/** Read the owner pid recorded in a lockfile, or null if missing/garbage. */
function readLockPid(file) {
	try {
		const n = parseInt(readFileSync(file, 'utf8').trim(), 10);
		return Number.isInteger(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}

/**
 * Atomically claim this workspace for a single cellar instance.
 *
 * The lockfile is created with `O_EXCL`, so only ONE launcher can win the
 * folder even when two `cellar` commands race inside the multi-second boot
 * window (before either has written runtime.json). This is the piece that
 * closes the boot-window clobber: liveness probes alone can't, because a
 * genuinely simultaneous double-launch has both processes see "no instance"
 * before either records one.
 *
 * A lockfile whose owner pid is dead is stale (a hard-killed instance never
 * released it) — it is removed and acquisition retried. Returns:
 *   { acquired: true }             — we hold the folder; boot.
 *   { acquired: false, ownerPid }  — a live instance holds it; attach to it.
 */
export function acquireInstanceLock(workspace, pid = process.pid) {
	const dir = join(workspace, '.cellar');
	mkdirSync(dir, { recursive: true });
	const file = instanceLockPath(workspace);
	// Stage the pid in a per-pid temp file first, then atomically link it into
	// place. linkSync fails with EEXIST if the lock already exists, so the lock
	// is never visible on disk without its pid already written — closing the
	// create-then-write window where a racer could read an empty lock and
	// wrongly reclaim it.
	const temp = file + '.' + pid + '.tmp';
	writeFileSync(temp, String(pid) + '\n');
	try {
		for (let attempt = 0; attempt < 5; attempt++) {
			try {
				linkSync(temp, file); // fails EEXIST if a lock already exists
				return { acquired: true };
			} catch (err) {
				if (err?.code !== 'EEXIST') throw err;
				const ownerPid = readLockPid(file);
				if (ownerPid && ownerPid !== pid && pidAlive(ownerPid)) {
					return { acquired: false, ownerPid };
				}
				// Stale lock (dead owner, or our own leftover) — clear + retry.
				try {
					rmSync(file, { force: true });
				} catch {}
			}
		}
	} finally {
		try {
			unlinkSync(temp);
		} catch {}
	}
	// Lost every race to another launcher — treat the folder as owned (never
	// clobber). The caller attaches to whoever currently holds it.
	return { acquired: false, ownerPid: readLockPid(file) };
}

/** Release the single-instance lock, but only if we still own it. */
export function releaseInstanceLock(workspace, pid = process.pid) {
	const file = instanceLockPath(workspace);
	const ownerPid = readLockPid(file);
	if (ownerPid && ownerPid !== pid) return; // held by someone else now
	try {
		rmSync(file, { force: true });
	} catch {}
}

/** Quick liveness probe of the app HTTP port (any response = listening). */
export async function appPortResponds(appPort, timeoutMs = 1500) {
	if (!appPort) return false;
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		await fetch(`http://localhost:${appPort}/`, { signal: ctrl.signal });
		return true;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Wait for the instance that holds this folder to finish booting, then return
 * the browser URL to attach to. Polls runtime.json + the app port, because the
 * owner may still be booting (runtime.json is written mid-launch, before the
 * app is listening). Returns null if the owner dies before it comes up (crashed
 * during boot → caller should take over) or the timeout elapses (hung).
 */
export async function waitForInstanceUrl(workspace, ownerPid, { timeoutMs = 120000 } = {}) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (ownerPid && !pidAlive(ownerPid)) return null; // owner gone → take over
		const rt = readRuntime(workspace);
		if (rt && rt.appPort && (await appPortResponds(rt.appPort))) {
			return `http://localhost:${rt.appPort}/?ws=${encodeURIComponent(workspace)}`;
		}
		await new Promise((r) => setTimeout(r, 300));
	}
	return null;
}

/** True if a process with `pid` is currently alive. */
export function pidAlive(pid) {
	if (!pid) return false;
	try {
		process.kill(pid, 0); // signal 0 = existence check, does not kill
		return true;
	} catch (err) {
		// EPERM means the process exists but is owned by another user → alive.
		return err?.code === 'EPERM';
	}
}

/** True if `err` or any error in its `cause` chain is a refused TCP connect. */
function isConnectionRefused(err) {
	for (let cur = err, i = 0; cur && i < 5; cur = cur.cause, i++) {
		if (cur.code === 'ECONNREFUSED') return true;
		// A dual-stack connect attempt reports each address it tried.
		if (Array.isArray(cur.errors) && cur.errors.some((e) => e?.code === 'ECONNREFUSED')) return true;
	}
	return false;
}

/**
 * One probe of the MCP HTTP endpoint, and HOW it went:
 *
 *   - `answered` - any HTTP response. A bare GET without a session returns 400,
 *                  which is still proof the in-process MCP server is listening.
 *   - `refused`  - the TCP connect was refused: nothing listens on the port.
 *   - `timeout`  - no answer within `timeoutMs`. The kernel accepts a connection
 *                  for a listening socket even while the app's event loop is
 *                  blocked, so a busy instance lands here, not in `refused`.
 *   - `failed`   - any other error, such as a reset. It proves nothing either way.
 *
 * @returns {Promise<'answered' | 'refused' | 'timeout' | 'failed'>}
 */
export async function probeMcpPort(mcpPort, timeoutMs = 1500) {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		await fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'GET', signal: ctrl.signal });
		return 'answered';
	} catch (err) {
		if (ctrl.signal.aborted) return 'timeout';
		return isConnectionRefused(err) ? 'refused' : 'failed';
	} finally {
		clearTimeout(timer);
	}
}

/** Quick liveness probe of the MCP HTTP endpoint (any response = up). */
async function mcpPortResponds(mcpPort, timeoutMs = 1500) {
	if (!mcpPort) return false;
	return (await probeMcpPort(mcpPort, timeoutMs)) === 'answered';
}

/**
 * How long `cellar mcp` waits at startup for a live but silent instance.
 *
 * A live Cellar can leave its MCP port silent for several seconds while its
 * event loop is blocked by synchronous work. One 1.5 s probe used to turn that
 * into "no Cellar instance is running". 25 s stays under the 30 s that agent
 * hosts commonly allow an MCP server to start, so the host still shows our
 * verdict rather than its own timeout.
 */
export const INSTANCE_ANSWER_WAIT_MS = 25000;

/**
 * Wait, within a bound, for the instance recorded for a workspace to answer on
 * its MCP port, and say what was observed:
 *
 *   - `answered` - the port answered. `rt` is the record it answered for.
 *   - `none`     - no runtime record, or one without an MCP port.
 *   - `gone`     - the recorded process is not alive.
 *   - `refused`  - the process is alive, but its MCP port still refused the
 *                  connection when `waitMs` ran out.
 *   - `silent`   - the process is alive, and the port neither answered nor refused
 *                  within `waitMs`.
 *
 * A live process is waited on whatever the probe says: a refusal may be an
 * instance that is still booting, and a timeout one whose event loop is blocked.
 * Every probe that did not answer is retried until `waitMs` has passed. The record is read again before every probe, so a
 * restart during the wait is followed to the new instance. The total wait is
 * bounded: each probe's timeout is cut to the time left before the deadline,
 * and no probe starts after it. The verdict comes from the last probe that ran
 * its full timeout or got a real answer, so a probe cut short by the deadline
 * never turns a refusal into `silent`.
 *
 * @param {() => any} readRt returns the current runtime record, or null
 * @param {{
 *   waitMs?: number,
 *   probeTimeoutMs?: number,
 *   pauseMs?: number,
 *   probe?: (mcpPort: number, timeoutMs: number) => Promise<string>,
 *   isPidAlive?: (pid: number) => boolean,
 *   onSilence?: (rt: any, waitMs: number) => any
 * }} [opts] `onSilence` is called once, after the first probe that got no answer.
 * @returns {Promise<{ verdict: 'answered' | 'none' | 'gone' | 'refused' | 'silent', rt: any, waitedMs: number }>}
 */
export async function awaitInstanceAnswer(
	readRt,
	{
		waitMs = INSTANCE_ANSWER_WAIT_MS,
		probeTimeoutMs = 1500,
		pauseMs = 250,
		probe = probeMcpPort,
		isPidAlive = pidAlive,
		onSilence
	} = {}
) {
	const start = Date.now();
	const deadline = start + waitMs;
	const result = (verdict, rt) => ({ verdict, rt, waitedMs: Date.now() - start });
	let warned = false;
	let last;
	for (;;) {
		const rt = readRt();
		if (!rt || !rt.mcpPort) return result('none', rt);
		if (!isPidAlive(rt.pid)) return result('gone', rt);
		const budget = Math.min(probeTimeoutMs, deadline - Date.now());
		if (budget <= 0) return result(last === 'refused' ? 'refused' : 'silent', rt);
		const outcome = await probe(rt.mcpPort, budget);
		if (outcome === 'answered') return result(outcome, rt);
		if (outcome !== 'timeout' || budget === probeTimeoutMs) last = outcome;
		const left = deadline - Date.now();
		if (left > 0 && !warned) {
			warned = true;
			onSilence?.(rt, waitMs);
		}
		await new Promise((r) => setTimeout(r, Math.max(0, Math.min(pauseMs, left))));
	}
}

/**
 * Verify a recorded instance is actually alive: the pid must exist AND the MCP
 * port must answer. A dead/stale runtime.json returns false fast (no hang), so
 * `cellar mcp` can fail cleanly instead of proxying into the void.
 */
export async function isInstanceAlive(rt) {
	if (!rt) return false;
	if (!pidAlive(rt.pid)) return false;
	return mcpPortResponds(rt.mcpPort);
}
