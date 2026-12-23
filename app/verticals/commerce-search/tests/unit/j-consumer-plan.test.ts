import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import {
  SearchPlanningBudgetExceeded,
  SearchPlanningClarification,
  SearchPlanningUnsupported,
} from '@app/core-runtime/search/planning/errors';
import { makeSearchPlanningRuntime } from '@app/core-runtime/search/planning/runtime';
import type { RegisteredPlanningRead } from '@app/core-runtime/search/planning/runtime';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { facetUnitOf } from '../../src/facets/model.ts';
import type { CommercePredicateAuthority } from '../../src/query/j-consumer/intent.ts';
import {
  commerceDiscoveryOperation,
  commercePlanningContext,
  makeCommerceDiscoveryValidator,
  proposeDiscoveryPlan,
} from '../../src/query/j-consumer/plan.ts';
import type { StorefrontListingRequestSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import {
  QUERY_PARSE_OPTIONS,
  QueryInvalid,
  decodeFullSearch,
  decodeListing,
  decodeSuggestions,
} from '../../src/query/request.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const context = commercePlanningContext(
  {
    ...Schema.decodeUnknownSync(
      TrustedPrincipalContextSchema,
      QUERY_PARSE_OPTIONS,
    )({
      authBindingId: '40000000-0000-4000-8000-000000000009',
      authContextRef: 'session:commerce-test',
      authMethod: 'session',
      legalEntityId: '20000000-0000-4000-8000-000000000001',
      principalId: '40000000-0000-4000-8000-000000000008',
      tenantId,
    }),
    correlationId: 'commerce-planning-test',
  },
  'catalog-cz',
);
const catalog = 'commerce.catalog';
const definitionRef = {
  moduleId: catalog,
  resourceId: '30000000-0000-4000-8000-000000000001',
  resourceType: 'commerce.catalog.attribute-definition',
  tenantId,
} as const;
const unitRef = {
  moduleId: catalog,
  resourceId: '30000000-0000-4000-8000-000000000002',
  resourceType: 'commerce.catalog.unit',
  tenantId,
} as const;
const secondUnit = { ...unitRef, resourceId: '30000000-0000-4000-8000-000000000005' };
const basis = { dimension: 'length', revision: CatalogRevisionNumberSchema.make(1), unitRef };
const brandRef = {
  moduleId: catalog,
  resourceId: '30000000-0000-4000-8000-000000000003',
  resourceType: 'commerce.catalog.brand',
  tenantId,
} as const;
const exactCode = 'VR-202';
const exactMax = '10.10000000000000000001';
const query = '  vr-202  ';
const attribute = { definitionRef, range: { max: exactMax, unitRef } };
const listing = {
  filters: { attributes: [attribute], brands: [brandRef] },
  languageTag: 'cs-CZ',
  query,
  sort: 'TITLE_ASC' as const,
};
const authority: CommercePredicateAuthority = {
  ambiguities: [],
  exactCodes: new Set([exactCode]),
  resolveUnit: (definition, _amount, unit) =>
    definition.resourceId === definitionRef.resourceId &&
    (unit.resourceId === unitRef.resourceId || unit.resourceId === secondUnit.resourceId)
      ? { ...basis, unitRef: unit }
      : undefined,
};
const withBasis = (change: Partial<typeof basis>): CommercePredicateAuthority => ({
  ...authority,
  resolveUnit: () => ({ ...basis, ...change }),
});
const limits = { candidates: 24, costUnits: 1, durationMs: 1000, steps: 1, subqueries: 1, traversals: 0 };
const suggestionCaps = { categories: 2, content: 2, products: 5 };
const defaults = { authority, context, limits, suggestionCaps };
const fixtureRuntime = (input: Parameters<typeof makeCommerceDiscoveryValidator>[0]) => {
  const validate = makeCommerceDiscoveryValidator(input);
  const registered: RegisteredPlanningRead = {
    authorizeEvidence: () => Effect.void,
    cost: { costUnits: 1, subqueries: 1, traversals: 0 },
    operation: commerceDiscoveryOperation,
    prepare: ({ step }) =>
      validate(step).pipe(
        Effect.as({
          run: () => Effect.die('Validation must not run the read'),
          step,
        }),
      ),
  };
  return makeSearchPlanningRuntime([registered]);
};
const candidate = Effect.fn('CommercePlanningTest.candidate')(function* candidate(
  input: Parameters<typeof proposeDiscoveryPlan>[0],
) {
  const built = yield* proposeDiscoveryPlan(input);
  if (built.kind !== 'planned') {
    return yield* Effect.die('Expected a candidate proposal');
  }
  const runtime = yield* fixtureRuntime(input);
  return { ...built, runtime };
});
const plan = Effect.fn('CommercePlanningTest.plan')(function* makePlan(
  input: typeof StorefrontListingRequestSchema.Encoded = listing,
  trusted = authority,
) {
  const intent = yield* decodeListing(input);
  return yield* candidate({ ...defaults, authority: trusted, defaultSort: 'TITLE_DESC', intent });
});

