import { expect, it } from 'effect-rstest';

import {
  createCoreSearchValueMatcher,
  matchesCoreSearchValues,
  normalizeCoreSearchText,
} from '../../src/search/search-contract.ts';

it('folds Czech marks, Greek final sigma and compatibility forms without changing punctuation', () => {
  for (const [source, folded] of [
    ['Příliš žluťoučký kůň úpěl ďábelské ódy', 'prilis zlutoucky kun upel dabelske ody'],
    ['ΟΔΟΣ ΑΣ ΣΑΣ Σ', 'οδος ας σας σ'],
    ['İstanbul I ı i̇ ǅ ǈ ß ẞ ﬁnal ＡＢＣ', 'istanbul i ı i dz lj ß ß final abc'],
    ['Ceník ÚČTŮ: 12 345,67 Kč (DPH 21 %) — Novák s.r.o.', 'cenik uctu: 12 345,67 kc (dph 21 %) — novak s.r.o.'],
    ['Task number 42', 'task number 42'],
    ['', ''],
  ] as const) {
    expect(normalizeCoreSearchText(source), source).toBe(folded);
  }
});

it('requires every normalized token across the current values, including when a matcher is reused', () => {
  const invoice = 'Ceník ÚČTŮ: 12 345,67 Kč (DPH 21 %) — Novák s.r.o.';
  for (const [tokens, values, expected] of [
    [[], [invoice], false],
    [['task'], [], false],
    [['task'], [''], false],
    [['task'], ['Task number 42'], true],
    [['42', 'nope'], ['Task number 42'], false],
    [['ο', 'σ'], ['ΟΔΟΣ ΑΣ ΣΑΣ Σ'], true],
    [['dph', '21'], [invoice], true],
    [['novák'], [invoice], false],
    [['zakaznik', 'novak'], ['schůzka se zákazníkem', invoice], true],
  ] as const) {
    expect(matchesCoreSearchValues(values, tokens), tokens.join(' ')).toBe(expected);
  }
  const matches = createCoreSearchValueMatcher(['zakaznik', 'novak']);
  expect(matches(['schůzka se zákazníkem', invoice])).toBe(true);
  expect(matches([invoice])).toBe(false);
  expect(matches([invoice, 'ZÁKAZNÍK'])).toBe(true);
});
