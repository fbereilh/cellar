/**
 * A kernel restart must never take down the Cellar server.
 *
 * Seen in a real session: restarting a notebook's kernel crashed the whole app server
 * (`[cellar] app server exited (1)`), and every other kernel went with it:
 *
 *     Error: Canceled future for kernel_info_request message before replies were done
 *         at KernelShellFutureHandler.dispose (@jupyterlab/services/lib/kernel/future.js)
 *         at KernelConnection._clearKernelState (@jupyterlab/services/lib/kernel/default.js)
 *         at KernelConnection.restart (@jupyterlab/services/lib/kernel/default.js)
 *         at restartKernelNow
 *
 * Each time a connection's socket opens, @jupyterlab sends a `kernel_info_request` and
 * chains on it with `void p.then(...)`: no rejection handler. `restart()` disposes every
 * in-flight future, so a connect-time request still unanswered at restart rejects with
 * nobody listening, and Node exits on the unhandled rejection.
 *
 * The request that is still pending here is the measured one: about 1 restart in 15
 * under load, the reconnect's own `kernel_info_request` is lost (the kernel never
 * answers it), and the restart still succeeds because Cellar re-asks and the re-ask is
 * answered. The lost request's future then sits in the connection until the NEXT
 * restart disposes it.
 *
 * Unlike the other kernel tests, @jupyterlab here is REAL: the real `KernelManager`
 * and `KernelConnection` run unchanged. Only the network is faked - `fetch` for the
 * Jupyter REST API and a `WebSocket` that plays the kernel - so the library's own
 * connect-time request and its own unhandled chain are what is under test.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

interface WireMsg {
	channel: string;
	header: {
		msg_id: string;
		msg_type: string;
		session: string;
		username: string;
		date: string;
		version: string;
	};
	parent_header: Record<string, unknown>;
	metadata: Record<string, unknown>;
	content: Record<string, unknown>;
	buffers?: unknown[];
}

const h = vi.hoisted(() => {
	let seq = 0;
	const nextId = (prefix: string) => `${prefix}-${++seq}`;

	/** The kernel process behind the fake server. `restart` replaces it. */
	const kernel = {
		id: '',
		name: 'python3',
		/** The kernel's own session id; a new one per process, as ipykernel does. */
		session: '',
		executionCount: 0,
		/** Drop this many `kernel_info_request`s on the floor (no reply of any kind). */
		dropKernelInfos: 0,
		/** How the NEXT process behaves: the measured lost reconnect request. */
		nextDropKernelInfos: 0,
		restarts: 0,
		running: false,
		/** Make every socket write fail, for a rejection that is not a canceled future. */
		failSends: false
	};

	/** Start a new process behind the same kernel id, as a restart or an autorestart does. */
	const newProcess = () => {
		kernel.session = nextId('session');
		kernel.executionCount = 0;
		kernel.dropKernelInfos = kernel.nextDropKernelInfos;
		kernel.nextDropKernelInfos = 0;
	};

	const sockets: FakeSocket[] = [];

	const reply = (
		socket: FakeSocket,
		parent: WireMsg,
		channel: string,
		msgType: string,
		content: Record<string, unknown>
	) => {
		const msg: WireMsg = {
			channel,
			header: {
				msg_id: nextId('k'),
				msg_type: msgType,
				session: kernel.session,
				username: 'kernel',
				date: new Date().toISOString(),
				version: '5.3'
			},
			parent_header: parent.header,
			metadata: {},
			content,
			buffers: []
		};
		socket.deliver(msg);
	};

	/** Answer a request the way ipykernel does: busy, the reply, idle. */
	const answer = (socket: FakeSocket, req: WireMsg, replyType: string, content: Record<string, unknown>) => {
		setTimeout(() => {
			if (socket.closed) return;
			reply(socket, req, 'iopub', 'status', { execution_state: 'busy' });
			reply(socket, req, 'shell', replyType, content);
			reply(socket, req, 'iopub', 'status', { execution_state: 'idle' });
		}, 1);
	};

	class FakeSocket {
		protocol = '';
		binaryType = '';
		readyState = 0;
		closed = false;
		onopen: ((evt: unknown) => void) | null = null;
		onmessage: ((evt: { data: string }) => void) | null = null;
		onclose: ((evt: unknown) => void) | null = null;
		onerror: ((evt: unknown) => void) | null = null;
		constructor(public url: string) {
			sockets.push(this);
			// The socket opens a moment after it is created, as a real one does.
			setTimeout(() => {
				if (this.closed) return;
				this.readyState = 1;
				this.onopen?.({});
			}, 2);
		}
		deliver(msg: WireMsg) {
			if (!this.closed) this.onmessage?.({ data: JSON.stringify(msg) });
		}
		send(data: string) {
			if (kernel.failSends) throw new Error('fake socket: write failed');
			const req = JSON.parse(data) as WireMsg;
			const type = req.header.msg_type;
			if (type === 'kernel_info_request') {
				if (kernel.dropKernelInfos > 0) {
					kernel.dropKernelInfos--;
					return;
				}
				answer(this, req, 'kernel_info_reply', {
					status: 'ok',
					protocol_version: '5.3',
					implementation: 'ipython',
					implementation_version: '9.0.0',
					language_info: {
						name: 'python',
						version: '3.12',
						mimetype: 'text/x-python',
						file_extension: '.py'
					},
					banner: '',
					help_links: []
				});
			} else if (type === 'execute_request') {
				answer(this, req, 'execute_reply', {
					status: 'ok',
					execution_count: ++kernel.executionCount,
					user_expressions: {}
				});
			}
			// comm_* and anything else: a real kernel answers nothing on shell for these.
		}
		close() {
			this.closed = true;
			this.readyState = 3;
		}
	}

	const json = (status: number, body?: unknown) =>
		new Response(body === undefined ? null : JSON.stringify(body), {
			status,
			headers: { 'Content-Type': 'application/json' }
		});

	const model = () => ({
		id: kernel.id,
		name: kernel.name,
		last_activity: new Date().toISOString(),
		execution_state: 'idle',
		connections: 1
	});

	/** The Jupyter server's REST API, as far as the kernel manager uses it. */
	const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const request = input instanceof Request ? input : new Request(input, init);
		const path = new URL(request.url).pathname.replace(/\/+$/, '');
		const method = request.method;
		if (path === '/api/kernels' && method === 'GET') return json(200, kernel.running ? [model()] : []);
		if (path === '/api/kernels' && method === 'POST') {
			kernel.id = nextId('kernel');
			kernel.session = nextId('session');
			kernel.running = true;
			return json(201, model());
		}
		const m = path.match(/^\/api\/kernels\/([^/]+)(\/restart|\/interrupt)?$/);
		if (m && kernel.running && m[1] === kernel.id) {
			if (m[2] === '/restart' && method === 'POST') {
				// A new process: new session id, and the next process's wire behaviour.
				kernel.restarts++;
				newProcess();
				return json(200, model());
			}
			if (m[2] === '/interrupt' && method === 'POST') return json(204);
			if (!m[2] && method === 'GET') return json(200, model());
			if (!m[2] && method === 'DELETE') {
				kernel.running = false;
				return json(204);
			}
		}
		if (path === '/api/kernelspecs' && method === 'GET') return json(200, { default: 'python3', kernelspecs: {} });
		return json(404, {
			message: `fake jupyter: no route for ${method} ${path}`
		});
	};

	/**
	 * The kernel process died and jupyter_server restarted it on its own: the server
	 * says so with an iopub `restarting` status, and @jupyterlab clears its state and
	 * reconnects, as it does for `restart()`.
	 */
	const autorestart = () => {
		const socket = sockets[sockets.length - 1];
		socket.deliver({
			channel: 'iopub',
			header: {
				msg_id: nextId('k'),
				msg_type: 'status',
				session: kernel.session,
				username: 'kernel',
				date: new Date().toISOString(),
				version: '5.3'
			},
			parent_header: {},
			metadata: {},
			content: { execution_state: 'restarting' },
			buffers: []
		});
		newProcess();
	};

	/** Every connection the REAL manager made, in order. */
	const connections: { requestKernelInfo: () => Promise<unknown> }[] = [];

	return { kernel, sockets, FakeSocket, fakeFetch, autorestart, connections };
});

