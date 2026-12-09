import { ProductSchema } from '@app/catalog-selection-contracts/product-current';
import { ProductDetailRequestSchema } from '@app/catalog-selection-contracts/product-detail';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope } from '@app/core-runtime';
import { admitCoreSearchStaffUnit, CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffUnitInput,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import type { InMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { BrandHistoryRequestSchema } from '../../shared/apis/brand-history.ts';
import { ProductCategoryHistoryRequestSchema } from '../../shared/apis/product-category-history.ts';
import { brandHistoryRead } from '../../src/api/brand-history.read.ts';
import { productCategoryHistoryRead } from '../../src/api/product-category-history.read.ts';
import { productDetailRead } from '../../src/api/product-detail.read.ts';
import type { CatalogPersistence } from '../../src/persistence/catalog-persistence.ts';
import type { CategoryMutationOutcome, CategoryPersistence } from '../../src/persistence/category-persistence.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import {
  catalogProductStaffIndex,
  CatalogStaffIndexRebuildRefused,
  rebuildCatalogStaffIndex,
} from '../../src/persistence/catalog-staff-index.ts';
import type { CatalogStaffIndexRecord, CatalogStaffIndexTransact } from '../../src/persistence/catalog-staff-index.ts';
import {
  indexCatalogProductCategoryWrites,
  indexCatalogProductWrites,
} from '../../src/persistence/catalog-staff-writes.ts';
import { productCategoryStaffIndexUnit } from '../../src/search/product-category.staff-index.ts';
import { productStaffIndexUnit } from '../../src/search/product.staff-index.ts';
import { catalogManifest } from '../../vertical.manifest.ts';
import { catalogRuntimeDeclaration } from '../../vertical.runtime-declaration.ts';

/*
 * OntOS Search adoption of the Catalog (F-3, F-4, F-8). Catalog records belong to their Tenant and
 * no legal entity, so the indexed Catalog units are tenant-scoped: Product and Product Category
 * entries carry no legal entity and a caller sees them exactly when the unit's LIST decision admits
 * the caller tenant-wide, from any company selection. Every Product and Category change writes its
 * entry through the staff writer of the changing transaction; a retirement removes it in the same
 * write, and a refused staff write fails the owner's change. A rebuild serves a new unit epoch.
 */

const { moduleId } = productStaffIndexUnit;
const byText = (left: string, right: string): number => left.localeCompare(right);

/** The registrations as the module exports them (`publicSurface.staffSearch`). */
const registrations = catalogManifest.publicSurface.staffSearch ?? [];
const registrationOf = (resourceType: string) => registrations.find(({ unit }) => unit.resourceType === resourceType);
const adoptionOf = (resourceType: string) => {
  const registration = registrationOf(resourceType);
  return registration === undefined ? undefined : admitCoreSearchStaffUnit(registration.declaration);
};

const indexedTypes = ['commerce.catalog.product', 'commerce.catalog.product-category'];
const blockedTypes = [
  'commerce.catalog.attribute-definition',
  'commerce.catalog.controlled-attribute-value',
  'commerce.catalog.product-type',
  'commerce.catalog.product-unit',
];
const exactReadOnlyTypes = ['commerce.catalog.package-definition', 'commerce.catalog.variant'];
const brandType = 'commerce.catalog.brand';
const unregisteredTypes = ['commerce.catalog.catalog-root', 'commerce.catalog.unit'];

const tenantId = '11111111-1111-4111-8111-111111111111';
const companyA = '33333333-3333-4333-8333-33333333333a';
const companyB = '33333333-3333-4333-8333-33333333333b';
const productId = '55555555-5555-4555-8555-555555555551';
const secondProductId = '55555555-5555-4555-8555-555555555552';
const categoryId = '66666666-6666-4666-8666-666666666661';
const variantId = '77777777-7777-4777-8777-777777777771';
const CONSUMER = 'ontos-search';
const SHELVES = 'Oak shelves';

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '44444444-4444-4444-8444-444444444441',
  authContextRef: 'better-auth-session:catalog-staff-search-test',
  authMethod: 'session',
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId,
});
/** Catalog Actions run in the tenant context: they forbid a company scope. */
const scope: OperationalScope = { ...principal, correlationId: 'catalog-staff-search-test' };
/** The scope of a caller who selected one company. */
const companyScope = (legalEntityId: string): OperationalScope => ({ ...scope, legalEntityId });

