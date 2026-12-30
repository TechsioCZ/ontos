import type { OperationalScope } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { PriceIdentityKey } from '@app/pricing-contracts/domain/price-definition';
import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import type {
  PriceSourceAssertionInput,
  PriceSourceEvidence,
} from '@app/pricing-contracts/domain/price-source-provenance';
import type { PriceRef } from '@app/pricing-contracts/resources/price';
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type {
  DefinePricePersistenceCommand,
  PricePersistence,
  PriceActionResultLookupPersistence,
} from '../../src/services/price-persistence.service.ts';
import { pricePersistenceForScope } from '../../src/services/price-persistence.service.ts';
import {
  acceptedPriceSourceProvenanceMatches,
  preparePriceSourceEvidence,
  unchangedPriceSourceProvenanceMatches,
} from '../../src/services/price-source-provenance.service.ts';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { priceGroupSourcePricesPersistenceForScope } from '../../src/persistence/price-group-source-prices-persistence.ts';
import type { PriceGroupSourcePricesRequest } from '../../shared/apis/price-group-source-prices.ts';
import { deletePriceSourceRows } from '../support/price-source-rows.ts';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const tenantId = 'e7600000-0000-4000-8000-000000000001';
const legalEntityId = 'e7600000-0000-4000-8000-000000000002';
const principalId = 'e7600000-0000-4000-8000-000000000003';
const canonicalPriceId = 'e7600000-0000-4000-8000-000000000004';
const replayPriceId = 'e7600000-0000-4000-8000-000000000005';
const effectiveFrom = '2026-09-27T10:00:00.000Z';

type PricingTestDatabase = TestDatabaseFromClient<typeof coreRelations>;
type PricingTransaction = Parameters<Parameters<PricingTestDatabase['transaction']>[0]>[0];

const instant = (value: string) => DateTime.toDateUtc(DateTime.makeUnsafe(value));
const unitRef = {
  moduleId: 'commerce.catalog' as const,
  resourceId: 'e7600000-0000-4000-8000-000000000006',
  resourceType: 'commerce.catalog.product-unit' as const,
  tenantId,
};
const identityKey: PriceIdentityKey = {
  catalogSelection: {
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: 'e7600000-0000-4000-8000-000000000007',
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
    variantRef: {
      moduleId: 'commerce.catalog',
      resourceId: 'e7600000-0000-4000-8000-000000000008',
      resourceType: 'commerce.catalog.variant',
      tenantId,
    },
  },
  commercialScope: { channelId: 'B2C', marketId: 'cz-launch', sellingLegalEntityId: legalEntityId },
  currencyCode: 'CZK',
  priceGroupSelector: { kind: 'NO_GROUP' },
  unitBasis: { quantity: '1.000000000', unitRef },
};
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: 'e7600000-0000-4000-8000-000000000009',
    authContextRef: 'session:price-source-provenance-postgres',
    authMethod: 'session',
    legalEntityId,
    principalId,
    tenantId,
  }),
  correlationId: 'price-source-provenance-postgres',
};

const priceRef = (resourceId: string): PriceRef => ({
  moduleId: 'commerce.pricing',
  resourceId,
  resourceType: 'commerce.pricing.price',
  tenantId,
});

const sourceAssertion = (input: {
  readonly amount?: string;
  readonly effectiveAt?: string;
  readonly importedAt: string;
  readonly sourceAssertionId: string;
  readonly sourceAuthorityRef?: string | undefined;
  readonly sourceChangeCorrelation?: string;
  readonly sourceRecordVersion?: string;
}): PriceSourceAssertionInput =>
  Schema.decodeSync(PriceSourceAssertionInputSchema)({
    lineage: { kind: 'INITIAL' },
    mapping: { mappingContractRef: 'erp-price-v2', mappingContractVersion: '2' },
    originalAssertion: {
      monetaryAmount: { amount: input.amount ?? '100.000000000', currencyCode: 'CZK' },
      monetaryBoundary: 'PRE_TAX',
      unitBasis: { quantity: '1.000000000', unitRef },
    },
    sourceAssertionId: input.sourceAssertionId,
    sourceAuthority: { sourceAuthorityRef: input.sourceAuthorityRef ?? 'pricing-owner', sourceAuthorityVersion: '7' },
    sourceRecord: {
      sourceChangeCorrelation: input.sourceChangeCorrelation ?? 'erp-change-84',
      sourceRecordRef: 'erp-price-row-42',
      sourceRecordVersion: input.sourceRecordVersion ?? '9',
      sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'erp-eu' },
    },
    timing: {
      importedAt: input.importedAt,
      ownerBusinessEffectiveAt: input.effectiveAt ?? effectiveFrom,
      sourceEffectiveAt: input.effectiveAt ?? '2026-09-27T09:55:00.000Z',
    },
  });

const evidenceFor = (
  assertion: PriceSourceAssertionInput,
  recordedAt: string,
  assertedIdentityKey: PriceIdentityKey = identityKey,
): PriceSourceEvidence => {
  const prepared = preparePriceSourceEvidence({
    actingPrincipalId: principalId,
    effectiveFrom: assertion.timing.ownerBusinessEffectiveAt,
    identityKey: assertedIdentityKey,
    monetaryAmount: assertion.originalAssertion.monetaryAmount,
    sourceAssertion: assertion,
    tenantId,
    trustedOperationAt: instant(recordedAt),
  });
  if (prepared.outcome !== 'READY_FOR_CANONICAL_WRITE') {
    throw new Error(`Expected ready source evidence, received ${prepared.outcome}`);
  }
  return prepared.evidence;
};

