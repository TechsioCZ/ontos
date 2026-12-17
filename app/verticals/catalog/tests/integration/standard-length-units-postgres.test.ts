// @effect-diagnostics nodeBuiltinImport:off -- The backfill under test is the migration's own SQL; expires: 2027-03-31.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import { NodeCrypto } from '@effect/platform-node';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  attributeDefinitions,
  attributeValueItems,
  catalogRelations,
  configurationUnitRevisions,
  configurationUnits,
  discoveryUnitBindingRevisions,
  discoveryUnitBindings,
  productAttributeApplicability,
  productAttributeApplicabilityRevisions,
  productTypeAssignmentEvents,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypes,
  products,
} from '../../src/database/schema.ts';
import type { CatalogTransaction } from '../../src/database/types.ts';
import { attributeValuesPersistenceForScope } from '../../src/persistence/attribute-values-persistence.ts';

const migration = readFileSync(
  new URL('../../drizzle/20261217113955_standard-length-units/migration.sql', import.meta.url),
  'utf-8',
);
const backfill =
  migration
    .split('--> statement-breakpoint')
    .find((statement) => statement.includes('FROM "catalog"."attribute_definitions" AS d')) ?? '';
const trigger = 'catalog_attribute_definition_standard_length_units';
const past = new Date('2020-01-01T00:00:00.000Z');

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

type Admin = Effect.Success<ReturnType<typeof makeTestDatabaseFromClient<typeof catalogRelations>>>;

/** A Product of a type that answers each attribute at Product level. */
const declareProduct = Effect.fn('StandardLengthUnitsTest.declareProduct')(function* declareProduct(
  admin: Admin,
  {
    attributeDefinitionIds,
    principalId,
    productId,
    tenantId,
  }: {
    readonly attributeDefinitionIds: readonly string[];
    readonly principalId: string;
    readonly productId: string;
    readonly tenantId: string;
  },
) {
  const typeId = randomUUID();
  yield* admin.insert(products).values({
    createdByActionInvocationId: randomUUID(),
    createdByPrincipalId: principalId,
    lifecycleState: 'ACTIVE',
    productId,
    tenantId,
  });
  yield* admin.insert(productTypes).values({
    createdByActionInvocationId: randomUUID(),
    createdByPrincipalId: principalId,
    name: 'Measured Product',
    productTypeId: typeId,
    tenantId,
  });
  yield* admin.insert(productTypeRevisions).values({
    actingPrincipalId: principalId,
    actionInvocationId: randomUUID(),
    effectiveAt: past,
    productTypeId: typeId,
    reason: 'Fixture type revision',
    revision: 1,
    tenantId,
  });
  yield* admin.insert(productTypeRevisionAttributes).values(
    attributeDefinitionIds.map((attributeDefinitionId) => ({
      attributeDefinitionId,
      level: 'PRODUCT',
      productTypeId: typeId,
      requirement: 'OPTIONAL',
      revision: 1,
      tenantId,
    })),
  );
  yield* admin.transaction((transaction) =>
    Effect.gen(function* assignProductType() {
      const actionInvocationId = randomUUID();
      yield* transaction.insert(productTypeAssignmentEvents).values({
        actingPrincipalId: principalId,
        actionInvocationId,
        assignmentRevision: 1,
        nextProductTypeId: typeId,
        productId,
        reason: 'Fixture Product Type assignment',
        tenantId,
      });
      yield* transaction.insert(productTypeAssignments).values({
        assignedByActionInvocationId: actionInvocationId,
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
          reason: 'Fixture Product length declaration',
          revision: 1,
          tenantId,
          variantLevel: false,
        })),
      );
    }),
  );
});

