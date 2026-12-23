import { isDeepStrictEqual } from 'node:util';

import {
  executeAddProductCategoryAssignmentWithAuthorization,
  executeCreateProductCategoryWithAuthorization,
  executeGovernDiscoveryAuthorityWithAuthorization,
} from '@app/catalog/api/client';
import { DateTime, Effect, Option, Schema } from 'effect';
import type { Redacted } from 'effect';

import {
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { AddProductCategoryAssignmentResultSchema } from '../../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { CreateProductCategoryResultSchema } from '../../../verticals/catalog/shared/actions/create-product-category.ts';
import { GovernDiscoveryAuthorityResultSchema } from '../../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { askDiscovery } from './commerce-search-discovery-answers.mts';
import type { Journey } from './commerce-search-discovery-b2b.mts';
import { catalogActions } from './commerce-search-discovery-catalog.mts';
import type { seedDiscoveryCompanyProducts } from './commerce-search-discovery-catalog.mts';
import { callDiscoveryAsPerson } from './commerce-search-discovery-companies.mts';
import { seedDiscoveryContent } from './commerce-search-discovery-content.mts';
import { discoveryPrivateFacts } from './commerce-search-discovery-expected.mts';
import { warmDiscoveryWorker } from './commerce-search-discovery-worker.mts';

/**
 * #1627 B2: on the B2B Channel the Category and Content groups of Full Search and suggestions stay the public ones a
 * Guest gets. A company's own Products sit in a public Category and in one no Guest may see; neither the company nor
 * anyone else learns of the undisclosed Category, an unselected page, a draft or an internal title, and every company
 * gets exactly the Guest's groups.
 */
const czech = 'cs-CZ';
const reason = 'D26 business buyer public groups';
const evidenceRefs = ['fixture:d26-b2b-groups:1'] as const;
const categoryType = 'commerce.catalog.product-category';
const categoryNames = { disclosed: 'Proutěné koše', undisclosed: 'Proutěné truhly' } as const;
// The titles seedDiscoveryContent publishes: a selected page and article, and a published page no use selects.
const contentTitles = { article: 'Horní hrnek novinky', hidden: 'Horní hrnek tajný', page: 'Horní hrnek průvodce' };
const queries = { categories: 'Proutěné', content: 'Horní hrnek', draft: discoveryPrivateFacts.draftQuery } as const;
const routes = ['searches', 'search-suggestions'] as const;
const failure = (why: string) => new Error(`D26 business buyer groups: ${why}`);

type ProductId = Effect.Success<ReturnType<typeof seedDiscoveryCompanyProducts>>[number];
type Category = (typeof CreateProductCategoryResultSchema.Type)['category'];

/** Two Categories whose approved labels both match; only the first is disclosed to Guest discovery. */
const seedCategories = Effect.fnUntraced(function* seedCategories(
  access: Parameters<typeof catalogActions>[0],
  members: { readonly disclosed: readonly ProductId[]; readonly undisclosed: readonly ProductId[] },
) {
  const act = catalogActions(access);
  const { tenantId } = access;
  const create = Effect.fnUntraced(function* create(name: string) {
    const { category, changed } = yield* act('create-product-category', CreateProductCategoryResultSchema, (...args) =>
      executeCreateProductCategoryWithAuthorization({ name, reason }, ...args),
    );
    if (
      !changed ||
      category.categoryRef.tenantId !== tenantId ||
      category.lifecycle !== 'ACTIVE' ||
      category.parentRef !== undefined ||
      category.name !== name
    ) {
      return yield* Effect.fail(failure('unexpected create-product-category receipt'));
    }
    return category;
  });
  const disclosed = yield* create(categoryNames.disclosed);
  const undisclosed = yield* create(categoryNames.undisclosed);
  const assign = Effect.fnUntraced(function* assign({ categoryRef }: Category, resourceId: ProductId) {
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
      assignment.productRef.resourceId !== resourceId ||
      assignment.categoryRef.resourceId !== categoryRef.resourceId
    ) {
      return yield* Effect.fail(failure('unexpected add-product-category-assignment receipt'));
    }
    return yield* Effect.void;
  });
  for (const productId of members.disclosed) {
    yield* assign(disclosed, productId);
  }
  for (const productId of members.undisclosed) {
    yield* assign(undisclosed, productId);
  }
  const approve = ({ categoryRef: { resourceId }, name }: Category) =>
    ({
      decision: {
        label: name,
        locale: czech,
        resourceId,
        resourceType: categoryType,
        revision: 1,
        state: 'APPROVED',
        tenantId,
      },
      expectedRevision: 0,
      kind: 'LOCALIZED_LABEL',
    }) as const;
  const effectiveFrom = yield* DateTime.now;
  const grant = (
    dimensions: { field: 'CATEGORY_IDENTITY' } | { field: 'CATEGORY_LABEL'; language: typeof czech },
    use: 'DISPLAY' | 'MATCH',
  ) =>
    ({
      decision: {
        effectiveFrom,
        revision: 1,
        state: 'GRANTED',
        target: {
          ...dimensions,
          resourceId: disclosed.categoryRef.resourceId,
          resourceType: categoryType,
          scope: 'B2C_GUEST_DISCOVERY',
          tenantId,
        },
        use,
      },
      evidenceRefs,
      expectedRevision: 0,
      kind: 'FIELD_GRANT',
    }) as const;
  const changes = [
    approve(disclosed),
    approve(undisclosed),
    grant({ field: 'CATEGORY_IDENTITY' }, 'DISPLAY'),
    grant({ field: 'CATEGORY_LABEL', language: czech }, 'DISPLAY'),
    grant({ field: 'CATEGORY_LABEL', language: czech }, 'MATCH'),
  ] as const;
  const governed = yield* act('govern-discovery-authority', GovernDiscoveryAuthorityResultSchema, (...args) =>
    executeGovernDiscoveryAuthorityWithAuthorization({ changes, reason }, ...args),
  );
  if (
    governed.changes.length !== changes.length ||
    governed.changes.some(({ kind, revision }, index) => kind !== changes[index]?.kind || revision !== 1)
  ) {
    return yield* Effect.fail(failure('unexpected govern-discovery-authority receipt'));
  }
  return { disclosed: disclosed.categoryRef.resourceId, undisclosed: undisclosed.categoryRef.resourceId };
});

