<script lang="ts">
	import { tick } from 'svelte';
	import {
		PDB_COMMANDS,
		debugLocation,
		type DebugStateView,
		type InputRequestView,
		type PdbAction
	} from '$lib/debugger';

	/**
	 * The running cell's stdin box, and its debugger panel while pdb is paused.
	 *
	 * Shown under the cell's output while the kernel waits for a line (`input`), or
	 * while the run is in the debugger (`debug`). The input row stays mounted for
	 * the whole debugger session, read-only between two prompts, so focus and a
	 * half-typed command survive a step instead of the box blinking out and back.
	 * The running cell is pinned by windowing, so this component lives as long as
	 * the prompt does.
	 */
	interface Props {
		input: InputRequestView | null;
		debug: DebugStateView | null;
		/** Send `value` as the answer to request `id`. Resolves false when it was refused. */
		onAnswer: (id: string, value: string) => Promise<boolean>;
		/**
		 * pdb is stopped at `debug`'s line. Held a moment after the prompt goes
		 * (see `Cell.svelte`), so a step does not blink the status to "Running".
		 */
		paused?: boolean;
	}
	let { input, debug, onAnswer, paused = false }: Props = $props();

	let value = $state('');
	// When a character was last typed anywhere outside this box (see the focus rule).
	const TYPING_GRACE_MS = 1500;
	let lastTypedAt = 0;
	$effect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (rootEl?.contains(e.target as Node)) return;
			if (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete') {
				if (!e.metaKey && !e.ctrlKey && !e.altKey) lastTypedAt = Date.now();
			}
		};
		window.addEventListener('keydown', onKey, true);
		return () => window.removeEventListener('keydown', onKey, true);
	});
	let sending = $state(false);
	let inputEl = $state<HTMLInputElement | null>(null);
	let rootEl = $state<HTMLElement | null>(null);

	const waiting = $derived(!!input && !sending);

	const ACTIONS: { id: PdbAction; label: string; title: string; path: string }[] = [
		{ id: 'next', label: 'Next', title: 'Run the current line, then stop at the next one (n)', path: 'M4 14a8 8 0 0 1 15-3.5M19 5v6h-6M12 19h.01' },
		{ id: 'step', label: 'Step', title: 'Step into the function called on this line (s)', path: 'M12 4v11M7 10l5 5 5-5M12 20h.01' },
		{ id: 'continue', label: 'Continue', title: 'Run until the next breakpoint or the end of the cell (c)', path: 'M7 5l11 7-11 7z' },
		{ id: 'quit', label: 'Quit', title: 'Stop the debugger and the cell (q)', path: 'M7 7h10v10H7z' }
	];

	async function send(text: string) {
		if (!input || sending) return;
		sending = true;
		try {
			const ok = await onAnswer(input.id, text);
			// Keep what was typed when the answer was refused: the prompt has gone,
			// and the user may want it for the next one.
			if (ok && text === value) value = '';
		} finally {
			sending = false;
		}
	}

	function onSubmit(e: SubmitEvent) {
		e.preventDefault();
		void send(value);
	}

	function onKeydown(e: KeyboardEvent) {
		// Escape leaves the box for the notebook's command mode, as it leaves an editor.
		if (e.key === 'Escape') {
			e.preventDefault();
			inputEl?.blur();
		}
	}

	// A new prompt takes focus, as Jupyter's stdin box does, unless the user is
	// typing somewhere else right now. Shift+Enter has already moved the selection,
	// often into a fresh cell's editor, by the time the prompt arrives, so neither
	// the selection nor "focus is in an editor" can be the test: a recent character
	// key in another field is. A key typed into this box is ours, not a reason.
	let focusedFor: string | null = null;
	$effect(() => {
		const id = input?.id ?? null;
		if (!id || id === focusedFor) return;
		focusedFor = id;
		void tick().then(() => {
			const active = document.activeElement as HTMLElement | null;
			const elsewhere = !!active && !rootEl?.contains(active) && !!active.closest('input, textarea, select, .cm-editor, [contenteditable="true"]');
			if (elsewhere && Date.now() - lastTypedAt < TYPING_GRACE_MS) return;
			inputEl?.focus({ preventScroll: true });
		});
	});
