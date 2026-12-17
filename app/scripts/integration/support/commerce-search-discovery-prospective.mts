import { isDeepStrictEqual } from 'node:util';

import {
  executeAddProductCategoryAssignmentWithAuthorization,
  executeCreateProductCategoryWithAuthorization,
  executeGovernDiscoveryAuthorityWithAuthorization,
} from '@app/catalog/api/client';
import { DateTime, Effect, Option, Schema } from 'effect';
import type { HttpClient } from 'effect/http';

import { StorefrontProductSearchResultsSchema } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchFacet } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { AddProductCategoryAssignmentResultSchema } from '../../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { CreateProductCategoryResultSchema } from '../../../verticals/catalog/shared/actions/create-product-category.ts';
import { GovernDiscoveryAuthorityResultSchema } from '../../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { askDiscovery } from './commerce-search-discovery-answers.mts';
import type { DiscoveryGuest, DiscoveryQuestion } from './commerce-search-discovery-answers.mts';
import { catalogActions } from './commerce-search-discovery-catalog.mts';
import { discoveryLimitCorpus } from './commerce-search-discovery-expected.mts';

/**
 * E3 #1685 (E-FACET-LOGIC/3A): a Category facet count is the number of distinct Products the answer would have with
 * that Category added to the current filter, counted over each storefront's own visible Products.
 *
 * Two storefronts of one seller: A lists all three Products, B lists `shared` and `selected` but never `firstOnly`.
 * Category X holds `selected`; Category Y holds `firstOnly` and `shared`. With X chosen, both storefronts answer
 * `selected` alone; adding Y would give A three Products and B two, so A counts Y as 3 and B as 2. Choosing Y then
 * answers exactly that many, and an already chosen Category counts the current answer (idempotent). B's answers
 * never count `firstOnly`.
 */
const czech = 'cs-CZ';
const reason = 'D26 E3 prospective Category counts across two storefronts';
const evidenceRefs = ['fixture:d26-prospective-counts:1'] as const;
const resourceType = 'commerce.catalog.product-category';
const failure = (problem: string) => new Error(`D26 E3 prospective counts: ${problem}`);
const strict = { onExcessProperty: 'error' } as const;
const decodeListing = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResultsSchema), strict);
const canonical = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));

interface Input {
  readonly access: Parameters<typeof catalogActions>[0];
  /** Owner-issued Products: the first one, other than `selected` and `shared`, that A lists and B does not is `firstOnly`. */
  readonly firstOnlyCandidates: readonly string[];
  /** Listed by both storefronts; the only Product of Category X. */
  readonly selectedProductId: string;
  /** Listed by both storefronts; in Category Y with `firstOnly`. */
  readonly sharedProductId: string;
}
interface Controls<R> {
  readonly first: Effect.Effect<DiscoveryGuest, unknown, HttpClient.HttpClient>;
  /** Catalog's new Categories reach both storefronts' Czech lanes. */
  readonly reconcile: Effect.Effect<unknown, unknown, R>;
  readonly second: Effect.Effect<DiscoveryGuest, unknown, HttpClient.HttpClient>;
}
type Listing = typeof StorefrontProductSearchResultsSchema.Type;

const unfiltered: DiscoveryQuestion = { limit: 24, locale: czech, query: discoveryLimitCorpus.query };
const filtered = (
  categoryIds: readonly string[],
): DiscoveryQuestion & { readonly facets: true; readonly filters: { readonly categoryIds: readonly string[] } } => ({
  ...unfiltered,
  facets: true,
  filters: { categoryIds },
});

const ask = Effect.fnUntraced(function* ask(guest: DiscoveryGuest, label: string, question: DiscoveryQuestion) {
  const text = yield* askDiscovery(guest, 'product-searches', question);
  const answer = Option.getOrUndefined(decodeListing(text));
  if (answer === undefined || answer.nextCursor !== undefined || answer.total !== answer.items.length) {
    return yield* Effect.fail(failure(`${label}: not one complete page with an exact total`));
  }
  return answer;
});
const idsOf = ({ items }: Listing) => items.map(({ productId }): string => productId).toSorted();

