/**
 * Kernel-loss notices: why a notebook's variables vanished without the user
 * asking for it.
 *
 * Two events clear a namespace behind the user's back, and before this notice
 * both were logged only to the Logs panel, so the cells just read "not run this
 * session" and the user took it for a crash:
 *
 *  - `culled`: Jupyter's idle culler shut the kernel down. Cellar says so only
 *    when the kernel's last activity, as the Jupyter server reported it, is at
 *    least the configured idle timeout old. That is the culler's own condition.
 *  - `died`: the kernel process stopped and Jupyter restarted it (the kernel's
 *    `autorestarting` status).
 *
 * A kernel that left the server's running list WITHOUT meeting the cull
 * condition is `gone`: Cellar saw it stop but cannot name the cause, so the
 * notice does not claim one.
 *
 * Browser-safe: the server records a loss (`server/kernel-loss.ts`) and the
 * notebook renders it with `kernelLossMessage`.
 */

export type KernelLoss =
	| { kind: 'culled'; at: number; idleTimeoutSeconds: number }
	| { kind: 'died'; at: number }
	| { kind: 'gone'; at: number };

/** Is `value` a well-formed `KernelLoss`? Guards what arrives over SSE or REST. */
export function isKernelLoss(value: unknown): value is KernelLoss {
	if (!value || typeof value !== 'object') return false;
	const v = value as Record<string, unknown>;
	if (typeof v.at !== 'number' || !Number.isFinite(v.at)) return false;
	if (v.kind === 'died' || v.kind === 'gone') return true;
	return v.kind === 'culled' && typeof v.idleTimeoutSeconds === 'number' && v.idleTimeoutSeconds > 0;
}

/**
 * A short duration in words: `2 h`, `1 h 30 min`, `10 min`, `45 s`. Drops the
 * smaller unit when it is zero, and seconds once the span reaches an hour.
 */
export function formatIdleDuration(seconds: number): string {
	const s = Math.max(0, Math.round(seconds));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	if (h > 0) return m > 0 ? `${h} h ${m} min` : `${h} h`;
	if (m > 0) return sec > 0 ? `${m} min ${sec} s` : `${m} min`;
	return `${sec} s`;
}

export type KernelLossFormat = {
	/** "Now", for deciding whether the date must be shown. Defaults to `Date.now()`. */
	now?: number;
	/** BCP 47 locale for the time. Defaults to the browser's. */
	locale?: string;
	/** IANA time zone for the time. Defaults to the browser's. */
	timeZone?: string;
};

/** The loss time: just the clock time when it was today, else the date as well. */
export function formatLossTime(at: number, { now = Date.now(), locale, timeZone }: KernelLossFormat = {}): string {
	const dayKey = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone });
	const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', timeZone };
	if (dayKey(at) === dayKey(now)) return new Date(at).toLocaleTimeString(locale, time);
	return new Date(at).toLocaleString(locale, { ...time, month: 'short', day: 'numeric' });
}

/** The notice text for a loss. Past tense with a time, so it stays true later. */
export function kernelLossMessage(loss: KernelLoss, fmt: KernelLossFormat = {}): string {
	const when = formatLossTime(loss.at, fmt);
	switch (loss.kind) {
		case 'culled':
			return `Jupyter shut this kernel down at ${when} after ${formatIdleDuration(loss.idleTimeoutSeconds)} idle. Its variables were cleared.`;
		case 'died':
			return `The kernel process stopped at ${when} and Jupyter restarted it. Its variables were cleared.`;
		case 'gone':
			return `The kernel stopped at ${when} for a reason Cellar could not see. Its variables were cleared.`;
	}
}
