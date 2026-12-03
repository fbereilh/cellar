<script lang="ts">
	// The bar an editor tab shows when what it edits changed somewhere else while
	// it holds unsaved edits (or, for a file, was deleted). The buffer is never
	// touched behind it: Reload takes the new content, Keep mine dismisses it.
	// Shared by `FileTab` and `SettingsJsonTab`, so both offer the same choice in
	// the same words and the same look.
	//
	// Takes the notebook banner's warning TINT (border + background), but its
	// copy is `base-content`, not `text-warning`. Amber-on-amber measures 1.8:1
	// against this background in the light theme - far under WCAG AA - so the
	// icon carries the signal and the words stay readable. Both buttons are
	// equally quiet on purpose: Reload DISCARDS unsaved edits, so emphasising it
	// would make the destructive choice the one a misclick lands on.
	interface Props {
		state: 'changed' | 'deleted';
		message: string;
		onReload: () => void;
		onKeep: () => void;
	}
	let { state, message, onReload, onKeep }: Props = $props();
</script>

<div
	class="flex items-center gap-2 border-b border-warning/40 bg-warning/10 px-4 py-1.5 text-xs text-base-content/80"
	data-testid="file-disk-changed"
	data-disk-state={state}
>
	<svg class="h-3.5 w-3.5 shrink-0 text-warning" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>
	<span>{message}</span>
	<div class="ml-auto flex shrink-0 items-center gap-1">
		{#if state === 'changed'}
			<button
				class="btn btn-ghost btn-xs h-5 min-h-0 px-2 hover:bg-warning/20"
				onclick={onReload}
				data-testid="file-disk-reload">Reload</button
			>
		{/if}
		<button
			class="btn btn-ghost btn-xs h-5 min-h-0 px-2 hover:bg-warning/20"
			onclick={onKeep}
			data-testid="file-disk-dismiss">{state === 'deleted' ? 'Dismiss' : 'Keep mine'}</button
		>
	</div>
</div>