it.effect('preserves independent filter bounds, the exact code, and explicit sort in one validated step', () =>
  Effect.gen(function* verifyPlan() {
    const built = yield* plan();
    const { runtime } = built;
    expect(built.request.predicates).toEqual([
      {
        id: 'filters.brands:0',
        key: 'brand',
        operator: 'eq',
        origin: { kind: 'explicit-filter', locator: 'filters.brands:0' },
        owner: catalog,
        value: { kind: 'reference', ref: brandRef },
      },
      {
        id: 'filters.attributes:0:max',
        key: `attribute:${definitionRef.resourceId}:decimal:${facetUnitOf(basis)}`,
        operator: 'lte',
        origin: { kind: 'explicit-filter', locator: 'filters.attributes:0:max' },
        owner: catalog,
        value: { kind: 'text', value: exactMax },
      },
      {
        id: 'query:code',
        key: 'exact-code',
        operator: 'eq',
        origin: { kind: 'interpreted', locator: 'query:code' },
        owner: catalog,
        value: { kind: 'text', value: exactCode },
      },
    ]);
    expect(built.request.sort).toEqual({ direction: 'asc', key: listing.sort });
    expect(built.proposal.steps).toHaveLength(1);
    expect(built.proposal.steps[0]?.arguments).toMatchObject({ query });
    yield* runtime.validatePlan(built.proposal, built.request);
    const predicates = built.proposal.predicates.filter((_, index) => index > 0);
    const mutations = [
      { ...built.proposal, predicates },
      { ...built.proposal, predicates, preferences: [{ kind: 'text', text: 'Prefer the requested brand' }] as const },
      { ...built.proposal, sort: { ...built.proposal.sort, direction: 'desc' } as const },
    ];
    yield* Effect.forEach(
      mutations,
      (mutation) =>
        runtime.validatePlan(mutation, built.request).pipe(
          Effect.flip,
          Effect.tap((failure) => Effect.sync(() => expect(failure).toMatchObject({ code: 'requirements-changed' }))),
        ),
      { concurrency: 1 },
    );
  }),
);

it.effect('rejects contradictory attribute filters and unsupported units at runtime admission', () =>
  Effect.gen(function* verifyConflicts() {
    const unsupported = {
      ...attribute,
      range: { max: exactMax, unitRef: { ...unitRef, resourceId: brandRef.resourceId } },
    };
    const terms = { definitionRef, values: [{ kind: 'text', text: 'red' }] as const };
    const duplicateRange = { ...attribute, range: { max: exactMax, unitRef: secondUnit } };
    // Two ranges on one definition are refused by the published contract before runtime admission is reached.
    const refused = yield* decodeListing({
      ...listing,
      filters: { attributes: [attribute, duplicateRange] },
    }).pipe(Effect.flip);
    expect(Schema.is(QueryInvalid)(refused)).toBe(true);
    yield* Effect.forEach(
      [[unsupported], [terms, attribute]],
      (attributes) =>
        Effect.gen(function* verifyConflict() {
          const built = yield* plan({ ...listing, filters: { ...listing.filters, attributes } });
          const failure = yield* built.runtime.validatePlan(built.proposal, built.request).pipe(Effect.flip);
          expect(Schema.is(SearchPlanningClarification)(failure)).toBe(true);
        }),
      { concurrency: 1 },
    );
    const otherDefinition = { ...definitionRef, resourceId: '30000000-0000-4000-8000-000000000008' };
    const distinct = yield* plan({
      ...listing,
      filters: {
        attributes: [attribute, { definitionRef: otherDefinition, values: [{ kind: 'text', text: 'red' }] }],
      },
    });
    yield* distinct.runtime.validatePlan(distinct.proposal, distinct.request);
  }),
);