type Bucket = Extract<StorefrontSearchFacet, { readonly kind: 'values' }>['values'][number];
// Equal counts are ordered by an opaque term digest; compare buckets by value. A non-Category value never matches.
const bucketKey = ({ value }: Bucket) => (value.kind === 'category' ? value.categoryId : value.kind);
const byValue = (left: Bucket, right: Bucket) => bucketKey(left).localeCompare(bucketKey(right));

/** Everything a filtered listing answers, with facet values in a fixed order. */
const comparable = (answer: Listing) => ({
  facets:
    answer.facets?.state === 'ready'
      ? answer.facets.items.map((group) =>
          group.kind === 'values' ? { ...group, values: group.values.toSorted(byValue) } : group,
        )
      : answer.facets,
  ids: idsOf(answer),
  sort: answer.sort,
  total: answer.total,
});
const expected = (sort: Listing['sort'], ids: readonly string[], counts: readonly (readonly [string, number])[]) => ({
  facets: [
    {
      key: { kind: 'category' },
      kind: 'values',
      values: counts
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([categoryId, count]) => ({ count, value: { categoryId, kind: 'category' } })),
    },
  ],
  ids: ids.toSorted(),
  sort,
  total: ids.length,
});

/** Two new Categories, each Product assigned by Catalog, and only their identities granted for facets. */
const seedCategories = Effect.fnUntraced(function* seedCategories(input: Input, firstOnlyProductId: string) {
  const act = catalogActions(input.access);
  const { tenantId } = input.access;
  const create = (name: string) =>
    Effect.gen(function* createCategory() {
      const { category, changed, hierarchyRevision } = yield* act(
        'create-product-category',
        CreateProductCategoryResultSchema,
        (...args) => executeCreateProductCategoryWithAuthorization({ name, reason }, ...args),
      );
      if (
        !changed ||
        category.categoryRef.tenantId !== tenantId ||
        !canonical(category.categoryRef.resourceId) ||
        category.lifecycle !== 'ACTIVE' ||
        category.revision !== 1 ||
        category.parentRef !== undefined ||
        category.name !== name
      ) {
        return yield* Effect.fail(failure('unexpected create-product-category receipt'));
      }
      return { category, hierarchyRevision };
    });
  const chosen = yield* create('Prospektivní výběr');
  const added = yield* create('Prospektivní doplněk');
  if (added.hierarchyRevision <= chosen.hierarchyRevision) {
    return yield* Effect.fail(failure('the second Category did not advance the hierarchy'));
  }
  const assignments = [
    [chosen.category.categoryRef, input.selectedProductId],
    [added.category.categoryRef, firstOnlyProductId],
    [added.category.categoryRef, input.sharedProductId],
  ] as const;
  for (const [categoryRef, resourceId] of assignments) {
    const productRef = {
      moduleId: 'commerce.catalog',
      resourceId,
      resourceType: 'commerce.catalog.product',
      tenantId,
    } as const;
    const assignment = yield* act(
      'add-product-category-assignment',
      AddProductCategoryAssignmentResultSchema,
      (...args) => executeAddProductCategoryAssignmentWithAuthorization({ categoryRef, productRef, reason }, ...args),
    );
    if (
      !assignment.changed ||
      !isDeepStrictEqual(assignment.productRef, productRef) ||
      !isDeepStrictEqual(assignment.categoryRef, categoryRef)
    ) {
      return yield* Effect.fail(failure('unexpected add-product-category-assignment receipt'));
    }
  }
  const effectiveFrom = yield* DateTime.now;
  const grant = ({ category }: typeof chosen) =>
    ({
      decision: {
        effectiveFrom,
        revision: 1,
        state: 'GRANTED',
        target: {
          field: 'CATEGORY_IDENTITY',
          resourceId: category.categoryRef.resourceId,
          resourceType,
          scope: 'B2C_GUEST_DISCOVERY',
          tenantId,
        },
        use: 'FACET',
      },
      evidenceRefs,
      expectedRevision: 0,
      kind: 'FIELD_GRANT',
    }) as const;
  const changes = [grant(chosen), grant(added)] as const;
  const granted = yield* act('govern-discovery-authority', GovernDiscoveryAuthorityResultSchema, (...args) =>
    executeGovernDiscoveryAuthorityWithAuthorization({ changes, reason }, ...args),
  );
  if (
    granted.changes.length !== changes.length ||
    new Set(granted.changes.map(({ id }) => id)).size !== changes.length ||
    granted.changes.some(({ kind, revision }) => kind !== 'FIELD_GRANT' || revision !== 1)
  ) {
    return yield* Effect.fail(failure('unexpected govern-discovery-authority receipt'));
  }
  return { added: added.category.categoryRef.resourceId, chosen: chosen.category.categoryRef.resourceId };
});