/** One Tenant with a Product that answers every given length attribute at Product level. */
const tenantFixture = Effect.fn('StandardLengthUnitsTest.tenantFixture')(function* tenantFixture() {
  const tenantId = randomUUID();
  const principalId = randomUUID();
  const productId = randomUUID();
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, catalogRelations);
  const scope = {
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authContextRef: 'job:standard-length-units-test:run:1',
      authMethod: 'system',
      principalId,
      tenantId,
    }),
    correlationId: 'standard-length-units-test',
  };
  const definition = (attributeDefinitionId: string, canonicalUnit: 'cm' | 'mm') => ({
    applicableLevels: ['PRODUCT'],
    attributeDefinitionId,
    canonicalUnit,
    createdByActionInvocationId: randomUUID(),
    createdByPrincipalId: principalId,
    decimalPlaces: 2,
    meaning: `Length of the Product ${attributeDefinitionId}`,
    measuredQuantity: 'length',
    multiplicity: 'SINGLE',
    name: 'Length',
    tenantId,
    valueKind: 'MEASUREMENT',
  });
  /** A length attribute recorded before the migration, when its trigger did not exist yet. */
  const existingDefinition = (attributeDefinitionId: string, canonicalUnit: 'cm' | 'mm') =>
    admin.transaction((transaction) =>
      Effect.gen(function* insertWithoutProvisioning() {
        yield* transaction.execute(
          sql.raw(`ALTER TABLE "catalog"."attribute_definitions" DISABLE TRIGGER "${trigger}"`),
        );
        yield* transaction.insert(attributeDefinitions).values(definition(attributeDefinitionId, canonicalUnit));
        yield* transaction.execute(
          sql.raw(`ALTER TABLE "catalog"."attribute_definitions" ENABLE TRIGGER "${trigger}"`),
        );
      }),
    );
  /** A Tenant's own Unit, recorded before Units could carry a base. */
  const ownUnit = (
    code: string,
    revisions: readonly {
      readonly dimension?: string;
      readonly effectiveFrom?: Date;
      readonly lifecycleState?: string;
    }[],
  ) =>
    Effect.gen(function* insertOwnUnit() {
      const unitId = randomUUID();
      yield* admin.insert(configurationUnits).values({ code, tenantId, unitId });
      yield* admin.insert(configurationUnitRevisions).values(
        revisions.map((revision, index) => ({
          actingPrincipalId: principalId,
          actionInvocationId: randomUUID(),
          dimension: revision.dimension ?? 'length',
          effectiveFrom: revision.effectiveFrom ?? new Date(past.getTime() + index * 86_400_000),
          evidenceRefs: ['merchant:unit'],
          lifecycleState: revision.lifecycleState ?? 'ACTIVE',
          meaning: `Merchant unit ${code}`,
          reason: 'Merchant unit',
          revision: index + 1,
          tenantId,
          unitId,
        })),
      );
      return unitId;
    });
  const bind = (attributeDefinitionId: string, unitSymbol: string, unitId: string, state: 'BOUND' | 'RETIRED') =>
    admin.transaction((transaction) =>
      Effect.gen(function* insertBinding() {
        const bindingId = randomUUID();
        yield* transaction
          .insert(discoveryUnitBindings)
          .values({ attributeDefinitionId, bindingId, currentRevision: 1, tenantId, unitSymbol });
        yield* transaction.insert(discoveryUnitBindingRevisions).values({
          actingPrincipalId: principalId,
          actionInvocationId: randomUUID(),
          bindingId,
          reason: 'Merchant binding',
          revision: 1,
          state,
          tenantId,
          unitId,
          unitRevision: 1,
        });
      }),
    );
  const bindingOf = (attributeDefinitionId: string, unitSymbol: string) =>
    admin
      .select({
        revision: discoveryUnitBindingRevisions.revision,
        state: discoveryUnitBindingRevisions.state,
        unitId: discoveryUnitBindingRevisions.unitId,
        unitRevision: discoveryUnitBindingRevisions.unitRevision,
      })
      .from(discoveryUnitBindings)
      .innerJoin(
        discoveryUnitBindingRevisions,
        and(
          eq(discoveryUnitBindingRevisions.tenantId, discoveryUnitBindings.tenantId),
          eq(discoveryUnitBindingRevisions.bindingId, discoveryUnitBindings.bindingId),
          eq(discoveryUnitBindingRevisions.revision, discoveryUnitBindings.currentRevision),
        ),
      )
      .where(
        and(
          eq(discoveryUnitBindings.tenantId, tenantId),
          eq(discoveryUnitBindings.attributeDefinitionId, attributeDefinitionId),
          eq(discoveryUnitBindings.unitSymbol, unitSymbol),
        ),
      )
      .pipe(Effect.map(([row]) => row));
  const unitHistory = (unitId: string) =>
    admin
      .select({ baseUnitId: configurationUnitRevisions.baseUnitId, revision: configurationUnitRevisions.revision })
      .from(configurationUnitRevisions)
      .where(and(eq(configurationUnitRevisions.tenantId, tenantId), eq(configurationUnitRevisions.unitId, unitId)))
      .orderBy(configurationUnitRevisions.revision);
  const declare = (attributeDefinitionIds: readonly string[]) =>
    declareProduct(admin, { attributeDefinitionIds, principalId, productId, tenantId });
  /** Set the Product's value through Catalog's own write path and answer what it stored. */
  const setLength = (attributeDefinitionId: string, amount: number, unit: string) =>
    runtime
      .transaction((transaction: CatalogTransaction) =>
        Effect.gen(function* persistLength() {
          yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
          const service = yield* attributeValuesPersistenceForScope(
            // @ts-expect-error The real test transaction lacks only Core's private scope brand.
            transaction,
            scope,
          );
          return yield* service.setProductValues({
            actionInvocationId: randomUUID(),
            attributeDefinitionRef: reference('attribute-definition', attributeDefinitionId, tenantId),
            expectedRevision: null,
            principalId,
            productRef: reference('product', productId, tenantId),
            reason: 'Measured length',
            values: [{ amount, kind: 'MEASUREMENT', unit }],
          });
        }).pipe(Effect.provide(NodeCrypto.layer)),
      )
      .pipe(
        Effect.flatMap(({ attributeValueSetId }) =>
          admin
            .select({ amount: attributeValueItems.numericValue, unit: attributeValueItems.unit })
            .from(attributeValueItems)
            .where(eq(attributeValueItems.attributeValueSetId, attributeValueSetId)),
        ),
        Effect.map(([stored]) => [Number(stored?.amount), stored?.unit]),
      );
  // The migration's own backfill, narrowed to this Tenant so parallel suites keep their data.
  const runBackfill = admin.execute(
    sql.raw(backfill.replace('ORDER BY', `AND d."tenant_id" = '${tenantId}'::uuid ORDER BY`)),
  );
  return { bind, bindingOf, declare, existingDefinition, ownUnit, runBackfill, setLength, unitHistory };
});

