import { describe, expect, it } from 'vitest';
import {
	DEFAULT_SECTION_ORDER,
	SECTION_LABELS,
	reconcileHiddenSections,
	setSectionHidden
} from '../../src/lib/sidebarSections';

describe('reconcileHiddenSections', () => {
	it('keeps only known string ids, once each, in default order', () => {
		expect(reconcileHiddenSections(['vars', 'nope', 7, 'files', 'vars', null])).toEqual(['files', 'vars']);
	});

	it('reads anything that is not an array as nothing hidden', () => {
		for (const saved of [null, undefined, 'files', { files: true }, 3]) {
			expect(reconcileHiddenSections(saved)).toEqual([]);
		}
	});
});

describe('setSectionHidden', () => {
	it('adds and removes one id without touching the others', () => {
		const hidden = setSectionHidden(['search'], 'files', true);
		expect(hidden).toEqual(['files', 'search']);
		expect(setSectionHidden(hidden, 'search', false)).toEqual(['files']);
	});

	it('is idempotent and ignores unknown ids', () => {
		expect(setSectionHidden(['git'], 'git', true)).toEqual(['git']);
		expect(setSectionHidden(['git'], 'nope', true)).toEqual(['git']);
	});
});

it('every section has a label for its header and the Sections menu', () => {
	for (const key of DEFAULT_SECTION_ORDER) expect(SECTION_LABELS[key]).toBeTruthy();
	expect(Object.keys(SECTION_LABELS).sort()).toEqual([...DEFAULT_SECTION_ORDER].sort());
});