const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'secondary', typo: true, weightClass: 'B' },
    { key: 'body', typo: false, weightClass: 'C' },
  ],
});
const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
const lexicalScopeInput = {
  actualLanguage: 'cs',
  consumer: CONSUMER,
  consumerScope: 'staff-corpus',
  tenantId,
} as const;
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeInput);
const binding: CoreSearchStructuredBinding = {
  fingerprint: profileFingerprint,
  lexicalScope,
  profile,
  slicePin: coreSearchStableJson(lexicalScope),
};
const corpusUnit = {
  moduleId: CONSUMER,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: CONSUMER },
  resourceType: 'ontos-search.entry',
  tenantId,
} as const;

/** The in-memory staff corpus provisioned with exactly the Catalog's registrations. */
const makeCorpus = (units: typeof registrations = registrations) =>
  makeInMemoryCoreSearchStaffCorpus({
    binding,
    corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusUnit),
    units,
  });

/** The staff writers composition binds to the Catalog, answering the corpus writer for every transaction. */
const writersOf = (corpus: InMemoryCoreSearchStaffCorpus) =>
  Layer.succeed(CoreSearchStaffWriters, { forTransaction: () => Effect.succeed(corpus.writer(moduleId)) });

/** The owner business transaction; the in-memory writers need only its scope. */
const transaction: CoreSearchStaffWriterTransaction = {
  invoke: () => Effect.die('The Catalog staff writes invoke no routine of their own'),
  scope: { tenantId },
};

const everyRow = { groups: [] };
/** A caller whose LIST decision of a unit admits it tenant-wide, or only in company A. */
const callerOf = (tenantWide: boolean, units: readonly CoreSearchStaffUnitInput[]): CoreSearchStaffAuthorization => ({
  units: units.map((unit) => ({
    hiddenTitle: false,
    hiddenWeightClasses: [],
    legalEntityIds: tenantWide ? [] : [companyA],
    predicate: everyRow,
    tenantWide,
    unit,
  })),
});
const tenantWideCaller = callerOf(true, [productStaffIndexUnit, productCategoryStaffIndexUnit]);

const browse: CoreSearchStructuredPageRequestInput = {
  binding: 'catalog-staff-search-test',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusUnit,
};
const textQuery = (query: string): CoreSearchStructuredPageRequestInput => ({
  ...browse,
  lexical: {
    query,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: lexicalScopeInput,
      slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
    } satisfies LexicalRequestInput,
  },
});
const hitIds = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

const productRef = (id: string) => ({
  moduleId,
  resourceId: id,
  resourceType: productStaffIndexUnit.resourceType,
  tenantId,
});
const decodeProduct = Schema.decodeUnknownSync(ProductSchema);
const productAt = (input: {
  readonly description: string;
  readonly id?: string;
  readonly lifecycle: 'ACTIVE' | 'DRAFT' | 'RETIRED';
  readonly name: string;
  readonly revision: number;
}) =>
  decodeProduct({
    catalogReady: input.lifecycle === 'ACTIVE',
    createdAt: '2026-01-01T00:00:00.000Z',
    description: input.description,
    lifecycle: input.lifecycle,
    name: input.name,
    productRef: productRef(input.id ?? productId),
    revision: input.revision,
    updatedAt: '2026-01-01T00:00:00.000Z',
    variants: [
      {
        lifecycle: 'ACTIVE',
        productRef: productRef(input.id ?? productId),
        variantId,
        variantRef: { moduleId, resourceId: variantId, resourceType: 'commerce.catalog.variant', tenantId },
      },
    ],
  });

const OAK = 'Solid oak wall shelving';
const unexpected = () => Effect.die('Unexpected Catalog persistence call');
const productPersistence = (overrides: Partial<CatalogPersistence>): CatalogPersistence => ({
  correct: unexpected,
  create: unexpected,
  getCreatedByInvocation: unexpected,
  getCurrent: unexpected,
  getHistory: unexpected,
  reactivate: unexpected,
  recoverCreateProduct: unexpected,
  recoverUpdateProduct: unexpected,
  retire: unexpected,
  update: unexpected,
  ...overrides,
});
const actionInput = {
  actionInvocationId: '88888888-8888-4888-8888-888888888881',
  expectedRevision: 1,
  principalId: principal.principalId,
  productId,
  reason: 'Catalog maintenance',
  tenantId,
};