const defineCommand = (input: {
  readonly actionInvocationId: string;
  readonly evidence: PriceSourceEvidence;
  readonly identityKey?: PriceIdentityKey;
  readonly priceId: string;
  readonly requestCorrelationId: string;
}): DefinePricePersistenceCommand => ({
  actingPrincipalId: principalId,
  actionInvocationId: input.actionInvocationId,
  effectiveFrom: input.evidence.sourceAssertion.timing.ownerBusinessEffectiveAt,
  identityKey: input.identityKey ?? identityKey,
  monetaryAmount: input.evidence.sourceAssertion.originalAssertion.monetaryAmount,
  priceRef: priceRef(input.priceId),
  reason: 'Record the exact owner-qualified source Price.',
  requestCorrelationId: input.requestCorrelationId,
  sourceEvidence: input.evidence,
  trustedOperationAt: instant(input.evidence.recordedAt),
});

/**
 * What a source such as Symmy sends for one stable price record: a new Price id, source assertion and change
 * correlation each time, the same source authority and mapping, its own effective time.
 */
const sourceDefine = (input: {
  readonly actionInvocationId: string;
  readonly amount: string;
  readonly effectiveAt: string;
  readonly recordedAt: string;
  readonly sourceAssertionId: string;
  readonly sourceAuthorityRef?: string;
  readonly supersede?: false;
}) => {
  const evidence = evidenceFor(
    sourceAssertion({
      amount: input.amount,
      effectiveAt: input.effectiveAt,
      importedAt: input.recordedAt,
      sourceAssertionId: input.sourceAssertionId,
      sourceAuthorityRef: input.sourceAuthorityRef,
      sourceChangeCorrelation: input.sourceAssertionId,
    }),
    input.recordedAt,
  );
  const command = defineCommand({
    actionInvocationId: input.actionInvocationId,
    evidence,
    priceId: input.actionInvocationId,
    requestCorrelationId: `price-source:same-source:${input.actionInvocationId}`,
  });
  return {
    command: input.supersede === false ? command : { ...command, onExactKeyBound: 'SUPERSEDE_SAME_SOURCE' as const },
    evidence,
  };
};

const withPersistence = <Value, Failure>(
  database: PricingTestDatabase,
  operation: (persistence: PricePersistence & PriceActionResultLookupPersistence) => Effect.Effect<Value, Failure>,
) =>
  database.transaction((transaction: PricingTransaction) =>
    Effect.gen(function* scopedPricePersistence() {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                   set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
        'objects',
      );
      const ownerTransaction = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const persistence = yield* pricePersistenceForScope(ownerTransaction, scope);
      return yield* operation(persistence);
    }),
  );

const withGroupSourcePrices = (database: PricingTestDatabase, input: PriceGroupSourcePricesRequest) =>
  database.transaction((transaction: PricingTransaction) =>
    Effect.gen(function* scopedGroupPrices() {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
        'objects',
      );
      const ownerTransaction = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const service = yield* priceGroupSourcePricesPersistenceForScope(ownerTransaction, scope);
      return yield* service.list(input);
    }),
  );

const cleanup = (admin: PricingTestDatabase) => deletePriceSourceRows(admin, tenantId);