</script>

<div
	bind:this={rootEl}
	class="border-t border-base-300 bg-(--cellar-surface-output) text-sm"
	data-testid="stdin-panel"
	data-waiting={waiting ? 'true' : undefined}
>
	{#if debug}
		<div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 pt-2" data-testid="debugger">
			<span class="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-base-content/80" data-testid="debugger-status">
				<span class="h-2 w-2 shrink-0 rounded-full {paused ? 'bg-warning' : 'animate-pulse bg-base-content/30'}" aria-hidden="true"></span>
				<span class="truncate">{paused ? `Paused at ${debugLocation(debug)}` : 'Running…'}</span>
			</span>
			<div class="ml-auto flex items-center gap-1" role="group" aria-label="Debugger controls">
				{#each ACTIONS as a (a.id)}
					<button
						type="button"
						class="btn btn-ghost btn-xs h-6 min-h-0 gap-1 px-2 font-normal {a.id === 'quit' ? 'text-error' : ''}"
						title={a.title}
						disabled={!waiting}
						data-testid="debugger-{a.id}"
						onclick={() => send(PDB_COMMANDS[a.id])}
					>
						<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill={a.id === 'continue' || a.id === 'quit' ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={a.path} /></svg>
						{a.label}
					</button>
				{/each}
			</div>
		</div>
		<div class="mx-3 mt-2 max-h-48 overflow-auto rounded border border-base-300 transition-opacity {paused ? '' : 'opacity-50'}" data-testid="debugger-locals">
			{#if debug.locals.length}
				<table class="w-full table-fixed border-collapse font-mono text-xs">
					<thead class="sticky top-0 bg-base-200 text-left font-sans text-[11px] font-medium text-base-content/60">
						<tr>
							<th class="w-1/4 px-2 py-1 font-medium">Variable</th>
							<th class="w-1/6 px-2 py-1 font-medium">Type</th>
							<th class="px-2 py-1 font-medium">Value</th>
						</tr>
					</thead>
					<tbody>
						{#each debug.locals as l (l.name)}
							<tr class="border-t border-base-300 align-top" data-testid="debugger-local" data-name={l.name}>
								<td class="truncate px-2 py-0.5 text-base-content" title={l.name}>{l.name}</td>
								<td class="truncate px-2 py-0.5 text-base-content/60" title={l.type}>{l.type}</td>
								<td class="px-2 py-0.5 break-all whitespace-pre-wrap text-base-content/90">{l.value}</td>
							</tr>
						{/each}
					</tbody>
				</table>
				{#if debug.localsTruncated}
					<p class="border-t border-base-300 px-2 py-1 font-sans text-[11px] text-base-content/50">More variables exist. Type <code>p name</code> to see one.</p>
				{/if}
			{:else}
				<p class="px-2 py-1.5 text-xs text-base-content/50">No local variables.</p>
			{/if}
		</div>
	{/if}
	<form class="flex items-center gap-2 px-3 py-2" onsubmit={onSubmit} data-testid="stdin-form">
		<label for="stdin-{input?.id ?? 'idle'}" class="shrink-0 font-mono whitespace-pre text-base-content/70" data-testid="stdin-prompt">{input?.prompt ?? ''}</label>
		<input
			bind:this={inputEl}
			bind:value
			id="stdin-{input?.id ?? 'idle'}"
			class="input input-sm h-7 min-w-0 grow font-mono"
			type={input?.password ? 'password' : 'text'}
			autocomplete="off"
			spellcheck="false"
			readonly={!waiting}
			placeholder={waiting ? (debug ? 'pdb command, then Enter' : 'Type, then Enter') : 'Running…'}
			aria-label={debug ? 'pdb command' : 'Input for the running cell'}
			data-testid="stdin-input"
			onkeydown={onKeydown}
		/>
	</form>
</div>
