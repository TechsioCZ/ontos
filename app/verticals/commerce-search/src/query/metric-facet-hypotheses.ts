import { METRIC_FACET_READS_MAXIMUM } from '@app/commerce-search-contracts/domain/storefront-search';
import type { FacetKey, FacetValue } from '@app/commerce-search-contracts/domain/facets';
import type {
  CoreSearchStructuredCount,
  CoreSearchStructuredHit,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequest,
} from '@app/core-runtime/search/structured/contracts';
import { Effect, Option } from 'effect';

import { facetTermOf, facetUnitOf, groupFacetDictionary } from '../facets/model.ts';
import type { DiscoveryFacetKey, DiscoveryFacetValue } from '../facets/model.ts';

/*
 * The hypothetical answers of a complete first page (#1599 B5; #1685 E3-F15, #1767 I4-F07, #1768 I5-F06). A filter
 * Search cannot evaluate, a customer's price range or stock filter, narrows the answer after Search; a prospective count
 * of a facet value is then the size of that narrowed answer with the value added to its facet, never a recount of the
 * page. For each counted value Search reads Core's answer of the hypothetical filters, in the same snapshot and under
 * the same access as the page, so the edge can evaluate the same filter over it. Only Products of the page qualify: a
 * value that could bring in another one has no exact count from this answer and its group is uncounted. The reads are
 * bounded (`METRIC_FACET_READS_MAXIMUM`), spent group by group in the counted order; a group whose reads do not all fit
 * is uncounted, never partly counted. At most `HYPOTHESIS_READS_AT_ONCE` of them run at once: no read needs another's
 * answer, and each is held to the page's own publication.
 */

/** A facet key as the public answer names it: an attribute in either role is one public attribute. */
export const publicFacetKey = (key: DiscoveryFacetKey): FacetKey =>
  'definitionRef' in key ? { definitionRef: key.definitionRef, kind: 'attribute' } : key;

/** A facet value as the public answer names it: a measured value by its amount and Unit alone. */
export const publicFacetValue = (value: DiscoveryFacetValue): FacetValue =>
  value.kind === 'measurement' ? { amount: value.amount, kind: value.kind, unitRef: value.unitRef } : value;

type Dictionary = readonly { readonly key: DiscoveryFacetKey; readonly value: DiscoveryFacetValue }[];

/** One counted value: the answer itself when it is selected, otherwise the hits of its hypothetical answer. */
interface HypothesisValue {
  readonly hits?: readonly CoreSearchStructuredHit[];
  readonly value: FacetValue;
}

/** What Search read for one counted facet group, or that it cannot be counted from this answer alone. */
export type FacetHypothesis =
  | { readonly key: FacetKey; readonly kind: 'values'; readonly values: readonly HypothesisValue[] }
  | { readonly key: FacetKey; readonly kind: 'uncounted'; readonly values?: readonly { readonly value: FacetValue }[] };

export interface FacetHypothesesInput {
  /** Core's counts of the page, in request order. */
  readonly counts: readonly CoreSearchStructuredCount[];
  /** The authorized dictionary of the serving lane the counts are resolved against. */
  readonly dictionary: Dictionary;
  /** The complete page: every hit of the answer, and its exact total. */
  readonly page: Pick<CoreSearchStructuredPage, 'hits' | 'total'>;
  /** One Core read of the page's publication and access, safe beside others; none when it failed or that moved. */
  readonly read: (request: CoreSearchStructuredPageRequest) => Effect.Effect<Option.Option<CoreSearchStructuredPage>>;
  /** The page's own request. */
  readonly request: CoreSearchStructuredPageRequest;
}

type Filters = CoreSearchStructuredPageRequest['filters'];
type TermsFilter = Extract<Filters[number], { readonly kind: 'terms' }>;
const TERMS_FILTER_MAXIMUM = 50;
/** A complete answer holds at most one page of 24 Products. */
const HYPOTHESIS_PAGE_SIZE = 24;
/** The Core connections one answer may hold for its hypothetical reads. */
const HYPOTHESIS_READS_AT_ONCE = 4;

/** The filters with one value added to its facet: OR-ed inside a facet, AND-ed across. */
const withValue = (filters: Filters, facet: string, term: string): Filters | undefined => {
  const own = filters.find((filter): filter is TermsFilter => filter.kind === 'terms' && filter.facet === facet);
  if (own === undefined) {
    return [...filters, { facet, kind: 'terms', values: [term] }];
  }
  if (own.values.length >= TERMS_FILTER_MAXIMUM) {
    return undefined;
  }
  return filters.map((filter) => (filter === own ? { ...own, values: [...own.values, term] } : filter));
};

/** A counted value of one terms group, with its term and whether the answer already selects it. */
interface PlannedValue {
  readonly count: number;
  readonly selected: boolean;
  readonly term: string;
  readonly value: FacetValue;
}
type Planned =
  | {
      readonly facet: string;
      readonly key: FacetKey;
      readonly kind: 'values';
      readonly values: readonly PlannedValue[];
    }
  | Extract<FacetHypothesis, { readonly kind: 'uncounted' }>;

const uncounted = (key: FacetKey, values?: readonly { readonly value: FacetValue }[]): Planned =>
  values === undefined
    ? { key, kind: 'uncounted' }
    : { key, kind: 'uncounted', values: values.map(({ value }) => ({ value })) };

/**
 * The plan of one counted group, or none for a count the answer states no group for. A range group is uncounted: its
 * bounds over the narrowed answer need each Product's own values. In a group that already selects a value, adding
 * another one widens the answer; it stays within the page only when Core's own prospective count equals the total.
 */