it.live('binds one exact canonical revision to one stable owner fact and retains every delivery', () =>
  Effect.scoped(
    Effect.gen(function* stableSourceFactReplay() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      yield* cleanup(admin);
      yield* Effect.addFinalizer(() => cleanup(admin).pipe(Effect.orDie));

      const firstEvidence = evidenceFor(
        sourceAssertion({
          importedAt: '2026-09-27T10:01:00.000Z',
          sourceAssertionId: 'e7600000-0000-4000-8000-000000000010',
        }),
        '2026-09-27T10:02:00.000Z',
      );
      const laterDeliveryEvidence = evidenceFor(
        sourceAssertion({
          importedAt: '2026-09-28T10:01:00.000Z',
          sourceAssertionId: 'e7600000-0000-4000-8000-000000000011',
        }),
        '2026-09-28T10:02:00.000Z',
      );
      expect(laterDeliveryEvidence.sourceFactFingerprint).toBe(firstEvidence.sourceFactFingerprint);

      const created = yield* withPersistence(runtime, (persistence) =>
        persistence.define(
          defineCommand({
            actionInvocationId: 'e7600000-0000-4000-8000-000000000012',
            evidence: firstEvidence,
            priceId: canonicalPriceId,
            requestCorrelationId: 'price-source:first-delivery',
          }),
        ),
      );
      const replayed = yield* withPersistence(runtime, (persistence) =>
        persistence.define(
          defineCommand({
            actionInvocationId: 'e7600000-0000-4000-8000-000000000013',
            evidence: laterDeliveryEvidence,
            priceId: replayPriceId,
            requestCorrelationId: 'price-source:later-delivery',
          }),
        ),
      );

      expect(created).toMatchObject({ outcome: 'CREATED' });
      expect(replayed).toMatchObject({ outcome: 'REUSED' });
      if (!('provenance' in created) || !('provenance' in replayed)) {
        return yield* Effect.die('Expected canonical source provenance');
      }
      expect(replayed.definition.priceRef).toEqual(created.definition.priceRef);
      expect(replayed.definition.revision.revisionId).toBe(created.definition.revision.revisionId);
      expect(replayed.provenance.provenanceRef).toBe(created.provenance.provenanceRef);
      // The business source fact is reused, but this delivery's native/Core invocation has its own
      // immutable result link. Never recover it by substituting the first business invocation.
      const replayReceipt = yield* withPersistence(runtime, (persistence) =>
        persistence.lookupResult({ actionInvocationId: 'e7600000-0000-4000-8000-000000000013' }),
      );
      expect(replayReceipt).toMatchObject({
        actionInvocationId: 'e7600000-0000-4000-8000-000000000013',
        outcome: 'PRICE_ACTION_RESULT_FOUND',
        result: { definition: created.definition, outcome: 'REUSED' },
      });

      expect(created.provenance.canonicalLink.revisionId).toBe(created.definition.revision.revisionId);
      expect(created.provenance.canonicalLink.effectiveFrom).toBe(effectiveFrom);
      expect(created.provenance.canonicalLink.identityKey).toEqual(identityKey);
      const serializedProvenance = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
        created.provenance,
      );
      expect(serializedProvenance).not.toContain('storefront');

      const counts = yield* admin.execute<{
        readonly deliveryCount: number;
        readonly priceRevisionCount: number;
        readonly provenanceCount: number;
      }>(
        sql`select
              (select count(*)::integer from pricing.price_source_assertion_deliveries
                where tenant_id = ${tenantId}::uuid) as "deliveryCount",
              (select count(*)::integer from pricing.price_revisions
                where tenant_id = ${tenantId}::uuid and price_id = ${canonicalPriceId}::uuid) as "priceRevisionCount",
              (select count(*)::integer from pricing.price_source_assertions
                where tenant_id = ${tenantId}::uuid) as "provenanceCount"`,
        'objects',
      );
      expect(counts).toEqual([{ deliveryCount: 2, priceRevisionCount: 1, provenanceCount: 1 }]);

      const deliveries = yield* admin.execute<{
        readonly deliveredSourceAssertionId: string;
        readonly importedAt: Date;
        readonly recordedAt: Date;
      }>(
        sql`select delivered_source_assertion_id as "deliveredSourceAssertionId",
                   imported_at as "importedAt", recorded_at as "recordedAt"
              from pricing.price_source_assertion_deliveries
             where tenant_id = ${tenantId}::uuid
             order by imported_at`,
        'objects',
      );
      expect(deliveries.map(({ deliveredSourceAssertionId }) => deliveredSourceAssertionId)).toEqual([
        'e7600000-0000-4000-8000-000000000010',
        'e7600000-0000-4000-8000-000000000011',
      ]);
      expect(deliveries[0]?.importedAt).not.toEqual(deliveries[1]?.importedAt);
      expect(deliveries[0]?.recordedAt).not.toEqual(deliveries[1]?.recordedAt);

      const competingEvidence = evidenceFor(
        sourceAssertion({
          importedAt: '2026-09-29T10:01:00.000Z',
          sourceAssertionId: 'e7600000-0000-4000-8000-000000000014',
          sourceRecordVersion: '10',
        }),
        '2026-09-29T10:02:00.000Z',
      );
      expect(competingEvidence.sourceFactFingerprint).not.toBe(firstEvidence.sourceFactFingerprint);
      expect(
        yield* withPersistence(runtime, (persistence) =>
          persistence.define(
            defineCommand({
              actionInvocationId: 'e7600000-0000-4000-8000-000000000015',
              evidence: competingEvidence,
              priceId: replayPriceId,
              requestCorrelationId: 'price-source:competing-fact',
            }),
          ),
        ),
      ).toEqual({ outcome: 'CONFLICT', reason: 'SOURCE_FACT_CONFLICT' });

      const nestedStorefrontEvidence = {
        ...firstEvidence,
        sourceAssertion: {
          ...firstEvidence.sourceAssertion,
          originalAssertion: {
            ...firstEvidence.sourceAssertion.originalAssertion,
            storefrontId: 'legacy-web-cz',
          },
        },
      };
      expect(
        yield* withPersistence(runtime, (persistence) =>
          persistence.define(
            defineCommand({
              actionInvocationId: 'e7600000-0000-4000-8000-000000000016',
              evidence: nestedStorefrontEvidence,
              priceId: replayPriceId,
              requestCorrelationId: 'price-source:nested-storefront-rejected',
            }),
          ),
        ),
      ).toEqual({ outcome: 'CONFLICT', reason: 'SOURCE_PROVENANCE_INVALID' });

      const afterConflict = yield* admin.execute<{
        readonly deliveryCount: number;
        readonly provenanceCount: number;
      }>(
        sql`select
              (select count(*)::integer from pricing.price_source_assertion_deliveries
                where tenant_id = ${tenantId}::uuid) as "deliveryCount",
              (select count(*)::integer from pricing.price_source_assertions
                where tenant_id = ${tenantId}::uuid) as "provenanceCount"`,
        'objects',
      );
      expect(afterConflict).toEqual([{ deliveryCount: 2, provenanceCount: 1 }]);
      return null;
    }),
  ),
);