it.effect('routes complete mode to the complete-set branch without producing a candidate proposal', () =>
  Effect.gen(function* verifyComplete() {
    const intent = yield* decodeListing(listing);
    const built = yield* proposeDiscoveryPlan({ ...defaults, intent, mode: 'complete' });
    expect(built).toMatchObject({ intent, kind: 'complete', request: { mode: 'complete' } });
    expect(built).not.toHaveProperty('proposal');
  }),
);

it.effect('binds the registered read to the admitted full-search inputs', () =>
  Effect.gen(function* verifyRead() {
    const intent = yield* decodeFullSearch({ cursor: 'next', languageTag: 'cs-CZ', pageSize: 12, query: 'drill' });
    const { proposal, request, runtime } = yield* candidate({ ...defaults, intent });
    yield* runtime.validatePlan(proposal, request);
    const [step] = proposal.steps;
    if (step === undefined) {
      return yield* Effect.die('Expected one discovery step');
    }
    const args = { cursor: intent.cursor, kind: intent.kind, languageTag: intent.languageTag, query: intent.query };
    const mutations = [
      { ...step, arguments: { ...args, query: 'saw' } },
      { ...step, arguments: { ...args, kind: 'listing' } },
      { ...step, limit: 11 },
      { ...step, arguments: { ...args, languageTag: 'en-US' } },
      { ...step, arguments: { ...args, cursor: 'other' } },
      { ...step, arguments: { ...args, facets: 'include' } },
      { ...step, arguments: { ...args, unknown: true } },
    ];
    yield* Effect.forEach(
      mutations,
      (mutation, index) =>
        Effect.gen(function* verifyMutation() {
          const failure = yield* runtime.validatePlan({ ...proposal, steps: [mutation] }, request).pipe(Effect.flip);
          expect(failure).toMatchObject({ code: index === 6 ? 'schema' : 'requirements-changed' });
        }),
      { concurrency: 1 },
    );
    return yield* Effect.void;
  }),
);

it.effect('binds measured alternatives and bounds to exact decimal and comparison basis', () =>
  Effect.gen(function* verifyBasis() {
    const distinctAmount = '10.10000000000000000002';
    const measured = { amount: exactMax, kind: 'measurement', unitRef } as const;
    const selections = [{ definitionRef, values: [measured] }, attribute];
    yield* Effect.forEach(
      selections,
      (selection) =>
        Effect.gen(function* verifySelection() {
          const input = { ...listing, filters: { attributes: [selection] } };
          const original = yield* plan(input);
          yield* original.runtime.validatePlan(original.proposal, original.request);
          const measuredBasisChanges = [{ revision: CatalogRevisionNumberSchema.make(2) }, { dimension: 'mass' }];
          const changedBases = yield* Effect.forEach(measuredBasisChanges, (change) => plan(input, withBasis(change)), {
            concurrency: 1,
          });
          const changedSelection =
            'range' in selection
              ? { definitionRef, range: { max: distinctAmount, unitRef } }
              : { definitionRef, values: [{ ...measured, amount: distinctAmount }] };
          const changed = yield* plan({ ...input, filters: { attributes: [changedSelection] } });
          expect(changed.request.predicates[0]?.value).not.toEqual(original.request.predicates[0]?.value);
          const failures = yield* Effect.forEach(
            [...changedBases, changed],
            (result) => result.runtime.validatePlan(original.proposal, result.request).pipe(Effect.flip),
            { concurrency: 1 },
          );
          expect(failures).toMatchObject(Array.from({ length: 3 }, () => ({ code: 'requirements-changed' })));
          const mismatched = yield* plan(input, {
            ...authority,
            resolveUnit: () => ({ ...basis, unitRef: secondUnit }),
          });
          const invalid = yield* mismatched.runtime
            .validatePlan(mismatched.proposal, mismatched.request)
            .pipe(Effect.flip);
          expect(Schema.is(SearchPlanningClarification)(invalid)).toBe(true);
        }),
      { concurrency: 1 },
    );
  }),
);

