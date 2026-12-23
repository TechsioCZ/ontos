import { Effect, Option } from 'effect';
import type { StorefrontProductSearchResults as Page } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { Exchange, JsonBody } from './http.mts';
import { problemOf } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { judgeRestart } from './paging.mts';
import { decode, minimum, proveOrders, result, same } from './retail-prices.mts';
import { attempt, readSettingsBaseline, runSettingsChange, saveLayer } from './settings.mts';
import type { Expected, SettingsInput } from './settings.mts';

type Ask = (extra: JsonBody) => ReturnType<GuestRead>;
type Scope = NonNullable<Page['metricScope']>;
type Item = Page['items'][number];
const budget = 'set search.list.maxOwnerAttempts to 9 in ONTOS_STOREFRONT_ROUTE_LIMITS';
const missingBudget = (answer: Exchange) =>
  answer.status === 503 && problemOf(answer) === 'STOREFRONT_CONFIGURATION_UNAVAILABLE';
const selected = (item: Item, scope: Scope) => {
  const variants = item.stock?.variants.filter((v) => v.state === 'IN_STOCK') ?? [];
  if (variants.length === 0) {
    return [];
  }
  if (scope === 'PRODUCT_LEVEL') {
    return [item];
  }
  const ids = new Set(variants.map((v) => v.variantId));
  return [
    {
      ...item,
      prices: item.prices?.filter((p) => p.packageId === undefined && ids.has(p.variantId)) ?? [],
      stock: { state: 'IN_STOCK' as const, variants },
    },
  ];
};
const sameLines = (item: Item, wanted: Item | undefined) => {
  if (!wanted || !item.stock || !wanted.stock || !item.prices || !wanted.prices) {
    return false;
  }
  const lines = wanted.stock.variants;
  return (
    item.stock.variants.length === lines.length &&
    item.stock.variants.every((v) => lines.some((w) => w.variantId === v.variantId && w.state === v.state)) &&
    item.prices.length === wanted.prices.length &&
    item.prices.every(
      (p) =>
        wanted.prices?.some(
          (w) => w.variantId === p.variantId && w.packageId === p.packageId && w.amount === p.amount,
        ) === true,
    )
  );
};
/** The first `--existing-query` whose unpriced answer targets a Variant of a pricedQuery Product dearer than its minimum. */
const dearerTarget = (ask: Ask, queries: readonly string[], page: Page, retail: JsonBody) =>
  Effect.gen(function* find() {
    const products = new Map(page.items.map((item) => [item.productId, item]));
    for (const query of queries) {
      const hit = decode(yield* ask({ query, retail }));
      if (hit === undefined) {
        return 'refused' as const;
      }
      for (const item of hit.items) {
        const original = products.get(item.productId);
        const price = original?.prices?.find(
          (p) =>
            item.exactTarget?.kind === 'variant' &&
            p.variantId === item.exactTarget.variantId &&
            p.packageId === undefined,
        );
        if (original && price && price.amount !== minimum(original)) {
          return { item, price, query };
        }
      }
    }
    return 'missing' as const;
  });
export const exact = (ask: Ask, queries: readonly string[], page: Page, label: string, retail: JsonBody) =>
  Effect.gen(function* exactCode() {
    const step = `${label}exact SKU keeps its own price`;
    const need = '--existing-query: the SKU of a pricedQuery Variant dearer than its Product minimum';
    const found = yield* dearerTarget(ask, queries, page, retail);
    if (found === 'missing' || found === 'refused') {
      yield* result(step, false, need, found === 'missing' ? need : undefined);
      return;
    }
    const { item, price, query } = found;
    const answer = decode(yield* ask({ query }));
    const actual = answer?.items.find((i) => i.productId === item.productId);
    yield* result(
      step,
      actual?.exactTarget?.kind === 'variant' &&
        actual.exactTarget.variantId === price.variantId &&
        actual.prices?.length === 1 &&
        actual.prices[0]?.amount === price.amount,
      need,
    );
  });