it.live('links an identity-changing source correction from the old exact Price to its replacement', () =>
  Effect.scoped(
    Effect.gen(function* identityChangingCorrection() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      yield* cleanup(admin);
      yield* Effect.addFinalizer(() => cleanup(admin).pipe(Effect.orDie));

      const originalSourceAssertionId = 'e7600000-0000-4000-8000-000000000020';
      const originalEvidence = evidenceFor(
        sourceAssertion({
          importedAt: '2026-09-27T10:01:00.000Z',
          sourceAssertionId: originalSourceAssertionId,
        }),
        '2026-09-27T10:02:00.000Z',
      );
      const original = yield* withPersistence(runtime, (persistence) =>
        persistence.define(
          defineCommand({
            actionInvocationId: 'e7600000-0000-4000-8000-000000000021',
            evidence: originalEvidence,
            priceId: canonicalPriceId,
            requestCorrelationId: 'price-source:identity-correction:original',
          }),
        ),
      );
      expect(original).toMatchObject({ outcome: 'CREATED' });

      const replacementPriceId = 'e7600000-0000-4000-8000-000000000022';
      const replacementIdentityKey: PriceIdentityKey = {
        ...identityKey,
        catalogSelection: {
          ...identityKey.catalogSelection,
          variantRef: {
            ...identityKey.catalogSelection.variantRef,
            resourceId: 'e7600000-0000-4000-8000-000000000023',
          },
        },
      };
      const unknownPredecessorAssertion = yield* Schema.decodeEffect(PriceSourceAssertionInputSchema)({
        ...sourceAssertion({
          importedAt: '2026-09-27T10:03:00.000Z',
          sourceAssertionId: 'e7600000-0000-4000-8000-000000000026',
          sourceRecordVersion: '11',
        }),
        lineage: {
          correctedSourceAssertionId: 'e7600000-0000-4000-8000-000000000027',
          kind: 'CORRECTION',
          reason: 'An unknown predecessor must not establish replacement lineage.',
        },
      });
      const unknownPredecessorEvidence = evidenceFor(
        unknownPredecessorAssertion,
        '2026-09-27T10:03:30.000Z',
        replacementIdentityKey,
      );
      expect(
        yield* withPersistence(runtime, (persistence) =>
          persistence.define(
            defineCommand({
              actionInvocationId: 'e7600000-0000-4000-8000-000000000028',
              evidence: unknownPredecessorEvidence,
              identityKey: replacementIdentityKey,
              priceId: replacementPriceId,
              requestCorrelationId: 'price-source:identity-correction:unknown-predecessor',
            }),
          ),
        ),
      ).toEqual({ outcome: 'CONFLICT', reason: 'SOURCE_LINEAGE_INVALID' });

      const correctionAssertion = yield* Schema.decodeEffect(PriceSourceAssertionInputSchema)({
        ...sourceAssertion({
          importedAt: '2026-09-27T10:04:00.000Z',
          sourceAssertionId: 'e7600000-0000-4000-8000-000000000024',
          sourceRecordVersion: '10',
        }),
        lineage: {
          correctedSourceAssertionId: originalSourceAssertionId,
          kind: 'CORRECTION',
          reason: 'Correct the owner mapping from the old Variant key to the replacement Variant key.',
        },
      });
      const correctionEvidence = evidenceFor(correctionAssertion, '2026-09-27T10:05:00.000Z', replacementIdentityKey);
      const replacement = yield* withPersistence(runtime, (persistence) =>
        persistence.define(
          defineCommand({
            actionInvocationId: 'e7600000-0000-4000-8000-000000000025',
            evidence: correctionEvidence,
            identityKey: replacementIdentityKey,
            priceId: replacementPriceId,
            requestCorrelationId: 'price-source:identity-correction:replacement',
          }),
        ),
      );

      expect(replacement).toMatchObject({ outcome: 'CREATED' });
      if (!('provenance' in original) || !('provenance' in replacement)) {
        return yield* Effect.die('Expected source provenance for both canonical Price identities');
      }
      expect(replacement.definition.priceRef.resourceId).toBe(replacementPriceId);
      expect(replacement.definition.identityKey).toEqual(replacementIdentityKey);
      expect(replacement.provenance.evidence.lineage).toMatchObject({
        actingPrincipalId: principalId,
        correctedSourceAssertionId: originalSourceAssertionId,
        kind: 'CORRECTION',
      });

      const lineage = yield* admin.execute<{
        readonly correctedSourceAssertionId: null | string;
        readonly priceId: string;
        readonly priceRevisionId: string;
        readonly sourceAssertionId: string;
      }>(
        sql`select source_assertion_id as "sourceAssertionId",
                   price_id as "priceId",
                   price_revision_id as "priceRevisionId",
                   corrected_source_assertion_id as "correctedSourceAssertionId"
              from pricing.price_source_assertions
             where tenant_id = ${tenantId}::uuid
             order by recorded_at`,
        'objects',
      );
      expect(lineage).toEqual([
        {
          correctedSourceAssertionId: null,
          priceId: canonicalPriceId,
          priceRevisionId: original.definition.revision.revisionId,
          sourceAssertionId: originalSourceAssertionId,
        },
        {
          correctedSourceAssertionId: originalSourceAssertionId,
          priceId: replacementPriceId,
          priceRevisionId: replacement.definition.revision.revisionId,
          sourceAssertionId: correctionAssertion.sourceAssertionId,
        },
      ]);
      expect(replacement.provenance.canonicalLink.priceRef.resourceId).toBe(replacementPriceId);
      expect(original.provenance.canonicalLink.priceRef.resourceId).toBe(canonicalPriceId);
      return null;
    }),
  ),
);