// Fresh IDs isolate every run in the shared disposable database.
it.live('converts an existing Tenant’s cm and mm values after the migration without any manual step', () =>
  Effect.scoped(
    Effect.gen(function* existingTenantUnits() {
      expect(backfill).toContain('provision_standard_length_units');
      const fixture = yield* tenantFixture();
      const existingId = randomUUID();
      yield* fixture.existingDefinition(existingId, 'mm');
      expect(yield* fixture.bindingOf(existingId, 'cm')).toBeUndefined();
      // The migration's backfill provisions it; running it again changes nothing.
      yield* fixture.runBackfill;
      const first = [yield* fixture.bindingOf(existingId, 'cm'), yield* fixture.bindingOf(existingId, 'mm')];
      yield* fixture.runBackfill;
      expect([yield* fixture.bindingOf(existingId, 'cm'), yield* fixture.bindingOf(existingId, 'mm')]).toEqual(first);
      expect(first).toMatchObject([
        { revision: 1, state: 'BOUND' },
        { revision: 1, state: 'BOUND' },
      ]);
      yield* fixture.declare([existingId]);
      expect(yield* fixture.setLength(existingId, 8, 'cm')).toEqual([80, 'mm']);
      // A unit with no recorded conversion is refused, never guessed.
      expect(yield* Effect.flip(fixture.setLength(existingId, 3, 'inch'))).toMatchObject({
        conflict: 'INVALID_VALUE',
      });
    }),
  ),
);

