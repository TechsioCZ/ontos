import type { AssortmentProductClassificationFactsV1Schema } from '@app/catalog-selection-contracts/assortment-product-classification-v1';
import { CATALOG_SEARCH_PARSE_OPTIONS } from '@app/catalog-selection-contracts/catalog-search-facts';
import { CatalogSearchGrantedTextSchema } from '@app/catalog-selection-contracts/catalog-search-member';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type {
  AssortmentClassificationBatchObservationV1,
  AssortmentProductClassificationBatchV1Response,
} from '../../shared/apis/assortment-product-classification-batch-v1.ts';
import { observeOrVerifyAssortmentProductClassificationBatchV1 } from '../../src/persistence/assortment-product-classification-batch-v1.ts';
import type { AssortmentClassificationBatchSnapshot } from '../../src/persistence/assortment-product-classification-batch-v1.ts';
import {
  assembleDiscoveryClassifications,
  catalogSearchClassificationStatements,
  DiscoveryClassificationUnavailable,
} from '../../src/persistence/catalog-search-classifications.ts';
import type {
  CategoryPublication,
  CategoryPublicationSource,
} from '../../src/persistence/catalog-search-classifications.ts';

const uuid = (suffix: number) => `abcdef00-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const tenantId = uuid(1);
const productId = uuid(2);
const emptyProduct = uuid(3);
const first = uuid(4);
const second = uuid(5);
const intermediate = uuid(6);
const root = uuid(7);
const page = { productIds: [productId, emptyProduct], tenantId };
const revision = { assignments: 8, hierarchy: 12 };
const fence = [revision];
const row = (directId: string, categoryId: string, parentId: string | null, lifecycle: string | null = 'ACTIVE') => ({
  categoryId,
  directId,
  lifecycle,
  parentId,
  productId,
  productLifecycle: 'ACTIVE',
});
const anchor = (id: string) => ({
  categoryId: null,
  directId: null,
  lifecycle: null,
  parentId: null,
  productId: id,
  productLifecycle: 'ACTIVE',
});
const bare = (id: string, productLifecycle: string) => ({ ...anchor(id), productLifecycle });
const rows = [
  anchor(emptyProduct),
  row(first, first, intermediate),
  row(first, intermediate, root),
  row(first, root, null),
  row(second, second, root),
  row(second, root, null),
];
const at = DateTime.makeUnsafe('2026-12-04T12:00:00Z');
const after = DateTime.add(at, { hours: 1 });
const grant = (...uses: CategoryPublication['uses']): CategoryPublication => ({ expiries: [after], uses });
const publication = (
  grants: ReadonlyMap<string, CategoryPublication>,
  validUntil?: DateTime.Utc,
): CategoryPublicationSource => {
  const source: CategoryPublicationSource = {
    locale: 'cs',
    resolve: (id) => Effect.succeed(Option.fromNullishOr(grants.get(id))),
    tenantId,
  };
  return validUntil === undefined ? source : { ...source, validUntil };
};

const singletons = (id: string, count: number) =>
  Array.from({ length: count }, (_, index) => {
    const category = uuid(1000 + index);
    return { ...row(category, category, null), productId: id };
  });

describe('Catalog discovery classification batches', () => {
  it('locks the paired tenant fence separately and walks upward from page assignments', () => {
    const dialect = new PgDialect();
    const statements = catalogSearchClassificationStatements(page);
    expect(dialect.sqlToQuery(statements.fence)).toMatchObject({
      params: [tenantId],
      sql: expect.stringMatching(/where tenant_id = .* for share/u),
    });
    expect(dialect.sqlToQuery(statements.closure)).toMatchObject({
      params: [page.productIds, tenantId, 'ACTIVE', 'ACTIVE', 128, 4097],
      sql: expect.stringMatching(
        /join "catalog"\."products" p on \(p.tenant_id, p.product_id\) = \(\$2::uuid, page.product_id\)[\s\S]+left join lateral[\s\S]+product_category_assignments[\s\S]+from closure limit \$6\s*\) r on true/u,
      ),
    });
  });

  it.effect('keeps each direct route to a shared ancestor and represents an established empty Product', () =>
    Effect.gen(function* routes() {
      const { owner } = yield* assembleDiscoveryClassifications(page, fence, rows.toReversed());
      expect(owner.get(productId)?.directCategories.map(({ resourceId }) => resourceId)).toEqual([first, second]);
      expect(
        owner
          .get(productId)
          ?.ancestors.map(({ ancestorRef, viaDirectCategories }) => [
            ancestorRef.resourceId,
            viaDirectCategories.map(({ resourceId }) => resourceId),
          ]),
      ).toEqual([
        [intermediate, [first]],
        [root, [first, second]],
      ]);
      expect(owner.get(emptyProduct)).toEqual({ ancestors: [], directCategories: [], revision });
    }),
  );

  it.effect('distinguishes a cycle, orphan, retired ancestor and an absent fence', () =>
    Effect.gen(function* failures() {
      const cycle = [row(first, first, root), row(first, root, first)];
      const orphan = [row(first, first, root), row(first, root, null, null)];
      const retired = [row(first, first, root), row(first, root, null, 'RETIRED')];
      expect((yield* Effect.flip(assembleDiscoveryClassifications(page, fence, cycle))).reason).toBe('CYCLE');
      expect((yield* Effect.flip(assembleDiscoveryClassifications(page, fence, orphan))).reason).toBe('ORPHAN');
      expect((yield* Effect.flip(assembleDiscoveryClassifications(page, fence, retired))).reason).toBe('RETIRED');
      expect((yield* Effect.flip(assembleDiscoveryClassifications(page, [], []))).reason).toBe('MISSING_FENCE');
      const initial = { assignments: 0, hierarchy: 0 };
      expect(
        (yield* assembleDiscoveryClassifications(page, [initial], [anchor(productId)])).owner.get(productId)?.revision,
      ).toEqual(initial);
    }),
  );

  it.effect('answers a mixed page per Product: observation when ACTIVE, INACTIVE when not, nothing when unknown', () =>
    Effect.gen(function* identities() {
      const unknownOrForeign = uuid(8);
      const retiredProduct = uuid(9);
      const draftProduct = uuid(10);
      const input = { ...page, productIds: [draftProduct, ...page.productIds, unknownOrForeign, retiredProduct] };
      const mixed = [bare(retiredProduct, 'RETIRED'), ...rows, bare(draftProduct, 'DRAFT')];
      for (const authority of [undefined, publication(new Map())]) {
        const { inactive, owner } = yield* assembleDiscoveryClassifications(input, fence, mixed, authority);
        expect([...owner.keys()].toSorted()).toEqual([productId, emptyProduct].toSorted());
        expect(owner.get(emptyProduct)).toEqual({ ancestors: [], directCategories: [], revision });
        expect([...inactive.entries()]).toEqual(
          [draftProduct, retiredProduct].map((id) => [
            id,
            {
              _tag: 'INACTIVE',
              productRef: {
                moduleId: 'commerce.catalog',
                resourceId: id,
                resourceType: 'commerce.catalog.product',
                tenantId,
              },
            },
          ]),
        );
        expect(Object.keys(inactive.get(draftProduct) ?? {})).toEqual(['_tag', 'productRef']);
      }
    }),
  );

  it.effect('refuses an inactive Product that also carries closure rows or an ACTIVE group', () =>
    Effect.gen(function* contradictory() {
      const retiredProduct = uuid(9);
      const input = { ...page, productIds: [...page.productIds, retiredProduct] };
      const contradictions = [
        [...rows, { ...row(first, first, null), productId: retiredProduct, productLifecycle: 'RETIRED' }],
        [...rows, { ...anchor(productId), productLifecycle: 'RETIRED' }],
        [{ ...anchor(emptyProduct), productLifecycle: 'RETIRED' }, anchor(emptyProduct)],
      ];
      for (const closure of contradictions) {
        expect((yield* Effect.flip(assembleDiscoveryClassifications(input, fence, closure))).reason).toBe(
          'INVALID_SNAPSHOT',
        );
      }
    }),
  );

  it.effect('publishes fully granted paths and exact-locale separately authorized labels', () =>
    Effect.gen(function* authorizedPaths() {
      const source = publication(
        new Map([
          [first, grant('FACET')],
          [second, grant('FACET')],
          [
            root,
            {
              ...grant('FACET'),
              label: Schema.decodeUnknownSync(CatalogSearchGrantedTextSchema)(
                { locale: 'cs', revision: 2, text: 'Nářadí', uses: ['FACET'] },
                CATALOG_SEARCH_PARSE_OPTIONS,
              ),
            },
          ],
        ]),
      );
      const published = yield* assembleDiscoveryClassifications(page, fence, rows, source);
      expect(published.owner.get(productId)?.ancestors).toHaveLength(2);
      expect(published.public?.get(productId)?.ancestors).toMatchObject([
        {
          ancestorRef: { resourceId: root },
          label: { locale: 'cs', revision: 2, text: 'Nářadí', uses: ['FACET'] },
          uses: ['FACET'],
          viaDirectCategories: [{ resourceId: second }],
        },
      ]);
      expect(published.validUntil).toEqual(after);
      const brokenSources = [
        {
          ...source,
          resolve: () => Effect.fail(new DiscoveryClassificationUnavailable({ reason: 'PUBLIC_UNAVAILABLE' })),
        },
        { ...source, tenantId: uuid(8) },
        { ...source, locale: 'en' },
      ];
      for (const broken of brokenSources) {
        expect((yield* Effect.flip(assembleDiscoveryClassifications(page, fence, rows, broken))).reason).toBe(
          'PUBLIC_UNAVAILABLE',
        );
      }
    }),
  );

  it.effect('publishes only exactly representable ancestor use and via pairs', () =>
    Effect.gen(function* exactPairs() {
      const build = (grants: ReadonlyMap<string, CategoryPublication>) =>
        assembleDiscoveryClassifications(page, fence, rows, publication(grants));
      const grants = new Map([
        [first, grant('FACET')],
        [intermediate, grant('FACET')],
        [root, grant('FACET', 'MATCH')],
      ]);
      const single = yield* build(grants);
      expect(single.public?.get(productId)?.ancestors.at(-1)).toMatchObject({
        ancestorRef: { resourceId: root },
        uses: ['FACET'],
        viaDirectCategories: [{ resourceId: first }],
      });
      const disjoint = new Map(grants).set(second, grant('MATCH'));
      expect((yield* Effect.flip(build(disjoint))).reason).toBe('PUBLIC_UNAVAILABLE');
      const overlap = new Map(grants).set(second, grant('FACET', 'MATCH'));
      expect((yield* Effect.flip(build(overlap))).reason).toBe('PUBLIC_UNAVAILABLE');
      const identical = yield* build(new Map(grants).set(second, grant('FACET')));
      const vias = [{ resourceId: first }, { resourceId: second }];
      expect(identical.public?.get(productId)?.ancestors.at(-1)).toMatchObject({
        ancestorRef: { resourceId: root },
        uses: ['FACET'],
        viaDirectCategories: vias,
      });
      const { owner } = yield* assembleDiscoveryClassifications(page, fence, rows);
      expect(owner.get(productId)?.ancestors.at(-1)).toMatchObject({
        ancestorRef: { resourceId: root },
        viaDirectCategories: vias,
      });
    }),
  );

  it.effect('expires even fully withheld classifications at the next pinned grant start', () =>
    Effect.gen(function* futureStart() {
      const start = DateTime.add(at, { minutes: 15 });
      const current = new Map([[second, grant('FACET')]]);
      for (const grants of [current, new Map<string, CategoryPublication>()]) {
        const withheld = yield* assembleDiscoveryClassifications(page, fence, rows, publication(grants, start));
        expect(withheld.public?.get(productId)?.ancestors).toEqual([]);
        expect(withheld.validUntil).toEqual(start);
      }
      const fresh = yield* assembleDiscoveryClassifications(
        page,
        fence,
        rows,
        publication(new Map(current).set(root, grant('FACET'))),
      );
      expect(fresh.public?.get(productId)?.ancestors).toMatchObject([{ ancestorRef: { resourceId: root } }]);
    }),
  );

  it.effect('bounds each Product independently without issuing partial classification facts', () =>
    Effect.gen(function* perProductLimit() {
      const full = singletons(productId, 4096);
      const fitting = yield* assembleDiscoveryClassifications(page, fence, [...full, ...singletons(emptyProduct, 1)]);
      expect(fitting.owner.get(productId)?.directCategories).toHaveLength(4096);
      expect(fitting.owner.get(emptyProduct)?.directCategories).toHaveLength(1);
      const mixed = [...full, ...singletons(emptyProduct, 4097)];
      const source = publication(new Map());
      const result = yield* assembleDiscoveryClassifications(page, fence, mixed, source);
      expect(result.oversizedProductIds).toEqual(new Set([emptyProduct]));
      expect(result.owner.has(emptyProduct)).toBe(false);
      expect(result.public?.has(emptyProduct)).toBe(false);
      expect(result.owner.get(productId)?.directCategories).toHaveLength(4096);
      expect(result.public?.has(productId)).toBe(true);
      expect((yield* Effect.flip(assembleDiscoveryClassifications(page, fence, mixed))).reason).toBe('OVERSIZE');

      const deep = Array.from({ length: 128 }, (_, index) => ({
        ...row(root, index === 0 ? root : uuid(200 + index), uuid(201 + index)),
        productId: emptyProduct,
      }));
      const depth = yield* assembleDiscoveryClassifications(page, fence, [anchor(productId), ...deep], source);
      expect(depth.oversizedProductIds).toEqual(new Set([emptyProduct]));
      expect(depth.owner.has(productId)).toBe(true);
      expect(depth.owner.has(emptyProduct)).toBe(false);
    }),
  );
});

/** One tenant-scoped fixture, rendered into each implementation's own source shape. */
const shared = {
  assignments: [
    { categoryId: first, productId },
    { categoryId: second, productId },
  ],
  categories: [
    { categoryId: root, lifecycleState: 'ACTIVE', parentCategoryId: null },
    { categoryId: intermediate, lifecycleState: 'ACTIVE', parentCategoryId: root },
    { categoryId: first, lifecycleState: 'ACTIVE', parentCategoryId: intermediate },
    { categoryId: second, lifecycleState: 'ACTIVE', parentCategoryId: root },
    { categoryId: uuid(11), lifecycleState: 'ACTIVE', parentCategoryId: null },
  ],
  products: [productId, emptyProduct],
} as const;
const categoryById = new Map(shared.categories.map((category) => [category.categoryId, category]));

/** D24 source: the fence-bracketed assignment and whole-hierarchy read. */
const d24Snapshot = (proof: Option.Option<typeof revision>): AssortmentClassificationBatchSnapshot => ({
  assignments: Option.isSome(proof) ? shared.assignments : [],
  categories: Option.isSome(proof) ? shared.categories : [],
  existingProductIds: new Set(shared.products),
  fence: proof,
});

/** D26 source: the bounded upward closure from each page assignment, as the closure statement walks it. */
const walk = (product: string, directId: string, nodeId: string): ReturnType<typeof row>[] => {
  const node = categoryById.get(nodeId);
  const parentId = node?.parentCategoryId ?? null;
  const lifecycle = node?.lifecycleState ?? null;
  const current = { ...row(directId, nodeId, parentId, lifecycle), productId: product };
  return lifecycle === 'ACTIVE' && parentId !== null ? [current, ...walk(product, directId, parentId)] : [current];
};
const d26Closure = shared.products.flatMap(
  (product): readonly (ReturnType<typeof anchor> | ReturnType<typeof row>)[] => {
    const directs = shared.assignments.filter((assignment) => assignment.productId === product);
    return directs.length === 0
      ? [anchor(product)]
      : directs.flatMap(({ categoryId }) => walk(product, categoryId, categoryId));
  },
);

interface CategoryRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}
interface SharedFacts {
  readonly ancestors: readonly (readonly [string, readonly string[]])[];
  readonly direct: readonly CategoryRef[];
}
const idsOf = (refs: readonly { readonly resourceId: string }[]) => refs.map(({ resourceId }) => resourceId).toSorted();
/** Full direct refs (tenant, owner, type and ID), ordered by resource ID. */
const refsOf = (refs: readonly CategoryRef[]) =>
  refs
    .map(({ moduleId, resourceId, resourceType, tenantId: refTenantId }) => ({
      moduleId,
      resourceId,
      resourceType,
      tenantId: refTenantId,
    }))
    .toSorted((left, right) => left.resourceId.localeCompare(right.resourceId));
const expectedRef = (resourceId: string): CategoryRef => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product-category',
  tenantId,
});

const observationOf = (response: AssortmentProductClassificationBatchV1Response) =>
  Effect.fromOption(response.operation === 'OBSERVE' ? Option.some(response.observation) : Option.none());

/** D24 reports one chain per referenced category; regroup it by the direct category it originates from. */
const d24ProductFacts = (
  product: AssortmentClassificationBatchObservationV1['products'][number],
): (readonly [string, SharedFacts])[] => {
  if (product.status !== 'CLASSIFIED') {
    return [];
  }
  const direct = refsOf(product.directCategories);
  const directIds = idsOf(direct);
  const chains = new Map(
    product.ancestries.map(({ ancestors, categoryRef }) => [categoryRef.resourceId, idsOf(ancestors)]),
  );
  const originating = (ancestorId: string) => directIds.filter((id) => chains.get(id)?.includes(ancestorId) === true);
  const ancestorIds = [...new Set(directIds.flatMap((id) => chains.get(id) ?? []))].toSorted();
  const ancestors = ancestorIds.map((ancestorId) => [ancestorId, originating(ancestorId)] as const);
  return [[product.productRef.resourceId, { ancestors, direct }]];
};
const d24Facts = (response: AssortmentProductClassificationBatchV1Response) =>
  observationOf(response).pipe(Effect.map(({ products }) => new Map(products.flatMap(d24ProductFacts))));

const d26Facts = (owner: ReadonlyMap<string, typeof AssortmentProductClassificationFactsV1Schema.Type>) =>
  new Map(
    [...owner].map(([id, facts]): readonly [string, SharedFacts] => [
      id,
      {
        ancestors: facts.ancestors
          .map(({ ancestorRef, viaDirectCategories }) => [ancestorRef.resourceId, idsOf(viaDirectCategories)] as const)
          .toSorted(([left], [right]) => left.localeCompare(right)),
        direct: refsOf(facts.directCategories),
      },
    ]),
  );

const observeD24 = (proof: Option.Option<typeof revision>) =>
  observeOrVerifyAssortmentProductClassificationBatchV1(
    { effectiveAt: at, operation: 'OBSERVE', productIds: [...shared.products] },
    tenantId,
    { read: () => Effect.succeed(d24Snapshot(proof)) },
  );

describe('Catalog D24 batch and D26 discovery classification share one fact set', () => {
  it.effect('derive the same direct refs, ancestors, originating directs and fence for ACTIVE Products', () =>
    Effect.gen(function* sameFacts() {
      const response = yield* observeD24(Option.some(revision));
      const observed = yield* observationOf(response);
      const discovery = yield* assembleDiscoveryClassifications(page, fence, d26Closure);
      expect(observed.classification).toMatchObject({ revision, state: 'PROVEN' });
      expect(discovery.revision).toEqual(revision);
      const owner = d26Facts(discovery.owner);
      expect(yield* d24Facts(response)).toEqual(owner);
      expect(owner.get(productId)).toEqual({
        ancestors: [
          [intermediate, [first]],
          [root, [first, second]],
        ],
        direct: [expectedRef(first), expectedRef(second)],
      });
      expect(owner.get(emptyProduct)).toEqual({ ancestors: [], direct: [] });
    }),
  );

  it.effect('never turns a missing fence into a proven empty classification', () =>
    Effect.gen(function* missingFence() {
      const observed = yield* observationOf(yield* observeD24(Option.none()));
      expect(observed.classification).toEqual({ state: 'UNPROVEN' });
      expect(observed.products.map(({ status }) => status)).toEqual(['UNAVAILABLE', 'UNAVAILABLE']);
      const refused = yield* Effect.flip(assembleDiscoveryClassifications(page, [], d26Closure));
      expect(refused.reason).toBe('MISSING_FENCE');
    }),
  );
});