const strict = { onExcessProperty: 'error' } as const;
const decodeFull = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);
const decodeSuggestions = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), strict);

/** The Product, Category and Content groups of one ready answer of the route; null for anything else. */
const groupsOf = (route: (typeof routes)[number], text: string) => {
  if (route === 'searches') {
    const answer = Option.getOrUndefined(decodeFull(text));
    if (answer === undefined || answer.categories.state !== 'ready' || answer.content.state !== 'ready') {
      return null;
    }
    return { categories: answer.categories.items, content: answer.content.items, products: answer.products.items };
  }
  const answer = Option.getOrUndefined(decodeSuggestions(text));
  const [products, categories, content, extra] = answer?.groups ?? [];
  if (
    products?.group !== 'PRODUCTS' ||
    categories?.group !== 'CATEGORIES' ||
    content?.group !== 'CONTENT' ||
    extra !== undefined
  ) {
    return null;
  }
  return { categories: categories.items, content: content.items, products: products.items };
};
type Groups = NonNullable<ReturnType<typeof groupsOf>>;

const sameMembers = (actual: readonly string[], expected: readonly string[]) => {
  const members = new Set(actual);
  return actual.length === expected.length && expected.every((id) => members.has(id));
};

/** Publish the new public groups in the same seller reconciliation that admits the late company. */
export const publishB2bPublicGroups = Effect.fnUntraced(function* publishB2bPublicGroups(
  journey: Journey,
  companies: { readonly alfa: ProductId; readonly c: { readonly counterpartyId: string } },
) {
  const { access, b, products } = journey.prepared;
  const { alfa, c } = companies;
  // These owners write separate facts. Both receipts must precede the one seller reconcile.
  const worker = yield* warmDiscoveryWorker(journey.host.worker);
  const [content, categories] = yield* Effect.all(
    [
      seedDiscoveryContent(access, 'visibility'),
      seedCategories(access, {
        disclosed: [products.shared, alfa, products.beta, products.gama],
        undisclosed: [products.beta, products.gama],
      }),
    ],
    { concurrency: 2 },
  );
  if ((yield* journey.lanes).has(c.counterpartyId)) {
    return yield* Effect.fail(failure('C already has a serving index before the explicit reconcile'));
  }
  yield* journey.settle(worker, "B's existing and C's new index on the Catalog with the Categories", (current, epoch) =>
    [b.counterpartyId, c.counterpartyId].every((id) => {
      const lane = current.get(id);
      return lane !== undefined && lane.sourceEpoch !== null && BigInt(lane.sourceEpoch) >= epoch;
    }),
  );
  return { alfa, c, categories, content };
});