const createInput = {
  ...actionInput,
  description: OAK,
  name: SHELVES,
  reason: 'New shelving range',
  variantId,
};
/** The owner transaction opener of a rebuild: every page runs on the one owner transaction of the test. */
const transact: CatalogStaffIndexTransact<never, CoreSearchStaffWriterTransaction> = (_scope, work) =>
  work(transaction);

const category = (name: string, revision: number, lifecycle: 'ACTIVE' | 'RETIRED' = 'ACTIVE') => ({
  categoryRef: {
    moduleId: productCategoryStaffIndexUnit.moduleId,
    resourceId: categoryId,
    resourceType: productCategoryStaffIndexUnit.resourceType,
    tenantId,
  },
  lifecycle,
  name,
  revision,
});
const categoryPersistence = (outcome: CategoryMutationOutcome): CategoryPersistence => ({
  addAssignment: unexpected,
  createCategory: () => Effect.succeed(outcome),
  moveCategory: () => Effect.succeed(outcome),
  removeAssignment: unexpected,
  renameCategory: () => Effect.succeed(outcome),
  retireCategory: () => Effect.succeed(outcome),
});
const categoryInput = {
  actionInvocationId: '88888888-8888-4888-8888-888888888882',
  categoryId,
  expectedRevision: 1,
  name: 'Shelving',
  principalId: principal.principalId,
  reason: 'Catalog maintenance',
  tenantId,
};

