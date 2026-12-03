<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { EditorView, Decoration, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
	import { Annotation, EditorState, StateEffect, StateField } from '@codemirror/state';
	import { basicSetup } from 'codemirror';
	import { acceptCompletion, autocompletion } from '@codemirror/autocomplete';
	import { settingsKeyCompletions } from '$lib/settingsJsonCompletion';
	import { json as jsonLang } from '@codemirror/lang-json';
	import { EDITOR_THEME } from '$lib/editorTheme';
	import { dedentLines, indentAtCaret } from '$lib/editorIndent';
	import { externalEdits } from '$lib/externalSync';
	import { originId, subscribeEvents } from '$lib/events-client';
	import { isSettingsChanged } from '$lib/settingsSync';
	import DiskChangedBanner from '$lib/DiskChangedBanner.svelte';
	import {
		sameSettings,
		type SettingsJsonError,
		type SettingsScope
	} from '$lib/settingsJson';
	import type { FileTabApiHandle } from '$lib/types';

	// The settings of one scope as JSON, in an editor tab: VS Code's "Open
	// Settings (JSON)". The document is a view of a store (see
	// `$lib/server/settings-json.ts`), so "disk" here means the store. It follows
	// the file tab's external edit rule (`FileTab.svelte`): a change made
	// elsewhere applies at once to a clean buffer, and waits behind a Reload /
	// Keep mine banner while the buffer has unsaved edits. A save is validated in
	// full on the server. A refused save writes nothing, lists every problem
	// with its line and column, and underlines it in the text.

	interface Props {
		scope: SettingsScope;
		/** The tab's path in the shell. Keys the dirty report and the save handle. */
		tabPath: string;
		onDirty?: (path: string, dirty: boolean) => void;
		onRegisterApi?: (path: string, api: FileTabApiHandle | null) => void;
		onOpenSettingsUi?: () => void;
	}
	let { scope, tabPath, onDirty, onRegisterApi, onOpenSettingsUi }: Props = $props();

	const title = $derived(scope === 'user' ? 'User settings' : 'Project settings');
	const scopeHint = $derived(
		scope === 'user'
			? 'Applies to every project on this computer.'
			: 'Applies to this project only. The file also holds layout state, which is not shown here.'
	);

	let editorEl: HTMLDivElement;
	let view = $state.raw<EditorView | null>(null);
	let status = $state<'loading' | 'ready' | 'error'>('loading');
	let loadError = $state('');
	let file = $state('');
	let dirty = $state(false);
	let saving = $state(false);
	let savedFlash = $state(false);
	let savedTimer: ReturnType<typeof setTimeout> | undefined;
	/** A save that failed for a reason other than the document, such as a write error. */
	let saveError = $state('');
	/** The problems of the last refused save, at their current positions in the text. */
	let problems = $state<SettingsJsonError[]>([]);

	function setDirty(v: boolean) {
		if (v !== dirty) {
			dirty = v;
			onDirty?.(tabPath, v);
		}
	}

	// ---- Problem underlines -----------------------------------------------------
	// Held in a StateField so they move with the text as the person fixes them.

	const setProblems = StateEffect.define<SettingsJsonError[]>();
	const problemMark = Decoration.mark({ class: 'cm-settings-problem' });
	const problemField = StateField.define<DecorationSet>({
		create: () => Decoration.none,
		update(marks, tr) {
			marks = marks.map(tr.changes);
			for (const e of tr.effects) {
				if (!e.is(setProblems)) continue;
				const len = tr.state.doc.length;
				marks = Decoration.set(
					e.value
						.map((p) => {
							const from = Math.min(p.from, len);
							const to = Math.min(Math.max(p.to, from + 1), len);
							return from < to ? problemMark.range(from, to) : null;
						})
						.filter((r) => r !== null),
					true
				);
			}
			return marks;
		},
		provide: (f) => EditorView.decorations.from(f)
	});

	function showProblems(list: SettingsJsonError[]) {
		problems = list;
		view?.dispatch({ effects: setProblems.of(list) });
	}

	function jumpTo(p: SettingsJsonError) {
		if (!view) return;
		const len = view.state.doc.length;
		const from = Math.min(p.from, len);
		const to = Math.min(Math.max(p.to, from), len);
		view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
		view.focus();
	}

	// ---- Save --------------------------------------------------------------------

	onMount(() => {
		onRegisterApi?.(tabPath, { requestSave: () => void save() });
		return () => onRegisterApi?.(tabPath, null);
	});

	async function save() {
		if (saving || !view || status !== 'ready') return;
		saving = true;
		saveError = '';
		// A refused save must not sit next to the previous save's "saved".
		savedFlash = false;
		clearTimeout(savedTimer);
		const content = view.state.doc.toString();
		try {
			const res = await fetch('/api/settings-json', {
				method: 'PUT',
				headers: { 'content-type': 'application/json', 'x-cellar-origin': originId },
				body: JSON.stringify({ scope, content })
			});
			const body = (await res.json().catch(() => null)) as {
				ok?: boolean;
				document?: string;
				errors?: SettingsJsonError[];
				message?: string;
			} | null;
			if (res.status === 422 && body?.errors?.length) {
				// The positions belong to the text that was sent. Typing since then
				// moved them, so they are shown only while the text is unchanged.
				if (view.state.doc.toString() === content) showProblems(body.errors);
				else showProblems([]);
				return;
			}
			if (!res.ok || !body?.ok || typeof body.document !== 'string') {
				throw new Error(body?.message || `save failed (${res.status})`);
			}
			claimDisk();
			showProblems([]);
			// The store now holds what this text says. The text itself stays as typed:
			// key order and spacing are the person's.
			savedContent = content;
			savedValues = valuesOf(body.document);
			diskState = 'clean';
			pendingDisk = null;
			if (view.state.doc.toString() === content) setDirty(false);
			savedFlash = true;
			clearTimeout(savedTimer);
			savedTimer = setTimeout(() => (savedFlash = false), 1200);
		} catch (err) {
			saveError = String((err as Error)?.message ?? err);
		} finally {
			saving = false;
		}
	}

	// ---- Changes made elsewhere ----------------------------------------------------

	/** Marks a transaction as a sync from the store, so it is not an unsaved edit. */
	const externalSync = Annotation.define<boolean>();

	/** The text last loaded, applied or saved. */
	let savedContent = '';
	/** The settings the store holds, as far as this tab knows. */
	let savedValues: Record<string, unknown> | null = null;
	let diskState = $state<'clean' | 'changed'>('clean');
	/** A newer document held back because the buffer is dirty. Reload applies it. */
	let pendingDisk: string | null = null;
	let preReadyDisk: string | null = null;
	let diskSeq = 0;
	const claimDisk = () => ++diskSeq;

	function valuesOf(text: string): Record<string, unknown> | null {
		try {
			const v: unknown = JSON.parse(text);
			return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
		} catch {
			return null;
		}
	}

	function applyDocument(next: string) {
		if (!view) return;
		const edits = externalEdits(view.state.doc.toString(), next);
		if (edits.length) view.dispatch({ changes: edits, annotations: externalSync.of(true) });
		savedContent = next;
		savedValues = valuesOf(next);
		showProblems([]);
		setDirty(false);
		diskState = 'clean';
		pendingDisk = null;
	}

	/**
	 * The one place a new document from the store is acted on. Settings are
	 * compared, not text: a save keeps the person's formatting, so the store's
	 * own rendering of the same values is not a change.
	 */
	function observe(seq: number, next: string) {
		if (seq !== diskSeq || status === 'error') return;
		const values = valuesOf(next);
		if (values && savedValues && sameSettings(values, savedValues)) {
			pendingDisk = null;
			preReadyDisk = null;
			diskState = 'clean';
			return;
		}
		if (!view) {
			preReadyDisk = next;
			return;
		}
		if (dirty) {
			pendingDisk = next;
			diskState = 'changed';
			return;
		}
		applyDocument(next);
	}

	function reloadFromStore() {
		if (pendingDisk == null) return;
		claimDisk();
		applyDocument(pendingDisk);
	}

	function keepLocalVersion() {
		claimDisk();
		if (pendingDisk != null) {
			savedContent = pendingDisk;
			savedValues = valuesOf(pendingDisk);
		}
		pendingDisk = null;
		diskState = 'clean';
	}

	async function fetchDocument(): Promise<{ document: string; file: string } | null> {
		try {
			const res = await fetch(`/api/settings-json?scope=${scope}`);
			const body = await res.json();
			if (!res.ok || typeof body?.document !== 'string') return null;
			return { document: body.document, file: String(body.file ?? '') };
		} catch {
			return null;
		}
	}

	/** Backstop for a missed event: window focus and a stream reconnect re-read the document. */
	async function revalidate() {
		if (status !== 'ready') return;
		const seq = claimDisk();
		const next = await fetchDocument();
		if (next) observe(seq, next.document);
	}

	onMount(() =>
		subscribeEvents((ev) => {
			if ((ev as { type?: string }).type === 'sse:open') {
				void revalidate();
				return;
			}
			if (!isSettingsChanged(ev) || ev.scope !== scope) return;
			// This tab's own save is settled by its response, not by the echo.
			if (ev.via === 'json' && ev.origin === originId) return;
			observe(claimDisk(), ev.document);
		})
	);

	onMount(() => {
		const onFocus = () => void revalidate();
		window.addEventListener('focus', onFocus);
		return () => window.removeEventListener('focus', onFocus);
	});

	onDestroy(() => {
		clearTimeout(savedTimer);
		view?.destroy();
	});

	onMount(async () => {
		const loaded = await fetchDocument();
		if (!loaded) {
			status = 'error';
			loadError = 'the settings could not be read';
			return;
		}
		file = loaded.file;
		savedContent = loaded.document;
		savedValues = valuesOf(loaded.document);
		status = 'ready';
		view = new EditorView({
			parent: editorEl,
			state: EditorState.create({
				doc: loaded.document,
				extensions: [
					basicSetup,
					jsonLang(),
					autocompletion({ override: [settingsKeyCompletions(scope)] }),
					keymap.of([{ key: 'Tab', run: (v) => acceptCompletion(v) || indentAtCaret(v), shift: dedentLines }]),
					EDITOR_THEME,
					problemField,
					EditorView.updateListener.of((v: ViewUpdate) => {
						const fromStore = v.transactions.some((t) => t.annotation(externalSync));
						if (v.docChanged && !fromStore) {
							setDirty(true);
							if (saveError) saveError = '';
						}
						if (v.docChanged && problems.length) {
							// Keep the list in step with the underlines as the text moves.
							problems = problems.map((p) => {
								const from = v.changes.mapPos(p.from, 1);
								const to = Math.max(from, v.changes.mapPos(p.to, -1));
								return { ...p, from, to, ...lineCol(v.state, from) };
							});
						}
					}),
					EditorView.theme({
						'&': { fontSize: '13.5px', height: '100%' },
						'.cm-content': { fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace' },
						'.cm-scroller': { overflow: 'auto' },
						'.cm-settings-problem': {
							textDecoration: 'underline wavy var(--color-error)',
							textDecorationSkipInk: 'none',
							textUnderlineOffset: '3px'
						}
					})
				]
			})
		});
		if (preReadyDisk != null) {
			const pending = preReadyDisk;
			preReadyDisk = null;
			observe(claimDisk(), pending);
		}
	});

	function lineCol(state: EditorState, pos: number) {
		const line = state.doc.lineAt(pos);
		return { line: line.number, column: pos - line.from + 1 };
	}
</script>

<div class="flex h-full flex-col" data-testid="settings-json-tab" data-scope={scope}>
	<div class="flex items-center justify-between gap-3 border-b border-base-300 bg-base-100 px-4 py-1.5 text-xs">
		<span class="flex min-w-0 items-center gap-2 text-base-content/70" title={scopeHint}>
			<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" /><circle cx="12" cy="12" r="3" /></svg>
			<span class="font-medium text-base-content/85" data-testid="settings-json-title">{title}</span>
			{#if file}<span class="truncate font-mono text-base-content/55" data-testid="settings-json-file">{file}</span>{/if}
			{#if dirty}<span class="text-warning" title="Unsaved changes">●</span>{/if}
		</span>
		<div class="flex shrink-0 items-center gap-2">
			{#if savedFlash}<span class="text-success" data-testid="settings-json-saved">saved</span>{/if}
			{#if saveError}<span class="text-error" title={saveError} data-testid="settings-json-save-error">{saveError}</span>{/if}
			{#if onOpenSettingsUi}
				<button class="btn btn-xs btn-ghost" onclick={onOpenSettingsUi} data-testid="settings-json-open-ui">Open Settings</button>
			{/if}
			<button class="btn btn-xs btn-ghost gap-1" onclick={save} disabled={saving || status !== 'ready'} data-testid="settings-json-save">
				{saving ? 'saving…' : 'Save'}
				<kbd class="kbd kbd-xs">⌘S</kbd>
			</button>
		</div>
	</div>

	{#if status === 'ready' && diskState === 'changed'}
		<DiskChangedBanner
			state="changed"
			message="These settings changed outside this tab. Your unsaved edits are kept."
			onReload={reloadFromStore}
			onKeep={keepLocalVersion}
		/>
	{/if}

	{#if problems.length}
		<div class="border-b border-error/30 bg-error/5 px-4 py-1.5 text-xs" role="alert" data-testid="settings-json-problems">
			<div class="mb-0.5 px-1 font-medium text-error">
				Not saved. Fix {problems.length === 1 ? 'this problem' : `these ${problems.length} problems`} and save again.
			</div>
			<ul>
				{#each problems as p, i (i)}
					<li>
						<button
							class="flex w-full gap-2 rounded px-1 py-0.5 text-left text-base-content/80 hover:bg-error/10"
							onclick={() => jumpTo(p)}
							data-testid="settings-json-problem"
						>
							<span class="shrink-0 font-mono text-base-content/55">Ln {p.line}, Col {p.column}</span>
							<span>{p.message}</span>
						</button>
					</li>
				{/each}
			</ul>
		</div>
	{/if}

	{#if status === 'error'}
		<div class="p-6 text-sm text-error" data-testid="settings-json-error">Could not open {title.toLowerCase()}: {loadError}</div>
	{/if}
	<div bind:this={editorEl} class="min-h-0 flex-1 overflow-auto bg-base-100 {status === 'error' ? 'hidden' : ''}"></div>
</div>
