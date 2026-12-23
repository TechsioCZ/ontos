import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { NodeCrypto } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { CreateProductUnitPayloadSchema } from '../../shared/actions/create-product-unit.ts';
import { DecideProductTypeUnnecessaryPayloadSchema } from '../../shared/actions/decide-product-type-unnecessary.ts';
import { SetProductSupplementaryFactsPayloadSchema } from '../../shared/actions/set-product-supplementary-facts.ts';
import { SetProductUnitTargetDivisibilityPayloadSchema } from '../../shared/actions/set-product-unit-target-divisibility.ts';
import {
  catalogRelations,
  catalogSourceCorrelations,
  productLocalizedFactRevisions,
  products,
  productVariantAxisEvents,
  productVariants,
} from '../../src/database/schema.ts';
import { gtinPersistenceForScope } from '../../src/persistence/gtin-persistence.ts';
import { localizedProductFactsPersistenceForScope } from '../../src/persistence/localized-product-facts-persistence.ts';
import { productImportStateReadsForScope } from '../../src/persistence/product-import-state-reads.ts';
import { productSupplementaryFactsPersistenceForScope } from '../../src/persistence/product-supplementary-facts-persistence.ts';
import { productTypeUntypedDecisionPersistenceForScope } from '../../src/persistence/product-type-untyped-decision-persistence.ts';
import { productUnitPersistenceForScope } from '../../src/persistence/product-unit-persistence.ts';
import { productUnitTargetBasisForScope } from '../../src/persistence/product-unit-target-basis.ts';
import { axisFreeCombinationKey } from '../../src/persistence/variant-current-basis.ts';
import { catalogCodeReadsForScope } from '../../src/persistence/variant-code-reads.ts';
import { withUnrecordedStaffWrites } from '../support/recording-staff-writers.ts';

interface ExpectedUnit {
  expectedCurrentRevision?: number;
}

const FIRST_CODE = '4006381333931';
const SECOND_CODE = '5901234123457';

/*
 * A source re-import against the real Catalog tables under the runtime role: it reads what Catalog holds, writes with
 * the returned revisions, and a stale revision is refused.
 */