const countedChoice = (
  group: NonNullable<Extract<Page['facets'], { state: 'ready' }>>['items'][number],
): { count: number; filter: JsonBody } | undefined => {
  if (group.kind !== 'values') {
    return undefined;
  }
  const entry = group.values.find((v) => v.count > 0);
  if (!entry) {
    return undefined;
  }
  const { count, value } = entry;
  if (value.kind === 'brand') {
    return { count, filter: { brandIds: [value.brandId] } };
  }
  if (value.kind === 'category') {
    return { count, filter: { categoryIds: [value.categoryId] } };
  }
  if (group.key.kind === 'attribute') {
    return { count, filter: { attributes: [{ attributeId: group.key.attributeId, values: [value] }] } };
  }
  return undefined;
};
const recount = (ask: Ask, stock: JsonBody, filters: JsonBody, ranged: Exchange, label: string) =>
  Effect.gen(function* count() {
    const step = `${label}prospective stock and price facet count`;
    const page = decode(ranged);
    if (!page) {
      yield* result(step, false, 'HTTP 200 stock and price answer', missingBudget(ranged) ? budget : undefined);
      return;
    }
    const groups = page.facets;
    const choice = groups?.state === 'ready' ? groups.items.map(countedChoice).find((v) => v !== undefined) : undefined;
    if (!choice) {
      yield* result(
        step,
        false,
        'a counted positive facet',
        groups?.state === 'ready' ? 'a counted facet with a positive value, not only uncounted groups' : undefined,
      );
      return;
    }
    const answer = yield* ask({ filters: { ...filters, ...choice.filter }, stock });
    const observed = decode(answer);
    yield* result(
      step,
      observed?.total === choice.count && observed.items.length === choice.count,
      'adding the facet gives exactly its count',
      missingBudget(answer) ? budget : undefined,
    );
  });
export const proveStock = (ask: Ask, marketId: string, scope: Scope, label: string, control: Page) =>
  Effect.gen(function* prove() {
    const stock = { marketId };
    const combined = yield* ask({ stock });
    const page = decode(combined);
    const step = `${label}stock preserves priced Products`;
    if (!page) {
      yield* result(step, false, 'priced and stocked listing', missingBudget(combined) ? budget : undefined);
      return;
    }
    const valid =
      page.metricScope === scope && same(page, control.items) && page.items.every((item) => item.stock !== undefined);
    yield* result(step, valid, 'same ordered Products, prices and configured scope');
    if (!valid) {
      return;
    }
    const expected = page.items.flatMap((item) => selected(item, scope));
    const split = page.items.find(
      (item) =>
        item.stock?.variants.some((v) => v.state === 'IN_STOCK' && v.available !== undefined) === true &&
        item.stock?.variants.some((v) => v.state === 'OUT_OF_STOCK') &&
        minimum(item) !== minimum(selected(item, 'MATCHING_SELECTIONS')[0] ?? item) &&
        minimum(selected(item, 'MATCHING_SELECTIONS')[0] ?? item) !== undefined,
    );
    const lines = `${label}stock selects Variant lines`;
    if (!split) {
      yield* result(lines, false, lines, 'pricedQuery with differently priced Variants, one in real stock and one out');
      return;
    }
    const filters = { stock: { inStock: true } };
    const filtered = yield* ask({ filters, stock });
    const seen = decode(filtered);
    yield* result(
      lines,
      same(seen, expected) &&
        seen?.metricScope === scope &&
        seen.items.every((item, i) => sameLines(item, expected[i])),
      'only policy-selected prices and stock lines',
      missingBudget(filtered) ? budget : undefined,
    );
    const target = expected.find((item) => item.productId === split.productId);
    const min = target && minimum(target);
    const range = `${label}stock before price range`;
    if (min === undefined) {
      yield* result(range, false, range, 'priced stocked Variant');
      return;
    }
    const narrowed = { ...filters, price: { max: min, min } };
    const ranged = yield* ask({ filters: narrowed, stock });
    yield* recount(ask, stock, narrowed, ranged, label);
    yield* result(
      range,
      same(
        decode(ranged),
        expected.filter((item) => minimum(item) === min),
      ),
      'range uses the stock-selected minimum',
      missingBudget(ranged) ? budget : undefined,
    );
  });
