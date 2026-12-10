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
  CATEGORY_NODE_BATCH,
  assembleDiscoveryClassifications,
  catalogSearchCategoryNodeStatement,
  catalogSearchClassificationStatements,
  DiscoveryClassificationUnavailable,
  readCatalogSearchClassificationClosure,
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
  it('locks the paired tenant fence separately and reads assignments and hierarchy batches without a logical cap', () => {
    const dialect = new PgDialect();
    const statements = catalogSearchClassificationStatements(page);
    expect(dialect.sqlToQuery(statements.fence)).toMatchObject({
      params: [tenantId],
      sql: expect.stringMatching(/where tenant_id = .* for share/u),
    });
    const direct = dialect.sqlToQuery(statements.direct);
    expect(direct).toMatchObject({ params: [page.productIds, tenantId, 'ACTIVE'] });
    expect(direct.sql).toMatch(
      /join "catalog"\."products" p on \(p.tenant_id, p.product_id\) = \(\$2::uuid, page.product_id\)/u,
    );
    const nodes = dialect.sqlToQuery(catalogSearchCategoryNodeStatement(tenantId, [first, root]));
    expect(nodes.params).toEqual([[first, root], tenantId]);
    for (const statement of [direct.sql, nodes.sql]) {
      expect(statement).not.toMatch(/\b(?:limit|recursive)\b/iu);
    }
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
      // A common ancestor reached through a FACET-only child and a MATCH-only child: each use stays on its own
      // path, so FACET is never reachable through the MATCH child and MATCH never through the FACET child.
      const disjoint = new Map(grants).set(second, grant('MATCH'));
      const rootGroups = (published: Effect.Success<ReturnType<typeof build>>) =>
        (published.public?.get(productId)?.ancestors ?? [])
          .filter(({ ancestorRef }) => ancestorRef.resourceId === root)
          .map(({ uses, viaDirectCategories }) => ({
            uses,
            vias: viaDirectCategories.map(({ resourceId }) => resourceId),
          }));
      const split = rootGroups(yield* build(disjoint));
      expect(split).toEqual([
        { uses: ['FACET'], vias: [first] },
        { uses: ['MATCH'], vias: [second] },
      ]);
      expect(split.some(({ uses, vias }) => uses.includes('FACET') && vias.includes(second))).toBe(false);
      expect(split.some(({ uses, vias }) => uses.includes('MATCH') && vias.includes(first))).toBe(false);
      // A label granted for MATCH only travels with the MATCH path: the FACET path never borrows it.
      const matchLabel = Schema.decodeUnknownSync(CatalogSearchGrantedTextSchema)(
        { locale: 'cs', revision: 3, text: 'Kořen', uses: ['MATCH'] },
        CATALOG_SEARCH_PARSE_OPTIONS,
      );
      const labelled = new Map(disjoint).set(root, { ...grant('FACET', 'MATCH'), label: matchLabel });
      const labelledRoot = (yield* build(labelled)).public
        ?.get(productId)
        ?.ancestors.filter(({ ancestorRef }) => ancestorRef.resourceId === root);
      expect(
        labelledRoot?.map(({ label, uses, viaDirectCategories }) => ({
          label: label?.uses ?? null,
          uses,
          vias: viaDirectCategories.map(({ resourceId }) => resourceId),
        })),
      ).toEqual([
        { label: null, uses: ['FACET'], vias: [first] },
        { label: ['MATCH'], uses: ['MATCH'], vias: [second] },
      ]);
      const overlap = new Map(grants).set(second, grant('FACET', 'MATCH'));
      expect(rootGroups(yield* build(overlap))).toEqual([
        { uses: ['FACET', 'MATCH'], vias: [second] },
        { uses: ['FACET'], vias: [first] },
      ]);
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

  it.effect('assembles any number of direct categories per Product without a logical refusal', () =>
    Effect.gen(function* noLogicalLimit() {
      const wide = [...singletons(productId, 4097), ...singletons(emptyProduct, 1)];
      const owner = yield* assembleDiscoveryClassifications(page, fence, wide);
      expect(owner.owner.get(productId)?.directCategories).toHaveLength(4097);
      const published = yield* assembleDiscoveryClassifications(page, fence, wide, publication(new Map()));
      expect(published.owner.get(productId)?.directCategories).toHaveLength(4097);
      expect(published.public?.has(productId)).toBe(true);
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

/** A Catalog hierarchy and assignments in memory, answering the walker's statements as PostgreSQL would. */
interface Hierarchy {
  readonly assignments: ReadonlyMap<string, readonly string[]>;
  readonly categories: ReadonlyMap<string, { readonly lifecycle: string; readonly parentId: string | null }>;
}
const ParamsSchema = Schema.Tuple([Schema.Array(Schema.String), Schema.String]);
const directRowsOf = (hierarchy: Hierarchy, productIds: readonly string[]) =>
  productIds.flatMap((product) => {
    const direct = hierarchy.assignments.get(product) ?? [];
    const directIds: readonly (string | null)[] = direct.length === 0 ? [null] : direct;
    return directIds.map((directId) => ({ directId, productId: product, productLifecycle: 'ACTIVE' }));
  });
const nodeRowsOf = (hierarchy: Hierarchy, categoryIds: readonly string[]) =>
  categoryIds.map((categoryId) => {
    const category = hierarchy.categories.get(categoryId);
    return { categoryId, lifecycle: category?.lifecycle ?? null, parentId: category?.parentId ?? null };
  });
const walkInMemory = (hierarchy: Hierarchy, productIds: readonly string[]) => {
  const batches: number[] = [];
  const dialect = new PgDialect();
  const closure = readCatalogSearchClassificationClosure({ productIds, tenantId }, (statement, family) =>
    Effect.sync(() => {
      if (family === 'classifications.direct') {
        return directRowsOf(hierarchy, productIds);
      }
      const [categoryIds] = Schema.decodeUnknownSync(ParamsSchema)(dialect.sqlToQuery(statement).params);
      batches.push(categoryIds.length);
      return nodeRowsOf(hierarchy, categoryIds);
    }),
  );
  return closure.pipe(Effect.map((closureRows) => ({ batches, closureRows })));
};
const chain = (length: number, prefix: number) =>
  Array.from({ length }, (_, index) => uuid(prefix + index)).map(
    (id, index, ids) => [id, { lifecycle: 'ACTIVE', parentId: ids[index + 1] ?? null }] as const,
  );

describe('Catalog discovery classification walk', () => {
  it.effect('assembles a 129-node hierarchy completely for the owner and the public build', () =>
    Effect.gen(function* deepHierarchy() {
      const nodes = chain(129, 5000);
      const leaf = uuid(5000);
      const hierarchy: Hierarchy = { assignments: new Map([[productId, [leaf]]]), categories: new Map(nodes) };
      const { batches, closureRows } = yield* walkInMemory(hierarchy, [productId]);
      expect(batches.every((size) => size <= CATEGORY_NODE_BATCH)).toBe(true);
      const { owner } = yield* assembleDiscoveryClassifications(
        { productIds: [productId], tenantId },
        fence,
        closureRows,
      );
      expect(owner.get(productId)?.ancestors).toHaveLength(128);
      const grants = new Map(nodes.map(([id]) => [id, grant('FACET')] as const));
      const published = yield* assembleDiscoveryClassifications(
        { productIds: [productId], tenantId },
        fence,
        closureRows,
        publication(grants),
      );
      expect(published.public?.get(productId)?.ancestors).toHaveLength(128);
    }),
  );

  it.effect('assembles more than 4,096 path incidences in bounded hierarchy batches', () =>
    Effect.gen(function* widePaths() {
      // 70 direct categories, each on its own 70-deep path: 4,900 path incidences for one Product.
      const paths = Array.from({ length: 70 }, (_, index) => chain(70, 10_000 + index * 100));
      const hierarchy: Hierarchy = {
        assignments: new Map([[productId, paths.map((_, index) => uuid(10_000 + index * 100))]]),
        categories: new Map(paths.flat()),
      };
      const { batches, closureRows } = yield* walkInMemory(hierarchy, [productId]);
      expect(closureRows).toHaveLength(4900);
      expect(batches.every((size) => size <= CATEGORY_NODE_BATCH)).toBe(true);
      expect(batches.reduce((sum, size) => sum + size, 0)).toBe(4900);
      const { owner } = yield* assembleDiscoveryClassifications(
        { productIds: [productId], tenantId },
        fence,
        closureRows,
      );
      expect(owner.get(productId)?.directCategories).toHaveLength(70);
      expect(owner.get(productId)?.ancestors).toHaveLength(70 * 69);
    }),
  );

  it.effect('reads each category once and refuses a cycle and a missing parent', () =>
    Effect.gen(function* refusals() {
      const cyclic: Hierarchy = {
        assignments: new Map([[productId, [first]]]),
        categories: new Map([
          [first, { lifecycle: 'ACTIVE', parentId: root }],
          [root, { lifecycle: 'ACTIVE', parentId: first }],
        ]),
      };
      const cycle = yield* walkInMemory(cyclic, [productId]);
      expect(cycle.batches).toEqual([1, 1]);
      const cycleFailure = yield* Effect.flip(
        assembleDiscoveryClassifications({ productIds: [productId], tenantId }, fence, cycle.closureRows),
      );
      expect(cycleFailure.reason).toBe('CYCLE');
      const orphaned: Hierarchy = {
        assignments: new Map([[productId, [first]]]),
        categories: new Map([[first, { lifecycle: 'ACTIVE', parentId: root }]]),
      };
      const orphan = yield* walkInMemory(orphaned, [productId]);
      const orphanFailure = yield* Effect.flip(
        assembleDiscoveryClassifications({ productIds: [productId], tenantId }, fence, orphan.closureRows),
      );
      expect(orphanFailure.reason).toBe('ORPHAN');
    }),
  );
});
