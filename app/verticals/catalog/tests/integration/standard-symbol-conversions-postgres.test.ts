// @effect-diagnostics nodeBuiltinImport:off -- The migration under test is read as its own SQL file; expires: 2027-03-31.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import { NodeCrypto } from '@effect/platform-node';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  CATALOG_TABLES,
  attributeDefinitions,
  attributeValueItems,
  catalogRelations,
  configurationUnitRevisions,
  configurationUnits,
  discoveryUnitBindingRevisions,
  discoveryUnitBindings,
  gatewayAssertionRedemptions,
  productAttributeApplicability,
  productAttributeApplicabilityRevisions,
  productTypeAssignmentEvents,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypes,
  products,
  standardSymbolConversions,
} from '../../src/database/schema.ts';
import type { CatalogTransaction } from '../../src/database/types.ts';
import { readAttributeUnitConversions } from '../../src/persistence/attribute-unit-conversions.ts';
import { attributeValuesPersistenceForScope } from '../../src/persistence/attribute-values-persistence.ts';
import {
  assembleCatalogSearchValues,
  catalogSearchValueStatements,
} from '../../src/persistence/catalog-search-value-facts.ts';
import type { CatalogSearchValueRows } from '../../src/persistence/catalog-search-value-facts.ts';
import { readDiscoveryPublicProfile } from '../../src/persistence/discovery-field-authority.ts';

// The whole migration that records Catalog's standard symbol facts, statement by statement.
const migration = readFileSync(
  new URL('../../drizzle/20261217123903_standard-symbol-conversions/migration.sql', import.meta.url),
  'utf-8',
)
  .split('--> statement-breakpoint')
  .map((statement) => statement.trim())
  .filter((statement) => statement.length > 0);
const seed = migration.find((statement) => statement.startsWith('INSERT INTO')) ?? '';
const past = new Date('2020-01-01T00:00:00.000Z');
const day = 86_400_000;
const rollback = 'Roll back the migration rehearsal';
// Fixtures start in 2020 and schedule their next revisions for 2099; Search reads in between.
const readAt = DateTime.makeUnsafe('2030-01-01T00:00:00.000Z');

type Transaction = CatalogTransaction;
type ValueRow<Family extends keyof CatalogSearchValueRows> = CatalogSearchValueRows[Family][number];

const reference = <ResourceType extends 'attribute-definition' | 'product'>(
  resourceType: ResourceType,
  resourceId: string,
  tenantId: string,
) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType: `commerce.catalog.${resourceType}` as const,
  tenantId,
});

const scopeOf = (tenantId: string, principalId: string) => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:standard-symbol-conversions-test:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'standard-symbol-conversions-test',
});

interface Tenant {
  readonly principalId: string;
  readonly tenantId: string;
}