interface Matrix {
  readonly ask: Ask;
  readonly input: SettingsInput;
  readonly marketId: string;
  readonly retail: JsonBody;
}
const exercise = (matrix: Matrix, scope: Scope, label: string) =>
  Effect.gen(function* active() {
    const { ask, input, marketId } = matrix;
    const page = decode(yield* ask({}));
    yield* result(`${label}metric scope`, page?.metricScope === scope, 'active price policy');
    if (!page) {
      return;
    }
    yield* proveOrders(page, ask, label);
    yield* exact(ask, input.queries, page, label, matrix.retail);
    yield* proveStock(ask, marketId, scope, label, page);
  });
const activate = (
  matrix: Matrix,
  variantPolicy: 'STRICT_COMPATIBILITY' | 'BROAD_PRODUCT',
  priceAvailabilityPolicy: Scope,
) =>
  Effect.gen(function* switchPolicy() {
    const { ask, input, retail } = matrix;
    const name = `${variantPolicy}/${priceAvailabilityPolicy}`;
    const baseline = yield* readSettingsBaseline(input, name);
    if (Option.isNone(baseline)) {
      return;
    }
    const { layer, view } = baseline.value;
    const pages = { limit: 1, retail };
    const first = decode(yield* ask(pages));
    const cursor = first?.nextCursor;
    if (cursor === undefined) {
      yield* result(
        `${name} cursor`,
        false,
        'unpriced paging witness',
        first ? 'two Products in pricedQuery' : undefined,
      );
      return;
    }
    const observe = (expected: Expected) =>
      Effect.gen(function* poll() {
        const changed = expected === 'changed';
        const page = decode(yield* ask({}));
        const matches =
          page?.metricScope === (changed ? priceAvailabilityPolicy : view.options.priceAvailabilityPolicy);
        if (!changed) {
          return { fields: { matches }, matches };
        }
        const restarted = judgeRestart(yield* ask({ ...pages, cursor })).verdict === 'PASS';
        return { fields: { restarted }, matches: matches && restarted };
      });
    yield* runSettingsChange(input, name, baseline.value, {
      afterChange: exercise(matrix, priceAvailabilityPolicy, `${name}: `),
      apply: saveLayer(input, { ...layer, priceAvailabilityPolicy, variantPolicy }),
      describe: `activates ${name} and restarts the previous cursor`,
      observe,
      revert: saveLayer(input, layer),
    });
  });
const defaultStep = 'an unconfigured storefront uses strict compatibility and matching selections';
/**
 * Read only, before any activation. Without a Tenant or storefront value both policies come from the OntOS defaults and
 * the live priced answer follows MATCHING_SELECTIONS. A value found on a layer is reported, never removed: a run
 * killed during the matrix leaves its combination on the storefront layer, and the next run restores to what it finds.
 */
const checkDefaults = (matrix: Matrix) =>
  Effect.gen(function* defaults() {
    const expected = 'both policies from the OntOS defaults and a live MATCHING_SELECTIONS answer';
    const view = yield* attempt(`retail: ${defaultStep}`, expected, matrix.input.owner.current);
    if (Option.isNone(view)) {
      return;
    }
    const { options, provenance } = view.value;
    const layered = (['variantPolicy', 'priceAvailabilityPolicy'] as const).filter(
      (key) => provenance[key] !== undefined && provenance[key].kind !== 'ONTOS_DEFAULTS',
    );
    if (layered.length > 0) {
      const leftover = `no Tenant or storefront layer setting ${layered.join(' or ')}; remove it, then run again`;
      yield* result(defaultStep, false, expected, leftover);
      return;
    }
    const page = decode(yield* matrix.ask({}));
    const pass =
      options.variantPolicy === 'STRICT_COMPATIBILITY' &&
      options.priceAvailabilityPolicy === 'MATCHING_SELECTIONS' &&
      page?.metricScope === 'MATCHING_SELECTIONS';
    yield* result(defaultStep, pass, expected);
  });
/** Each Variant × price policy pair, activated on the storefront layer alone and restored in the same frame. */
export const runPolicies = (matrix: Matrix) =>
  Effect.gen(function* combinations() {
    yield* checkDefaults(matrix);
    for (const variant of ['STRICT_COMPATIBILITY', 'BROAD_PRODUCT'] as const) {
      for (const scope of ['MATCHING_SELECTIONS', 'PRODUCT_LEVEL'] as const) {
        yield* activate(matrix, variant, scope);
      }
    }
  });