export const runDiscoveryProspective = Effect.fnUntraced(function* runDiscoveryProspective<R>(
  input: Input,
  controls: Controls<R>,
) {
  yield* Effect.logInfo('D26 scenario E3: prospective Category counts across two storefronts');
  const { firstOnlyCandidates, selectedProductId, sharedProductId } = input;
  const candidates = firstOnlyCandidates.filter((id) => id !== selectedProductId && id !== sharedProductId);
  const owned = [...candidates, selectedProductId, sharedProductId];
  if (candidates.length === 0 || !owned.every(canonical) || new Set(owned).size !== owned.length) {
    return yield* Effect.fail(failure('the fixture needs distinct owner-issued Products'));
  }
  // Each storefront's own visible Products, before any Category exists: the fixture, not the facet, is checked here.
  const firstListed = yield* ask(yield* controls.first, 'A without filters', unfiltered);
  const secondListed = yield* ask(yield* controls.second, 'B without filters', unfiltered);
  const firstIds = new Set(idsOf(firstListed));
  const secondIds = new Set(idsOf(secondListed));
  const firstOnlyProductId = candidates.find((id) => firstIds.has(id) && !secondIds.has(id));
  if (
    firstOnlyProductId === undefined ||
    ![selectedProductId, sharedProductId].every((id) => firstIds.has(id) && secondIds.has(id))
  ) {
    return yield* Effect.fail(failure('A and B must both list two Products, and A one more that B does not'));
  }
  const { added, chosen } = yield* seedCategories(input, firstOnlyProductId);
  yield* controls.reconcile;
  const first = yield* controls.first;
  const second = yield* controls.second;

  const cases = [
    {
      guest: first,
      label: 'A',
      listed: firstListed,
      union: [selectedProductId, firstOnlyProductId, sharedProductId],
    },
    { guest: second, label: 'B', listed: secondListed, union: [selectedProductId, sharedProductId] },
  ] as const;
  for (const { guest, label, listed, union } of cases) {
    // X chosen: one Product. Y would add the storefront's own Y Products to it: 3 in A, 2 in B.
    const one = comparable(yield* ask(guest, `${label} with X`, filtered([chosen])));
    const oneExpected = expected(
      listed.sort,
      [selectedProductId],
      [
        [chosen, 1],
        [added, union.length],
      ],
    );
    if (!isDeepStrictEqual(one, oneExpected)) {
      return yield* Effect.fail(failure(`${label}: X alone is not one Product with Y counted as ${union.length}`));
    }
    // Y added: exactly the count announced for it, and each chosen value counts the current answer.
    const both = comparable(yield* ask(guest, `${label} with X and Y`, filtered([chosen, added])));
    const bothExpected = expected(listed.sort, union, [
      [chosen, union.length],
      [added, union.length],
    ]);
    if (!isDeepStrictEqual(both, bothExpected)) {
      return yield* Effect.fail(failure(`${label}: adding Y did not answer the ${union.length} Products it counted`));
    }
  }
  return yield* Effect.void;
});