const planGroup = (
  count: CoreSearchStructuredCount,
  entriesOf: (facet: string) => Dictionary,
  filters: Filters,
  total: number,
): Planned | undefined => {
  if (count.kind === 'metric-range') {
    return undefined;
  }
  const entries = entriesOf(count.facet);
  if (count.kind === 'range') {
    const entry = entries.find(({ value }) => value.kind === 'measurement' && facetUnitOf(value) === count.unit);
    return entry === undefined || count.min === undefined || count.max === undefined
      ? undefined
      : uncounted(publicFacetKey(entry.key));
  }
  const byTerm = new Map(entries.map((entry) => [facetTermOf(entry.value), entry]));
  const selected = new Set(
    filters.flatMap((filter) => (filter.kind === 'terms' && filter.facet === count.facet ? filter.values : [])),
  );
  const values = count.values.flatMap(({ count: products, value: term }) => {
    const entry = byTerm.get(term);
    return entry === undefined || products <= 0
      ? []
      : [{ count: products, key: entry.key, selected: selected.has(term), term, value: publicFacetValue(entry.value) }];
  });
  const [first] = values;
  if (first === undefined || values.length !== count.values.length) {
    return undefined;
  }
  const key = publicFacetKey(first.key);
  const widens = selected.size > 0 && values.some((value) => !value.selected && value.count !== total);
  return widens ? uncounted(key, values) : { facet: count.facet, key, kind: 'values', values };
};

/** A read value's hits when its hypothetical answer stays within the page; none when it reaches beyond it. */
type ValueAnswer = Option.Option<readonly CoreSearchStructuredHit[]>;

/** One value's hypothetical answer: its hits when every one is a Product of the complete page, otherwise none. */
const readValue = (
  { read, request }: FacetHypothesesInput,
  answered: ReadonlySet<string>,
  facet: string,
  term: string,
): Effect.Effect<Option.Option<ValueAnswer>> => {
  const filters = withValue(request.filters, facet, term);
  if (filters === undefined) {
    return Option.none<readonly CoreSearchStructuredHit[]>().pipe(Option.some, Effect.succeed);
  }
  const { after: _after, ...rest } = request;
  const within = ({ hits, next, total }: CoreSearchStructuredPage) =>
    next === undefined && total === hits.length && hits.every(({ document }) => answered.has(document.ref.resourceId))
      ? Option.some(hits)
      : Option.none();
  return read({
    ...rest,
    counts: [],
    filters,
    include: { matchedMembers: 50, total: true },
    // One page holds every Product of the answer; a value that brings in more is seen by its total and cursor.
    pageSize: HYPOTHESIS_PAGE_SIZE,
  }).pipe(Effect.map(Option.map(within)));
};

/**
 * The values of one group, in their counted order: uncounted when a hypothetical answer reaches beyond the page, and
 * none when a read failed.
 */
const evaluateGroup = (
  { key, values }: Extract<Planned, { readonly kind: 'values' }>,
  answers: ReadonlyMap<PlannedValue, Option.Option<ValueAnswer>>,
): Option.Option<FacetHypothesis> =>
  Option.all(
    values.map((planned) => {
      const { selected, value } = planned;
      return selected
        ? Option.some(Option.some<HypothesisValue>({ value }))
        : Option.fromNullishOr(answers.get(planned)).pipe(
            Option.flatten,
            Option.map(Option.map((hits): HypothesisValue => ({ hits, value }))),
          );
    }),
  ).pipe(
    Option.map((named): FacetHypothesis => {
      const evaluated = Option.all(named);
      return Option.isSome(evaluated) ? { key, kind: 'values', values: evaluated.value } : uncounted(key, values);
    }),
  );

/** Each plan as it is answered: evaluated while its reads fit what is left of the budget, otherwise uncounted. */
const allot = (plans: readonly Planned[]): readonly Planned[] => {
  let budget = METRIC_FACET_READS_MAXIMUM;
  const planned: Planned[] = [];
  for (const plan of plans) {
    const reads = plan.kind === 'values' ? plan.values.filter(({ selected }) => !selected).length : 0;
    if (plan.kind === 'uncounted' || reads > budget) {
      planned.push(plan.kind === 'uncounted' ? plan : uncounted(plan.key, plan.values));
    } else {
      budget -= reads;
      planned.push(plan);
    }
  }
  return planned;
};

/**
 * The hypotheses of every counted group of a complete page, in Core's count order; none when a hypothetical read failed
 * or saw another publication, so that no count is stated from two snapshots.
 */
export const readFacetHypotheses = Effect.fnUntraced(function* readFacetHypotheses(
  input: FacetHypothesesInput,
): Effect.fn.Return<Option.Option<readonly FacetHypothesis[]>> {
  const { counts, dictionary, page, request } = input;
  const entriesOf = groupFacetDictionary(dictionary);
  const answered = new Set(page.hits.map(({ document }) => document.ref.resourceId));
  const total = page.total ?? page.hits.length;
  const plans = counts.flatMap((count) => {
    const plan = planGroup(count, entriesOf, request.filters, total);
    return plan === undefined ? [] : [plan];
  });
  const planned = allot(plans);
  const asked = planned.flatMap((plan) =>
    plan.kind === 'values'
      ? plan.values.flatMap((value) => (value.selected ? [] : [{ facet: plan.facet, value }]))
      : [],
  );
  const answers = yield* Effect.forEach(
    asked,
    ({ facet, value }) =>
      readValue(input, answered, facet, value.term).pipe(Effect.map((answer) => [value, answer] as const)),
    { concurrency: HYPOTHESIS_READS_AT_ONCE },
  );
  const byValue = new Map(answers);
  return Option.all(
    planned.map((plan) => (plan.kind === 'values' ? evaluateGroup(plan, byValue) : Option.some<FacetHypothesis>(plan))),
  );
});