it.live('reads and overwrites what a source re-import holds about a Product', () =>
  Effect.scoped(
    Effect.gen(function* reimport() {
      const tenantId = randomUUID();
      const principalId = randomUUID();
      const productId = randomUUID();
      const variantId = randomUUID();
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const scope = {
        ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
          authContextRef: 'job:catalog-product-import-test:run:1',
          authMethod: 'system',
          principalId,
          tenantId,
        }),
        correlationId: 'catalog-product-import-test',
      };
      const inTenant = <Value, Failure, Requirements>(
        operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
      ) =>
        runtime.transaction((transaction) =>
          installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
            Effect.flatMap(operation),
            withUnrecordedStaffWrites,
          ),
        );
      const productRef = yield* Schema.decodeUnknownEffect(ProductRefSchema)({
        moduleId: 'commerce.catalog',
        resourceId: productId,
        resourceType: 'commerce.catalog.product',
        tenantId,
      });
      const variantRef = yield* Schema.decodeUnknownEffect(VariantRefSchema)({
        moduleId: 'commerce.catalog',
        resourceId: variantId,
        resourceType: 'commerce.catalog.variant',
        tenantId,
      });

      const created = { createdByActionInvocationId: randomUUID(), createdByPrincipalId: principalId };
      yield* admin
        .insert(products)
        .values({ ...created, lifecycleState: 'ACTIVE', name: 'Chair', productId, tenantId });
      yield* admin.insert(productVariantAxisEvents).values({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        attributeDefinitionIds: [],
        attributeDefinitionRevisions: [],
        axisRevision: 1,
        evidenceRefs: ['fixture:axes'],
        productId,
        reason: 'No distinguishing axes',
        tenantId,
      });
      yield* admin.insert(productVariants).values({
        ...created,
        combinationAxisRevision: 1,
        combinationKey: axisFreeCombinationKey(),
        lifecycleState: 'ACTIVE',
        productId,
        tenantId,
        variantId,
      });

      const readState = inTenant((transaction) =>
        productImportStateReadsForScope(transaction, scope).pipe(
          Effect.flatMap((reads) => reads.find(productRef)),
          Effect.map(Option.getOrThrow),
          Effect.provide(NodeCrypto.layer),
        ),
      );
      const setTexts = (expectedRevision: number, shortDescription: string) =>
        inTenant((transaction) =>
          localizedProductFactsPersistenceForScope(transaction, scope).changeProduct({
            actionInvocationId: randomUUID(),
            evidenceRefs: ['fixture:erp'],
            expectedRevision,
            locale: 'cs-CZ',
            principalId,
            productRef,
            reason: 'ERP product import',
            value: { facts: { description: 'Long text', name: 'Židle', shortDescription }, kind: 'SET' },
          }),
        );

      expect(yield* setTexts(0, 'First short text')).toEqual({ kind: 'CHANGED', revision: 1 });
      const [held] = (yield* readState).localized;
      expect(held).toEqual({
        description: 'Long text',
        locale: 'cs-CZ',
        name: 'Židle',
        revision: 1,
        shortDescription: 'First short text',
      });
      expect(yield* setTexts(held?.revision ?? 0, 'Second short text')).toEqual({ kind: 'CHANGED', revision: 2 });
      expect(yield* setTexts(1, 'Third short text')).toEqual({ actualRevision: 2, kind: 'STALE' });
      expect((yield* readState).localized).toEqual([
        {
          description: 'Long text',
          locale: 'cs-CZ',
          name: 'Židle',
          revision: 2,
          shortDescription: 'Second short text',
        },
      ]);
      expect(
        yield* admin
          .select({ shortDescription: productLocalizedFactRevisions.shortDescription })
          .from(productLocalizedFactRevisions)
          .where(eq(productLocalizedFactRevisions.productId, productId))
          .orderBy(productLocalizedFactRevisions.revision),
      ).toEqual([{ shortDescription: 'First short text' }, { shortDescription: 'Second short text' }]);

      const supplement = (expectedRevision: number, values: Readonly<Record<string, number | string>>) =>
        inTenant((transaction) =>
          productSupplementaryFactsPersistenceForScope(transaction, scope).change({
            actionInvocationId: randomUUID(),
            payload: Schema.decodeUnknownSync(SetProductSupplementaryFactsPayloadSchema)({
              ...values,
              evidenceRefs: ['fixture:erp'],
              expectedRevision,
              productRef,
              reason: 'ERP product import',
            }),
            principalId,
          }),
        );
      const facts = { internalDescription: 'Only for the warehouse', volumeUnit: 'l', warrantyMonths: 24 };
      expect(yield* supplement(0, facts)).toEqual({ changed: true, kind: 'STORED', revision: 1 });
      expect(yield* supplement(0, facts)).toEqual({ changed: false, kind: 'STORED', revision: 1 });
      expect(yield* supplement(0, { warrantyMonths: 12 })).toEqual({ actualRevision: 1, kind: 'STALE' });
      expect((yield* readState).supplementaryFacts).toEqual({ ...facts, revision: 1 });
      expect(yield* supplement(1, { warrantyMonths: 12 })).toEqual({ changed: true, kind: 'STORED', revision: 2 });
      expect((yield* readState).supplementaryFacts).toEqual({ revision: 2, warrantyMonths: 12 });

      const createUnit = (code: string) => {
        const unitId = randomUUID();
        const unitRef = {
          moduleId: 'commerce.catalog',
          resourceId: unitId,
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        };
        return inTenant((transaction) =>
          productUnitPersistenceForScope(transaction, scope).create({
            actionInvocationId: randomUUID(),
            payload: Schema.decodeUnknownSync(CreateProductUnitPayloadSchema)({
              code,
              evidenceRefs: ['fixture:erp'],
              label: code,
              reason: 'ERP names this Unit',
              rule: { rounding: 'HALF_UP', step: '1' },
              unitRef,
            }),
            principalId,
          }),
        ).pipe(Effect.as(unitRef));
      };
      const piece = yield* createUnit('ks');
      const box = yield* createUnit('bal');
      const assignUnit = (unit: typeof piece, expectedCurrentRevision?: number) =>
        Effect.gen(function* assign() {
          const state = yield* readState;
          const expected: ExpectedUnit = {};
          if (expectedCurrentRevision !== undefined) {
            expected.expectedCurrentRevision = expectedCurrentRevision;
          }
          return yield* inTenant((transaction) =>
            productUnitPersistenceForScope(
              transaction,
              scope,
              productUnitTargetBasisForScope(transaction, scope),
            ).setTargetDivisibility({
              actionInvocationId: randomUUID(),
              payload: Schema.decodeUnknownSync(SetProductUnitTargetDivisibilityPayloadSchema)({
                divisible: false,
                evidenceRefs: ['fixture:erp'],
                ...expected,
                expectedSources: {
                  product: { resourceRef: productRef, revision: state.revision },
                  variant: { resourceRef: variantRef, revision: state.variants[0]?.revision },
                },
                reason: 'ERP product import',
                target: { targetId: variantId, targetType: 'commerce.catalog.variant', tenantId, unit },
              }),
              principalId,
            }),
          );
        });
      expect(yield* assignUnit(piece)).toHaveProperty('targetDivisibility.revision', 1);
      expect(yield* assignUnit(box, 1)).toHaveProperty('targetDivisibility.revision', 2);
      expect(yield* assignUnit(piece, 1)).toHaveProperty('actualRevision', 2);
      expect((yield* readState).variants[0]?.unit).toEqual({ divisible: false, revision: 2, unitRef: box });
      const units = yield* inTenant((transaction) =>
        catalogCodeReadsForScope(transaction, scope).unitsByCode(['bal', 'ks', 'unknown']),
      );
      expect(units.units.map(({ code, unitRef }) => [code, unitRef.resourceId])).toEqual([
        ['bal', box.resourceId],
        ['ks', piece.resourceId],
      ]);

      const beforeDecision = yield* readState;
      expect(beforeDecision.untypedDecision.revision).toBe(0);
      yield* inTenant((transaction) =>
        productTypeUntypedDecisionPersistenceForScope(transaction, scope).pipe(
          Effect.flatMap((persistence) =>
            persistence.decide({
              actionInvocationId: randomUUID(),
              payload: Schema.decodeUnknownSync(DecideProductTypeUnnecessaryPayloadSchema)({
                decisionState: 'CONFIRMED',
                evidenceRefs: ['fixture:erp'],
                expectedAxisRevision: beforeDecision.axisRevision,
                expectedDecisionRevision: 0,
                expectedProductRevision: beforeDecision.revision,
                expectedValueRevisionTokens: beforeDecision.untypedDecision.expectedValueRevisionTokens,
                expectedVariantRevisionTokens: beforeDecision.untypedDecision.expectedVariantRevisionTokens,
                productRef,
                reason: 'ERP product import',
                structuredAttributesRequired: false,
                variantAxesRequired: false,
              }),
              principalId,
            }),
          ),
          Effect.provide(NodeCrypto.layer),
        ),
      );
      expect((yield* readState).untypedDecision).toMatchObject({ revision: 1, state: 'CONFIRMED' });

      const target = { kind: 'VARIANT' as const, tenantId, variantId };
      const effectiveAt = DateTime.toDateUtc(yield* DateTime.now);
      const confirm = (code: string, expectedRevision = 0, confirmed = target) =>
        inTenant((transaction) =>
          gtinPersistenceForScope(transaction, scope).confirm({
            actionInvocationId: randomUUID(),
            attributionEvidenceRef: `fixture:gtin:${code}`,
            code,
            effectiveAt,
            expectedRevision,
            principalId,
            reason: 'ERP product import',
            target: confirmed,
          }),
        );
      const listCodes = inTenant((transaction) =>
        catalogCodeReadsForScope(transaction, scope).gtinAssignments([variantRef]),
      );
      yield* confirm(FIRST_CODE);
      const [assigned] = (yield* listCodes).assignments;
      expect(assigned).toMatchObject({ code: FIRST_CODE, revision: 1, state: 'CONFIRMED' });
      const retired = yield* inTenant((transaction) =>
        gtinPersistenceForScope(transaction, scope).retire({
          actionInvocationId: randomUUID(),
          attributionEvidenceRef: 'fixture:gtin:retired',
          code: FIRST_CODE,
          effectiveAt,
          expectedRevision: assigned?.revision ?? 0,
          previousTarget: target,
          principalId,
          reason: 'ERP no longer states this code',
          supersededEvidenceRef: assigned?.attributionEvidenceRef ?? '',
        }),
      );
      expect(retired).toHaveProperty('revision', 2);
      yield* confirm(SECOND_CODE);
      expect((yield* listCodes).assignments.map(({ code, state }) => [code, state])).toEqual([
        [FIRST_CODE, 'RETIRED'],
        [SECOND_CODE, 'CONFIRMED'],
      ]);

      // The source states the dropped code again and takes the retired assignment back.
      expect(yield* confirm(FIRST_CODE)).toHaveProperty('actualRevision', 2);
      expect(yield* confirm(FIRST_CODE, 2, { ...target, variantId: randomUUID() })).toHaveProperty('reason');
      expect(yield* confirm(FIRST_CODE, 2)).toHaveProperty('revision', 3);
      expect(yield* confirm(FIRST_CODE, 3)).toHaveProperty('reason');
      expect((yield* listCodes).assignments.map(({ code, state }) => [code, state])).toEqual([
        [FIRST_CODE, 'CONFIRMED'],
        [SECOND_CODE, 'CONFIRMED'],
      ]);

      // The source moves a code to another card: once it is retired, the other Variant takes it from that revision.
      const otherProductId = randomUUID();
      const otherVariantId = randomUUID();
      const otherTarget = { ...target, variantId: otherVariantId };
      yield* admin
        .insert(products)
        .values({ ...created, lifecycleState: 'ACTIVE', name: 'Table', productId: otherProductId, tenantId });
      yield* admin.insert(productVariantAxisEvents).values({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        attributeDefinitionIds: [],
        attributeDefinitionRevisions: [],
        axisRevision: 1,
        evidenceRefs: ['fixture:axes'],
        productId: otherProductId,
        reason: 'No distinguishing axes',
        tenantId,
      });
      yield* admin.insert(productVariants).values({
        ...created,
        combinationAxisRevision: 1,
        combinationKey: axisFreeCombinationKey(),
        lifecycleState: 'ACTIVE',
        productId: otherProductId,
        tenantId,
        variantId: otherVariantId,
      });
      const [, second] = (yield* listCodes).assignments;
      yield* inTenant((transaction) =>
        gtinPersistenceForScope(transaction, scope).retire({
          actionInvocationId: randomUUID(),
          attributionEvidenceRef: 'fixture:gtin:moved',
          code: SECOND_CODE,
          effectiveAt,
          expectedRevision: 1,
          previousTarget: target,
          principalId,
          reason: 'ERP moved this code',
          supersededEvidenceRef: second?.attributionEvidenceRef ?? '',
        }),
      );
      expect(yield* confirm(SECOND_CODE, 1, otherTarget)).toHaveProperty('actualRevision', 2);
      expect(yield* confirm(SECOND_CODE, 2, otherTarget)).toHaveProperty('revision', 3);
      const byCode = yield* inTenant((transaction) =>
        catalogCodeReadsForScope(transaction, scope).gtinAssignments([], [SECOND_CODE]),
      );
      expect(byCode.assignments.map(({ code, variantRef: holder }) => [code, holder.resourceId])).toEqual([
        [SECOND_CODE, otherVariantId],
      ]);

      yield* admin.insert(catalogSourceCorrelations).values({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        entityKind: 'VARIANT',
        intentFingerprint: 'f'.repeat(64),
        issuerId: 'abra',
        mappingRevision: '1',
        productId,
        recordId: 'variant:sku:CHAIR-1',
        recordNamespace: 'products',
        routeScope: 'symmy',
        tenantId,
        variantId,
      });
      expect(
        yield* inTenant((transaction) => catalogCodeReadsForScope(transaction, scope).variantCodes([variantRef])),
      ).toEqual({
        variants: [
          {
            localizedNames: [{ locale: 'cs-CZ', name: 'Židle' }],
            productName: 'Chair',
            productRef,
            sourceRecordId: 'variant:sku:CHAIR-1',
            variantRef,
          },
        ],
      });
    }),
  ),
);