it.effect('resolves split measurements by canonical amount and preserves distinct admitted revisions', () =>
  Effect.gen(function* verifyMeasuredTerms() {
    const firstAmount = '12.5';
    const secondAmount = '13';
    const first = { ...basis, revision: CatalogRevisionNumberSchema.make(3) };
    const second = { ...basis, revision: CatalogRevisionNumberSchema.make(4) };
    const byAmount = new Map([
      [firstAmount, first],
      [secondAmount, second],
    ]);
    const trusted: CommercePredicateAuthority = {
      ...authority,
      resolveUnit: (definition, amount, unit) =>
        definition.resourceId === definitionRef.resourceId &&
        amount !== undefined &&
        unit.resourceId === unitRef.resourceId
          ? byAmount.get(amount)
          : undefined,
    };
    const input = (amount: string) => ({
      filters: {
        attributes: [amount, secondAmount].map((selected) => ({
          definitionRef,
          values: [{ amount: selected, kind: 'measurement' as const, unitRef }],
        })),
      },
      languageTag: listing.languageTag,
    });
    const original = yield* plan(input(firstAmount), trusted);
    yield* original.runtime.validatePlan(original.proposal, original.request);
    expect(original.request.predicates.map(({ value }) => value)).toEqual([
      { kind: 'text', value: `measurement:${facetUnitOf(first)}:${firstAmount}` },
      { kind: 'text', value: `measurement:${facetUnitOf(second)}:${secondAmount}` },
    ]);
    const equivalent = yield* plan(input('12.50'), trusted);
    expect(equivalent.request.predicates).toEqual(original.request.predicates);
    yield* equivalent.runtime.validatePlan(original.proposal, equivalent.request);
  }),
);

it.effect('groups split facet terms and brands while keeping both range bounds mandatory', () =>
  Effect.gen(function* verifyGroups() {
    const color = { ...definitionRef, resourceId: '30000000-0000-4000-8000-000000000006' };
    const min = '10.10000000000000000000';
    const { proposal, request, runtime } = yield* plan({
      filters: {
        attributes: [
          { definitionRef: color, values: [{ kind: 'text', text: 'red' }] },
          { definitionRef: color, values: [{ kind: 'text', text: 'blue' }] },
          { definitionRef, range: { max: exactMax, min, unitRef } },
        ],
        brands: [brandRef, { ...brandRef, resourceId: '30000000-0000-4000-8000-000000000007' }],
      },
      languageTag: 'cs-CZ',
    });
    yield* runtime.validatePlan(proposal, request);
    expect(request.predicates.map(({ key, operator }) => [key, operator])).toEqual([
      ['brand', 'eq'],
      ['brand', 'eq'],
      [`attribute:${color.resourceId}`, 'eq'],
      [`attribute:${color.resourceId}`, 'eq'],
      [`attribute:${definitionRef.resourceId}:decimal:${facetUnitOf(basis)}`, 'gte'],
      [`attribute:${definitionRef.resourceId}:decimal:${facetUnitOf(basis)}`, 'lte'],
    ]);
    expect(request.predicates.slice(4).map(({ value }) => value)).toEqual([
      { kind: 'text', value: min },
      { kind: 'text', value: exactMax },
    ]);
    yield* Effect.forEach(
      proposal.predicates,
      ({ id }) =>
        Effect.gen(function* verifyRemoval() {
          const predicates = proposal.predicates.filter((predicate) => predicate.id !== id);
          const failure = yield* runtime.validatePlan({ ...proposal, predicates }, request).pipe(Effect.flip);
          expect(failure).toMatchObject({ code: 'requirements-changed' });
        }),
      { concurrency: 1 },
    );
  }),
);

it.effect('clarifies unresolved mandatory limits without blocking ordinary content text', () =>
  Effect.gen(function* verifyClarification() {
    const ordinary = yield* decodeFullSearch({ languageTag: 'cs-CZ', query: 'vrtačka' });
    const unresolved = yield* decodeFullSearch({ languageTag: 'cs-CZ', query: 'vrtačka do 3000' });
    const text = yield* candidate({ ...defaults, intent: ordinary });
    yield* text.runtime.validatePlan(text.proposal, text.request);
    const english = yield* decodeFullSearch({ languageTag: 'en-US', query: 'how to do 10 pushups' });
    const englishText = yield* candidate({ ...defaults, intent: english });
    yield* englishText.runtime.validatePlan(englishText.proposal, englishText.request);
    const mandatory = yield* candidate({ ...defaults, intent: unresolved });
    const failure = yield* mandatory.runtime.validatePlan(mandatory.proposal, mandatory.request).pipe(Effect.flip);
    expect(Schema.is(SearchPlanningClarification)(failure)).toBe(true);
    expect(failure).toMatchObject({ questions: [{ requirement: 'query:limit' }] });
  }),
);

