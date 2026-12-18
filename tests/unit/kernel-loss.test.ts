/**
 * Kernel-loss notices: the message the notebook shows when its kernel lost its
 * variables without being asked, the server-side record behind it, and the cull
 * policy both the launcher and the app server read.
 *
 * The kernel.ts wiring (a cull or an autorestart records a loss) is covered in
 * `kernel-lifecycle.test.ts`.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const published = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../../src/lib/server/events', () => ({
	publish: (e: Record<string, unknown>) => {
		published.push(e);
		return e;
	}
}));

import { formatIdleDuration, formatLossTime, isKernelLoss, kernelLossMessage } from '../../src/lib/kernelLoss';
import {
	classifyVanishedKernel,
	dismissKernelLoss,
	forgetKernelLossesUnder,
	kernelLossFor,
	recordKernelLoss,
	resetKernelLosses
} from '../../src/lib/server/kernel-loss';
import { kernelCullPolicy } from '../../src/lib/server/kernel-cull.js';

const UTC = { locale: 'en-GB', timeZone: 'UTC' };
const AT = Date.UTC(2026, 11, 17, 16, 8, 22); // 2026-12-17 16:08:22 UTC

describe('kernelLossMessage', () => {
	it('names an idle cull with its timeout and time', () => {
		const msg = kernelLossMessage({ kind: 'culled', at: AT, idleTimeoutSeconds: 7200 }, { ...UTC, now: AT + 60_000 });
		expect(msg).toBe('Jupyter shut this kernel down at 16:08 after 2 h idle. Its variables were cleared.');
	});

	it('names a process death and the restart', () => {
		const msg = kernelLossMessage({ kind: 'died', at: AT }, { ...UTC, now: AT });
		expect(msg).toBe('The kernel process stopped at 16:08 and Jupyter restarted it. Its variables were cleared.');
	});

	it('claims no cause for a kernel that just left the server', () => {
		const msg = kernelLossMessage({ kind: 'gone', at: AT }, { ...UTC, now: AT });
		expect(msg).toBe('The kernel stopped at 16:08 for a reason Cellar could not see. Its variables were cleared.');
	});

	it('adds the date once the loss is from another day', () => {
		const when = formatLossTime(AT, { ...UTC, now: AT + 24 * 3600_000 });
		expect(when).toContain('17 Dec');
		expect(when).toContain('16:08');
	});
});

describe('formatIdleDuration', () => {
	it.each([
		[7200, '2 h'],
		[5400, '1 h 30 min'],
		[3661, '1 h 1 min'],
		[600, '10 min'],
		[90, '1 min 30 s'],
		[45, '45 s']
	])('%i s reads %s', (s, text) => {
		expect(formatIdleDuration(s)).toBe(text);
	});
});

describe('isKernelLoss', () => {
	it('accepts each well-formed kind', () => {
		expect(isKernelLoss({ kind: 'culled', at: 1, idleTimeoutSeconds: 60 })).toBe(true);
		expect(isKernelLoss({ kind: 'died', at: 1 })).toBe(true);
		expect(isKernelLoss({ kind: 'gone', at: 1 })).toBe(true);
	});
	it('rejects anything else', () => {
		expect(isKernelLoss(null)).toBe(false);
		expect(isKernelLoss({ kind: 'culled', at: 1 })).toBe(false);
		expect(isKernelLoss({ kind: 'died' })).toBe(false);
		expect(isKernelLoss({ kind: 'crashed', at: 1 })).toBe(false);
	});
});

describe('classifyVanishedKernel', () => {
	const now = AT;
	it('is a cull only when the last activity is at least the timeout old', () => {
		expect(classifyVanishedKernel({ lastActivity: now - 7200_000, idleTimeoutSeconds: 7200, now })).toEqual({
			kind: 'culled',
			at: now,
			idleTimeoutSeconds: 7200
		});
		expect(classifyVanishedKernel({ lastActivity: now - 7199_000, idleTimeoutSeconds: 7200, now }).kind).toBe('gone');
	});
	it('is `gone` without an activity reading or with culling off', () => {
		expect(classifyVanishedKernel({ lastActivity: null, idleTimeoutSeconds: 7200, now }).kind).toBe('gone');
		expect(classifyVanishedKernel({ lastActivity: now - 1e9, idleTimeoutSeconds: null, now }).kind).toBe('gone');
	});
});

describe('the loss record', () => {
	const NB = '/ws/a.ipynb';
	beforeEach(() => {
		resetKernelLosses();
		published.length = 0;
	});

	it('records, publishes, and is read back', () => {
		recordKernelLoss(NB, { kind: 'died', at: 5 });
		expect(kernelLossFor(NB)).toEqual({ kind: 'died', at: 5 });
		expect(published).toEqual([{ type: 'kernel:loss', nb: NB, loss: { kind: 'died', at: 5 } }]);
	});

	it('dismissal clears it for every tab with a `loss: null` event', () => {
		recordKernelLoss(NB, { kind: 'died', at: 5 });
		expect(dismissKernelLoss(NB, 5)).toBe(true);
		expect(kernelLossFor(NB)).toBeNull();
		expect(published.at(-1)).toEqual({ type: 'kernel:loss', nb: NB, loss: null });
		expect(dismissKernelLoss(NB, 5)).toBe(false);
	});

	it('dismissing an older notice leaves a newer loss in place', () => {
		recordKernelLoss(NB, { kind: 'died', at: 5 });
		recordKernelLoss(NB, { kind: 'died', at: 9 });
		expect(dismissKernelLoss(NB, 5)).toBe(false);
		expect(kernelLossFor(NB)).toEqual({ kind: 'died', at: 9 });
	});

	it('forgets records at or under a deleted path', () => {
		recordKernelLoss('/ws/proj/one.ipynb', { kind: 'died', at: 1 });
		recordKernelLoss('/ws/projx.ipynb', { kind: 'died', at: 1 });
		forgetKernelLossesUnder('/ws/proj', '/');
		expect(kernelLossFor('/ws/proj/one.ipynb')).toBeNull();
		expect(kernelLossFor('/ws/projx.ipynb')).not.toBeNull();
	});
});

describe('kernelCullPolicy', () => {
	it('defaults to 2 h idle, swept every 300 s', () => {
		expect(kernelCullPolicy({})).toEqual({ timeoutSeconds: 7200, intervalSeconds: 300 });
	});
	it('uses min(300, timeout) as the default sweep', () => {
		expect(kernelCullPolicy({ CELLAR_KERNEL_IDLE_TIMEOUT: '60' })).toEqual({ timeoutSeconds: 60, intervalSeconds: 60 });
	});
	it('honors an explicit sweep and falls back on junk', () => {
		expect(kernelCullPolicy({ CELLAR_KERNEL_IDLE_TIMEOUT: '600', CELLAR_KERNEL_CULL_INTERVAL: '15' })?.intervalSeconds).toBe(15);
		expect(kernelCullPolicy({ CELLAR_KERNEL_IDLE_TIMEOUT: '600', CELLAR_KERNEL_CULL_INTERVAL: 'x' })?.intervalSeconds).toBe(300);
	});
	it('is disabled by 0, a negative number or junk', () => {
		expect(kernelCullPolicy({ CELLAR_KERNEL_IDLE_TIMEOUT: '0' })).toBeNull();
		expect(kernelCullPolicy({ CELLAR_KERNEL_IDLE_TIMEOUT: '-5' })).toBeNull();
		expect(kernelCullPolicy({ CELLAR_KERNEL_IDLE_TIMEOUT: 'off' })).toBeNull();
	});
});
