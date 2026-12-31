import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding } from '@app/core-runtime';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  coreSearchStaffRegistrationFingerprint,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffUnitInput,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPage } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { and, eq, sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  catalogRelations,
  commercialSkuReservations,
  packageContentRevisions,
  packageDefinitions,
  packageOptionRoleRevisions,
  productUnits,
  productVariantAxisEvents,
  products,
  productVariants,
  sellableStaffEntryRevisions,
} from '../../src/database/schema.ts';
import type { CatalogTransaction } from '../../src/database/types.ts';
import { localizedProductFactsPersistenceForScope } from '../../src/persistence/localized-product-facts-persistence.ts';
import { SkuPersistenceUnavailable, skuPersistenceForScope } from '../../src/persistence/sku-persistence.ts';
import { variantPersistenceForScope } from '../../src/persistence/variant-persistence.ts';
import { packageDefinitionStaffIndexUnit } from '../../src/search/package-definition.staff-index.ts';
import { variantStaffIndexUnit } from '../../src/search/variant.staff-index.ts';
import { catalogManifest } from '../../vertical.manifest.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * The Variant and Package Definition units of the OntOS Search staff corpus on real PostgreSQL. Every change below runs
 * the real Catalog persistence in a Catalog transaction and writes the record's staff entry in that same transaction
 * (its staff entry revision raised under its row lock, its names and codes read by the owner statements). The staff
 * writer is Core's in-memory staff corpus (the oracle of the Core definer routines, whose own PostgreSQL behaviour Core
 * tests), bound to Catalog and admitting exactly the manifest's units. A caller granted the record's detail read finds
 * it by text, by a typed prefix and by its exact code; a caller without the grant finds nothing and gets no count.
 */

const tenantId = randomUUID();
const principalId = randomUUID();
const productId = randomUUID();
const variantA = randomUUID();
const variantB = randomUUID();
const packageId = randomUUID();
const unitId = randomUUID();
const observedAt = new Date('2020-01-01T00:00:00.000Z');
const STAFF_CONSUMER = 'ontos-search';
const MODULE = 'commerce.catalog';

const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:sellable-staff-index-test:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'sellable-staff-index-test',
};

const registrations = projectOntosStaffSearchRegistrations(catalogManifest) ?? [];
const registrationOf = (unit: CoreSearchStaffUnitInput) => {
  const registration = registrations.find(({ unit: registered }) => registered.resourceType === unit.resourceType);
  if (registration?.listRead === undefined) {
    throw new Error(`Catalog registers ${unit.resourceType} without its governed detail read`);
  }
  return registration;
};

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
  consumer: STAFF_CONSUMER,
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
const corpusInput = {
  moduleId: STAFF_CONSUMER,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: STAFF_CONSUMER },
  resourceType: 'ontos-search.entry',
  tenantId,
} as const;
const staffCorpusUnit = Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput);

/** A staff caller granted the Variant and Package Definition detail reads tenant-wide. */
const granted: CoreSearchStaffAuthorization = {
  units: [variantStaffIndexUnit, packageDefinitionStaffIndexUnit].map((unit) => ({
    hiddenTitle: false,
    hiddenWeightClasses: [],
    legalEntityIds: [],
    predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
    registrationFingerprint: coreSearchStaffRegistrationFingerprint(registrationOf(unit), profileFingerprint),
    tenantWide: true,
    unit,
  })),
};
/** A staff caller holding neither grant. */
const ungranted: CoreSearchStaffAuthorization = { units: [] };

/** One OntOS Search request as the Shell sends it: the query as text (with typed prefixes) and as an exact code. */
const request = (query: string) => ({
  binding: 'sellable-staff-index-postgres',
  codes: { compatibility: 'strict' as const, prefix: false, probes: [query] as const },
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  lexical: {
    query,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: true, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: lexicalScopeInput,
      slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
    } satisfies LexicalRequestInput,
  },
  order: { kind: 'name' as const },
  pageSize: 10,
  profileFingerprint,
  unit: corpusInput,
});
const hitIds = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId).toSorted();