describe('Catalog OntOS Search adoption', () => {
  it('registers every Catalog record unit with its company scope and its adoption', () => {
    const declared = catalogManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted(byText);
    const registered = registrations.map(({ unit }) => unit.resourceType).toSorted(byText);
    expect([...registered, ...unregisteredTypes].toSorted(byText)).toEqual(declared);
    for (const { unit } of registrations) {
      expect(unit).toEqual({ moduleId, resourceType: unit.resourceType, writerModuleKey: moduleId });
    }
    for (const resourceType of indexedTypes) {
      expect(registrationOf(resourceType)?.declaration).toMatchObject({
        dimensions: ['record-key'],
        legalEntityScope: 'forbidden',
        searchable: true,
      });
      expect(adoptionOf(resourceType)).toEqual({ kind: 'indexed' });
    }
    expect(registrationOf(productStaffIndexUnit.resourceType)?.fields).toEqual({
      body: ['description'],
      identifiers: [],
      secondary: [],
      title: 'name',
    });
    expect(registrationOf(brandType)?.declaration.legalEntityScope).toBe('required');
    expect(adoptionOf(brandType)).toEqual({
      kind: 'exact-lookup-only',
      reason: 'Core Access does not evaluate the visibility dimension every-legal-entity',
    });
    for (const resourceType of blockedTypes) {
      expect(adoptionOf(resourceType)).toEqual({
        kind: 'blocked',
        reason: 'Core Access does not evaluate the visibility dimension no-governed-staff-read',
      });
    }
    for (const resourceType of exactReadOnlyTypes) {
      expect(registrationOf(resourceType)?.declaration).toMatchObject({ exactLookup: true, searchable: false });
      expect(adoptionOf(resourceType)).toEqual({ kind: 'nothing-to-search' });
    }
  });

  it('opens each searchable unit through a governed tenant-wide or company Catalog read of one record', () => {
    const api = Object.keys(catalogRuntimeDeclaration.manifest.publicSurface.api);
    const carriers = [
      {
        apiKey: 'product-detail',
        read: productDetailRead.descriptor,
        request: ProductDetailRequestSchema,
        scope: 'forbidden',
      },
      {
        apiKey: 'product-category-history',
        read: productCategoryHistoryRead.descriptor,
        request: ProductCategoryHistoryRequestSchema,
        scope: 'forbidden',
      },
      {
        apiKey: 'brand-history',
        read: brandHistoryRead.descriptor,
        request: BrandHistoryRequestSchema,
        scope: 'required',
      },
    ];
    for (const { apiKey, read, request, scope: legalEntityScope } of carriers) {
      expect(api).toContain(apiKey);
      expect(read.owningModuleKey).toBe(moduleId);
      expect(read.legalEntityScope).toBe(legalEntityScope);
      expect(read.accessDeclaration?.selectors).toEqual([]);
      expect(read.inputSchema).toBe(request);
    }
  });

  it.effect('writes a created and changed Product without a legal entity, seen tenant-wide from every company', () =>
    Effect.gen(function* productWrites() {
      const corpus = yield* makeCorpus();
      yield* corpus.writer(moduleId).changeEpoch({ kind: 'begin', unit: productStaffIndexUnit }, scope);
      yield* corpus
        .writer(moduleId)
        .changeEpoch({ expectedEpoch: '0', kind: 'flip', nextEpoch: '1', unit: productStaffIndexUnit }, scope);
      const created = productAt({
        description: 'Solid oak wall shelving',
        lifecycle: 'DRAFT',
        name: SHELVES,
        revision: 1,
      });
      const updated = productAt({ description: 'Walnut', lifecycle: 'ACTIVE', name: 'Walnut shelves', revision: 2 });
      const persistence = yield* indexCatalogProductWrites(
        productPersistence({
          create: () => Effect.succeed({ _tag: 'created', product: created, variantId }),
          update: () => Effect.succeed({ _tag: 'updated', changed: true, product: updated }),
        }),
        transaction,
        scope,
      ).pipe(Effect.provide(writersOf(corpus)));

      yield* persistence.create(createInput);
      expect(hitIds(yield* corpus.queryPage(textQuery('oak'), tenantWideCaller, scope))).toEqual([productId]);
      // A company-selected caller sees the tenant-scoped entry when the unit's decision is tenant-wide.
      expect(hitIds(yield* corpus.queryPage(textQuery('oak'), tenantWideCaller, companyScope(companyB)))).toEqual([
        productId,
      ]);
      // A decision that admits the caller only in a company never admits an entry without one.
      const companyOnly = callerOf(false, [productStaffIndexUnit]);
      expect(hitIds(yield* corpus.queryPage(browse, companyOnly, companyScope(companyA)))).toEqual([]);

      yield* persistence.update({ ...actionInput, activateVariantId: variantId, targetLifecycle: 'ACTIVE' });
      expect(hitIds(yield* corpus.queryPage(textQuery('oak'), tenantWideCaller, scope))).toEqual([]);
      expect(hitIds(yield* corpus.queryPage(textQuery('walnut'), tenantWideCaller, scope))).toEqual([productId]);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('removes a retired Product in the retiring write and restores it on reactivation', () =>
    Effect.gen(function* productRetirement() {
      const corpus = yield* makeCorpus();
      const writer = corpus.writer(moduleId);
      yield* writer.changeEpoch({ kind: 'begin', unit: productStaffIndexUnit }, scope);
      yield* writer.changeEpoch(
        { expectedEpoch: '0', kind: 'flip', nextEpoch: '1', unit: productStaffIndexUnit },
        scope,
      );
      const persistence = yield* indexCatalogProductWrites(
        productPersistence({
          correct: () =>
            Effect.succeed({
              _tag: 'corrected',
              changed: true,
              product: productAt({ description: OAK, lifecycle: 'ACTIVE', name: SHELVES, revision: 1 }),
            }),
          reactivate: () =>
            Effect.succeed({
              _tag: 'reactivated',
              product: productAt({ description: OAK, lifecycle: 'ACTIVE', name: SHELVES, revision: 3 }),
            }),
          retire: () =>
            Effect.succeed({
              _tag: 'retired',
              product: productAt({ description: OAK, lifecycle: 'RETIRED', name: SHELVES, revision: 2 }),
            }),
        }),
        transaction,
        scope,
      ).pipe(Effect.provide(writersOf(corpus)));

      yield* persistence.correct({ ...actionInput, description: OAK, evidenceRefs: [], name: SHELVES });
      expect(hitIds(yield* corpus.queryPage(browse, tenantWideCaller, scope))).toEqual([productId]);
      yield* persistence.retire({ ...actionInput, effectiveAt: new Date('2026-02-01T00:00:00.000Z') });
      expect(hitIds(yield* corpus.queryPage(browse, tenantWideCaller, scope))).toEqual([]);
      yield* persistence.reactivate(actionInput);
      expect(hitIds(yield* corpus.queryPage(browse, tenantWideCaller, scope))).toEqual([productId]);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('fails the owner change when the staff write is refused, so facts and corpus never diverge', () =>
    Effect.gen(function* refusedWrite() {
      // A corpus without the Catalog units: Core has not provisioned them for this tenant.
      const unprovisioned = yield* makeCorpus([]);
      const created = productAt({ description: OAK, lifecycle: 'DRAFT', name: SHELVES, revision: 1 });
      const persistence = yield* indexCatalogProductWrites(
        productPersistence({ create: () => Effect.succeed({ _tag: 'created', product: created, variantId }) }),
        transaction,
        scope,
      ).pipe(Effect.provide(writersOf(unprovisioned)));
      const failure = yield* Effect.flip(persistence.create(createInput));
      expect(Schema.is(CatalogPersistenceUnavailable)(failure)).toBe(true);
      expect(failure.reason).toBe('The Catalog staff search entry was not written');
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('writes Product Category changes and removes a retired Category', () =>
    Effect.gen(function* categoryWrites() {
      const corpus = yield* makeCorpus();
      const writer = corpus.writer(moduleId);
      yield* writer.changeEpoch({ kind: 'begin', unit: productCategoryStaffIndexUnit }, scope);
      yield* writer.changeEpoch(
        { expectedEpoch: '0', kind: 'flip', nextEpoch: '1', unit: productCategoryStaffIndexUnit },
        scope,
      );
      const run = (outcome: CategoryMutationOutcome) =>
        indexCatalogProductCategoryWrites(categoryPersistence(outcome), transaction, scope).pipe(
          Effect.provide(writersOf(corpus)),
        );
      const created = yield* run({
        _tag: 'created',
        category: category('Shelving', 1),
        changed: true,
        hierarchyRevision: 1,
      });
      yield* created.createCategory(categoryInput);
      expect(hitIds(yield* corpus.queryPage(textQuery('shelving'), tenantWideCaller, scope))).toEqual([categoryId]);

      const unchanged = yield* run({
        _tag: 'renamed',
        category: category('Racks', 2),
        changed: false,
        hierarchyRevision: 1,
      });
      yield* unchanged.renameCategory({ ...categoryInput, name: 'Racks' });
      expect(hitIds(yield* corpus.queryPage(textQuery('shelving'), tenantWideCaller, scope))).toEqual([categoryId]);

      const renamed = yield* run({
        _tag: 'renamed',
        category: category('Racks', 2),
        changed: true,
        hierarchyRevision: 2,
      });
      yield* renamed.renameCategory({ ...categoryInput, name: 'Racks' });
      expect(hitIds(yield* corpus.queryPage(textQuery('racks'), tenantWideCaller, scope))).toEqual([categoryId]);

      const retired = yield* run({
        _tag: 'retired',
        category: category('Racks', 3, 'RETIRED'),
        changed: true,
        hierarchyRevision: 3,
      });
      yield* retired.retireCategory({ ...categoryInput, expectedRevision: 2 });
      expect(hitIds(yield* corpus.queryPage(browse, tenantWideCaller, scope))).toEqual([]);
    }),
  );

  it.effect('rebuilds the Product unit into a new epoch from the owner and serves it by compare-and-set', () =>
    Effect.gen(function* rebuild() {
      const corpus = yield* makeCorpus();
      const records: readonly CatalogStaffIndexRecord[] = [
        { body: 'Solid oak', live: true, resourceId: productId, title: SHELVES, version: 4 },
        { body: null, live: false, resourceId: secondProductId, title: 'Retired rack', version: 2 },
      ];
      const pages: (string | null)[] = [];
      const served = yield* rebuildCatalogStaffIndex({
        page: (_transaction, after, limit) =>
          Effect.sync(() => {
            pages.push(after);
            return records.filter(({ resourceId }) => after === null || resourceId > after).slice(0, limit);
          }),
        pageSize: 1,
        scope,
        transact,
        unit: catalogProductStaffIndex,
      }).pipe(Effect.provide(writersOf(corpus)));
      expect(served.servingEpoch).toBe('1');
      expect(pages).toEqual([null, productId, secondProductId]);
      expect(hitIds(yield* corpus.queryPage(browse, tenantWideCaller, scope))).toEqual([productId]);

      const refused = yield* Effect.flip(
        rebuildCatalogStaffIndex({
          page: () => Effect.succeed(records),
          scope: companyScope(companyA),
          transact,
          unit: catalogProductStaffIndex,
        }).pipe(Effect.provide(writersOf(corpus))),
      );
      expect(Schema.is(CatalogStaffIndexRebuildRefused)(refused)).toBe(true);
    }),
  );
});