vi.mock('@jupyterlab/services', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@jupyterlab/services')>();
	return {
		...actual,
		// The real manager, recording each connection it makes so a test can reach it.
		KernelManager: class extends actual.KernelManager {
			connectTo(options: Parameters<InstanceType<typeof actual.KernelManager>['connectTo']>[0]) {
				const conn = super.connectTo(options);
				h.connections.push(conn);
				return conn;
			}
		},
		ServerConnection: {
			...actual.ServerConnection,
			// Cellar's own settings, with only the network swapped for the fake server.
			makeSettings: (options: Record<string, unknown> = {}) =>
				actual.ServerConnection.makeSettings({
					...options,
					fetch: h.fakeFetch as typeof fetch,
					WebSocket: h.FakeSocket as unknown as typeof WebSocket
				})
		}
	};
});
vi.mock('../../src/lib/server/notebook', () => ({
	getNotebookLanguage: () => 'python',
	getActiveNotebookPath: () => '/ws/a.ipynb',
	workspaceRelative: (abs: string) => abs.replace(/^\/ws\//, ''),
	resolveNotebookPath: (p: string) => (p.startsWith('/') ? p : `/ws/${p}`),
	getNotebookRoot: () => null
}));
vi.mock('../../src/lib/server/notebookRoot', () => ({
	notebookRoot: () => null
}));
vi.mock('../../src/lib/server/venv-bind', () => ({
	ensurePythonKernelspec: vi.fn()
}));
vi.mock('../../src/lib/server/run-queue', () => ({
	clearRunQueue: vi.fn(),
	queueStateFor: () => null
}));
vi.mock('../../src/lib/server/logs', () => ({
	logInfo: vi.fn(),
	logWarn: vi.fn(),
	logError: vi.fn()
}));

import { execute, restartKernel, shutdownKernel } from '../../src/lib/server/kernel';

const NB = '/ws/a.ipynb';
const noop = () => {};

/** Every rejection nothing handled while the test ran - each one would have killed the server. */
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);