it.live('carries cm = 10 mm onto the Units a Tenant had already bound, whatever its own m, cm or mm codes', () =>
  Effect.scoped(
    Effect.gen(function* tenantOwnUnits() {
      const fixture = yield* tenantFixture();
      // Codes the Tenant took: 'm' measures time, 'cm' is retired, 'mm' is a base-less length Unit.
      yield* fixture.ownUnit('m', [{ dimension: 'time' }]);
      yield* fixture.ownUnit('cm', [{}, { lifecycleState: 'RETIRED' }]);
      const ownMillimetre = yield* fixture.ownUnit('mm', [{}]);
      const ownCentimetre = yield* fixture.ownUnit('centi', [{}]);
      // The next revision of this one is already scheduled: nothing is recorded in front of it.
      const nextYear = DateTime.toDateUtc(DateTime.add(yield* DateTime.now, { days: 365 }));
      const scheduled = yield* fixture.ownUnit('millis', [{}, { effectiveFrom: nextYear }]);
      const [boundMm, retiredCm, scheduledMm] = [randomUUID(), randomUUID(), randomUUID()];
      yield* fixture.existingDefinition(boundMm, 'mm');
      yield* fixture.existingDefinition(retiredCm, 'cm');
      yield* fixture.existingDefinition(scheduledMm, 'mm');
      yield* fixture.bind(boundMm, 'mm', ownMillimetre, 'BOUND');
      yield* fixture.bind(retiredCm, 'cm', ownCentimetre, 'RETIRED');
      yield* fixture.bind(scheduledMm, 'mm', scheduled, 'BOUND');
      yield* fixture.runBackfill;
      yield* fixture.runBackfill;

      // The Tenant's own base-less Unit keeps its identity, gains the base once, and its binding follows.
      expect(yield* fixture.unitHistory(ownMillimetre)).toMatchObject([
        { baseUnitId: null, revision: 1 },
        { baseUnitId: expect.any(String), revision: 2 },
      ]);
      expect(yield* fixture.bindingOf(boundMm, 'mm')).toMatchObject({
        revision: 2,
        state: 'BOUND',
        unitId: ownMillimetre,
        unitRevision: 2,
      });
      // Hiding a symbol from Search does not stop Catalog converting it.
      expect(yield* fixture.bindingOf(retiredCm, 'cm')).toMatchObject({ state: 'RETIRED', unitId: ownCentimetre });
      // A Unit with a scheduled successor keeps its history; the symbol moves to Catalog's standard Unit.
      expect(yield* fixture.unitHistory(scheduled)).toHaveLength(2);
      expect((yield* fixture.bindingOf(scheduledMm, 'mm'))?.unitId).not.toBe(scheduled);

      yield* fixture.declare([boundMm, retiredCm, scheduledMm]);
      expect(yield* fixture.setLength(boundMm, 8, 'cm')).toEqual([80, 'mm']);
      expect(yield* fixture.setLength(retiredCm, 80, 'mm')).toEqual([8, 'cm']);
      expect(yield* fixture.setLength(scheduledMm, 8, 'cm')).toEqual([80, 'mm']);
    }),
  ),
);

it.live('provisions the standard Units once when two length attributes of one Tenant are created together', () =>
  Effect.scoped(
    Effect.gen(function* concurrentDefinitions() {
      const fixture = yield* tenantFixture();
      const [first, second] = [randomUUID(), randomUUID()];
      yield* Effect.all([fixture.existingDefinition(first, 'mm'), fixture.existingDefinition(second, 'cm')], {
        concurrency: 2,
      });
      yield* Effect.all([fixture.runBackfill, fixture.runBackfill], { concurrency: 2 });
      const [firstCm, secondCm] = [yield* fixture.bindingOf(first, 'cm'), yield* fixture.bindingOf(second, 'cm')];
      expect(firstCm?.unitId).toBeDefined();
      expect(secondCm?.unitId).toBe(firstCm?.unitId);
    }),
  ),
);
