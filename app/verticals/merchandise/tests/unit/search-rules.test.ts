// The loop of an AKROS search rule: staff save it, the search texts take it in, and a search finds by it.
import {
  isUsableSearchRule,
  searchAliasesOf,
  searchRulesProblem,
  withSearchAliases,
} from '@app/merchandise-storefront-contracts/search-rules';
import type { SearchRule } from '@app/merchandise-storefront-contracts/search-rules';
import { akrosSearchRulesOf } from '@app/merchandise-storefront-contracts/merchandise-model';
import { holdsWords, readSearchQuery, searchRankOf } from '@app/merchandise-storefront-contracts/search-text';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ManageCatalogPayloadSchema } from '../../shared/actions/apply-command.ts';
import { MerchandiseStateSchema } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

const synonyms: SearchRule = { kind: 'EQUIVALENT', terms: ['Šroub do dřeva', 'vrut'] };
const typo: SearchRule = { from: 'vrtu', kind: 'ONE_WAY', to: 'vrut' };

const products = [
  { nameKey: 'hak', skuKey: 'h', text: 'hak\u001Fh\u001Fdrzi vrut', variants: [] },
  { nameKey: 'sroub do dreva', skuKey: 's', text: 'sroub do dreva\u001Fs', variants: [] },
  { nameKey: 'vrut', skuKey: 'v', text: 'vrut\u001Fv', variants: [{ text: 'm8x30' }, { text: 'm8x50' }] },
  { nameKey: 'sada', skuKey: 'd', text: 'sada\u001Fd', variants: [{ text: 'vrut m8x30' }, { text: 'matice m8' }] },
];
/** The names a storefront lists for a typed text, best first. */
const search = (rules: readonly SearchRule[], typed: string) => {
  const query = readSearchQuery(typed);
  const rank = searchRankOf(query);
  const aliases = searchAliasesOf(rules);
  return products
    .map((product, index) => ({ index, name: product.nameKey, texts: withSearchAliases(product, aliases) }))
    .filter(({ texts: { text, variants } }) =>
      [text, ...variants.map((variant) => `${text} ${variant.text}`)].some((held) => holdsWords(held, query.words)),
    )
    .toSorted(
      (left, right) =>
        rank(left.texts.nameKey, left.texts.skuKey) - rank(right.texts.nameKey, right.texts.skuKey) ||
        left.index - right.index,
    )
    .map(({ name }) => name);
};

it('finds by a typo what the correction finds, in the same order, and never the other way round', () => {
  expect(search([], 'vrtu')).toEqual([]);
  expect(search([typo], 'vrtu')).toEqual(search([], 'vrut'));
  expect(search([typo], 'VRTU M8 × 30')).toEqual(['vrut', 'sada']);
  expect(search([{ from: 'šrouub', kind: 'ONE_WAY', to: 'šroub' }], 'srouub')).toEqual(['sroub do dreva']);
  expect(search([{ from: 'hak', kind: 'ONE_WAY', to: 'vrut' }], 'vrut')).toEqual(search([], 'vrut'));
});

it('finds by each synonym what the others find, without chaining two lists of synonyms', () => {
  expect(search([], 'šroub do dřeva')).toEqual(['sroub do dreva']);
  expect(search([synonyms], 'šroub do dřeva')).toEqual(['sroub do dreva', 'vrut', 'hak', 'sada']);
  expect(search([synonyms], 'vrut')).toEqual(['sroub do dreva', 'vrut', 'hak', 'sada']);
  const other: SearchRule = { kind: 'EQUIVALENT', terms: ['spax', 'šroub do dřeva'] };
  expect(search([synonyms, other], 'spax')).toEqual(['sroub do dreva']);
});

it('refuses a rule that would change nothing or names no word', () => {
  expect(isUsableSearchRule(typo)).toBe(true);
  expect(isUsableSearchRule({ from: 'Šroub', kind: 'ONE_WAY', to: 'sroub' })).toBe(false);
  expect(isUsableSearchRule({ kind: 'EQUIVALENT', terms: ['vrut', '-'] })).toBe(false);
});

it('refuses a term of single characters, which would stand for half the catalogue', () => {
  expect(isUsableSearchRule({ from: 'matice', kind: 'ONE_WAY', to: 'a' })).toBe(false);
  expect(isUsableSearchRule({ kind: 'EQUIVALENT', terms: ['matice', 'Á -'] })).toBe(false);
  expect(isUsableSearchRule({ kind: 'EQUIVALENT', terms: ['nerez', 'A2'] })).toBe(true);
  expect(isUsableSearchRule({ from: '4.5', kind: 'ONE_WAY', to: '4,5' })).toBe(true);
});