const enterTenant = (transaction: Transaction, { tenantId }: Tenant) =>
  transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`);

/** A measured Attribute Definition with its matching first revision. */
const defineMeasured = Effect.fn('StandardSymbolTest.defineMeasured')(function* defineMeasured(
  transaction: Transaction,
  { principalId, tenantId }: Tenant,
  canonicalUnit: string,
  measuredQuantity = 'length',
) {
  const attributeDefinitionId = randomUUID();
  yield* transaction.insert(attributeDefinitions).values({
    applicableLevels: ['PRODUCT'],
    attributeDefinitionId,
    canonicalUnit,
    createdByActionInvocationId: randomUUID(),
    createdByPrincipalId: principalId,
    decimalPlaces: 2,
    meaning: `Measured ${measuredQuantity} in ${canonicalUnit}`,
    measuredQuantity,
    multiplicity: 'SINGLE',
    name: 'Measure',
    tenantId,
    valueKind: 'MEASUREMENT',
  });
  yield* transaction.execute(sql`insert into catalog.attribute_definition_revisions
    (tenant_id, attribute_definition_id, revision, name, meaning, value_kind, controlled_value_kind, multiplicity,
     applicable_levels, measured_quantity, canonical_unit, minimum_value, maximum_value, decimal_places,
     allows_unknown, allows_none, allows_not_applicable, effective_at, reason, evidence_refs, action_invocation_id,
     acting_principal_id)
    select tenant_id, attribute_definition_id, current_revision, name, meaning, value_kind, controlled_value_kind,
     multiplicity, applicable_levels, measured_quantity, canonical_unit, minimum_value, maximum_value, decimal_places,
     allows_unknown, allows_none, allows_not_applicable, ${past.toISOString()}::timestamptz, 'Fixture definition',
     array[]::text[], gen_random_uuid(), gen_random_uuid()
    from catalog.attribute_definitions where (tenant_id, attribute_definition_id) = (${tenantId}::uuid, ${attributeDefinitionId}::uuid)`);
  return attributeDefinitionId;
});

interface UnitRevision {
  readonly base?: { readonly numerator: string; readonly unitId: string; readonly unitRevision?: number };
  readonly dimension?: string;
  readonly effectiveFrom?: Date;
  readonly lifecycleState?: 'ACTIVE' | 'RETIRED';
}

/** A merchant's own Unit with its recorded revisions. */
const ownUnit = Effect.fn('StandardSymbolTest.ownUnit')(function* ownUnit(
  transaction: Transaction,
  { principalId, tenantId }: Tenant,
  code: string,
  revisions: readonly UnitRevision[] = [{}],
) {
  const unitId = randomUUID();
  yield* transaction.insert(configurationUnits).values({ code, tenantId, unitId });
  yield* transaction.insert(configurationUnitRevisions).values(
    revisions.map(({ base, dimension, effectiveFrom, lifecycleState }, index) => ({
      actingPrincipalId: principalId,
      actionInvocationId: randomUUID(),
      baseDenominator: base === undefined ? null : '1',
      baseNumerator: base?.numerator ?? null,
      baseUnitId: base?.unitId ?? null,
      baseUnitRevision: base === undefined ? null : (base.unitRevision ?? 1),
      dimension: dimension ?? 'length',
      effectiveFrom: effectiveFrom ?? new Date(past.getTime() + index * day),
      evidenceRefs: ['merchant:unit'],
      lifecycleState: lifecycleState ?? 'ACTIVE',
      meaning: `Merchant unit ${code}`,
      reason: 'Merchant unit',
      revision: index + 1,
      tenantId,
      unitId,
    })),
  );
  return unitId;
});

/** A symbol binding whose decisions name, in order, the given Unit revisions in the given states. */
const bind = Effect.fn('StandardSymbolTest.bind')(function* bind(
  transaction: Transaction,
  { principalId, tenantId }: Tenant,
  attributeDefinitionId: string,
  unitSymbol: string,
  unitId: string,
  decisions: readonly { readonly state: 'BOUND' | 'RETIRED'; readonly unitRevision: number }[] = [
    { state: 'BOUND', unitRevision: 1 },
  ],
) {
  const bindingId = randomUUID();
  yield* transaction
    .insert(discoveryUnitBindings)
    .values({ attributeDefinitionId, bindingId, currentRevision: 1, tenantId, unitSymbol });
  yield* Effect.forEach(
    decisions,
    ({ state, unitRevision }, index) =>
      Effect.gen(function* decide() {
        yield* transaction.insert(discoveryUnitBindingRevisions).values({
          actingPrincipalId: principalId,
          actionInvocationId: randomUUID(),
          bindingId,
          reason: 'Merchant binding',
          revision: index + 1,
          state,
          tenantId,
          unitId,
          unitRevision,
        });
        if (index > 0) {
          yield* transaction
            .update(discoveryUnitBindings)
            .set({ currentRevision: index + 1 })
            .where(eq(discoveryUnitBindings.bindingId, bindingId));
        }
      }),
    { concurrency: 1, discard: true },
  );
});

/** A new Product of a type that answers the given attributes at Product level. */
const declareProduct = Effect.fn('StandardSymbolTest.declareProduct')(function* declareProduct(
  transaction: Transaction,
  { principalId, tenantId }: Tenant,
  attributeDefinitionIds: readonly string[],
) {
  const productId = randomUUID();
  const typeId = randomUUID();
  const assignment = randomUUID();
  yield* transaction.insert(products).values({
    createdByActionInvocationId: randomUUID(),
    createdByPrincipalId: principalId,
    lifecycleState: 'ACTIVE',
    productId,
    tenantId,
  });
  yield* transaction.insert(productTypes).values({
    createdByActionInvocationId: randomUUID(),
    createdByPrincipalId: principalId,
    name: 'Measured Product',
    productTypeId: typeId,
    tenantId,
  });
  yield* transaction.insert(productTypeRevisions).values({
    actingPrincipalId: principalId,
    actionInvocationId: randomUUID(),
    effectiveAt: past,
    productTypeId: typeId,
    reason: 'Fixture type revision',
    revision: 1,
    tenantId,
  });
  yield* transaction.insert(productTypeRevisionAttributes).values(
    attributeDefinitionIds.map((attributeDefinitionId) => ({
      attributeDefinitionId,
      level: 'PRODUCT',
      productTypeId: typeId,
      requirement: 'OPTIONAL',
      revision: 1,
      tenantId,
    })),
  );
  yield* transaction.insert(productTypeAssignmentEvents).values({
    actingPrincipalId: principalId,
    actionInvocationId: assignment,
    assignmentRevision: 1,
    nextProductTypeId: typeId,
    productId,
    reason: 'Fixture Product Type assignment',
    tenantId,
  });
  yield* transaction.insert(productTypeAssignments).values({
    assignedByActionInvocationId: assignment,
    assignedByPrincipalId: principalId,
    productId,
    productTypeId: typeId,
    tenantId,
  });
  yield* transaction.insert(productAttributeApplicability).values(
    attributeDefinitionIds.map((attributeDefinitionId) => ({
      attributeDefinitionId,
      currentRevision: 1,
      productId,
      productLevel: true,
      tenantId,
      variantLevel: false,
    })),
  );
  yield* transaction.insert(productAttributeApplicabilityRevisions).values(
    attributeDefinitionIds.map((attributeDefinitionId) => ({
      actingPrincipalId: principalId,
      actionInvocationId: randomUUID(),
      attributeDefinitionId,
      evidenceRefs: [],
      productId,
      productLevel: true,
      reason: 'Fixture Product measure declaration',
      revision: 1,
      tenantId,
      variantLevel: false,
    })),
  );
  return productId;
});

/** Record a value on a fresh Product through Catalog's own write path; answer the Product and the stored value. */
const measure = Effect.fn('StandardSymbolTest.measure')(function* measure(
  transaction: Transaction,
  tenant: Tenant,
  attributeDefinitionId: string,
  amount: number,
  unit: string,
) {
  yield* enterTenant(transaction, tenant);
  const productId = yield* declareProduct(transaction, tenant, [attributeDefinitionId]);
  const service = yield* attributeValuesPersistenceForScope(
    // @ts-expect-error The real test transaction lacks only Core's private scope brand.
    transaction,
    scopeOf(tenant.tenantId, tenant.principalId),
  );
  const { attributeValueSetId } = yield* service
    .setProductValues({
      actionInvocationId: randomUUID(),
      attributeDefinitionRef: reference('attribute-definition', attributeDefinitionId, tenant.tenantId),
      expectedRevision: null,
      principalId: tenant.principalId,
      productRef: reference('product', productId, tenant.tenantId),
      reason: 'Measured value',
      values: [{ amount, kind: 'MEASUREMENT', unit }],
    })
    .pipe(Effect.provide(NodeCrypto.layer));
  const [stored] = yield* transaction
    .select({ amount: attributeValueItems.numericValue, unit: attributeValueItems.unit })
    .from(attributeValueItems)
    .where(eq(attributeValueItems.attributeValueSetId, attributeValueSetId));
  return { productId, stored: [Number(stored?.amount), stored?.unit] as const };
});

/**
 * Tenant A holds every shape the reviews found: own base-less mm and cm Units, one Unit bound to
 * cm on one attribute and mm on another, one Unit bound to both symbols of one attribute, a RETIRED
 * binding, an unbound canonical symbol, a Unit coded 'm' measuring time, a RETIRED Unit, a
 * future-dated revision, a published Unit revised to add a base with one binding moved and one left,
 * 'bal' meaning BAL10 on one attribute and BAL20 on another, and values withheld from Search.
 */
const seedTenantA = Effect.fn('StandardSymbolTest.seedTenantA')(function* seedTenantA(
  transaction: Transaction,
  tenant: Tenant,
) {
  yield* enterTenant(transaction, tenant);
  const later = new Date('2099-01-01T00:00:00.000Z');
  const unit = {
    both: yield* ownUnit(transaction, tenant, 'both'),
    centimetre: yield* ownUnit(transaction, tenant, 'cm'),
    future: yield* ownUnit(transaction, tenant, 'later', [{}, { effectiveFrom: later }]),
    ks: yield* ownUnit(transaction, tenant, 'ks', [{ dimension: 'packing' }]),
    metre: yield* ownUnit(transaction, tenant, 'metre'),
    millimetre: yield* ownUnit(transaction, tenant, 'mm'),
    minutes: yield* ownUnit(transaction, tenant, 'm', [{ dimension: 'time' }]),
    retired: yield* ownUnit(transaction, tenant, 'old', [{}, { lifecycleState: 'RETIRED' }]),
    shared: yield* ownUnit(transaction, tenant, 'shared'),
  };
  const inch = yield* ownUnit(transaction, tenant, 'in', [{ base: { numerator: '2.54', unitId: unit.centimetre } }]);
  const revised = yield* ownUnit(transaction, tenant, 'revised', [
    {},
    { base: { numerator: '0.001', unitId: unit.metre } },
  ]);
  const bal10 = yield* ownUnit(transaction, tenant, 'bal10', [
    { base: { numerator: '10', unitId: unit.ks }, dimension: 'packing' },
  ]);
  const bal20 = yield* ownUnit(transaction, tenant, 'bal20', [
    { base: { numerator: '20', unitId: unit.ks }, dimension: 'packing' },
  ]);
  const attribute = {
    both: yield* defineMeasured(transaction, tenant, 'mm'),
    centimetres: yield* defineMeasured(transaction, tenant, 'cm'),
    future: yield* defineMeasured(transaction, tenant, 'mm'),
    millimetres: yield* defineMeasured(transaction, tenant, 'mm'),
    movedBinding: yield* defineMeasured(transaction, tenant, 'mm'),
    oldBinding: yield* defineMeasured(transaction, tenant, 'mm'),
    packedBy10: yield* defineMeasured(transaction, tenant, 'ks', 'packing'),
    packedBy20: yield* defineMeasured(transaction, tenant, 'ks', 'packing'),
    retiredCentimetres: yield* defineMeasured(transaction, tenant, 'mm'),
    retiredUnit: yield* defineMeasured(transaction, tenant, 'cm'),
    sharedCentimetres: yield* defineMeasured(transaction, tenant, 'cm'),
    sharedMillimetres: yield* defineMeasured(transaction, tenant, 'mm'),
    unbound: yield* defineMeasured(transaction, tenant, 'cm'),
    withheld: yield* defineMeasured(transaction, tenant, 'cm'),
  };
  // Own base-less mm and cm Units on one attribute each way, and an inch based on the cm Unit.
  for (const definition of [attribute.millimetres, attribute.centimetres]) {
    yield* bind(transaction, tenant, definition, 'mm', unit.millimetre);
    yield* bind(transaction, tenant, definition, 'cm', unit.centimetre);
    yield* bind(transaction, tenant, definition, 'in', inch);
  }
  yield* bind(transaction, tenant, attribute.sharedCentimetres, 'cm', unit.shared);
  yield* bind(transaction, tenant, attribute.sharedMillimetres, 'mm', unit.shared);
  yield* bind(transaction, tenant, attribute.both, 'mm', unit.both);
  yield* bind(transaction, tenant, attribute.both, 'cm', unit.both);
  yield* bind(transaction, tenant, attribute.retiredCentimetres, 'mm', unit.millimetre);
  yield* bind(transaction, tenant, attribute.retiredCentimetres, 'cm', unit.centimetre, [
    { state: 'RETIRED', unitRevision: 1 },
  ]);
  yield* bind(transaction, tenant, attribute.retiredUnit, 'cm', unit.retired);
  yield* bind(transaction, tenant, attribute.future, 'mm', unit.future);
  yield* bind(transaction, tenant, attribute.movedBinding, 'mm', revised, [
    { state: 'BOUND', unitRevision: 1 },
    { state: 'BOUND', unitRevision: 2 },
  ]);
  yield* bind(transaction, tenant, attribute.oldBinding, 'mm', revised);
  yield* bind(transaction, tenant, attribute.withheld, 'cm', unit.centimetre, [{ state: 'RETIRED', unitRevision: 1 }]);
  yield* bind(transaction, tenant, attribute.packedBy10, 'ks', unit.ks);
  yield* bind(transaction, tenant, attribute.packedBy10, 'bal', bal10);
  yield* bind(transaction, tenant, attribute.packedBy20, 'ks', unit.ks);
  yield* bind(transaction, tenant, attribute.packedBy20, 'bal', bal20);
  // Every attribute already holds a value in its canonical symbol.
  const values = yield* Effect.forEach(
    Object.values(attribute),
    (definition) =>
      transaction
        .select({ canonicalUnit: attributeDefinitions.canonicalUnit })
        .from(attributeDefinitions)
        .where(eq(attributeDefinitions.attributeDefinitionId, definition))
        .pipe(Effect.flatMap(([row]) => measure(transaction, tenant, definition, 2, row?.canonicalUnit ?? ''))),
    { concurrency: 1 },
  );
  return { attribute, inch, products: values.map(({ productId }) => productId), unit };
});

/**
 * Tenant B recorded cm and mm both as 1/100 of its own m, which contradicts Catalog's fact, an inch
 * based on that mm Unit, and a km = 1000 m on a Distance attribute.
 */
const seedTenantB = Effect.fn('StandardSymbolTest.seedTenantB')(function* seedTenantB(
  transaction: Transaction,
  tenant: Tenant,
) {
  yield* enterTenant(transaction, tenant);
  const metre = yield* ownUnit(transaction, tenant, 'm');
  const centimetre = yield* ownUnit(transaction, tenant, 'cm', [{ base: { numerator: '0.01', unitId: metre } }]);
  const millimetre = yield* ownUnit(transaction, tenant, 'mm', [{ base: { numerator: '0.01', unitId: metre } }]);
  const inch = yield* ownUnit(transaction, tenant, 'in', [{ base: { numerator: '2.54', unitId: millimetre } }]);
  const kilometre = yield* ownUnit(transaction, tenant, 'km', [{ base: { numerator: '1000', unitId: metre } }]);
  const length = yield* defineMeasured(transaction, tenant, 'mm');
  const distance = yield* defineMeasured(transaction, tenant, 'km');
  yield* bind(transaction, tenant, length, 'mm', millimetre);
  yield* bind(transaction, tenant, length, 'cm', centimetre);
  yield* bind(transaction, tenant, length, 'in', inch);
  yield* bind(transaction, tenant, distance, 'km', kilometre);
  yield* bind(transaction, tenant, distance, 'm', metre);
  const lengthValue = yield* measure(transaction, tenant, length, 80, 'mm');
  const distanceValue = yield* measure(transaction, tenant, distance, 0.5, 'km');
  return {
    distance,
    length,
    products: [lengthValue.productId, distanceValue.productId],
    unit: { kilometre, metre },
  };
});

const newTenant = (): Tenant => ({ principalId: randomUUID(), tenantId: randomUUID() });

const rowsOf = <Row>(transaction: Transaction, statement: SQL) =>
  transaction
    .select({ row: sql<Row>`to_jsonb(source_family)` })
    .from(sql`(${statement}) as source_family`)
    .pipe(Effect.map((rows) => rows.map(({ row }) => row)));

/** Catalog's Search value rows of the given Products at one instant. */
const valueRows = Effect.fn('StandardSymbolTest.valueRows')(function* valueRows(
  transaction: Transaction,
  tenantId: string,
  productIds: readonly string[],
  asOf: DateTime.Utc,
) {
  const statements = catalogSearchValueStatements({ asOf, locale: 'cs', productIds, tenantId });
  const rows: CatalogSearchValueRows = {
    conversions: yield* rowsOf<ValueRow<'conversions'>>(transaction, statements.conversions),
    rules: yield* rowsOf<ValueRow<'rules'>>(transaction, statements.rules),
    sets: yield* rowsOf<ValueRow<'sets'>>(transaction, statements.sets),
    standardConversions: yield* rowsOf<ValueRow<'standardConversions'>>(transaction, statements.standardConversions),
    units: yield* rowsOf<ValueRow<'units'>>(transaction, statements.units),
    unitSymbols: yield* rowsOf<ValueRow<'unitSymbols'>>(transaction, statements.unitSymbols),
    variants: yield* rowsOf<ValueRow<'variants'>>(transaction, statements.variants),
  };
  return rows;
});

/** What Catalog hands Search for one Product's measured value, granted for every use. */
const handedOver = Effect.fn('StandardSymbolTest.handedOver')(function* handedOver(
  transaction: Transaction,
  tenantId: string,
  productId: string,
  attributeDefinitionId: string,
) {
  const asOf = readAt;
  const rows = yield* valueRows(transaction, tenantId, [productId], asOf);
  const pin: CatalogSearchBasis = {
    incarnation: randomUUID(),
    inventoryEpoch: '1',
    locale: 'cs',
    schemaVersion: '1',
    sourceEpoch: '1',
    tenantId,
  };
  const grant = {
    effectiveFrom: DateTime.makeUnsafe(past),
    grantId: randomUUID(),
    revision: 1,
    state: 'GRANTED',
    target: {
      attributeDefinitionId,
      field: 'ATTRIBUTE_VALUE',
      resourceId: productId,
      resourceType: 'commerce.catalog.product',
      scope: 'B2C_GUEST_DISCOVERY',
      tenantId,
    },
    use: 'FACET',
  } as const;
  const profile = yield* readDiscoveryPublicProfile({ grants: [grant], labels: [], tenantId }, pin, asOf);
  const facts = yield* assembleCatalogSearchValues(
    { asOf, locale: 'cs', productIds: [productId], tenantId },
    rows,
    profile,
  );
  return facts.productValues.get(productId)?.map(({ value }) => value) ?? [];
});

const unitRefOf = (tenantId: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.unit',
  tenantId,
});

const fixtureClients = Effect.gen(function* fixtureClients() {
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  return {
    admin: yield* makeTestDatabaseFromClient(adminClient, catalogRelations),
    runtime: yield* makeTestDatabaseFromClient(runtimeClient, catalogRelations),
  };
});

// ---------------------------------------------------------------------------------------------
// 1. The migration writes only Catalog's own reference rows; existing Tenants stay byte-identical.

const tenantTables = CATALOG_TABLES.filter(
  (table) => table !== standardSymbolConversions && table !== gatewayAssertionRedemptions,
);

const sortedRows = (transaction: Transaction, statement: SQL) =>
  rowsOf<object>(transaction, statement).pipe(Effect.map((rows) => rows.map((row) => JSON.stringify(row)).toSorted()));

/** Every Catalog row of the fixture Tenants, and the Search value rows of their Products. */
const dumpOf = Effect.fn('StandardSymbolTest.dumpOf')(function* dumpOf(
  transaction: Transaction,
  tenants: readonly { readonly products: readonly string[]; readonly tenantId: string }[],
) {
  const tenantIds = tenants.map(({ tenantId }) => tenantId);
  const tables = yield* Effect.forEach(
    tenantTables,
    (table) => {
      const { name } = getTableConfig(table);
      return transaction
        .execute<{ rows: string }>(
          sql`select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]'::jsonb)::text as rows
            from ${sql.identifier('catalog')}.${sql.identifier(name)} t
            where t.tenant_id = any(${sql.param(tenantIds)}::uuid[])`,
          'objects',
        )
        .pipe(Effect.map(([result]) => [name, result?.rows] as const));
    },
    { concurrency: 1 },
  );
  // The Search value families that never read the new table.
  const asOf = readAt;
  const search = yield* Effect.forEach(
    tenants,
    ({ products: productIds, tenantId }) => {
      const statements = catalogSearchValueStatements({ asOf, locale: 'cs', productIds, tenantId });
      return Effect.forEach(
        [statements.rules, statements.sets, statements.units, statements.conversions],
        (statement) => sortedRows(transaction, statement),
        { concurrency: 1 },
      );
    },
    { concurrency: 1 },
  );
  return { search, tables: Object.fromEntries(tables) };
});

const writesOf = (transaction: Transaction) =>
  transaction.execute<{ deleted: string; inserted: string; relname: string; updated: string }>(
    sql`select relname, n_tup_ins::text as inserted, n_tup_upd::text as updated, n_tup_del::text as deleted
        from pg_catalog.pg_stat_xact_user_tables
        where schemaname = 'catalog' and relname <> 'standard_symbol_conversions' order by relname`,
    'objects',
  );

/** What the rolled-back rehearsal saw before and after running the migration. */
interface Rehearsal {
  after?: unknown;
  before?: unknown;
  reference?: readonly object[];
  reseeded?: number;
  writesAfter?: unknown;
  writesBefore?: unknown;
}

it.live('records the two standard facts and changes no existing Tenant row or Search value', () =>
  Effect.scoped(
    Effect.gen(function* existingTenantsUnchanged() {
      expect(migration.some((statement) => /\b(?:TRIGGER|FUNCTION|UPDATE|DELETE)\b/u.test(statement))).toBe(false);
      expect(seed).toContain('ON CONFLICT DO NOTHING');
      const { admin } = yield* fixtureClients;
      const observed: Rehearsal = {};
      const outcome = yield* Effect.flip(
        admin.transaction((transaction) =>
          Effect.gen(function* rehearse() {
            yield* transaction.execute(sql`set transaction isolation level repeatable read`);
            const [tenantA, tenantB] = [newTenant(), newTenant()];
            const a = yield* seedTenantA(transaction, tenantA);
            const b = yield* seedTenantB(transaction, tenantB);
            const tenants = [
              { products: a.products, tenantId: tenantA.tenantId },
              { products: b.products, tenantId: tenantB.tenantId },
            ];
            // The database exactly as it was after 20261217111840, with the fixtures in it.
            yield* transaction.execute(sql`drop table "catalog"."standard_symbol_conversions"`);
            observed.before = yield* dumpOf(transaction, tenants);
            observed.writesBefore = yield* writesOf(transaction);
            yield* Effect.forEach(migration, (statement) => transaction.execute(sql.raw(statement)), {
              concurrency: 1,
              discard: true,
            });
            observed.after = yield* dumpOf(transaction, tenants);
            observed.writesAfter = yield* writesOf(transaction);
            yield* transaction.execute(sql.raw(seed));
            observed.reference = yield* transaction.select().from(standardSymbolConversions);
            const [count] = yield* transaction.execute<{ rows: number }>(
              sql`select count(*)::integer as rows from catalog.standard_symbol_conversions`,
              'objects',
            );
            observed.reseeded = count?.rows ?? 0;
            return yield* Effect.fail(rollback);
          }),
        ),
      );
      expect(outcome).toBe(rollback);
      expect(observed.after).toEqual(observed.before);
      expect(JSON.stringify(observed.after)).toBe(JSON.stringify(observed.before));
      expect(observed.writesAfter).toEqual(observed.writesBefore);
      expect(observed.reseeded).toBe(2);
      expect(observed.reference).toEqual(
        expect.arrayContaining([
          { denominator: '1', fromSymbol: 'cm', measuredQuantity: 'length', numerator: '10', toSymbol: 'mm' },
          { denominator: '10', fromSymbol: 'mm', measuredQuantity: 'length', numerator: '1', toSymbol: 'cm' },
        ]),
      );
    }),
  ),
);

// ---------------------------------------------------------------------------------------------
// 2. cm <-> mm converts exactly as before, whatever the bindings are.

it.live('converts cm and mm by the old factors on every length attribute, whatever its bindings', () =>
  Effect.scoped(
    Effect.gen(function* standardFactors() {
      const { admin, runtime } = yield* fixtureClients;
      const tenant = newTenant();
      const a = yield* admin.transaction((transaction) => seedTenantA(transaction, tenant));
      const capital = yield* admin.transaction((transaction) =>
        enterTenant(transaction, tenant).pipe(Effect.andThen(defineMeasured(transaction, tenant, 'mm', 'Length'))),
      );
      const write = (definition: string, amount: number, unit: string) =>
        runtime.transaction((transaction: CatalogTransaction) =>
          measure(transaction, tenant, definition, amount, unit).pipe(Effect.map(({ stored }) => stored)),
        );
      const lengths = [
        [a.attribute.millimetres, 'mm'],
        [a.attribute.centimetres, 'cm'],
        [a.attribute.sharedCentimetres, 'cm'],
        [a.attribute.sharedMillimetres, 'mm'],
        [a.attribute.both, 'mm'],
        [a.attribute.retiredCentimetres, 'mm'],
        [a.attribute.unbound, 'cm'],
        [a.attribute.retiredUnit, 'cm'],
        [a.attribute.future, 'mm'],
        [a.attribute.movedBinding, 'mm'],
        [a.attribute.oldBinding, 'mm'],
        [a.attribute.withheld, 'cm'],
      ] as const;
      yield* Effect.forEach(
        lengths,
        ([definition, canonical]) =>
          Effect.gen(function* sameFactors() {
            const inMillimetres = canonical === 'mm';
            expect(yield* write(definition, 8, 'cm')).toEqual(inMillimetres ? [80, 'mm'] : [8, 'cm']);
            expect(yield* write(definition, 1.5, 'cm')).toEqual(inMillimetres ? [15, 'mm'] : [1.5, 'cm']);
            expect(yield* write(definition, 80, 'mm')).toEqual(inMillimetres ? [80, 'mm'] : [8, 'cm']);
            // A canonical-unit change reads the same conversion from the old symbol.
            const [from, to] = inMillimetres ? ['cm', 'mm'] : ['mm', 'cm'];
            const change = yield* admin.transaction((transaction) =>
              readAttributeUnitConversions(
                // @ts-expect-error The real test transaction lacks only Core's private scope brand.
                transaction,
                tenant.tenantId,
                { attributeDefinitionId: definition, canonicalUnit: from, measuredQuantity: 'length' },
                [to],
              ),
            );
            expect(change).toEqual([
              {
                denominator: inMillimetres ? '10' : '1',
                from: to,
                numerator: inMillimetres ? '1' : '10',
                quantity: 'length',
                to: from,
              },
            ]);
          }),
        { concurrency: 1, discard: true },
      );
      // The quantity must match exactly, and a unit with no evidenced conversion is never guessed.
      expect(yield* Effect.flip(write(capital, 8, 'cm'))).toMatchObject({ conflict: 'INVALID_VALUE' });
      expect(yield* Effect.flip(write(a.attribute.millimetres, 1, 'in'))).toMatchObject({ conflict: 'INVALID_VALUE' });
      expect(yield* Effect.flip(write(a.attribute.unbound, 1, 'in'))).toMatchObject({ conflict: 'INVALID_VALUE' });
    }),
  ),
);

// ---------------------------------------------------------------------------------------------
// 3. Merchant conversions and Catalog's facts together; a contradiction is cut, nothing guessed.

it.live("combines the merchant's own conversions with Catalog's facts and cuts only a contradiction", () =>
  Effect.scoped(
    Effect.gen(function* combinedSources() {
      const { admin, runtime } = yield* fixtureClients;
      const [tenantA, tenantB] = [newTenant(), newTenant()];
      const a = yield* admin.transaction((transaction) => seedTenantA(transaction, tenantA));
      const write = (tenant: Tenant, definition: string, amount: number, unit: string) =>
        runtime.transaction((transaction: CatalogTransaction) =>
          measure(transaction, tenant, definition, amount, unit),
        );
      const valuesOf = (tenantId: string, productId: string, definition: string) =>
        admin.transaction((transaction) => handedOver(transaction, tenantId, productId, definition));

      // Tenant A: in = 2.54 of the merchant's cm converts, and reaches Search beside cm = 10 mm.
      const inch = yield* write(tenantA, a.attribute.centimetres, 1, 'in');
      expect(inch.stored).toEqual([2.54, 'cm']);
      expect(yield* valuesOf(tenantA.tenantId, inch.productId, a.attribute.centimetres)).toEqual([
        {
          amount: '2.54',
          dimension: 'length',
          equivalents: [
            { amount: '1', dimension: 'length', unit: { revision: 1, unitRef: unitRefOf(tenantA.tenantId, a.inch) } },
            {
              amount: '25.4',
              dimension: 'length',
              unit: { revision: 1, unitRef: unitRefOf(tenantA.tenantId, a.unit.millimetre) },
            },
          ].toSorted((left, right) => (left.unit.unitRef.resourceId < right.unit.unitRef.resourceId ? -1 : 1)),
          kind: 'MEASUREMENT',
          unit: { revision: 1, unitRef: unitRefOf(tenantA.tenantId, a.unit.centimetre) },
        },
      ]);
      // 'bal' means BAL10 on one attribute and BAL20 on another; each converts to ks.
      expect((yield* write(tenantA, a.attribute.packedBy10, 2, 'bal')).stored).toEqual([20, 'ks']);
      expect((yield* write(tenantA, a.attribute.packedBy20, 2, 'bal')).stored).toEqual([40, 'ks']);
      const before = yield* valuesOf(tenantA.tenantId, inch.productId, a.attribute.centimetres);

      // Tenant B recorded cm and mm both as 1/100 m: cm <-> mm still converts by Catalog's fact.
      const b = yield* admin.transaction((transaction) => seedTenantB(transaction, tenantB));
      expect((yield* write(tenantB, b.length, 8, 'cm')).stored).toEqual([80, 'mm']);
      expect(yield* Effect.flip(write(tenantB, b.length, 1, 'in'))).toMatchObject({ conflict: 'INVALID_VALUE' });
      const [lengthProduct, distanceProduct] = b.products;
      if (lengthProduct === undefined || distanceProduct === undefined) {
        return yield* Effect.die('Missing Tenant B Products');
      }
      // The contradicting Units hand Search no equivalent at all.
      expect(yield* valuesOf(tenantB.tenantId, lengthProduct, b.length)).toEqual([
        {
          amount: '80',
          dimension: 'length',
          kind: 'MEASUREMENT',
          unit: { revision: 1, unitRef: expect.objectContaining({ tenantId: tenantB.tenantId }) },
        },
      ]);
      // km = 1000 m through the kept m still converts and reaches Search.
      expect((yield* write(tenantB, b.distance, 500, 'm')).stored).toEqual([0.5, 'km']);
      expect(yield* valuesOf(tenantB.tenantId, distanceProduct, b.distance)).toEqual([
        {
          amount: '0.5',
          dimension: 'length',
          equivalents: [
            {
              amount: '500',
              dimension: 'length',
              unit: { revision: 1, unitRef: unitRefOf(tenantB.tenantId, b.unit.metre) },
            },
          ],
          kind: 'MEASUREMENT',
          unit: { revision: 1, unitRef: unitRefOf(tenantB.tenantId, b.unit.kilometre) },
        },
      ]);
      // Tenant B's contradiction leaves Tenant A as it was.
      expect(yield* valuesOf(tenantA.tenantId, inch.productId, a.attribute.centimetres)).toEqual(before);
      expect((yield* write(tenantA, a.attribute.millimetres, 8, 'cm')).stored).toEqual([80, 'mm']);
      return yield* Effect.void;
    }),
  ),
);
