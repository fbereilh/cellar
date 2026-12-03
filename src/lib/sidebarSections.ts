/**
 * Sidebar section identity + the rule for reconciling a persisted section order
 * with the current default list.
 *
 * Kept out of `Sidebar.svelte` so the reconciliation is a pure, directly
 * exercisable function: it is the only thing standing between a stale
 * `localStorage['cellar-sidebar-order']` value and the rendered sidebar.
 */

/** Section keys in the order they ship. `sectionBody` in Sidebar.svelte renders exactly these. */
export const DEFAULT_SECTION_ORDER: readonly string[] = Object.freeze([
	'files',
	// Directly under Files, where VS Code puts Source Control — and because what it
	// reports (which commit each notebook's code root is on) reads as a property of
	// the tree above it.
	'git',
	'kernels',
	'databricks',
	// Under Databricks with the other connection-shaped sections: which Claude
	// account answers chat cells, and the sign-in/out/switch controls.
	'chat',
	'environment',
	'agent',
	'outline',
	'history',
	'vars',
	'search'
]);

/** The name each section's header shows, also used by the Sections menu. */
export const SECTION_LABELS: Readonly<Record<string, string>> = Object.freeze({
	files: 'Files',
	git: 'Git',
	kernels: 'Kernels',
	databricks: 'Databricks',
	chat: 'Chat',
	environment: 'Environment',
	agent: 'Connect an agent',
	outline: 'Outline',
	history: 'History',
	vars: 'Variables',
	search: 'Search'
});

/** Per-project UI-state key holding the ids of the sections the user hid. */
export const HIDDEN_SECTIONS_KEY = 'cellar-sidebar-hidden';

/**
 * Clean a persisted list of hidden section ids.
 *
 * The saved value is untrusted (hand-edited, or written by another build), so
 * only known, string ids survive, each once, in `defaults` order. Hiding never
 * touches the saved section ORDER: a section shown again returns to its place.
 *
 * @param saved value read from the UI-state store (anything at all)
 */
export function reconcileHiddenSections(
	saved: unknown,
	defaults: readonly string[] = DEFAULT_SECTION_ORDER
): string[] {
	if (!Array.isArray(saved)) return [];
	return defaults.filter((key) => saved.includes(key));
}

/** `hidden` with `key` added or removed, in `defaults` order. */
export function setSectionHidden(
	hidden: readonly string[],
	key: string,
	hide: boolean,
	defaults: readonly string[] = DEFAULT_SECTION_ORDER
): string[] {
	return defaults.filter((k) => (k === key ? hide : hidden.includes(k)));
}

/**
 * Merge a persisted order with the defaults.
 *
 * - Saved ids the user reordered keep their relative order.
 * - Unknown / duplicate / non-string saved ids are dropped (a duplicate id would
 *   otherwise reach the keyed `{#each}` in Sidebar.svelte).
 * - A section missing from the saved order (i.e. one added since the user last
 *   dragged) is restored at its *default position*: directly after the nearest
 *   default neighbour that precedes it and survived, else before the nearest one
 *   that follows it. Appending to the end would bury a new section below the
 *   user's whole layout.
 *
 * Every default section always comes back exactly once, whatever `saved` holds.
 *
 * @param saved value parsed out of localStorage (anything at all)
 */
export function reconcileSectionOrder(
	saved: unknown,
	defaults: readonly string[] = DEFAULT_SECTION_ORDER
): string[] {
	const order: string[] = [];
	const placed = new Set<string>();

	if (Array.isArray(saved)) {
		for (const key of saved) {
			if (typeof key !== 'string' || !defaults.includes(key) || placed.has(key)) continue;
			placed.add(key);
			order.push(key);
		}
	}

	for (let i = 0; i < defaults.length; i++) {
		const key = defaults[i];
		if (placed.has(key)) continue;
		placed.add(key);
		order.splice(defaultSlot(order, defaults, i), 0, key);
	}
	return order;
}

/** Index in `order` where `defaults[i]` belongs, judged by its surviving default neighbours. */
function defaultSlot(order: string[], defaults: readonly string[], i: number): number {
	for (let j = i - 1; j >= 0; j--) {
		const at = order.indexOf(defaults[j]);
		if (at !== -1) return at + 1;
	}
	for (let j = i + 1; j < defaults.length; j++) {
		const at = order.indexOf(defaults[j]);
		if (at !== -1) return at;
	}
	return order.length; // nothing else placed yet
}
