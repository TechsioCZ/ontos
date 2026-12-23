import { randomUUID } from 'node:crypto';
import { scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  PriceGroupCodeConflict,
  PriceGroupMeaningChangeRequired,
  PriceGroupNotFound,
  PriceGroupSemanticIdentityConflict,
} from '../../shared/domain/price-group-errors.ts';
import { priceGroupCatalogRelations } from '../../src/database/schema.ts';
import { priceGroupCatalogPersistenceFromRoutineInvoker } from '../../src/persistence/price-group-catalog-persistence.ts';
import type { PriceGroupCatalogPersistence } from '../../src/persistence/price-group-catalog-persistence.ts';
import { priceGroupSourcePersistenceForScope } from '../../src/persistence/price-group-source-persistence.ts';

const createdAt = '2026-01-01T00:00:00.000Z';
const correctedAt = '2026-02-01T00:00:00.000Z';
const later = '2098-01-01T00:00:00.000Z';
const latest = '2099-01-01T00:00:00.000Z';
const instant = (value: string) => DateTime.toDateUtc(DateTime.makeUnsafe(value));
const contracts = [{ contractId: 'commerce.customer-price-group-assignment', version: 1 }];

const correlation = (recordKey: string) => ({
  issuer: 'abra',
  mappingVersion: '1',
  namespace: 'price-lists',
  recordKey,
  routeId: 'symmy-price-lists',
});

type TestDatabase = Effect.Success<ReturnType<typeof makeTestDatabaseFromClient<typeof priceGroupCatalogRelations>>>;
type TestTransaction = Parameters<Parameters<TestDatabase['transaction']>[0]>[0];

const invokerFor = (transaction: TestTransaction, scope: Parameters<typeof scopedRoutineInvokerFromTransaction>[1]) =>
  scopedRoutineInvokerFromTransaction((statement) => transaction.execute(statement, 'objects'), scope);

const withCatalog = Effect.gen(function* catalogFixture() {
  const tenantId = randomUUID();
  const principalId = randomUUID();
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, priceGroupCatalogRelations);
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, priceGroupCatalogRelations);
  const scope = { authMethod: 'system' as const, correlationId: 'source-correction', principalId, tenantId };
  const inScope = <A, E>(
    operation: (invoker: ReturnType<typeof scopedRoutineInvokerFromTransaction>) => Effect.Effect<A, E>,
  ) =>
    runtime.transaction((transaction) =>
      Effect.gen(function* ownerTransaction() {
        yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
        return yield* operation(invokerFor(transaction, scope));
      }),
    );
  const cleanup = () =>
    admin.transaction((transaction) =>
      Effect.gen(function* cleanupFixture() {
        yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
        for (const table of [
          'price_group_source_operation_receipts',
          'price_group_source_correlations',
          'price_group_containment_projection_intents',
          'price_group_compatibility_support',
          'price_group_definition_effective_intervals',
          'price_group_definition_revisions',
          'price_groups',
          'price_group_catalog_ledger',
        ]) {
          yield* transaction.execute(
            sql`delete from price_group_catalog.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`,
          );
        }
      }),
    );
  yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));

  const owner = <A, E>(operation: (persistence: PriceGroupCatalogPersistence) => Effect.Effect<A, E>) =>
    inScope((invoker) => operation(priceGroupCatalogPersistenceFromRoutineInvoker(invoker, scope)));
  const associations = inScope((invoker) =>
    Effect.flatMap(priceGroupSourcePersistenceForScope(invoker, scope), (service) =>
      service.list({ issuer: 'abra', limit: 100, namespace: 'price-lists', offset: 0, routeId: 'symmy-price-lists' }),
    ),
  );
  const groupOf = (recordKey: string) =>
    associations.pipe(
      Effect.flatMap((result) => {
        const found = result.associations.find(({ sourceCorrelation }) => sourceCorrelation.recordKey === recordKey);
        return found?.group === undefined
          ? Effect.die('Expected the source Price Group')
          : Effect.succeed({ ...found.group, priceGroupRef: found.priceGroupRef });
      }),
    );
  const head = inScope((invoker) =>
    Effect.flatMap(priceGroupSourcePersistenceForScope(invoker, scope), (service) => service.head()),
  );
  const create = (input: {
    readonly businessCode: string;
    readonly effectiveFrom: string;
    readonly purpose: string;
    readonly recordKey: string;
  }) =>
    head.pipe(
      Effect.flatMap(({ catalogRevision }) =>
        owner((persistence) =>
          persistence.createPriceGroup({
            actingPrincipalId: principalId,
            actionInvocationId: randomUUID(),
            businessCode: input.businessCode,
            classificationPurpose: input.purpose,
            compatibilityContracts: contracts,
            description: 'Source description',
            displayName: 'Source name',
            effectiveFrom: instant(input.effectiveFrom),
            expectedCatalogRevision: catalogRevision,
            reason: 'Source create',
            sourceCorrelation: correlation(input.recordKey),
            trustedEffectiveAt: instant(createdAt),
          }),
        ),
      ),
    );
  /** A restatement fenced on exactly what the source-associations read returns. */
  const restate = (input: {
    readonly actionInvocationId?: string;
    readonly businessCode?: string;
    readonly correlationKey?: string;
    readonly decision?: 'MATERIAL_CHANGE' | 'SOURCE_CORRECTION';
    readonly effectiveFrom: string;
    readonly from?: Effect.Success<ReturnType<typeof groupOf>>;
    readonly purpose: string;
    readonly recordKey: string;
  }) =>
    (input.from === undefined ? groupOf(input.recordKey) : Effect.succeed(input.from)).pipe(
      Effect.flatMap((group) => {
        const request = {
          actingPrincipalId: principalId,
          actionInvocationId: input.actionInvocationId ?? randomUUID(),
          classificationPurpose: input.purpose,
          compatibilityContracts: contracts,
          description: 'Restated description',
          displayName: 'Restated name',
          effectiveFrom: instant(input.effectiveFrom),
          expectedCurrent: {
            catalogRevision: group.catalogRevision,
            definitionRevisionId: group.definition.definitionRevisionId,
            definitionRevisionNumber: group.definition.revisionNumber,
            meaningFingerprint: group.meaningFingerprint,
            priceGroupRef: group.priceGroupRef,
          },
          reason: 'Source restatement',
          semanticDecision:
            input.decision === 'MATERIAL_CHANGE'
              ? { decision: 'MATERIAL_CHANGE' as const }
              : {
                  comparedDefinitionRevisionId: group.definition.definitionRevisionId,
                  decision: 'SOURCE_CORRECTION' as const,
                },
          sourceCorrelation: correlation(input.correlationKey ?? input.recordKey),
          trustedEffectiveAt: instant(correctedAt),
        };
        return owner((persistence) =>
          persistence.createDefinitionRevision(
            input.businessCode === undefined ? request : { ...request, businessCode: input.businessCode },
          ),
        );
      }),
    );
  return { create, groupOf, restate };
});

