// @effect-diagnostics nodeBuiltinImport:off -- The backfill under test is the migration's own SQL; expires: 2027-03-31.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import { NodeCrypto } from '@effect/platform-node';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  attributeDefinitions,
  attributeValueItems,
  catalogRelations,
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
const backfill = migration
  .split('--> statement-breakpoint')
  .find((statement) => statement.includes('FROM "catalog"."attribute_definitions" AS d'));
const trigger = 'catalog_attribute_definition_standard_length_units';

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

// Fresh IDs isolate every run in the shared disposable database.
it.live('converts an existing Tenant’s cm and mm values after the migration without any manual step', () =>
  Effect.scoped(
    Effect.gen(function* existingTenantUnits() {
      expect(backfill).toBeDefined();
      const tenantId = randomUUID();
      const principalId = randomUUID();
      const existingId = randomUUID();
      const newId = randomUUID();
      const typeId = randomUUID();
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
      const length = (attributeDefinitionId: string) => ({
        applicableLevels: ['PRODUCT'],
        attributeDefinitionId,
        canonicalUnit: 'mm',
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
      const boundSymbols = (attributeDefinitionId: string) =>
        admin
          .select({ symbol: discoveryUnitBindings.unitSymbol })
          .from(discoveryUnitBindings)
          .where(
            and(
              eq(discoveryUnitBindings.tenantId, tenantId),
              eq(discoveryUnitBindings.attributeDefinitionId, attributeDefinitionId),
            ),
          )
          .pipe(Effect.map((rows) => rows.map(({ symbol }) => symbol).toSorted()));
      const setLength = (
        attributeDefinitionId: string,
        amount: number,
        unit: string,
        expectedRevision: number | null,
      ) =>
        runtime.transaction((transaction: CatalogTransaction) =>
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
              expectedRevision,
              principalId,
              productRef: reference('product', productId, tenantId),
              reason: 'Measured length',
              values: [{ amount, kind: 'MEASUREMENT', unit }],
            });
          }).pipe(Effect.provide(NodeCrypto.layer)),
        );

      // A length attribute recorded before the migration: no standard Units or bindings exist yet.
      yield* admin.transaction((transaction) =>
        Effect.gen(function* existingDefinition() {
          yield* transaction.execute(
            sql.raw(`ALTER TABLE "catalog"."attribute_definitions" DISABLE TRIGGER "${trigger}"`),
          );
          yield* transaction.insert(attributeDefinitions).values(length(existingId));
          yield* transaction.execute(
            sql.raw(`ALTER TABLE "catalog"."attribute_definitions" ENABLE TRIGGER "${trigger}"`),
          );
        }),
      );
      expect(yield* boundSymbols(existingId)).toEqual([]);
      // The migration's backfill provisions them; running it again changes nothing.
      yield* admin.execute(sql.raw(backfill ?? ''));
      yield* admin.execute(sql.raw(backfill ?? ''));
      expect(yield* boundSymbols(existingId)).toEqual(['cm', 'mm']);
      // A length attribute created afterwards is provisioned by the same Catalog step.
      yield* admin.insert(attributeDefinitions).values(length(newId));
      expect(yield* boundSymbols(newId)).toEqual(['cm', 'mm']);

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
        effectiveAt: new Date('2020-01-01T00:00:00.000Z'),
        productTypeId: typeId,
        reason: 'Fixture type revision',
        revision: 1,
        tenantId,
      });
      yield* admin.insert(productTypeRevisionAttributes).values(
        [existingId, newId].map((attributeDefinitionId) => ({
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
            [existingId, newId].map((attributeDefinitionId) => ({
              attributeDefinitionId,
              currentRevision: 1,
              productId,
              productLevel: true,
              tenantId,
              variantLevel: false,
            })),
          );
          yield* transaction.insert(productAttributeApplicabilityRevisions).values(
            [existingId, newId].map((attributeDefinitionId) => ({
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

      // 8 cm is the same quantity as 80 mm, with no conversion recorded by hand.
      const centimetres = yield* setLength(existingId, 8, 'cm', null);
      const millimetres = yield* setLength(newId, 80, 'mm', null);
      const stored = (attributeValueSetId: string) =>
        admin
          .select({ amount: attributeValueItems.numericValue, unit: attributeValueItems.unit })
          .from(attributeValueItems)
          .where(eq(attributeValueItems.attributeValueSetId, attributeValueSetId));
      const [fromCentimetres] = yield* stored(centimetres.attributeValueSetId);
      const [fromMillimetres] = yield* stored(millimetres.attributeValueSetId);
      expect(fromCentimetres?.unit).toBe('mm');
      expect(Number(fromCentimetres?.amount)).toBe(80);
      expect(fromCentimetres).toEqual(fromMillimetres);
      // A unit with no recorded conversion is refused, never guessed.
      expect(yield* Effect.flip(setLength(existingId, 3, 'inch', 1))).toMatchObject({ conflict: 'INVALID_VALUE' });
    }),
  ),
);