it.effect('lets a confirmed whole-query code supersede only the heuristic limit clarification', () =>
  Effect.gen(function* verifyConfirmedLimitCode() {
    const code = 'DO 3000';
    const input = { languageTag: 'cs-CZ', query: code };
    const intent = yield* decodeFullSearch(input);
    const trusted = { ...authority, exactCodes: new Set([code]) };
    const confirmed = yield* candidate({ ...defaults, authority: trusted, intent });
    expect(confirmed.request.ambiguities).toEqual([]);
    expect(confirmed.request.predicates).toMatchObject([{ id: 'query:code', value: { kind: 'text', value: code } }]);
    expect(confirmed.proposal.steps).toHaveLength(1);
    yield* confirmed.runtime.validatePlan(confirmed.proposal, confirmed.request);

    const otherAmbiguity = { question: 'Which catalog option is required?', requirement: 'owner:option' };
    const ownerAmbiguous = yield* candidate({
      ...defaults,
      authority: { ...trusted, ambiguities: [otherAmbiguity] },
      intent,
    });
    const ownerFailure = yield* ownerAmbiguous.runtime
      .validatePlan(ownerAmbiguous.proposal, ownerAmbiguous.request)
      .pipe(Effect.flip);
    expect(ownerFailure).toMatchObject({ questions: [otherAmbiguity] });

    const longer = yield* decodeFullSearch({ ...input, query: `vrtačka ${code}` });
    const unconfirmed = yield* candidate({ ...defaults, intent });
    const substring = yield* candidate({ ...defaults, authority: trusted, intent: longer });
    yield* Effect.forEach([unconfirmed, substring], ({ proposal, request, runtime }) =>
      Effect.gen(function* verifyUnconfirmed() {
        expect(request.predicates).toEqual([]);
        const failure = yield* runtime.validatePlan(proposal, request).pipe(Effect.flip);
        expect(Schema.is(SearchPlanningClarification)(failure)).toBe(true);
        expect(failure).toMatchObject({ questions: [{ requirement: 'query:limit' }] });
      }),
    );
  }),
);

it.effect('plans Product order for Full Search and listing but relevance for suggestions', () =>
  Effect.gen(function* verifyOrder() {
    const input = { languageTag: 'cs-CZ', query: 'drill' };
    const titleAscending = { direction: 'asc', key: 'TITLE_ASC' };
    const cases = [
      [yield* decodeFullSearch(input), titleAscending],
      [yield* decodeListing(input), titleAscending],
      [yield* decodeListing({ ...input, sort: 'TITLE_DESC' }), { direction: 'desc', key: 'TITLE_DESC' }],
      [yield* decodeSuggestions(input), { direction: 'desc', key: 'RELEVANCE' }],
    ] as const;
    yield* Effect.forEach(
      cases,
      ([intent, sort]) =>
        Effect.gen(function* verifyIntentOrder() {
          const { proposal, request, runtime } = yield* candidate({ ...defaults, defaultSort: 'TITLE_ASC', intent });
          expect(request.sort).toEqual(sort);
          expect(proposal.sort).toEqual(sort);
          yield* runtime.validatePlan(proposal, request);
        }),
      { concurrency: 1 },
    );
  }),
);