it.live('lets the creating source restate purpose and business code of the same Price Group', () =>
  Effect.scoped(
    Effect.gen(function* restateWhole() {
      const { create, groupOf, restate } = yield* withCatalog;
      yield* create({ businessCode: 'RETAIL', effectiveFrom: createdAt, purpose: 'Retail', recordKey: 'a' });
      yield* create({ businessCode: 'DEALER', effectiveFrom: createdAt, purpose: 'Dealer', recordKey: 'b' });
      const before = yield* groupOf('a');

      expect(
        yield* restate({
          decision: 'MATERIAL_CHANGE',
          effectiveFrom: latest,
          purpose: 'Wholesale',
          recordKey: 'a',
        }).pipe(Effect.flip),
      ).toBeInstanceOf(PriceGroupMeaningChangeRequired);
      expect(
        yield* restate({ businessCode: 'DEALER', effectiveFrom: createdAt, purpose: 'Wholesale', recordKey: 'a' }).pipe(
          Effect.flip,
        ),
      ).toBeInstanceOf(PriceGroupCodeConflict);
      expect(
        yield* restate({ effectiveFrom: createdAt, purpose: '  DEALER ', recordKey: 'a' }).pipe(Effect.flip),
      ).toBeInstanceOf(PriceGroupSemanticIdentityConflict);
      // Another record's source may not restate this group.
      expect(
        yield* restate({ correlationKey: 'b', effectiveFrom: createdAt, purpose: 'Wholesale', recordKey: 'a' }).pipe(
          Effect.flip,
        ),
      ).toBeInstanceOf(PriceGroupNotFound);
      expect(yield* groupOf('a')).toEqual(before);

      // A start before the Current definition's own applies from the operation time.
      const request = {
        actionInvocationId: randomUUID(),
        businessCode: 'WHOLESALE',
        effectiveFrom: '2025-01-01T00:00:00.000Z',
        from: before,
        purpose: 'Wholesale',
        recordKey: 'a',
      };
      const revision = yield* restate(request);
      expect(yield* restate(request)).toEqual(revision);
      expect(revision.effectivePeriod).toEqual({ effectiveFrom: correctedAt, effectiveTo: null });
      expect(yield* groupOf('a')).toMatchObject({
        businessCode: 'WHOLESALE',
        definition: {
          classificationPurpose: 'Wholesale',
          displayName: 'Restated name',
          revisionNumber: 2,
          semanticContinuity: { decision: 'SOURCE_CORRECTION' },
        },
        meaningFingerprint: before.meaningFingerprint,
        priceGroupRef: before.priceGroupRef,
      });

      // A later start stays scheduled, is visible, and can itself be restated.
      yield* restate({ effectiveFrom: latest, purpose: 'Wholesale next', recordKey: 'a' });
      expect(yield* groupOf('a')).toMatchObject({
        definition: { revisionNumber: 2 },
        upcoming: { classificationPurpose: 'Wholesale next', effectivePeriod: { effectiveFrom: latest } },
      });
      yield* restate({ effectiveFrom: later, purpose: 'Wholesale sooner', recordKey: 'a' });
      expect(yield* groupOf('a')).toMatchObject({
        definition: { effectivePeriod: { effectiveFrom: correctedAt, effectiveTo: later }, revisionNumber: 2 },
        upcoming: { effectivePeriod: { effectiveFrom: later, effectiveTo: null }, revisionNumber: 4 },
      });
      return null;
    }),
  ),
);

