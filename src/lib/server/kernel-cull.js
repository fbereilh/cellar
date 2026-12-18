/**
 * Cellar - the idle-kernel cull policy, read from the environment.
 *
 * The launcher passes this policy to the Jupyter sidecar as
 * `MappingKernelManager.cull_*` flags. The app server reads the same policy to
 * explain a culled kernel to the user ("shut down after 2 h idle"). Both
 * processes see the same environment, because the launcher spawns the app server
 * with `process.env`, so one parser here keeps the flag and the notice in step.
 *
 *   CELLAR_KERNEL_IDLE_TIMEOUT   seconds of idle before a cull (default 7200 = 2 h;
 *                                0, a negative number or junk disables culling)
 *   CELLAR_KERNEL_CULL_INTERVAL  seconds between cull sweeps (default
 *                                min(300, timeout); junk falls back to the default)
 *
 * Node builtins only, so `bin/cellar.js` can import it. It is in `package.json`
 * `files` for the same reason.
 */

/** The default idle timeout: two hours. */
export const DEFAULT_KERNEL_IDLE_TIMEOUT_S = 7200;

/**
 * The effective cull policy, or `null` when culling is disabled.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {{ timeoutSeconds: number, intervalSeconds: number } | null}
 */
export function kernelCullPolicy(env) {
	const raw = env.CELLAR_KERNEL_IDLE_TIMEOUT;
	const timeout = raw == null || raw === '' ? DEFAULT_KERNEL_IDLE_TIMEOUT_S : Number(raw);
	if (!Number.isFinite(timeout) || timeout <= 0) return null;
	const timeoutSeconds = Math.floor(timeout);
	if (timeoutSeconds <= 0) return null;
	const fallback = Math.min(300, timeoutSeconds);
	const rawInterval = env.CELLAR_KERNEL_CULL_INTERVAL;
	const interval = rawInterval == null || rawInterval === '' ? fallback : Number(rawInterval);
	const intervalSeconds = Number.isFinite(interval) && interval >= 1 ? Math.floor(interval) : fallback;
	return { timeoutSeconds, intervalSeconds };
}