it.effect('reserves the sum of effective suggestion caps and rejects an insufficient budget', () =>
  Effect.gen(function* verifyReservation() {
    const intent = yield* decodeSuggestions({ languageTag: 'cs-CZ', query: 'drill' });
    const productsOnly = { categories: 0, content: 0, products: 10 };
    const cases = [
      [suggestionCaps, 9],
      [productsOnly, 10],
      [{ ...suggestionCaps, products: 0 }, 4],
    ] as const;
    yield* Effect.forEach(
      cases,
      ([caps, limit]) =>
        Effect.gen(function* verifyCap() {
          const { proposal, request, runtime } = yield* candidate({ ...defaults, intent, suggestionCaps: caps });
          expect(proposal.steps).toMatchObject([{ limit }]);
          yield* runtime.validatePlan(proposal, request);
        }),
      { concurrency: 1 },
    );
    const empty = yield* proposeDiscoveryPlan({
      ...defaults,
      intent,
      suggestionCaps: { categories: 0, content: 0, products: 0 },
    });
    expect(empty).toEqual({ kind: 'no_suggestions' });
    const failure = yield* proposeDiscoveryPlan({
      ...defaults,
      intent,
      limits: { ...limits, candidates: 8 },
      suggestionCaps: productsOnly,
    }).pipe(Effect.flip);
    expect(Schema.is(SearchPlanningBudgetExceeded)(failure)).toBe(true);
    expect(failure).toMatchObject({ code: 'reservation' });
  }),
);

it.effect('does not plan empty queries and omits blank text from filter-only browse', () =>
  Effect.gen(function* verifyEmpty() {
    const blank = { languageTag: 'cs-CZ', query: '  ' };
    const intents = yield* Effect.all([decodeFullSearch(blank), decodeSuggestions(blank), decodeListing(blank)]);
    yield* Effect.forEach(
      intents,
      (intent) =>
        Effect.gen(function* verifyEmptyIntent() {
          const result = yield* proposeDiscoveryPlan({ ...defaults, intent });
          expect(result).toEqual({ kind: 'empty_query' });
        }),
      { concurrency: 1 },
    );
    const browse = yield* plan({ ...blank, filters: { brands: [brandRef] } });
    expect(browse.proposal.mode).toBe('browse');
    expect(browse.proposal.steps[0]?.arguments).not.toHaveProperty('query');
    yield* browse.runtime.validatePlan(browse.proposal, browse.request);
  }),
);

it.effect('requires exact lookup only for codes in the admitted storefront authority', () =>
  Effect.gen(function* verifyExactEvidence() {
    const intent = yield* decodeFullSearch({ languageTag: 'cs-CZ', query });
    const excluded = yield* candidate({ ...defaults, authority: { ...authority, exactCodes: new Set() }, intent });
    expect(excluded.request.predicates).toEqual([]);
    expect(excluded.request.ambiguities).toEqual([]);
    yield* excluded.runtime.validatePlan(excluded.proposal, excluded.request);
    const confirmed = yield* candidate({ ...defaults, intent });
    expect(confirmed.request.predicates).toMatchObject([
      { id: 'query:code', value: { kind: 'text', value: exactCode } },
    ]);
    yield* confirmed.runtime.validatePlan(confirmed.proposal, confirmed.request);
  }),
);

it.effect('rejects decoded requests beyond Core predicate capacity without a partial proposal', () =>
  Effect.gen(function* verifyCapacity() {
    const filters = (count: number) => ({
      attributes: [0, 1].map((group) => ({
        definitionRef,
        values: Array.from({ length: group === 0 ? 50 : count - 50 }, (_, index) => ({
          kind: 'text' as const,
          text: `choice-${group}-${index}`,
        })),
      })),
    });
    const languageTag = 'cs-CZ';
    const atCapacity = yield* plan({ filters: filters(64), languageTag });
    expect(atCapacity.request.predicates).toHaveLength(64);
    yield* atCapacity.runtime.validatePlan(atCapacity.proposal, atCapacity.request);
    const tooMany = yield* decodeListing({ filters: filters(65), languageTag });
    const tooLong = yield* decodeListing({
      filters: { attributes: [{ definitionRef, values: [{ kind: 'text', text: 'a'.repeat(200) }] }] },
      languageTag,
    });
    yield* Effect.forEach(
      [tooMany, tooLong],
      (intent) =>
        Effect.gen(function* verifyOverflow() {
          const failure = yield* proposeDiscoveryPlan({ ...defaults, intent }).pipe(Effect.flip);
          expect(Schema.is(SearchPlanningUnsupported)(failure)).toBe(true);
          expect(failure).toMatchObject({ code: 'capability' });
        }),
      { concurrency: 1 },
    );
  }),
);