it.live('corrects the start of a Price Group whose first definition has not started', () =>
  Effect.scoped(
    Effect.gen(function* correctFirstStart() {
      const { create, groupOf, restate } = yield* withCatalog;
      yield* create({ businessCode: 'FUTURE', effectiveFrom: latest, purpose: 'Future', recordKey: 'f' });
      expect(yield* groupOf('f')).toMatchObject({
        definition: { effectivePeriod: { effectiveFrom: latest } },
        lifecycle: { activeFrom: latest },
      });

      yield* restate({ effectiveFrom: later, purpose: 'Future', recordKey: 'f' });
      expect(yield* groupOf('f')).toMatchObject({
        definition: { effectivePeriod: { effectiveFrom: later, effectiveTo: null }, revisionNumber: 2 },
        lifecycle: { activeFrom: later },
      });
      expect((yield* groupOf('f')).upcoming).toBeUndefined();

      yield* restate({ effectiveFrom: '2025-01-01T00:00:00.000Z', purpose: 'Future', recordKey: 'f' });
      expect(yield* groupOf('f')).toMatchObject({
        definition: { effectivePeriod: { effectiveFrom: correctedAt, effectiveTo: null }, revisionNumber: 3 },
        lifecycle: { activeFrom: correctedAt },
      });
      return null;
    }),
  ),
);

it.live('frees the meaning a correction left and refuses a taken one as a semantic conflict', () =>
  Effect.scoped(
    Effect.gen(function* freedMeaning() {
      const { create, groupOf, restate } = yield* withCatalog;
      yield* create({ businessCode: 'RETAIL', effectiveFrom: createdAt, purpose: 'Retail', recordKey: 'a' });
      yield* restate({ effectiveFrom: createdAt, purpose: 'Wholesale', recordKey: 'a' });

      yield* create({ businessCode: 'RETAIL_AGAIN', effectiveFrom: createdAt, purpose: 'Retail', recordKey: 'b' });
      expect(yield* groupOf('b')).toMatchObject({ definition: { classificationPurpose: 'Retail' } });
      yield* create({ businessCode: 'DEALER', effectiveFrom: createdAt, purpose: 'Dealer', recordKey: 'c' });
      expect(
        yield* restate({ effectiveFrom: createdAt, purpose: 'Wholesale', recordKey: 'c' }).pipe(Effect.flip),
      ).toBeInstanceOf(PriceGroupSemanticIdentityConflict);
      expect(
        yield* create({
          businessCode: 'WHOLESALE_AGAIN',
          effectiveFrom: createdAt,
          purpose: ' wholesale',
          recordKey: 'd',
        }).pipe(Effect.flip),
      ).toBeInstanceOf(PriceGroupSemanticIdentityConflict);

      // The group that took the freed meaning gives it up again, and a third one may take it.
      yield* restate({ effectiveFrom: createdAt, purpose: 'Outlet', recordKey: 'b' });
      yield* restate({ effectiveFrom: createdAt, purpose: 'Retail', recordKey: 'c' });
      expect(yield* groupOf('c')).toMatchObject({ definition: { classificationPurpose: 'Retail' } });
      return null;
    }),
  ),
);