it.live(
  'C14 source group projection lists only exact native group and issuer Current Prices with complete provenance',
  () =>
    Effect.scoped(
      Effect.gen(function* groupSourcePricesConformance() {
        const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
        const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
        const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
        yield* cleanup(admin);
        yield* Effect.addFinalizer(() => cleanup(admin).pipe(Effect.orDie));
        const groupRef = {
          moduleId: 'pricing.price-group-catalog' as const,
          resourceId: 'e7600000-0000-4000-8000-000000000050',
          resourceType: 'pricing.price-group-catalog.price-group' as const,
          tenantId,
        };
        const firstKey: PriceIdentityKey = {
          ...identityKey,
          priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: groupRef },
        };
        const secondKey: PriceIdentityKey = {
          ...firstKey,
          catalogSelection: {
            ...firstKey.catalogSelection,
            variantRef: { ...firstKey.catalogSelection.variantRef, resourceId: 'e7600000-0000-4000-8000-000000000051' },
          },
        };
        const firstAssertion = sourceAssertion({
          importedAt: '2026-09-27T10:02:00.000Z',
          sourceAssertionId: 'e7600000-0000-4000-8000-000000000052',
        });
        const secondAssertion = yield* Schema.decodeUnknownEffect(PriceSourceAssertionInputSchema)({
          ...sourceAssertion({
            importedAt: '2026-09-27T10:02:00.000Z',
            sourceAssertionId: 'e7600000-0000-4000-8000-000000000053',
          }),
          sourceRecord: {
            ...firstAssertion.sourceRecord,
            sourceSystem: { ...firstAssertion.sourceRecord.sourceSystem, sourceSystemRef: 'internal-other-issuer' },
          },
        });
        const first = yield* withPersistence(runtime, (persistence) =>
          persistence.define(
            defineCommand({
              actionInvocationId: 'e7600000-0000-4000-8000-000000000054',
              evidence: evidenceFor(firstAssertion, '2026-09-27T10:03:00.000Z', firstKey),
              identityKey: firstKey,
              priceId: canonicalPriceId,
              requestCorrelationId: 'internal-c14-group-source-first',
            }),
          ),
        );
        const second = yield* withPersistence(runtime, (persistence) =>
          persistence.define(
            defineCommand({
              actionInvocationId: 'e7600000-0000-4000-8000-000000000055',
              evidence: evidenceFor(secondAssertion, '2026-09-27T10:03:00.000Z', secondKey),
              identityKey: secondKey,
              priceId: replayPriceId,
              requestCorrelationId: 'internal-c14-group-source-second',
            }),
          ),
        );
        expect(first.outcome).toBe('CREATED');
        expect(second.outcome).toBe('CREATED');
        const request = {
          limit: 1,
          offset: 0,
          priceGroupRef: groupRef,
          sourceSystem: firstAssertion.sourceRecord.sourceSystem,
        };
        const firstPage = yield* withGroupSourcePrices(runtime, request);
        expect(firstPage.count).toBe(1);
        expect(firstPage.prices).toHaveLength(1);
        expect(firstPage.prices[0]).toMatchObject({
          price: {
            definition: { identityKey: firstKey, priceRef: priceRef(canonicalPriceId) },
            outcome: 'PRICE_DEFINITION_CURRENT',
          },
          provenance: { evidence: { sourceAssertion: { sourceRecord: firstAssertion.sourceRecord } } },
        });
        const otherIssuer = yield* withGroupSourcePrices(runtime, {
          ...request,
          sourceSystem: secondAssertion.sourceRecord.sourceSystem,
        });
        expect(otherIssuer.count).toBe(1);
        expect(otherIssuer.prices[0]).toMatchObject({ price: { definition: { priceRef: priceRef(replayPriceId) } } });
        const emptyPage = yield* withGroupSourcePrices(runtime, { ...request, offset: 1 });
        expect(emptyPage).toMatchObject({ count: 1, prices: [] });
        const wrongGroup = yield* withGroupSourcePrices(runtime, {
          ...request,
          priceGroupRef: { ...groupRef, resourceId: 'e7600000-0000-4000-8000-000000000056' },
        });
        expect(wrongGroup).toMatchObject({ count: 0, prices: [] });
        const schedule = yield* withPersistence(runtime, (persistence) =>
          persistence.readSchedule(priceRef(canonicalPriceId), instant('2026-11-01T00:00:00.000Z')),
        );
        if (schedule.outcome !== 'PRICE_SCHEDULE_CURRENT' || schedule.schedule.current === undefined) {
          return yield* Effect.die('Expected the native Current source Price schedule');
        }
        const currentRevision = schedule.schedule.current;
        const retired = yield* withPersistence(runtime, (persistence) =>
          persistence.revise({
            actingPrincipalId: principalId,
            actionInvocationId: 'e7600000-0000-4000-8000-000000000057',
            expectedCurrent: {
              effectivePeriod: currentRevision.effectivePeriod,
              priceRef: priceRef(canonicalPriceId),
              revision: currentRevision.definition.revision.revision,
              revisionId: currentRevision.definition.revision.revisionId,
              scheduleRevision: schedule.schedule.scheduleRevision,
            },
            intent: 'RETIRE_CURRENT',
            priceRef: priceRef(canonicalPriceId),
            reason: 'Internal C14 source Price read must preserve a genuine schedule gap.',
            requestCorrelationId: 'internal-c14-source-read-gap',
            trustedOperationAt: instant('2026-11-01T00:00:00.000Z'),
          }),
        );
        expect(retired.outcome).toBe('REVISED');
        const unresolved = yield* withGroupSourcePrices(runtime, request);
        expect(unresolved.count).toBe(1);
        expect(unresolved.prices[0]?.price).toMatchObject({
          outcome: 'PRICE_DEFINITION_CONFLICT',
          reason: 'ZERO_CURRENT_REVISION',
        });
        return yield* Effect.void;
      }),
    ),
);

