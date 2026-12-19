import { Duration, Effect, Option, Schema } from 'effect';

import type { SearchOptionsPatch } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import { noResultsWord } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { askListing, note, readSettingsBaseline, runSettingsChange, saveLayer } from './settings.mts';
import type { ActiveView, Expected, SettingsChange, SettingsInput } from './settings.mts';

/*
 * Facet and sort configuration on DEV (#1768 I5): the storefront turns its default sort to a title order and its
 * Brand facet off, a Guest sees both in the live listing, and the rollback brings back the original default sort and
 * the Brand facet. The default sort is read from the `sort` every listing answer states, on a question no record
 * answers, so it needs no data. The Brand facet needs a Demo listing that offers one: the first `--existing-query`
 * whose listing has a Brand facet while the storefront has it enabled. Without one the facet part is BLOCKED and only
 * the default sort changes.
 */

const LABEL = 'sort and facets';
const TITLE_SORTS = ['TITLE_ASC', 'TITLE_DESC'] as const;
const PROBE_TIMEOUT = Duration.seconds(5);
/** What a live listing shows of the Brand facet; `unanswered` when no strict results came back. */
const BrandFacetSchema = Schema.Literals(['absent', 'present', 'unanswered', 'unavailable']);
type BrandFacet = typeof BrandFacetSchema.Type;

/** A title order the storefront allows that is not its default sort now. */
const nextDefaultSort = (options: ActiveView['options']) =>
  TITLE_SORTS.find((sort) => sort !== options.defaultSort && options.allowedSorts.includes(sort));

const brandEnabled = (options: ActiveView['options']) =>
  options.facetSelections.some(({ enabled, key }) => key.kind === 'BRAND' && enabled);

/** The storefront layer as found, with the new default sort and, when asked, its Brand facet off. */
const sortAndFacetLayer = (
  layer: SearchOptionsPatch,
  defaultSort: (typeof TITLE_SORTS)[number],
  brandOff: boolean,
): SearchOptionsPatch => {
  if (!brandOff) {
    return { ...layer, defaultSort };
  }
  const others = (layer.facetSelections ?? []).filter(({ key }) => key.kind !== 'BRAND');
  const brand = (layer.facetSelections ?? []).find(({ key }) => key.kind === 'BRAND');
  return {
    ...layer,
    defaultSort,
    facetSelections: [...others, { ...brand, enabled: false, key: { kind: 'BRAND' } }],
  };
};

const listingBody = (query: string) => ({ limit: 24, locale: STOREFRONT_LOCALE, query });

/** Whether a live listing of this question offers a Brand facet. */
const brandFacet = (read: GuestRead, query: string, timeout: Duration.Duration) =>
  askListing(read, { ...listingBody(query), facets: true }, timeout).pipe(
    Effect.map(
      Option.match({
        onNone: (): BrandFacet => 'unanswered',
        onSome: ({ facets }): BrandFacet => {
          if (facets === undefined) {
            return 'unanswered';
          }
          if (facets.state === 'unavailable') {
            return 'unavailable';
          }
          return facets.items.some(({ key }) => key.kind === 'brand') ? 'present' : 'absent';
        },
      }),
    ),
  );

/** The first question whose live listing offers a Brand facet now. */
const findBrandProbe = (input: SettingsInput) =>
  Effect.gen(function* probe() {
    for (const query of input.queries) {
      if ((yield* brandFacet(input.read, query, PROBE_TIMEOUT)) === 'present') {
        return Option.some(query);
      }
    }
    return Option.none<string>();
  });

interface SortAndBrandPlan {
  readonly defaultSort: ActiveView['options']['defaultSort'];
  /** The question whose listing shows the Brand facet; none when the facet part is BLOCKED. */
  readonly probe: Option.Option<string>;
  readonly sort: (typeof TITLE_SORTS)[number];
}

/** The live default sort, on a question no record answers, and the Brand facet of the probe question. */
const observeSortAndBrand = (input: SettingsInput, plan: SortAndBrandPlan, expected: Expected) =>
  Effect.gen(function* observeOnce() {
    const page = yield* askListing(input.read, listingBody(noResultsWord(input.token)), input.timeout);
    const answered = Option.isSome(page) ? page.value.sort : 'unanswered';
    const sortWanted = expected === 'changed' ? plan.sort : plan.defaultSort;
    if (Option.isNone(plan.probe)) {
      return { fields: { sort: answered }, matches: answered === sortWanted };
    }
    const facet = yield* brandFacet(input.read, plan.probe.value, input.timeout);
    const facetWanted: BrandFacet = expected === 'changed' ? 'absent' : 'present';
    return {
      fields: { brandFacet: facet, sort: answered },
      matches: answered === sortWanted && facet === facetWanted,
    };
  });

/** The default sort and Brand facet turned on the Demo storefront, observed live, rolled back and verified. */
export const runSortAndFacetCheck = (input: SettingsInput) =>
  Effect.gen(function* sortAndFacets() {
    const baseline = yield* readSettingsBaseline(input, LABEL);
    if (Option.isNone(baseline)) {
      return;
    }
    const { layer, view } = baseline.value;
    const sort = nextDefaultSort(view.options);
    if (sort === undefined) {
      yield* note(
        `${LABEL}: turn the default sort`,
        'BLOCKED',
        'a title sort the storefront allows besides its default',
        {
          defaultSort: view.options.defaultSort,
        },
      );
      return;
    }
    const brandStep = `${LABEL}: turn the Brand facet off`;
    const probe = brandEnabled(view.options) ? yield* findBrandProbe(input) : Option.none<string>();
    if (Option.isNone(probe)) {
      yield* note(
        brandStep,
        'BLOCKED',
        'the Brand facet enabled and an --existing-query whose storefront listing offers a Brand facet',
        { brandEnabled: brandEnabled(view.options), queries: input.queries.length },
      );
    }
    const plan = { defaultSort: view.options.defaultSort, probe, sort };
    const observe = (expected: Expected) => observeSortAndBrand(input, plan, expected);
    const change: SettingsChange = {
      apply: saveLayer(input, sortAndFacetLayer(layer, sort, Option.isSome(probe))),
      describe: Option.isSome(probe)
        ? `sorts by ${sort} by default and has no Brand facet`
        : `sorts by ${sort} by default`,
      observe,
      revert: saveLayer(input, layer),
    };
    yield* runSettingsChange(input, LABEL, baseline.value, change);
  });
