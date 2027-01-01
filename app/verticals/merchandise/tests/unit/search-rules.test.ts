// The loop of an AKROS search rule: staff save it, the search texts take it in, and a search finds by it.
import {
  isUsableSearchRule,
  searchAliasesOf,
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
  }),
);