const evidence = {
  evidenceRefs: ['sellable-staff-index-test:source'],
  principalId,
  reason: 'Verified catalog code',
};
const variantTarget = (variantId: string) => ({ kind: 'VARIANT' as const, tenantId, variantId });
const packageTarget = { kind: 'PACKAGE_OPTION' as const, packageDefinitionId: packageId, tenantId };
const productRef = Schema.decodeUnknownSync(ProductRefSchema)({
  moduleId: MODULE,
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const variantRefOf = (variantId: string) =>
  Schema.decodeUnknownSync(VariantRefSchema)({
    moduleId: MODULE,
    resourceId: variantId,
    resourceType: 'commerce.catalog.variant',
    tenantId,
  });

/** The real SKU persistence of one test transaction. */
// @ts-expect-error The test transaction lacks only Core's private scope brand.
const sku = (transaction: CatalogTransaction) => skuPersistenceForScope(transaction, scope);

it.live('Variant and Package Definition changes write their staff entries in their own PostgreSQL transaction', () =>
  Effect.scoped(
    Effect.gen(function* sellableStaffIndexPostgres() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, catalogRelations);
      const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
        binding,
        corpus: staffCorpusUnit,
        units: registrations,
      });
      const writer = corpus.writer(MODULE);
      const writers: CoreSearchStaffWritersService = { forTransaction: () => Effect.succeed(writer) };
      // A corpus Core never provisioned for Catalog refuses every write.
      const unprovisioned = yield* makeInMemoryCoreSearchStaffCorpus({ binding, corpus: staffCorpusUnit, units: [] });
      const refusing: CoreSearchStaffWritersService = {
        forTransaction: () => Effect.succeed(unprovisioned.writer(MODULE)),
      };

      /** One Catalog change in one tenant transaction, with the staff writers of that transaction. */
      const change = <Value, Failure>(
        operation: (transaction: CatalogTransaction) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
        staffWriters: CoreSearchStaffWritersService = writers,
      ) =>
        runtime.transaction((transaction) =>
          Effect.gen(function* catalogChange() {
            yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
            return yield* operation(transaction).pipe(Effect.provideService(CoreSearchStaffWriters, staffWriters));
          }),
        );
      const search = (query: string, caller: CoreSearchStaffAuthorization = granted) =>
        corpus.queryPage(request(query), caller, scope);
      const entryRevision = (variantId: string) =>
        admin
          .select({ revision: sellableStaffEntryRevisions.revision })
          .from(sellableStaffEntryRevisions)
          .where(
            and(
              eq(sellableStaffEntryRevisions.tenantId, tenantId),
              eq(sellableStaffEntryRevisions.resourceKind, 'VARIANT'),
              eq(sellableStaffEntryRevisions.resourceId, variantId),
            ),
          )
          .pipe(Effect.map(([row]) => row?.revision));

      yield* admin.insert(products).values({
        createdByActionInvocationId: randomUUID(),
        createdByPrincipalId: principalId,
        lifecycleState: 'ACTIVE',
        productId,
        tenantId,
      });
      yield* admin.insert(productVariantAxisEvents).values({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        attributeDefinitionIds: [],
        axisRevision: 1,
        evidenceRefs: ['sellable-staff-index-test:source'],
        productId,
        reason: 'Test fixture',
        tenantId,
      });
      yield* admin.insert(productVariants).values(
        [variantA, variantB].map((variantId, index) => ({
          combinationAxisRevision: 1,
          combinationKey: String(index + 1).repeat(64),
          createdByActionInvocationId: randomUUID(),
          createdByPrincipalId: principalId,
          lifecycleState: 'ACTIVE',
          productId,
          tenantId,
          variantId,
        })),
      );
      yield* admin.insert(productUnits).values({
        code: 'KS',
        currentRuleRevision: 1,
        label: 'Kus',
        lifecycleState: 'ACTIVE',
        tenantId,
        unitId,
      });
      yield* admin.insert(packageDefinitions).values({
        createdByActionInvocationId: randomUUID(),
        createdByPrincipalId: principalId,
        currentOptionRevision: 1,
        currentRevision: 1,
        lifecycleState: 'ACTIVE',
        optionState: 'ACTIVE',
        packageDefinitionId: packageId,
        productId,
        tenantId,
        variantId: variantA,
      });
      yield* admin.insert(packageContentRevisions).values({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        amount: '48',
        effectiveAt: observedAt,
        evidenceRefs: ['sellable-staff-index-test:source'],
        lifecycleState: 'ACTIVE',
        packageDefinitionId: packageId,
        productId,
        reason: 'Test fixture',
        revision: 1,
        tenantId,
        unitResourceId: unitId,
        unitResourceType: 'commerce.catalog.product-unit',
        variantId: variantA,
      });
      yield* admin.insert(packageOptionRoleRevisions).values({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        contentRevision: 1,
        effectiveAt: observedAt,
        evidenceRefs: ['sellable-staff-index-test:source'],
        independentlyRequested: true,
        looseUnitsSubstitutable: false,
        packageDefinitionId: packageId,
        productId,
        revision: 1,
        state: 'ACTIVE',
        tenantId,
        validationReason: 'Independent package option',
        variantId: variantA,
      });

      // Core serves both units (an empty first build): live writes reach them from now on.
      for (const unit of [variantStaffIndexUnit, packageDefinitionStaffIndexUnit]) {
        const opened = yield* writer.changeEpoch({ kind: 'begin-first', unit }, scope);
        if (opened.buildingEpoch !== undefined) {
          yield* writer.changeEpoch(
            { expectedEpoch: opened.servingEpoch, kind: 'flip', nextEpoch: opened.buildingEpoch, unit },
            scope,
          );
        }
      }

      // A SKU assigned to a Variant is found in the same transaction that assigned it, by text, prefix and code.
      const visibleInsideTransaction = yield* change((transaction) =>
        sku(transaction)
          .assign({
            ...evidence,
            actionInvocationId: randomUUID(),
            code: 'KVX-2025-001',
            expectedRevision: 0,
            target: variantTarget(variantA),
          })
          .pipe(Effect.andThen(search('KVX-2025-001'))),
      );
      expect(hitIds(visibleInsideTransaction)).toStrictEqual([variantA]);
      expect(yield* entryRevision(variantA)).toBe(2n);
      expect(hitIds(yield* search('kvx-2025-001'))).toStrictEqual([variantA]);
      expect(hitIds(yield* search('KVX-20'))).toStrictEqual([variantA]);

      // A caller without the Variant read finds nothing and learns no count.
      const hidden = yield* search('KVX-2025-001', ungranted);
      expect(hidden.hits).toStrictEqual([]);
      expect(hidden.total ?? 0).toBe(0);

      // A Variant's localized name is its title: found by a word and by a typed word prefix.
      yield* change((transaction) =>
        // @ts-expect-error The test transaction lacks only Core's private scope brand.
        localizedProductFactsPersistenceForScope(transaction, scope).changeVariant({
          ...evidence,
          actionInvocationId: randomUUID(),
          expectedRevision: 0,
          locale: 'cs',
          productRef,
          value: { facts: { name: 'Šroubovák modrý' }, kind: 'SET' },
          variantRef: variantRefOf(variantA),
        }),
      );
      expect(hitIds(yield* search('modrý'))).toStrictEqual([variantA]);
      expect(hitIds(yield* search('šroubov'))).toStrictEqual([variantA]);
      expect(hitIds(yield* search('šroubov', ungranted))).toStrictEqual([]);

      // A SKU of a Package Definition names that Package Definition, never its Variant.
      yield* change((transaction) =>
        sku(transaction).assign({
          ...evidence,
          actionInvocationId: randomUUID(),
          code: 'PAL-48-MODRA',
          expectedRevision: 0,
          target: packageTarget,
        }),
      );
      expect(hitIds(yield* search('PAL-48-MODRA'))).toStrictEqual([packageId]);
      expect(hitIds(yield* search('pal-48'))).toStrictEqual([packageId]);
      const hiddenPackage = yield* search('PAL-48-MODRA', ungranted);
      expect(hiddenPackage.hits).toStrictEqual([]);
      expect(hiddenPackage.total ?? 0).toBe(0);

      // Correcting the SKU to another Variant moves it in one commit: both entries change.
      yield* change((transaction) =>
        sku(transaction).correct({
          ...evidence,
          actionInvocationId: randomUUID(),
          code: 'KVX-2025-001',
          expectedRevision: 1,
          previousTarget: variantTarget(variantA),
          target: variantTarget(variantB),
        }),
      );
      expect(hitIds(yield* search('KVX-2025-001'))).toStrictEqual([variantB]);
      expect(hitIds(yield* search('modrý'))).toStrictEqual([variantA]);

      // A refused staff write fails the change: the SKU is not assigned.
      const refused = yield* change(
        (transaction) =>
          sku(transaction).assign({
            ...evidence,
            actionInvocationId: randomUUID(),
            code: 'REFUSED-01',
            expectedRevision: 0,
            target: variantTarget(variantA),
          }),
        refusing,
      ).pipe(Effect.flip);
      expect(refused).toBeInstanceOf(SkuPersistenceUnavailable);
      const [reservation] = yield* admin
        .select({ code: commercialSkuReservations.normalizedCode })
        .from(commercialSkuReservations)
        .where(
          and(
            eq(commercialSkuReservations.tenantId, tenantId),
            eq(commercialSkuReservations.normalizedCode, 'REFUSED-01'),
          ),
        );
      expect(reservation).toBeUndefined();

      // Retiring a Variant removes it from the corpus in the retiring transaction.
      yield* change((transaction) =>
        // @ts-expect-error The test transaction lacks only Core's private scope brand.
        variantPersistenceForScope(transaction, scope).retire({
          ...evidence,
          actionInvocationId: randomUUID(),
          expectedRevision: 1,
          variantRef: variantRefOf(variantB),
        }),
      );
      expect(hitIds(yield* search('KVX-2025-001'))).toStrictEqual([]);
    }),
  ).pipe(withStandInDatabaseClock),
);