it.live('lets the same source change its own Current Price at a bound exact key and keeps every other key bound', () =>
  Effect.scoped(
    Effect.gen(function* sameSourcePriceSupersession() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      yield* cleanup(admin);
      yield* Effect.addFinalizer(() => cleanup(admin).pipe(Effect.orDie));

      const define = (request: ReturnType<typeof sourceDefine>) =>
        withPersistence(runtime, (persistence) => persistence.define(request.command));
      const boundPriceId = 'e7600000-0000-4000-8000-000000000101';
      const firstSourceAssertionId = 'e7600000-0000-4000-8000-000000000111';
      const changedSourceAssertionId = 'e7600000-0000-4000-8000-000000000112';

      const first = yield* define(
        sourceDefine({
          actionInvocationId: boundPriceId,
          amount: '100.000000000',
          effectiveAt: '2026-09-27T10:00:00.000Z',
          recordedAt: '2026-09-27T10:02:00.000Z',
          sourceAssertionId: firstSourceAssertionId,
        }),
      );
      expect(first).toMatchObject({ definition: { priceRef: priceRef(boundPriceId) }, outcome: 'CREATED' });
      if (first.outcome !== 'CREATED') {
        return yield* Effect.die('Expected the first source Price');
      }

      // A changed amount: the same Price takes it as its next revision from the asserted time.
      const changedRequest = sourceDefine({
        actionInvocationId: 'e7600000-0000-4000-8000-000000000102',
        amount: '120.000000000',
        effectiveAt: '2026-09-28T10:00:00.000Z',
        recordedAt: '2026-09-28T10:02:00.000Z',
        sourceAssertionId: changedSourceAssertionId,
      });
      const changed = yield* define(changedRequest);
      expect(changed).toMatchObject({
        definition: {
          priceRef: priceRef(boundPriceId),
          revision: {
            effectiveFrom: '2026-09-28T10:00:00.000Z',
            monetaryAmount: { amount: '120.000000000', currencyCode: 'CZK' },
            revision: 2,
          },
        },
        outcome: 'CREATED',
        provenance: {
          evidence: {
            lineage: {
              actingPrincipalId: principalId,
              kind: 'SUPERSESSION',
              supersededSourceAssertionId: firstSourceAssertionId,
            },
            sourceAssertion: {
              lineage: { kind: 'SUPERSESSION', supersededSourceAssertionId: firstSourceAssertionId },
              sourceAssertionId: changedSourceAssertionId,
            },
          },
          provenanceRef: changedSourceAssertionId,
        },
      });
      if (changed.outcome !== 'CREATED') {
        return yield* Effect.die('Expected the superseding source revision');
      }
      // The define-price Action accepts this answer as the canonical write of the asserted fact.
      expect(
        acceptedPriceSourceProvenanceMatches({
          definition: changed.definition,
          expectedEvidence: changedRequest.evidence,
          provenance: changed.provenance,
        }),
      ).toBe(true);
      const schedule = yield* withPersistence(runtime, (persistence) =>
        persistence.readSchedule(priceRef(boundPriceId), instant('2026-09-28T10:02:00.000Z')),
      );
      if (schedule.outcome !== 'PRICE_SCHEDULE_CURRENT' || schedule.schedule.current === undefined) {
        return yield* Effect.die('Expected the revised Current source Price');
      }
      expect(schedule.schedule.current.definition.revision).toEqual(changed.definition.revision);
      expect(
        schedule.schedule.revisions.map(({ definition, effectivePeriod }) => [
          definition.revision.revision,
          effectivePeriod,
        ]),
      ).toEqual([
        [1, { effectiveFrom: '2026-09-27T10:00:00.000Z', effectiveTo: '2026-09-28T10:00:00.000Z' }],
        [2, { effectiveFrom: '2026-09-28T10:00:00.000Z', effectiveTo: null }],
      ]);
      expect(
        yield* withPersistence(runtime, (persistence) =>
          persistence.lookupResult({ actionInvocationId: 'e7600000-0000-4000-8000-000000000102' }),
        ),
      ).toMatchObject({ outcome: 'PRICE_ACTION_RESULT_FOUND', result: { outcome: 'CREATED' } });

      // The same amount again changes nothing and answers the Current source fact.
      const unchangedRequest = sourceDefine({
        actionInvocationId: 'e7600000-0000-4000-8000-000000000103',
        amount: '120.000000000',
        effectiveAt: '2026-09-29T10:00:00.000Z',
        recordedAt: '2026-09-29T10:02:00.000Z',
        sourceAssertionId: 'e7600000-0000-4000-8000-000000000113',
      });
      const unchanged = yield* define(unchangedRequest);
      expect(unchanged).toMatchObject({
        definition: { revision: changed.definition.revision },
        outcome: 'REUSED',
        provenance: { provenanceRef: changedSourceAssertionId },
      });
      if (unchanged.outcome !== 'REUSED') {
        return yield* Effect.die('Expected the unchanged source Price');
      }
      expect(
        unchangedPriceSourceProvenanceMatches({
          definition: unchanged.definition,
          expectedEvidence: unchangedRequest.evidence,
          monetaryAmount: unchangedRequest.command.monetaryAmount,
          provenance: unchanged.provenance,
        }),
      ).toBe(true);

      // A caller that does not ask for it still meets the bound key (another source: see the test below).
      const boundConflict = { outcome: 'CONFLICT', reason: 'EXACT_KEY_ALREADY_BOUND' };
      expect(
        yield* define(
          sourceDefine({
            actionInvocationId: 'e7600000-0000-4000-8000-000000000105',
            amount: '130.000000000',
            effectiveAt: '2026-09-30T10:00:00.000Z',
            recordedAt: '2026-09-30T10:02:00.000Z',
            sourceAssertionId: 'e7600000-0000-4000-8000-000000000115',
            supersede: false,
          }),
        ),
      ).toEqual(boundConflict);

      // A retired Price stays retired: after its end, and inside its retired period alike.
      const { current } = schedule.schedule;
      const retired = yield* withPersistence(runtime, (persistence) =>
        persistence.revise({
          actingPrincipalId: principalId,
          actionInvocationId: 'e7600000-0000-4000-8000-000000000106',
          expectedCurrent: {
            effectivePeriod: current.effectivePeriod,
            priceRef: priceRef(boundPriceId),
            revision: current.definition.revision.revision,
            revisionId: current.definition.revision.revisionId,
            scheduleRevision: schedule.schedule.scheduleRevision,
          },
          intent: 'RETIRE_CURRENT',
          priceRef: priceRef(boundPriceId),
          reason: 'Retire the source Price before the source asserts it again.',
          requestCorrelationId: 'price-source:same-source:retire',
          trustedOperationAt: instant('2026-10-01T10:00:00.000Z'),
        }),
      );
      expect(retired.outcome).toBe('REVISED');
      expect(
        yield* define(
          sourceDefine({
            actionInvocationId: 'e7600000-0000-4000-8000-000000000107',
            amount: '140.000000000',
            effectiveAt: '2026-10-02T10:00:00.000Z',
            recordedAt: '2026-10-02T10:02:00.000Z',
            sourceAssertionId: 'e7600000-0000-4000-8000-000000000117',
          }),
        ),
      ).toEqual({ outcome: 'CONFLICT', reason: 'UNVERIFIABLE_CURRENTNESS' });
      expect(
        yield* define(
          sourceDefine({
            actionInvocationId: 'e7600000-0000-4000-8000-000000000108',
            amount: '150.000000000',
            effectiveAt: '2026-09-30T12:00:00.000Z',
            recordedAt: '2026-10-02T10:02:00.000Z',
            sourceAssertionId: 'e7600000-0000-4000-8000-000000000118',
          }),
        ),
      ).toEqual(boundConflict);

      const counts = yield* admin.execute<{
        readonly priceCount: number;
        readonly provenanceCount: number;
        readonly revisionCount: number;
      }>(
        sql`select
              (select count(*)::integer from pricing.prices where tenant_id = ${tenantId}::uuid) as "priceCount",
              (select count(*)::integer from pricing.price_source_assertions
                where tenant_id = ${tenantId}::uuid) as "provenanceCount",
              (select count(*)::integer from pricing.price_revisions
                where tenant_id = ${tenantId}::uuid and price_id = ${boundPriceId}::uuid) as "revisionCount"`,
        'objects',
      );
      // One Price: its first source revision, the superseding one, and the owner's retirement with its fact.
      expect(counts).toEqual([{ priceCount: 1, provenanceCount: 3, revisionCount: 3 }]);
      return null;
    }),
  ),
);