/** Scenario 8: every company and a Guest get exactly the public Category and Content groups, nothing else. */
export const verifyB2bPublicGroups = Effect.fnUntraced(function* verifyB2bPublicGroups(
  journey: Journey,
  { alfa, c, categories, content }: Effect.Success<ReturnType<typeof publishB2bPublicGroups>>,
) {
  const { b, products, sessions, slice } = journey.prepared;
  yield* Effect.logInfo('D26 scenario B2-D: business buyers get the public Category and Content groups only');
  const contentHits = [
    [content.page, contentTitles.page],
    [content.article, contentTitles.article],
  ] as const;
  const expected = (query: string, groups: Groups) => {
    const categoryIds = groups.categories.map(({ categoryId }): string => categoryId);
    const contentIds = groups.content.map(({ contentId }): string => contentId);
    if (groups.products.length !== 0) {
      return false;
    }
    if (query === queries.categories) {
      return (
        sameMembers(categoryIds, [categories.disclosed]) &&
        groups.categories.every(({ name }) => name === categoryNames.disclosed) &&
        contentIds.length === 0
      );
    }
    if (query === queries.content) {
      return (
        categoryIds.length === 0 &&
        sameMembers(
          contentIds,
          contentHits.map(([unit]) => unit.contentId),
        ) &&
        contentHits.every(([unit, title]) =>
          groups.content.some(
            (hit) =>
              hit.contentId === unit.contentId &&
              hit.useKey === unit.useKey &&
              hit.name === title &&
              hit.language === czech,
          ),
        )
      );
    }
    return categoryIds.length === 0 && contentIds.length === 0;
  };
  const forbidden = [
    categories.undisclosed,
    categoryNames.undisclosed,
    content.hidden.contentId,
    contentTitles.hidden,
    content.draftRevisionId,
    discoveryPrivateFacts.draftTitle,
    discoveryPrivateFacts.internalTitle,
    ...contentHits.flatMap(([unit]) => [unit.variantId, unit.revisionId]),
    alfa,
    ...Object.values(products),
  ];
  // Keep one Storefront Client per shopper during this read-only comparison. Every
  // request still presents its own session and obtains a fresh delegated assertion.
  const [guest, clientB, clientC] = yield* Effect.all([journey.client(), journey.client(), journey.client()], {
    concurrency: 3,
  });
  const asBuyer = (
    client: typeof guest,
    session: Redacted.Redacted,
    counterpartyId: string,
    route: string,
    query: string,
  ) =>
    callDiscoveryAsPerson(client, session, {
      body: { b2b: { counterpartyId, marketId: slice.marketId }, locale: czech, query },
      method: 'POST',
      path: route,
    });
  // One comparison at a time: two simultaneous triples can exhaust the eight-second
  // Customer Context read budget before all of their coverage checks return.
  const probes = Object.values(queries).flatMap((query) => routes.map((route) => ({ query, route })));
  yield* Effect.forEach(
    probes,
    Effect.fnUntraced(function* compareGroups({ query, route }: (typeof probes)[number]) {
      const [publicText, ...answers] = yield* Effect.all(
        [
          askDiscovery(guest, route, { locale: czech, query }),
          asBuyer(clientB, sessions.buyerB, b.counterpartyId, route, query),
          asBuyer(clientC, sessions.buyerC, c.counterpartyId, route, query),
        ],
        { concurrency: 3 },
      );
      const publicGroups = groupsOf(route, publicText);
      if (publicGroups === null || !expected(query, publicGroups)) {
        return yield* Effect.fail(failure(`a Guest's ${route} "${query}" is not the public groups`));
      }
      if (
        !answers.every(
          ({ status, text }) => status === 200 && isDeepStrictEqual(groupsOf(route, text), publicGroups),
        ) ||
        [publicText, ...answers.map(({ text }) => text)].some((text) => forbidden.some((value) => text.includes(value)))
      ) {
        return yield* Effect.fail(
          failure(
            `a company's ${route} "${query}" differs from the public groups (HTTP ${answers.map(({ status }) => status).join(', ')})`,
          ),
        );
      }
      return yield* Effect.void;
    }),
    { concurrency: 1, discard: true },
  );
  return yield* Effect.void;
});