/** Whether a product text takes in the alias of `preklep → target`. */
const isNamedBy = (target: string, text: string) =>
  withSearchAliases(
    { nameKey: '', text, variants: [] },
    searchAliasesOf([{ from: 'preklep', kind: 'ONE_WAY', to: target }]),
  ).text.includes('preklep');

it('reads a term at the start of a word with its endings, never inside another word or number', () => {
  expect(isNamedBy('šroub', 'srouby m8')).toBe(true);
  expect(isNamedBy('Šroub do dřeva', 'srouby do dreva')).toBe(true);
  expect(isNamedBy('tyč', 'stycnik')).toBe(false);
  expect(isNamedBy('do', 'drzak dolni')).toBe(false);
  expect(isNamedBy('M8', 'sroub m8x30')).toBe(true);
  expect(isNamedBy('M1', 'sroub m10')).toBe(false);
});

const corrections = (count: number, to: string) =>
  Array.from({ length: count }, (_, index): SearchRule => ({ from: `preklep${index}`, kind: 'ONE_WAY', to }));

it('refuses a repeated rule, too many rules and too many combinations', () => {
  expect(searchRulesProblem([synonyms, typo, { ...typo, from: 'vrot' }])).toBeUndefined();
  expect(searchRulesProblem([synonyms, { kind: 'EQUIVALENT', terms: ['VRUT', 'sroub do dreva'] }])).toBe('duplicate');
  expect(searchRulesProblem([typo, { ...typo, from: 'Vŕtu' }])).toBe('duplicate');
  expect(searchRulesProblem(corrections(200, 'vrut'))).toBeUndefined();
  expect(searchRulesProblem(corrections(201, 'vrut'))).toBe('tooManyRules');
  const eight: SearchRule = { kind: 'EQUIVALENT', terms: Array.from({ length: 8 }, (_, index) => `slovo${index}`) };
  // 8 × 7 pairs of the synonyms, and 8 for every correction.
  expect(searchRulesProblem([eight, ...corrections(55, 'slovo0')])).toBeUndefined();
  expect(searchRulesProblem([eight, ...corrections(56, 'slovo0')])).toBe('tooManyAliases');
});

it('adds what several rules share only once', () => {
  const wider: SearchRule = { kind: 'EQUIVALENT', terms: ['vrut', 'šroub do dřeva', 'spax'] };
  expect(searchAliasesOf([synonyms, wider])).toHaveLength(6);
  expect(searchAliasesOf([synonyms, wider, typo])).toHaveLength(9);
});

const empty = Schema.decodeUnknownSync(MerchandiseStateSchema)({ movements: [], orders: [], products: [] });
const configure = (state: typeof empty, searchRules: readonly SearchRule[], akrosStorefront = true) =>
  Schema.decodeUnknownEffect(ManageCatalogPayloadSchema)({
    command: {
      _tag: 'ConfigureStorefrontCatalog',
      mainSourceProductsOnly: true,
      searchRules,
      storefrontAppId: 'akros-storefront',
    },
    expectedRevision: 0,
  }).pipe(
    Effect.flatMap(({ command }) =>
      evolveMerchandiseState(state, command, {
        actor: {
          principalId: '20000000-0000-4000-8000-000000000002',
          tenantId: '10000000-0000-4000-8000-000000000001',
        },
        akrosStorefront,
        now: DateTime.makeUnsafe('2027-01-01T00:00:00.000Z'),
        resourceId: 'settings',
        tax: TEST_TAX,
      }),
    ),
    Effect.map((change) => change.state),
  );
const rulesOf = (state: typeof empty) => akrosSearchRulesOf(state.storefrontCatalogSettings ?? {});

it.effect('adds, changes and removes rules of the AKROS e-shop only', () =>
  Effect.gen(function* manageRules() {
    const added = yield* configure(empty, [synonyms, typo]);
    expect(rulesOf(added)).toEqual([synonyms, typo]);
    const changed = yield* configure(added, [synonyms, { ...typo, from: 'vrot' }]);
    expect(search(rulesOf(changed), 'vrtu')).toEqual([]);
    expect(search(rulesOf(changed), 'vrot')).toEqual(search(rulesOf(changed), 'vrut'));
    expect(rulesOf(yield* configure(changed, []))).toEqual([]);
    yield* Effect.flip(configure(empty, [typo], false));
    yield* Effect.flip(configure(empty, [{ ...typo, to: 'VRTU' }]));
    yield* Effect.flip(configure(empty, [{ ...typo, to: 'a' }]));
    yield* Effect.flip(configure(empty, [typo, typo]));
  }),
);