it.live('keeps one group Price when the list and product imports alternate distinct source records', () =>
  Effect.scoped(
    Effect.gen(function* classPrice() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      yield* cleanup(admin);
      yield* Effect.addFinalizer(() => cleanup(admin).pipe(Effect.orDie));
      const key: PriceIdentityKey = {
        ...identityKey,
        priceGroupSelector: {
          kind: 'PRICE_GROUP',
          priceGroupRef: {
            moduleId: 'pricing.price-group-catalog',
            resourceId: 'e7600000-0000-4000-8000-000000000050',
            resourceType: 'pricing.price-group-catalog.price-group',
            tenantId,
          },
        },
      };
      const imported = (day: number, record: string, amount: string) => {
        const actionInvocationId = `e7600000-0000-4000-8000-0000000003${day}`;
        const importedAt = `2026-09-${day}T10:02:00.000Z`;
        const assertion = sourceAssertion({
          amount,
          effectiveAt: `2026-09-${day}T10:00:00.000Z`,
          importedAt,
          sourceAssertionId: `e7600000-0000-4000-8000-0000000004${day}`,
          sourceChangeCorrelation: actionInvocationId,
        });
        const evidence = evidenceFor(
          Schema.decodeSync(PriceSourceAssertionInputSchema)({
            ...assertion,
            sourceRecord: { ...assertion.sourceRecord, sourceRecordRef: record },
          }),
          importedAt,
          key,
        );
        const command = defineCommand({
          actionInvocationId,
          evidence,
          identityKey: key,
          priceId: actionInvocationId,
          requestCorrelationId: actionInvocationId,
        });
        return withPersistence(runtime, (persistence) =>
          persistence.define({ ...command, onExactKeyBound: 'SUPERSEDE_SAME_SOURCE' }),
        );
      };
      const bound = priceRef('e7600000-0000-4000-8000-000000000326');
      expect(yield* imported(26, 'list-row', '90.000000000')).toMatchObject({
        definition: { priceRef: bound },
        outcome: 'CREATED',
      });
      expect(yield* imported(27, 'product-row', '85.000000000')).toMatchObject({
        definition: { priceRef: bound, revision: { revision: 2 } },
        outcome: 'CREATED',
      });
      expect(yield* imported(28, 'list-row', '80.000000000')).toMatchObject({
        definition: { priceRef: bound, revision: { revision: 3 } },
        outcome: 'CREATED',
      });
      expect(yield* imported(29, 'product-row', '80.000000000')).toMatchObject({
        definition: { priceRef: bound, revision: { revision: 3 } },
        outcome: 'REUSED',
      });
      const schedule = yield* withPersistence(runtime, (persistence) =>
        persistence.readSchedule(bound, instant('2026-09-29T10:02:00.000Z')),
      );
      expect(schedule).toMatchObject({
        outcome: 'PRICE_SCHEDULE_CURRENT',
        schedule: {
          current: { definition: { revision: { monetaryAmount: { amount: '80.000000000' }, revision: 3 } } },
        },
      });
      return null;
    }),
  ),
);

