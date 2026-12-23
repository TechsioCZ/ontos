import { Match, Result, Schema } from 'effect';

import {
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
  ShellResourceResponseSchema,
} from '../../../apps/shell-super-app/shared/browser-api.ts';
import type {
  OntosSearchResponse,
  OntosSearchResult,
  OntosSearchSuggestionsResponse,
} from '../../../apps/shell-super-app/shared/browser-api.ts';
import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import type {
  StorefrontProductSearchResponse,
  StorefrontSearchProduct,
  StorefrontSearchResponse,
  StorefrontSearchSuggestionsResponse,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { SearchConfigurationCurrentResponseSchema } from '../../../verticals/commerce-search/shared/apis/search-configuration-current.ts';
import { SearchConfigurationRevisionsResponseSchema } from '../../../verticals/commerce-search/shared/apis/search-configuration-revisions.ts';
import { SearchProjectionStatusResponseSchema } from '../../../verticals/commerce-search/shared/apis/search-projection-status.ts';
import type {
  CapacityQuestion,
  FullExpectation,
  OperatorOperation,
  ProductPageExpectation,
  StaffExpectation,
  StaffRef,
  StaffRefExpectation,
  StaffSuggestionsExpectation,
  SuggestionsExpectation,
  TotalExpectation,
} from './manifest.mts';
import type { AttemptOutcome } from './measure.mts';

/*
 * The oracles of the capacity job: each answer is decoded with the very schema of its public contract and compared
 * with what the seeding recorded. A body outside the schema, a missing required hit, an excluded or foreign hit, a wrong
 * first hit or a wrong total is a wrong answer and counts as a failure of its class, however fast it came. Nothing here
 * is derived from another response.
 */

/** A mismatch names what differs; `null` is an answer that matches its oracle. */
type Mismatch = string | null;

const answered: AttemptOutcome = { kind: 'answered' };
const wrong = (reason: string): AttemptOutcome => ({ kind: 'wrong-answer', reason });

const countMismatch = (label: string, expected: TotalExpectation | undefined, actual: number | undefined): Mismatch => {
  if (expected === undefined) {
    return null;
  }
  if (actual === undefined) {
    return `${label} is absent`;
  }
  if ('exact' in expected) {
    return actual === expected.exact ? null : `${label} ${String(actual)} is not ${String(expected.exact)}`;
  }
  return actual >= expected.atLeast ? null : `${label} ${String(actual)} is below ${String(expected.atLeast)}`;
};

const missingIds = (label: string, required: readonly string[] | undefined, present: readonly string[]): Mismatch => {
  const seen = new Set(present);
  const missing = (required ?? []).filter((id) => !seen.has(id));
  return missing.length === 0 ? null : `${String(missing.length)} required ${label} missing`;
};

const firstMismatch = (checks: readonly (() => Mismatch)[]): Mismatch => {
  for (const check of checks) {
    const mismatch = check();
    if (mismatch !== null) {
      return mismatch;
    }
  }
  return null;
};

interface ProductPage {
  readonly items: readonly StorefrontSearchProduct[];
  readonly total?: number;
}

const productPageMismatch = (expected: ProductPageExpectation, page: ProductPage): Mismatch => {
  const { firstCode } = expected;
  const [first] = page.items;
  if (
    firstCode !== undefined &&
    (first?.exactTarget?.kind !== 'variant' ||
      first.exactTarget.variantId !== firstCode.variantId ||
      !first.matches.some((match) => match.kind === 'code' && match.code === firstCode.code && !match.historical))
  ) {
    return 'first Product did not match the current code and its exact Variant';
  }
  const ids = page.items.map(({ productId }) => productId);
  const excluded = new Set<string>(expected.excludedProductIds);
  return firstMismatch([
    () => missingIds('Products', expected.requiredProductIds, ids),
    () => (ids.some((id) => excluded.has(id)) ? 'an excluded Product was answered' : null),
    () =>
      expected.firstProductId === undefined || ids[0] === expected.firstProductId
        ? null
        : 'the first Product is not the expected one',
    () => countMismatch('total', expected.total, page.total),
  ]);
};

const checkListing = (
  { expect: expected, request }: Extract<CapacityQuestion, { readonly class: 'storefront.listing' }>,
  answer: StorefrontProductSearchResponse,
): Mismatch => {
  if (expected.state === 'empty_query' || answer.state === 'empty_query') {
    return expected.state === answer.state ? null : `state ${answer.state} instead of ${expected.state}`;
  }
  if (answer.facets?.state === 'unavailable' || (request.facets === true && answer.facets === undefined)) {
    return 'requested facets are not ready';
  }
  if (request.sort !== undefined && answer.sort !== request.sort) {
    return 'the requested sort was not applied';
  }
  const facetsAnswered = answer.facets === undefined ? 'absent' : 'present';
  return firstMismatch([
    () => productPageMismatch(expected, answer),
    () => (expected.facets === undefined || expected.facets === facetsAnswered ? null : `facets are ${facetsAnswered}`),
  ]);
};

type FullResults = Extract<StorefrontSearchResponse, { readonly state: 'results' }>;

const readyCategoryIds = (answer: FullResults) =>
  answer.categories.state === 'ready' ? answer.categories.items.map(({ categoryId }) => categoryId) : [];

const readyContentIds = (answer: FullResults) =>
  answer.content.state === 'ready' ? answer.content.items.map(({ contentId }) => contentId) : [];

const checkFull = (expected: FullExpectation, answer: StorefrontSearchResponse): Mismatch => {
  if (expected.state === 'empty_query' || answer.state === 'empty_query') {
    return expected.state === answer.state ? null : `state ${answer.state} instead of ${expected.state}`;
  }
  const disabled = (expected.servedGroups ?? []).filter((group) => answer[group].state !== 'ready');
  return firstMismatch([
    () => (disabled.length === 0 ? null : `group ${disabled.join(', ')} is not served`),
    () => productPageMismatch(expected.products, answer.products),
    () => missingIds('Categories', expected.requiredCategoryIds, readyCategoryIds(answer)),
    () => missingIds('Content units', expected.requiredContentIds, readyContentIds(answer)),
  ]);
};

const checkSuggestions = (expected: SuggestionsExpectation, answer: StorefrontSearchSuggestionsResponse): Mismatch => {
  if (expected.state !== 'suggestions' || answer.state !== 'suggestions') {
    return expected.state === answer.state ? null : `state ${answer.state} instead of ${expected.state}`;
  }
  const productIds: string[] = [];
  const categoryIds: string[] = [];
  const contentIds: string[] = [];
  for (const group of answer.groups) {
    if (group.group === 'PRODUCTS') {
      productIds.push(...group.items.map(({ productId }) => productId));
    }
    if (group.group === 'CATEGORIES') {
      categoryIds.push(...group.items.map(({ categoryId }) => categoryId));
    }
    if (group.group === 'CONTENT') {
      contentIds.push(...group.items.map(({ contentId }) => contentId));
    }
  }
  return firstMismatch([
    () => missingIds('Products', expected.requiredProductIds, productIds),
    () => missingIds('Categories', expected.requiredCategoryIds, categoryIds),
    () => missingIds('Content units', expected.requiredContentIds, contentIds),
  ]);
};

const refKey = ({ moduleId, resourceId, resourceType }: StaffRef) =>
  `${moduleId}\u0000${resourceType}\u0000${resourceId}`;

/** A staff answer that names a record outside the caller's units is a disclosure and fails before anything else. */
const refMismatches = (expected: StaffRefExpectation, results: readonly OntosSearchResult[]) => {
  const answeredRefs = new Set(results.map(({ ref }) => refKey(ref)));
  const leaked = (expected.forbiddenRefs ?? []).filter((ref) => answeredRefs.has(refKey(ref)));
  const missing = (expected.requiredRefs ?? []).filter((ref) => !answeredRefs.has(refKey(ref)));
  return [
    () => (leaked.length === 0 ? null : `${String(leaked.length)} records outside the caller's units were answered`),
    () => (missing.length === 0 ? null : `${String(missing.length)} required records missing`),
  ];
};

/** A staff page: its refs, then the `partial` flag the seeding recorded for this caller, then its total. */
const checkStaff = (expected: StaffExpectation, answer: OntosSearchResponse): Mismatch =>
  firstMismatch([
    ...refMismatches(expected, answer.results),
    () =>
      expected.partial === undefined || expected.partial === answer.partial
        ? null
        : `partial is ${String(answer.partial)}`,
    () => countMismatch('total', expected.total, answer.total),
  ]);

/** A typeahead answer: its refs, then how many suggestions it returned. */
const checkStaffSuggestions = (
  expected: StaffSuggestionsExpectation,
  answer: OntosSearchSuggestionsResponse,
): Mismatch =>
  firstMismatch([
    ...refMismatches(expected, answer.suggestions),
    () => countMismatch('returned', expected.returned, answer.suggestions.length),
  ]);

/** Decodes an answer with its contract's schema and applies the oracle; a body outside the schema is a wrong answer. */
const judge = <A, I>(schema: Schema.Codec<A, I>, body: string, oracle: (answer: A) => Mismatch): AttemptOutcome =>
  Result.match(Schema.decodeUnknownResult(Schema.fromJsonString(schema))(body), {
    onFailure: () => wrong('the answer is outside its schema'),
    onSuccess: (answer) => {
      const mismatch = oracle(answer);
      return mismatch === null ? answered : wrong(mismatch);
    },
  });

const checkProjection = (
  { languageTag, storefrontAppId }: Extract<OperatorOperation, { readonly kind: 'projection-status' }>,
  { slices }: typeof SearchProjectionStatusResponseSchema.Type,
): Mismatch =>
  slices.some(
    (slice) =>
      slice.storefrontAppId === storefrontAppId &&
      slice.languageTag === languageTag &&
      slice.state === 'ACTIVE' &&
      slice.freshness === 'READY' &&
      slice.lanes.some((lane) => lane.laneId === slice.servingLaneId && lane.state === 'SERVING'),
  )
    ? null
    : 'the measured storefront and locale have no ready serving lane';

const operatorOracle = (operation: OperatorOperation, body: string): AttemptOutcome =>
  Match.value(operation).pipe(
    Match.discriminatorsExhaustive('kind')({
      'configuration-current': () => judge(SearchConfigurationCurrentResponseSchema, body, () => null),
      'configuration-revisions': () => judge(SearchConfigurationRevisionsResponseSchema, body, () => null),
      'open-hit': ({ ref }) =>
        judge(ShellResourceResponseSchema, body, (answer) =>
          refKey(answer.ref) === refKey(ref) ? null : 'another record was opened',
        ),
      'projection-status': (projection) =>
        judge(SearchProjectionStatusResponseSchema, body, (answer) => checkProjection(projection, answer)),
    }),
  );

/** The verdict on the body of a 2xx answer to one question. */
export const judgeAnswer = (question: CapacityQuestion, body: string): AttemptOutcome =>
  Match.value(question).pipe(
    Match.discriminatorsExhaustive('class')({
      operator: ({ operation }) => operatorOracle(operation, body),
      'staff.full': ({ expect }) => judge(OntosSearchResponseSchema, body, (answer) => checkStaff(expect, answer)),
      'staff.suggestions': ({ expect }) =>
        judge(OntosSearchSuggestionsResponseSchema, body, (answer) => checkStaffSuggestions(expect, answer)),
      'storefront.full': ({ expect }) =>
        judge(StorefrontSearchResponseSchema, body, (answer) => checkFull(expect, answer)),
      'storefront.listing': (listing) =>
        judge(StorefrontProductSearchResponseSchema, body, (answer) => checkListing(listing, answer)),
      'storefront.suggestions': ({ expect }) =>
        judge(StorefrontSearchSuggestionsResponseSchema, body, (answer) => checkSuggestions(expect, answer)),
    }),
  );
