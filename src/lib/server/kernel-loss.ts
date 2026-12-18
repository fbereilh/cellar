/**
 * The last unexplained kernel loss per notebook, so the notebook can say why its
 * variables vanished. See `$lib/kernelLoss` for what each kind means.
 *
 * `kernel.ts` records a loss when its cull reconciliation sees a kernel leave the
 * server's running list, and when a kernel reports `autorestarting`. The record
 * lives in this process only and is keyed by absolute notebook path, like every
 * other kernel map. It stays until the user dismisses it or a newer loss
 * replaces it: the notice is past tense with a time, so it stays true after a new
 * kernel starts. A reload or an SSE reconnect reads it back through
 * `GET /api/notebooks`, so a notice is not lost to a tab that slept through the
 * event.
 *
 * Every change publishes a per-notebook `kernel:loss` event carrying the record,
 * or `loss: null` once dismissed, so every open tab shows the same thing.
 */
import { publish } from './events';
import type { KernelLoss } from '$lib/kernelLoss';

const losses = new Map<string, KernelLoss>();

/**
 * Classify a kernel that left the Jupyter server's running list.
 *
 * Jupyter culls a kernel when `now - last_activity > cull_idle_timeout`, so the
 * loss is a cull only when that held for the last activity the server reported.
 * Anything else (culling disabled, no activity reading, a kernel active more
 * recently than the timeout) is `gone`: Cellar saw the stop but not its cause.
 */
export function classifyVanishedKernel(opts: {
	/** Epoch ms of the kernel's last activity, from the server's last poll. */
	lastActivity: number | null;
	/** The configured idle timeout, or null when culling is disabled. */
	idleTimeoutSeconds: number | null;
	now: number;
}): KernelLoss {
	const { lastActivity, idleTimeoutSeconds, now } = opts;
	if (idleTimeoutSeconds != null && lastActivity != null && now - lastActivity >= idleTimeoutSeconds * 1000) {
		return { kind: 'culled', at: now, idleTimeoutSeconds };
	}
	return { kind: 'gone', at: now };
}

/** Record a loss for a notebook and tell every open tab. */
export function recordKernelLoss(nbPath: string, loss: KernelLoss): void {
	losses.set(nbPath, loss);
	publish({ type: 'kernel:loss', nb: nbPath, loss });
}

/** The notebook's recorded loss, or null. */
export function kernelLossFor(nbPath: string): KernelLoss | null {
	return losses.get(nbPath) ?? null;
}

/**
 * Dismiss a notebook's notice for every tab. Returns whether there was one.
 * `at` names the loss the user dismissed, so a click on an old notice never
 * removes a newer loss that landed in the meantime.
 */
export function dismissKernelLoss(nbPath: string, at?: number | null): boolean {
	const loss = losses.get(nbPath);
	if (!loss) return false;
	if (at != null && loss.at !== at) return false;
	losses.delete(nbPath);
	publish({ type: 'kernel:loss', nb: nbPath, loss: null });
	return true;
}

/**
 * Forget the records at or under a deleted path, silently: the notebook is gone,
 * so no tab shows it. `sep` is the platform path separator.
 */
export function forgetKernelLossesUnder(deletedAbs: string, sep: string): void {
	const prefix = deletedAbs + sep;
	for (const nb of [...losses.keys()]) if (nb === deletedAbs || nb.startsWith(prefix)) losses.delete(nb);
}

/** Forget every record. Tests only. */
export function resetKernelLosses(): void {
	losses.clear();
}