it.live('takes a Price staff set back onto the ERP source when the ERP sends the same amount, then reuses it', () =>
  Effect.scoped(
    Effect.gen(function* otherSourceSameAmountTakeover() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      yield* cleanup(admin);
      yield* Effect.addFinalizer(() => cleanup(admin).pipe(Effect.orDie));

      const define = (request: ReturnType<typeof sourceDefine>) =>
        withPersistence(runtime, (persistence) => persistence.define(request.command));
      const boundPriceId = 'e7600000-0000-4000-8000-000000000201';
      const erpAssertionId = 'e7600000-0000-4000-8000-000000000211';
      const staffAssertionId = 'e7600000-0000-4000-8000-000000000212';
      const takeoverAssertionId = 'e7600000-0000-4000-8000-000000000213';

      const first = yield* define(
        sourceDefine({
          actionInvocationId: boundPriceId,
          amount: '7.330000000',
          effectiveAt: '2026-09-27T10:00:00.000Z',
          recordedAt: '2026-09-27T10:02:00.000Z',
          sourceAssertionId: erpAssertionId,
        }),
      );
      expect(first).toMatchObject({ outcome: 'CREATED' });

      // The staff ERP editor, another source, sets a new amount: its fact supersedes the ERP's.
      const staff = yield* define(
        sourceDefine({
          actionInvocationId: 'e7600000-0000-4000-8000-000000000202',
          amount: '7.770000000',
          effectiveAt: '2026-09-28T10:00:00.000Z',
          recordedAt: '2026-09-28T10:02:00.000Z',
          sourceAssertionId: staffAssertionId,
          sourceAuthorityRef: 'other-price-owner',
        }),
      );
      expect(staff).toMatchObject({
        definition: { revision: { monetaryAmount: { amount: '7.770000000' }, revision: 2 } },
        outcome: 'CREATED',
        provenance: { evidence: { lineage: { supersededSourceAssertionId: erpAssertionId } } },
      });

      // The ERP then sends the amount the staff editor holds: one new revision, same amount, back on the ERP source.
      const takeoverRequest = sourceDefine({
        actionInvocationId: 'e7600000-0000-4000-8000-000000000203',
        amount: '7.770000000',
        effectiveAt: '2026-09-29T10:00:00.000Z',
        recordedAt: '2026-09-29T10:02:00.000Z',
        sourceAssertionId: takeoverAssertionId,
      });
      const takeover = yield* define(takeoverRequest);
      expect(takeover).toMatchObject({
        definition: {
          priceRef: priceRef(boundPriceId),
          revision: {
            effectiveFrom: '2026-09-29T10:00:00.000Z',
            monetaryAmount: { amount: '7.770000000', currencyCode: 'CZK' },
            revision: 3,
          },
        },
        outcome: 'CREATED',
        provenance: {
          evidence: {
            lineage: { kind: 'SUPERSESSION', supersededSourceAssertionId: staffAssertionId },
            sourceAssertion: { sourceAssertionId: takeoverAssertionId },
          },
          provenanceRef: takeoverAssertionId,
        },
      });
      if (takeover.outcome !== 'CREATED') {
        return yield* Effect.die('Expected the ERP to take the Price back');
      }
      expect(
        acceptedPriceSourceProvenanceMatches({
          definition: takeover.definition,
          expectedEvidence: takeoverRequest.evidence,
          provenance: takeover.provenance,
        }),
      ).toBe(true);

      // A later unchanged ERP import is no change: it answers the ERP's own Current fact.
      const unchanged = yield* define(
        sourceDefine({
          actionInvocationId: 'e7600000-0000-4000-8000-000000000204',
          amount: '7.770000000',
          effectiveAt: '2026-09-30T10:00:00.000Z',
          recordedAt: '2026-09-30T10:02:00.000Z',
          sourceAssertionId: 'e7600000-0000-4000-8000-000000000214',
        }),
      );
      expect(unchanged).toMatchObject({
        definition: { revision: takeover.definition.revision },
        outcome: 'REUSED',
        provenance: { provenanceRef: takeoverAssertionId },
      });

      const counts = yield* admin.execute<{
        readonly current: string;
        readonly provenanceCount: number;
        readonly revisionCount: number;
      }>(
        sql`select
              (select count(*)::integer from pricing.price_source_assertions
                where tenant_id = ${tenantId}::uuid) as "provenanceCount",
              (select count(*)::integer from pricing.price_revisions
                where tenant_id = ${tenantId}::uuid and price_id = ${boundPriceId}::uuid) as "revisionCount",
              (select assertion.source_authority_ref from pricing.price_source_assertions as assertion
                where assertion.tenant_id = ${tenantId}::uuid
                  and assertion.source_assertion_id = ${takeoverAssertionId}::uuid) as "current"`,
        'objects',
      );
      // The ERP's first fact, the staff fact, the ERP's takeover; the unchanged import records nothing.
      expect(counts).toEqual([{ current: 'pricing-owner', provenanceCount: 3, revisionCount: 3 }]);
      return null;
    }),
  ),
);
