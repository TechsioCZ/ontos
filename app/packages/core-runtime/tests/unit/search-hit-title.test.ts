import { expect, test } from 'effect-rstest';

import {
  CORE_SEARCH_HIT_CONTEXT_MAX_LENGTH,
  coreSearchHitTitle,
  splitCoreSearchHitTitle,
} from '../../src/search/structured/contracts.ts';

test('a hit title without context is the title alone and reads back as one', () => {
  expect(coreSearchHitTitle('Úkol')).toBe('Úkol');
  expect(coreSearchHitTitle('Úkol', '   ')).toBe('Úkol');
  expect(splitCoreSearchHitTitle('Úkol')).toEqual({ title: 'Úkol' });
});

test('a context rides after the title and splits back out', () => {
  const stored = coreSearchHitTitle('Faktura FV-2026-0003', 'Alpha s.r.o. · Potvrzená');
  expect(stored).toBe('Faktura FV-2026-0003\nAlpha s.r.o. · Potvrzená');
  expect(splitCoreSearchHitTitle(stored)).toEqual({
    context: 'Alpha s.r.o. · Potvrzená',
    title: 'Faktura FV-2026-0003',
  });
});

test('line breaks inside the title or the context never create a second line', () => {
  const stored = coreSearchHitTitle('Two\nlines', 'a\n\nb');
  expect(splitCoreSearchHitTitle(stored)).toEqual({ context: 'a b', title: 'Two lines' });
});

test('a long context is shortened first, so the whole stays within the bounded hit title and the title is kept', () => {
  const title = 'T'.repeat(200);
  const stored = coreSearchHitTitle(title, 'x '.repeat(500));
  const { context, title: shown } = splitCoreSearchHitTitle(stored);
  expect(stored.length).toBeLessThanOrEqual(300);
  expect(shown).toBe(title);
  expect((context ?? '').length).toBeLessThanOrEqual(CORE_SEARCH_HIT_CONTEXT_MAX_LENGTH);
  expect(context?.endsWith('…')).toBe(true);
});