/** Let every timer the fake wire and @jupyterlab scheduled run out. */
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
	process.env.CELLAR_WORKSPACE = '/ws';
	process.env.CELLAR_KERNEL_HANDSHAKE_TIMEOUT_MS = '3000';
	unhandled.length = 0;
	process.on('unhandledRejection', onUnhandled);
	h.kernel.dropKernelInfos = 0;
	h.kernel.nextDropKernelInfos = 0;
	h.kernel.restarts = 0;
	h.kernel.failSends = false;
	h.connections.length = 0;
});

afterEach(async () => {
	await shutdownKernel(NB);
	await settle(50);
	process.off('unhandledRejection', onUnhandled);
});

describe('a restart while a connect-time kernel_info_request is still unanswered', () => {
	it('restarts the kernel and leaves no unhandled rejection to crash the server', async () => {
		await execute(NB, 'x = 1', noop);

		// The first restart's reconnect request is lost, as measured under load. The
		// restart still succeeds: Cellar re-asks, and the re-ask is answered. The lost
		// request is now a future pending in the connection.
		h.kernel.nextDropKernelInfos = 1;
		const first = await restartKernel(NB);
		expect(first.status).not.toBe('dead');
		await settle();
		expect(unhandled).toEqual([]);

		// The next restart disposes that still-pending connect-time request.
		const second = await restartKernel(NB);
		await settle();

		expect(unhandled.map((r) => (r instanceof Error ? r.message : String(r)))).toEqual([]);
		expect(h.kernel.restarts).toBe(2);
		expect(second.id).toBe(first.id);
		expect(second.status).not.toBe('dead');

		// And the restarted kernel is usable: a run completes on it.
		const events: string[] = [];
		await execute(NB, 'y = 2', (e: { type: string }) => void events.push(e.type));
		expect(events).toContain('done');
	});

	it('survives a server-side autorestart that cancels the same pending request', async () => {
		await execute(NB, 'x = 1', noop);

		// The first autorestart's reconnect request is lost; the second cancels it.
		h.kernel.nextDropKernelInfos = 1;
		h.autorestart();
		await settle();
		h.autorestart();
		await settle();

		expect(unhandled.map((r) => (r instanceof Error ? r.message : String(r)))).toEqual([]);
		const events: string[] = [];
		await execute(NB, 'y = 2', (e: { type: string }) => void events.push(e.type));
		expect(events).toContain('done');
	});

	it('still rejects to the caller for any other kernel_info_request failure', async () => {
		await execute(NB, 'x = 1', noop);
		const conn = h.connections[h.connections.length - 1];
		h.kernel.failSends = true;
		await expect(conn.requestKernelInfo()).rejects.toThrow('fake socket: write failed');
		h.kernel.failSends = false;
	});
});
