/**
 * The `format-cell` shortcut, asked of the real shortcut store and the real
 * keydown-to-chord rule. Format is a bare `f` in command mode, so it needs no
 * platform-specific key handling, and a user binding recorded from what an
 * Option+letter press types (for example `Alt-ƒ`) keeps its match.
 */
import { describe, it, expect } from 'vitest';
import { chordFromEvent, shortcuts } from '../../src/lib/shortcuts.svelte';

const keydown = (init: Partial<KeyboardEvent>) =>
	({ key: '', code: '', altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false, ...init }) as KeyboardEvent;

describe('format-cell shortcut', () => {
	it('a plain F keypress in command mode formats, and in edit mode it still types', () => {
		const chord = chordFromEvent(keydown({ key: 'f', code: 'KeyF' }))!;
		expect(shortcuts.lookup('command', chord)?.id).toBe('format-cell');
		expect(shortcuts.lookup('edit', chord)).toBeUndefined();
	});

	it('collides with no other shortcut', () => {
		expect(shortcuts.conflicts.has('format-cell')).toBe(false);
	});

	it('an Option+letter chord is still read from the character it types', () => {
		expect(chordFromEvent(keydown({ key: 'ƒ', code: 'KeyF', altKey: true }))).toBe('Alt-ƒ');
	});
});
