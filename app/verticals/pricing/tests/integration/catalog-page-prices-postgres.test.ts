import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { getReadHandler, getReadServiceFactory, withTrustedClock } from '@app/core-runtime/testing/reads';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { CurrentSupportedCurrenciesSuccessSchema } from '@app/pricing-contracts/current-supported-currencies';
import { SetSupportedCurrenciesV2PayloadSchema } from '@app/pricing-contracts/domain/currency-support';
import type { CurrencySupportEffectivePeriod } from '@app/pricing-contracts/domain/currency-support';
import type { ExactPriceLookupRequest } from '@app/pricing-contracts/domain/exact-price-lookup';
import type { ExactPriceResolution } from '@app/pricing-contracts/domain/exact-price-resolution';
import { priceDecimalValuesEqual } from '@app/pricing-contracts/domain/price-definition';
import type { PriceIdentityKey } from '@app/pricing-contracts/domain/price-definition';
import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import type { PriceSourceAssertionInput } from '@app/pricing-contracts/domain/price-source-provenance';
import { compareQuantityTierDecimalValues } from '@app/pricing-contracts/domain/quantity-tier';
import type { PriceRef } from '@app/pricing-contracts/resources/price';
import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Clock, DateTime, Effect, Exit, Layer, Match, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { CatalogPagePricesRequestSchema } from '@app/pricing-contracts/catalog-page-prices';
import type { CatalogPagePrice, CatalogPagePricesRequest } from '@app/pricing-contracts/catalog-page-prices';
import { catalogPagePricesRead } from '../../src/api/catalog-page-prices.read.ts';
import { resolveCurrentSupportedCurrencies } from '../../src/api/current-supported-currencies.read.ts';
import { currencySupportPersistenceForScope } from '../../src/persistence/currency-support-persistence.ts';
import { customerCatalogPageVariants, readCatalogPagePrices } from '../../src/services/catalog-page-prices.service.ts';
import { endedPricesForScope } from '../../src/persistence/ended-prices.ts';
import { exactPriceResolutionServiceForScope } from '../../src/services/exact-price-resolution.service.ts';
import { pricePersistenceForScope } from '../../src/services/price-persistence.service.ts';
import type { DefinePricePersistenceCommand } from '../../src/services/price-persistence.service.ts';
import { preparePriceSourceEvidence } from '../../src/services/price-source-provenance.service.ts';
import { quantityTierPersistenceForScope } from '../../src/services/quantity-tier-persistence.service.ts';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const supportFrom = '2026-09-01T00:00:00.000Z';
const priceFrom = '2026-09-01T10:00:00.000Z';
const definedAt = '2026-09-01T10:00:01.000Z';
const retiredAt = '2026-09-15T00:00:00.000Z';

type PricingTestDatabase = TestDatabaseFromClient<typeof coreRelations>;
type PricingTransaction = Parameters<Parameters<PricingTestDatabase['transaction']>[0]>[0];

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

/** Fresh identities per run: the facts of one run never meet another run's append-only history. */
const fixtureIds = Effect.all({
  companyA: nextId,
  companyB: nextId,
  priceGroupId: nextId,
  principalId: nextId,
  productId: nextId,
  tenantId: nextId,
  unitId: nextId,
  variants: Effect.all({ absent: nextId, future: nextId, priced: nextId, retired: nextId, tiered: nextId }),
});
type FixtureIds = Effect.Success<typeof fixtureIds>;

const instant = (value: string) => DateTime.toDateUtc(DateTime.makeUnsafe(value));

const compositionRevision = 'a'.repeat(64);
const NO_GROUP = { kind: 'NO_GROUP' } as const;

const catalogRefOf = <const ResourceType extends string>(
  ids: FixtureIds,
  resourceId: string,
  resourceType: ResourceType,
) => ({ moduleId: 'commerce.catalog' as const, resourceId, resourceType, tenantId: ids.tenantId });
const unitRefOf = (ids: FixtureIds) => catalogRefOf(ids, ids.unitId, 'commerce.catalog.product-unit');
const itemOf = (ids: FixtureIds, variantId: string) => ({
  catalogSelection: {
    productRef: catalogRefOf(ids, ids.productId, 'commerce.catalog.product'),
    variantRef: catalogRefOf(ids, variantId, 'commerce.catalog.variant'),
  },
  unitBasis: { quantity: '1', unitRef: unitRefOf(ids) },
});
const keyOf = (
  ids: FixtureIds,
  variantId: string,
  sellingLegalEntityId: string,
  priceGroupSelector: PriceIdentityKey['priceGroupSelector'] = NO_GROUP,
): PriceIdentityKey => ({
  ...itemOf(ids, variantId),
  commercialScope: { channelId: 'B2C', marketId: 'cz', sellingLegalEntityId },
  currencyCode: 'CZK',
  priceGroupSelector,
});
const priceRefOf = (ids: FixtureIds, resourceId: string): PriceRef => ({
  moduleId: 'commerce.pricing',
  resourceId,
  resourceType: 'commerce.pricing.price',
  tenantId: ids.tenantId,
});
const scopeOf = (ids: FixtureIds, legalEntityId: string, authBindingId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId,
    authContextRef: 'session:catalog-page-prices-postgres',
    authMethod: 'session',
    legalEntityId,
    principalId: ids.principalId,
    tenantId: ids.tenantId,
  }),
  correlationId: 'catalog-page-prices-postgres',
});

/** One owner transaction in one company of the run's Tenant, scoped exactly as the runtime scopes it. */
const inScope = Effect.fn('CatalogPagePricesFixture.inScope')(function* inScope<Value, Failure, Requirements>(
  ids: FixtureIds,
  database: PricingTestDatabase,
  legalEntityId: string,
  operation: (
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
  ) => Effect.Effect<Value, Failure, Requirements>,
) {
  const scope = scopeOf(ids, legalEntityId, yield* nextId);
  return yield* database.transaction((transaction: PricingTransaction) =>
    transaction
      .execute(
        sql`select set_config('ontos.tenant_id', ${ids.tenantId}, true),
                   set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
        'objects',
      )
      .pipe(
        Effect.andThen(installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT)),
        Effect.flatMap((ownerTransaction) => operation(ownerTransaction, scope)),
      ),
  );
});

/** One source assertion proving one Revision, exactly as the owner admits it. */
const sourceEvidenceOf = Effect.fn('CatalogPagePricesFixture.sourceEvidenceOf')(function* sourceEvidenceOf(
  ids: FixtureIds,
  input: {
    readonly identityKey: PriceIdentityKey;
    readonly lineage: PriceSourceAssertionInput['lineage'];
    readonly monetaryAmount: DefinePricePersistenceCommand['monetaryAmount'];
    readonly sourceAssertionId: string;
    readonly timing: Pick<PriceSourceAssertionInput['timing'], 'ownerBusinessEffectiveAt' | 'sourceEffectiveAt'>;
  },
) {
  const { identityKey, lineage, monetaryAmount, sourceAssertionId, timing } = input;
  const sourceAssertion = yield* Schema.decodeEffect(PriceSourceAssertionInputSchema)({
    lineage,
    mapping: { mappingContractRef: 'catalog-page-prices-fixture', mappingContractVersion: '1' },
    originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis: identityKey.unitBasis },
    sourceAssertionId,
    sourceAuthority: { sourceAuthorityRef: 'catalog-page-prices-owner', sourceAuthorityVersion: '1' },
    sourceRecord: {
      sourceChangeCorrelation: sourceAssertionId,
      sourceRecordRef: `price-revision:${sourceAssertionId}`,
      sourceRecordVersion: '1',
      sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'catalog-page-prices-fixture' },
    },
    timing: { ...timing, importedAt: definedAt },
  });
  const prepared = preparePriceSourceEvidence({
    actingPrincipalId: ids.principalId,
    effectiveFrom: timing.ownerBusinessEffectiveAt,
    identityKey,
    monetaryAmount,
    sourceAssertion,
    tenantId: ids.tenantId,
    trustedOperationAt: instant(definedAt),
  });
  return prepared.outcome === 'READY_FOR_CANONICAL_WRITE'
    ? prepared.evidence
    : yield* Effect.die(`Expected ready Price source evidence, received ${prepared.outcome}`);
});

/** A canonical Price write exactly as the owner admits it: one source assertion proving the first Revision. */
const defineCommand = Effect.fn('CatalogPagePricesFixture.defineCommand')(function* defineCommand(
  ids: FixtureIds,
  identityKey: PriceIdentityKey,
  amount: string,
  effectiveFrom: string,
  sourceEffectiveAt: string = effectiveFrom,
) {
  const actionInvocationId = yield* nextId;
  const priceId = yield* nextId;
  const monetaryAmount = { amount, currencyCode: identityKey.currencyCode };
  return {
    actingPrincipalId: ids.principalId,
    actionInvocationId,
    effectiveFrom,
    identityKey,
    monetaryAmount,
    priceRef: priceRefOf(ids, priceId),
    reason: 'Define a catalogue page Price fixture.',
    requestCorrelationId: `catalog-page-prices:${actionInvocationId}`,
    sourceEvidence: yield* sourceEvidenceOf(ids, {
      identityKey,
      lineage: { kind: 'INITIAL' },
      monetaryAmount,
      sourceAssertionId: actionInvocationId,
      timing: { ownerBusinessEffectiveAt: effectiveFrom, sourceEffectiveAt },
    }),
    trustedOperationAt: instant(definedAt),
  } satisfies DefinePricePersistenceCommand;
});

const applyDefinition = Effect.fn('CatalogPagePricesFixture.applyDefinition')(function* applyDefinition(
  ids: FixtureIds,
  database: PricingTestDatabase,
  legalEntityId: string,
  command: DefinePricePersistenceCommand,
) {
  const outcome = yield* inScope(ids, database, legalEntityId, (transaction, scope) =>
    pricePersistenceForScope(transaction, scope).pipe(Effect.flatMap((prices) => prices.define(command))),
  );
  return outcome.outcome === 'CREATED'
    ? outcome.definition.priceRef
    : yield* Effect.die(`Expected a created Price, received ${outcome.outcome}`);
});

const definePrice = (
  ids: FixtureIds,
  database: PricingTestDatabase,
  legalEntityId: string,
  identityKey: PriceIdentityKey,
  amount: string,
  effectiveFrom: string = priceFrom,
) =>
  defineCommand(ids, identityKey, amount, effectiveFrom).pipe(
    Effect.flatMap((command) => applyDefinition(ids, database, legalEntityId, command)),
  );

/** Schedules the next open-ended Revision of a defined Price and returns the assertion that proves it. */
const scheduleRevision = Effect.fn('CatalogPagePricesFixture.scheduleRevision')(function* scheduleRevision(
  ids: FixtureIds,
  database: PricingTestDatabase,
  legalEntityId: string,
  { identityKey, priceRef }: DefinePricePersistenceCommand,
  next: {
    readonly amount: string;
    readonly effectiveFrom: string;
    readonly expectedScheduleRevision: number;
    readonly supersededSourceAssertionId: string;
  },
) {
  const actionInvocationId = yield* nextId;
  const monetaryAmount = { amount: next.amount, currencyCode: identityKey.currencyCode };
  const reason = 'Schedule the next catalogue page Price fixture.';
  const sourceEvidence = yield* sourceEvidenceOf(ids, {
    identityKey,
    lineage: { kind: 'SUPERSESSION', reason, supersededSourceAssertionId: next.supersededSourceAssertionId },
    monetaryAmount,
    sourceAssertionId: actionInvocationId,
    timing: { ownerBusinessEffectiveAt: next.effectiveFrom, sourceEffectiveAt: next.effectiveFrom },
  });
  const outcome = yield* inScope(ids, database, legalEntityId, (transaction, scope) =>
    pricePersistenceForScope(transaction, scope).pipe(
      Effect.flatMap((prices) =>
        prices.revise({
          actingPrincipalId: ids.principalId,
          actionInvocationId,
          effectivePeriod: { effectiveFrom: next.effectiveFrom, effectiveTo: null },
          expectedScheduleRevision: next.expectedScheduleRevision,
          intent: 'SCHEDULE_REVISION',
          monetaryAmount,
          priceRef,
          reason,
          requestCorrelationId: `catalog-page-prices:${actionInvocationId}`,
          sourceEvidence,
          trustedOperationAt: instant(definedAt),
        }),
      ),
    ),
  );
  expect(outcome).toMatchObject({ outcome: 'REVISED' });
  return actionInvocationId;
});

const CurrencyCodesJsonSchema = Schema.String.pipe(Schema.Array, Schema.fromJsonString);
interface SupportPeriod {
  readonly currencies: readonly string[];
  readonly effectivePeriod: CurrencySupportEffectivePeriod;
}

/** Currency Support as stored after its periods passed: the owner's command cannot establish a period already over. */
const seedCurrencySupport = (admin: PricingTestDatabase, ids: FixtureIds, periods: readonly SupportPeriod[]) =>
  admin.transaction((transaction: PricingTransaction) =>
    Effect.gen(function* seedPeriods() {
      const { principalId, tenantId } = ids;
      const supportId = yield* nextId;
      const scheduleId = yield* nextId;
      const reason = 'Seed the Currency Support of the page comparison.';
      yield* transaction.execute(sql`
        insert into pricing.currency_support_roots (
          currency_support_id, tenant_id, created_by_action_invocation_id, created_by_principal_id
        ) values (${supportId}::uuid, ${tenantId}::uuid, ${yield* nextId}::uuid, ${principalId}::uuid)
      `);
      yield* transaction.execute(sql`
        insert into pricing.currency_support_schedule_revisions (
          currency_support_schedule_revision_id, tenant_id, currency_support_id, schedule_revision,
          action_invocation_id, acting_principal_id, reason
        ) values (
          ${scheduleId}::uuid, ${tenantId}::uuid, ${supportId}::uuid, 1,
          ${yield* nextId}::uuid, ${principalId}::uuid, ${reason}
        )
      `);
      for (const [index, { currencies, effectivePeriod }] of periods.entries()) {
        const generation = index + 1;
        const revisionId = yield* nextId;
        const supported = yield* Schema.encodeEffect(CurrencyCodesJsonSchema)(currencies);
        yield* transaction.execute(sql`
          insert into pricing.currency_support_value_revisions (
            currency_support_revision_id, tenant_id, currency_support_id, generation, pricing_revision,
            supported_currencies, action_invocation_id, acting_principal_id, reason
          ) values (
            ${revisionId}::uuid, ${tenantId}::uuid, ${supportId}::uuid, ${generation},
            ${`pricing-currency-support:${generation}`}, ${supported}::jsonb,
            ${yield* nextId}::uuid, ${principalId}::uuid, ${reason}
          )
        `);
        yield* transaction.execute(sql`
          insert into pricing.currency_support_schedule_entries (
            tenant_id, currency_support_id, currency_support_revision_id,
            currency_support_schedule_revision_id, schedule_revision, effective_from, effective_to
          ) values (
            ${tenantId}::uuid, ${supportId}::uuid, ${revisionId}::uuid, ${scheduleId}::uuid, 1,
            ${effectivePeriod.effectiveFrom}::timestamptz, ${effectivePeriod.effectiveTo}::timestamptz
          )
        `);
      }
      yield* transaction.execute(sql`
        insert into pricing.currency_support_schedule_heads (
          tenant_id, currency_support_id, currency_support_schedule_revision_id, schedule_revision
        ) values (${tenantId}::uuid, ${supportId}::uuid, ${scheduleId}::uuid, 1)
      `);
    }),
  );

/** The page's answers beside those of the one-item lookup, in one statement so both observe the same instant. */
const comparePageLookup = (
  { tenantId }: FixtureIds,
  database: PricingTestDatabase,
  legalEntityId: string,
  inputs: readonly ExactPriceLookupRequest[],
) =>
  database.transaction((transaction: PricingTransaction) =>
    transaction
      .execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                   set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
        'objects',
      )
      .pipe(
        Effect.andThen(
          transaction.execute(
            sql`with question as materialized (select ${JSON.stringify(inputs)}::jsonb as inputs),
                     page as materialized (
                       select pricing.lookup_exact_current_prices_v1(
                         ${tenantId}::uuid, ${legalEntityId}::uuid, (select inputs from question)
                       ) as payload
                     )
                select page.payload -> (asked.position::integer - 1) as page, single.payload as single
                  from question
                 cross join page
                 cross join lateral jsonb_array_elements(question.inputs) with ordinality as asked(input, position)
                 cross join lateral pricing.lookup_exact_current_price_v2(
                   ${tenantId}::uuid, ${legalEntityId}::uuid, asked.input
                 ) as single
                 order by asked.position`,
            'objects',
          ),
        ),
      ),
  );

/** The parts of a plan node this proof reads; `Plans` holds its children, CTEs and laterals included. */
interface PlanNode {
  readonly 'Index Cond'?: string;
  readonly 'Index Name'?: string;
  readonly Plans?: readonly PlanNode[];
}
const PlanNodeSchema: Schema.Codec<PlanNode> = Schema.Struct({
  'Index Cond': Schema.optionalKey(Schema.String),
  'Index Name': Schema.optionalKey(Schema.String),
  Plans: Schema.suspend(() => PlanNodeSchema).pipe(Schema.Array, Schema.optionalKey),
});
const PlanSchema = Schema.Tuple([Schema.Struct({ Plan: PlanNodeSchema })]);
const PlanRowSchema = Schema.Struct({ 'QUERY PLAN': Schema.Union([PlanSchema, Schema.fromJsonString(PlanSchema)]) });
const planNodesOf = (node: PlanNode): readonly PlanNode[] => [node, ...(node.Plans ?? []).flatMap(planNodesOf)];

/**
 * The plan of the page lookup's own statement, as the runtime role under row-level security. EXPLAIN of the call shows
 * one function scan, so the statement is taken from the body the database stores. The fixture's few rows would be read
 * whole; with sequential scans off, the plan shows which index the row-level security lets the key use.
 */
const explainPageLookup = (
  { tenantId }: FixtureIds,
  database: PricingTestDatabase,
  legalEntityId: string,
  inputs: readonly ExactPriceLookupRequest[],
) =>
  database.transaction((transaction: PricingTransaction) =>
    Effect.gen(function* explainedStatement() {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                   set_config('ontos.legal_entity_id', ${legalEntityId}, true),
                   set_config('enable_seqscan', 'off', true)`,
        'objects',
      );
      const [stored] = yield* transaction.execute(
        sql`select prosrc as body from pg_catalog.pg_proc
             where oid = 'pricing.lookup_exact_current_prices_v1(uuid,uuid,jsonb)'::regprocedure`,
        'objects',
      );
      const { body } = yield* Schema.decodeUnknownEffect(Schema.Struct({ body: Schema.String }))(stored);
      const statement = /RETURN QUERY\s+(?<query>WITH asked[\s\S]+?);\s*END;/u.exec(body)?.groups?.['query'];
      if (statement === undefined) {
        return yield* Effect.die('Expected the page lookup to answer with one statement');
      }
      const bound = statement
        .replaceAll('v_observed_at', () => 'pg_catalog.statement_timestamp()')
        .replaceAll('p_tenant_id', () => `'${tenantId}'::uuid`)
        .replaceAll('p_legal_entity_id', () => `'${legalEntityId}'::uuid`)
        .replaceAll('p_inputs', () => `'${JSON.stringify(inputs).replaceAll("'", "''")}'::jsonb`);
      const [explained] = yield* transaction.execute(sql.raw(`explain (format json) ${bound}`), 'objects');
      const {
        'QUERY PLAN': [{ Plan }],
      } = yield* Schema.decodeUnknownEffect(PlanRowSchema)(explained);
      return planNodesOf(Plan);
    }),
  );

const readPage = (
  ids: FixtureIds,
  database: PricingTestDatabase,
  legalEntityId: string,
  input: CatalogPagePricesRequest,
) =>
  inScope(ids, database, legalEntityId, (transaction, scope) =>
    getReadServiceFactory(catalogPagePricesRead)(transaction, scope, compositionRevision).pipe(
      Effect.flatMap((services) =>
        getReadHandler(catalogPagePricesRead)(input, {
          readKey: catalogPagePricesRead.descriptor.readKey,
          scope,
          services,
        }),
      ),
      Effect.map(({ result }) => result),
      withTrustedClock(database),
    ),
  );

const pricedPage = (result: Effect.Success<ReturnType<typeof readPage>>) =>
  Match.value(result).pipe(
    Match.tag('CATALOG_PAGE_PRICED', ({ effectiveAt, prices }) => Effect.succeed({ effectiveAt, prices })),
    Match.tag('CURRENCY_SUPPORT_NOT_CURRENT', () => Effect.die('Expected a priced catalogue page')),
    Match.exhaustive,
  );

/** One variant's public answer, with its outcome named `kind` so the page and the one-item resolution compare. */
const answerOf = (price: CatalogPagePrice) =>
  Match.value(price).pipe(
    Match.tag('PRICE_FOUND', ({ channelId, priceGroupSelector, priceRef, priceRevision }) => ({
      channelId,
      kind: 'PRICE_FOUND',
      priceGroupSelector,
      priceRef,
      priceRevision,
    })),
    Match.tag('NO_APPLICABLE_PRICE', ({ retryable }) => ({ kind: 'NO_APPLICABLE_PRICE', retryable })),
    Match.tag('PRICING_CONFLICT', ({ reason, retryable }) => ({ kind: 'PRICING_CONFLICT', reason, retryable })),
    Match.tag('PRICING_CONFIGURATION_ERROR', ({ reason, retryable }) => ({
      kind: 'PRICING_CONFIGURATION_ERROR',
      reason,
      retryable,
    })),
    Match.tag('PRICING_INDETERMINATE', ({ reason, retryable }) => ({
      kind: 'PRICING_INDETERMINATE',
      reason,
      retryable,
    })),
    Match.exhaustive,
  );

/** What the one-item exact resolution itself says about a variant, in the same vocabulary. */
const oneItemAnswerOf = (resolution: ExactPriceResolution) =>
  Match.value(resolution.path).pipe(
    Match.tag('NO_GROUP_GUEST', ({ usedPrice }) => ({
      channelId: usedPrice.request.exactKey.commercialScope.channelId,
      kind: 'PRICE_FOUND',
      priceGroupSelector: usedPrice.request.exactKey.priceGroupSelector,
      priceRef: usedPrice.priceRef,
      priceRevision: usedPrice.priceRevision,
    })),
    Match.tag('NO_APPLICABLE_PRICE', () => ({ kind: 'NO_APPLICABLE_PRICE', retryable: false })),
    Match.tag('CONFLICT', ({ reason }) => ({ kind: 'PRICING_CONFLICT', reason, retryable: false })),
    Match.tag('CONFIGURATION_ERROR', ({ reason }) => ({
      kind: 'PRICING_CONFIGURATION_ERROR',
      reason,
      retryable: false,
    })),
    Match.tag('INDETERMINATE', ({ reason }) => ({ kind: 'PRICING_INDETERMINATE', reason, retryable: true })),
    Match.orElse(() => ({ kind: 'NOT_A_GUEST_PATH' })),
  );

/** The amount of a found variant; an unpriced variant has none to compare. */
const amountOf = (price: CatalogPagePrice) =>
  Match.value(price).pipe(
    Match.tag('PRICE_FOUND', ({ priceRevision }) => priceRevision.monetaryAmount.amount),
    Match.orElse(() => ''),
  );

/** The Current Quantity Tiers a found variant carries; none when its Tier set is unavailable or it is unpriced. */
const tiersOf = (price: CatalogPagePrice) =>
  Match.value(price).pipe(
    Match.tag('PRICE_FOUND', ({ quantityTiers }) =>
      Match.value(quantityTiers).pipe(
        Match.tag('QUANTITY_TIERS_CURRENT', ({ tiers }) => ({ current: true, tiers })),
        Match.tag('QUANTITY_TIERS_UNAVAILABLE', () => ({ current: false, tiers: [] })),
        Match.exhaustive,
      ),
    ),
    Match.orElse(() => ({ current: false, tiers: [] })),
  );

/** The variant at one position of the page; a missing one fails the test rather than being skipped. */
const nth = (prices: readonly CatalogPagePrice[], index: number) => {
  const price = prices[index];
  return price === undefined ? Effect.die(`Expected a variant at position ${index}`) : Effect.succeed(price);
};

it.live('prices a page while the application clock runs ahead, and still refuses an instant that has not come', () =>
  Effect.scoped(
    Effect.gen(function* applicationClockAhead() {
      const crypto = yield* Layer.build(NodeCrypto.layer);
      const withCrypto = <Value, Failure>(program: Effect.Effect<Value, Failure, SecureRandom.SecureRandom>) =>
        program.pipe(Effect.provideContext(crypto));
      const ids = yield* withCrypto(fixtureIds);
      const { companyA, tenantId, variants } = ids;
      const { runtime: runtimeClient } = yield* testDatabaseClients;
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const supportPayload = yield* Schema.decodeEffect(SetSupportedCurrenciesV2PayloadSchema)({
        expectedState: { state: 'ABSENT' },
        intendedEffectivePeriod: { effectiveFrom: supportFrom, effectiveTo: null },
        intent: 'ESTABLISH_CURRENT',
        reason: 'Establish Currency Support for the clock comparison.',
        schemaVersion: '2',
        supportedCurrencies: ['CZK'],
      });
      const actionInvocationId = yield* withCrypto(nextId);
      yield* withCrypto(
        inScope(ids, runtime, companyA, (transaction, scope) =>
          currencySupportPersistenceForScope(transaction, scope, compositionRevision).pipe(
            Effect.flatMap((currencies) =>
              currencies.setCurrent({
                ...supportPayload,
                actingPrincipalId: ids.principalId,
                actionInvocationId,
                tenantId,
                trustedOperationAt: instant(supportFrom),
              }),
            ),
          ),
        ),
      );
      yield* withCrypto(definePrice(ids, runtime, companyA, keyOf(ids, variants.priced, companyA), '120.5'));
      const request = yield* Schema.decodeUnknownEffect(CatalogPagePricesRequestSchema)({
        channelId: 'B2C',
        currencyCode: 'CZK',
        items: [itemOf(ids, variants.priced)],
        marketId: 'cz',
      });
      const clock = yield* Clock.Clock;
      const ahead = (milliseconds: number): Clock.Clock => ({
        currentTimeMillis: clock.currentTimeMillis.pipe(Effect.map((now) => now + milliseconds)),
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + milliseconds,
        currentTimeNanos: clock.currentTimeNanos,
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        sleep: (duration) => clock.sleep(duration),
      });
      for (const milliseconds of [20, 5000]) {
        const page = yield* pricedPage(
          yield* withCrypto(readPage(ids, runtime, companyA, request)).pipe(
            Effect.provideService(Clock.Clock, ahead(milliseconds)),
          ),
        );
        expect(page.prices.map(answerOf).map(({ kind }) => kind)).toEqual(['PRICE_FOUND']);
      }

      const notYet = (yield* DateTime.now).pipe(DateTime.add({ seconds: 5 }), DateTime.formatIso);
      const refused = yield* withCrypto(
        inScope(ids, runtime, companyA, (transaction, scope) =>
          currencySupportPersistenceForScope(transaction, scope, compositionRevision).pipe(
            Effect.flatMap(({ loadCurrent }) => loadCurrent({ effectiveAt: notYet, tenantId })),
          ),
        ),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(refused)).toBe(true);
    }),
  ),
);

it.live(
  'prices a page of variants for an anonymous visitor exactly as the one-item exact resolution does, in one company only',
  () =>
    Effect.scoped(
      Effect.gen(function* catalogPagePrices() {
        const crypto = yield* Layer.build(NodeCrypto.layer);
        const ids = yield* fixtureIds.pipe(Effect.provideContext(crypto));
        const { companyA, companyB, principalId, tenantId, variants } = ids;
        const unitRef = unitRefOf(ids);
        const withCrypto = <Value, Failure>(program: Effect.Effect<Value, Failure, SecureRandom.SecureRandom>) =>
          program.pipe(Effect.provideContext(crypto));
        const { runtime: runtimeClient } = yield* testDatabaseClients;
        const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);

        // Tenant Currency Support is Current for CZK from before every Price.
        const supportPayload = yield* Schema.decodeEffect(SetSupportedCurrenciesV2PayloadSchema)({
          expectedState: { state: 'ABSENT' },
          intendedEffectivePeriod: { effectiveFrom: supportFrom, effectiveTo: null },
          intent: 'ESTABLISH_CURRENT',
          reason: 'Establish Currency Support for catalogue page Prices.',
          schemaVersion: '2',
          supportedCurrencies: ['CZK'],
        });
        const supportInvocationId = yield* withCrypto(nextId);
        const support = yield* withCrypto(
          inScope(ids, runtime, companyA, (transaction, scope) =>
            currencySupportPersistenceForScope(transaction, scope, compositionRevision).pipe(
              Effect.flatMap((currencies) =>
                currencies.setCurrent({
                  ...supportPayload,
                  actingPrincipalId: principalId,
                  actionInvocationId: supportInvocationId,
                  tenantId,
                  trustedOperationAt: instant(supportFrom),
                }),
              ),
            ),
          ),
        );
        expect(support).toMatchObject({ outcome: 'CREATED' });

        // Company A: a public price and a Price Group price of one variant, a retired price and a tiered price.
        const priced = yield* withCrypto(
          definePrice(ids, runtime, companyA, keyOf(ids, variants.priced, companyA), '120.5'),
        );
        yield* withCrypto(
          definePrice(
            ids,
            runtime,
            companyA,
            keyOf(ids, variants.priced, companyA, {
              kind: 'PRICE_GROUP',
              priceGroupRef: {
                moduleId: 'pricing.price-group-catalog',
                resourceId: ids.priceGroupId,
                resourceType: 'pricing.price-group-catalog.price-group',
                tenantId,
              },
            }),
            '99',
          ),
        );
        const retired = yield* withCrypto(
          definePrice(ids, runtime, companyA, keyOf(ids, variants.retired, companyA), '50'),
        );
        const tiered = yield* withCrypto(
          definePrice(ids, runtime, companyA, keyOf(ids, variants.tiered, companyA), '100'),
        );
        // Company B prices the variant company A leaves without a price.
        yield* withCrypto(definePrice(ids, runtime, companyB, keyOf(ids, variants.absent, companyB), '70'));

        const retirementInvocationId = yield* withCrypto(nextId);
        const retirement = yield* withCrypto(
          inScope(ids, runtime, companyA, (transaction, scope) =>
            Effect.gen(function* retireAtBoundary() {
              const prices = yield* pricePersistenceForScope(transaction, scope);
              const schedule = yield* prices.readSchedule(retired, instant(retiredAt));
              if (schedule.outcome !== 'PRICE_SCHEDULE_CURRENT' || schedule.schedule.current === undefined) {
                return yield* Effect.die('Expected the retired variant to hold a Current Price before its retirement');
              }
              const { current } = schedule.schedule;
              return yield* prices.revise({
                actingPrincipalId: principalId,
                actionInvocationId: retirementInvocationId,
                expectedCurrent: {
                  effectivePeriod: current.effectivePeriod,
                  priceRef: retired,
                  revision: current.definition.revision.revision,
                  revisionId: current.definition.revision.revisionId,
                  scheduleRevision: schedule.schedule.scheduleRevision,
                },
                intent: 'RETIRE_CURRENT',
                priceRef: retired,
                reason: 'Retire the variant Price before the page is read.',
                requestCorrelationId: `catalog-page-prices:${retirementInvocationId}`,
                trustedOperationAt: instant(retiredAt),
              });
            }),
          ),
        );
        expect(retirement).toMatchObject({ outcome: 'REVISED' });

        const tierInvocationId = yield* withCrypto(nextId);
        const tier = yield* withCrypto(
          inScope(ids, runtime, companyA, (transaction, scope) =>
            quantityTierPersistenceForScope(transaction, scope).pipe(
              Effect.flatMap((tiers) =>
                tiers.define({
                  actingPrincipalId: principalId,
                  actionInvocationId: tierInvocationId,
                  effectivePeriod: { effectiveFrom: priceFrom, effectiveTo: null },
                  expectedState: { state: 'ABSENT' },
                  identityKey: {
                    priceRef: tiered,
                    quantityBasis: {
                      catalogQuantityBasis: {
                        targetDivisibilityRevision: 1,
                        targetRef: catalogRefOf(ids, variants.tiered, 'commerce.catalog.variant'),
                        unitRef,
                        unitRuleRevision: 1,
                      },
                      priceUnitBasis: { quantity: '1', unitRef },
                    },
                    thresholdQuantity: '10',
                  },
                  reason: 'Define the Quantity Tier of the tiered variant.',
                  requestCorrelationId: `catalog-page-prices:${tierInvocationId}`,
                  resultingUnitPrice: { amount: '90', currencyCode: 'CZK' },
                  trustedOperationAt: instant(definedAt),
                }),
              ),
            ),
          ),
        );
        expect(tier.outcome).toBe('QUANTITY_TIER_CREATED');

        const request = yield* Schema.decodeEffect(CatalogPagePricesRequestSchema)({
          channelId: 'B2C',
          currencyCode: 'CZK',
          items: [
            itemOf(ids, variants.priced),
            itemOf(ids, variants.absent),
            itemOf(ids, variants.retired),
            itemOf(ids, variants.tiered),
          ],
          marketId: 'cz',
        });
        const before = DateTime.formatIso(yield* DateTime.now);
        const page = yield* pricedPage(yield* withCrypto(readPage(ids, runtime, companyA, request)));
        const after = DateTime.formatIso(yield* DateTime.now);
        // The page is evaluated at the read's own trusted instant, never a caller-chosen one.
        expect(page.effectiveAt >= before && page.effectiveAt <= after).toBe(true);
        expect(page.prices.map(({ catalogSelection, unitBasis }) => ({ catalogSelection, unitBasis }))).toEqual(
          request.items,
        );
        expect(page.prices.map(answerOf).map(({ kind }) => kind)).toEqual([
          'PRICE_FOUND',
          'NO_APPLICABLE_PRICE',
          'NO_APPLICABLE_PRICE',
          'PRICE_FOUND',
        ]);

        // The anonymous visitor's price is the exact no-group Price; the Price Group price never replaces it.
        const publicPrice = yield* nth(page.prices, 0);
        expect(answerOf(publicPrice)).toMatchObject({
          channelId: 'B2C',
          priceGroupSelector: { kind: 'NO_GROUP' },
          priceRef: priced,
          priceRevision: {
            effectiveFrom: priceFrom,
            monetaryAmount: { currencyCode: 'CZK' },
            monetaryBoundary: 'PRE_TAX',
          },
        });
        expect(priceDecimalValuesEqual(amountOf(publicPrice), '120.5')).toBe(true);
        expect(tiersOf(publicPrice)).toEqual({ current: true, tiers: [] });
        // A full import page can be mostly misses. Distinguish another basis of the same SKU, but not another
        // spelling of the same decimal: the lookup index must narrow the candidates exactly as numeric equality does.
        const missingIds = yield* withCrypto(Effect.all(Array.from({ length: 98 }, () => nextId)));
        const pricedItem = itemOf(ids, variants.priced);
        const fullRequest = yield* Schema.decodeEffect(CatalogPagePricesRequestSchema)({
          ...request,
          items: [
            ...missingIds.map((id) => itemOf(ids, id)),
            { ...pricedItem, unitBasis: { quantity: '10', unitRef } },
            { ...pricedItem, unitBasis: { quantity: '1.000000000', unitRef } },
          ],
        });
        const full = yield* pricedPage(yield* withCrypto(readPage(ids, runtime, companyA, fullRequest)));
        expect(full.prices).toHaveLength(100);
        expect(full.prices.slice(0, 99).map(answerOf)).toEqual(
          Array.from({ length: 99 }, () => ({ kind: 'NO_APPLICABLE_PRICE', retryable: false })),
        );
        expect(answerOf(yield* nth(full.prices, 99))).toEqual(answerOf(publicPrice));
        // Company B's price of this variant is not visible to company A, and nothing is guessed in its place.
        expect(answerOf(yield* nth(page.prices, 1))).toEqual({ kind: 'NO_APPLICABLE_PRICE', retryable: false });
        // A Price whose period ended before the instant no longer applies.
        expect(answerOf(yield* nth(page.prices, 2))).toEqual({ kind: 'NO_APPLICABLE_PRICE', retryable: false });
        const tieredPrice = yield* nth(page.prices, 3);
        expect(answerOf(tieredPrice)).toMatchObject({ priceRef: tiered });
        expect(priceDecimalValuesEqual(amountOf(tieredPrice), '100')).toBe(true);
        const tiers = tiersOf(tieredPrice);
        expect(tiers.current).toBe(true);
        expect(tiers.tiers).toHaveLength(1);
        const onlyTier = yield* Effect.fromNullishOr(tiers.tiers[0]).pipe(Effect.orDie);
        expect(onlyTier.monetaryBoundary).toBe('PRE_TAX');
        expect(compareQuantityTierDecimalValues(onlyTier.thresholdQuantity, '10')).toBe(0);
        expect(onlyTier.unitPrice.currencyCode).toBe('CZK');
        expect(priceDecimalValuesEqual(onlyTier.unitPrice.amount, '90')).toBe(true);

        // Every variant answers exactly what the one-item exact resolution answers for the same inputs.
        const direct = yield* withCrypto(
          inScope(ids, runtime, companyA, (transaction, scope) =>
            Effect.gen(function* oneItemResolution() {
              const exactPrice = yield* exactPriceResolutionServiceForScope(transaction, scope, compositionRevision);
              const currencies = yield* currencySupportPersistenceForScope(transaction, scope, compositionRevision);
              const currencySupport = yield* resolveCurrentSupportedCurrencies(
                { effectiveAt: page.effectiveAt, tenantId },
                { tenantId },
                currencies.loadCurrent,
              );
              if (!Schema.is(CurrentSupportedCurrenciesSuccessSchema)(currencySupport)) {
                return yield* Effect.die('Expected Current Tenant Currency Support at the page instant');
              }
              return yield* Effect.forEach(
                request.items,
                (item) =>
                  exactPrice.resolve(
                    {
                      currencySupport,
                      resolutionInput: {
                        _tag: 'GUEST',
                        basis: {
                          catalogSelection: item.catalogSelection,
                          commercialScope: { channelId: 'B2C', marketId: 'cz', sellingLegalEntityId: companyA },
                          currencyCode: 'CZK',
                          unitBasis: item.unitBasis,
                        },
                        effectiveAt: page.effectiveAt,
                      },
                    },
                    { legalEntityId: companyA, tenantId, trustedOperationAt: DateTime.makeUnsafe(page.effectiveAt) },
                  ),
                { concurrency: 1 },
              );
            }),
          ),
        );
        expect(page.prices.map(answerOf)).toEqual(direct.map(oneItemAnswerOf));

        // The page's one set read gives the one-item lookup's own answer, evidence included, for every kind of key.
        const futureFrom = yield* DateTime.now.pipe(
          Effect.map((now) => now.pipe(DateTime.add({ days: 1 }), DateTime.formatIso)),
        );
        yield* withCrypto(
          definePrice(ids, runtime, companyA, keyOf(ids, variants.future, companyA), '130', futureFrom),
        );
        const at = page.effectiveAt;
        const pricedKey = keyOf(ids, variants.priced, companyA);
        const unitBasisOf = (quantity: string) => ({ ...pricedKey.unitBasis, quantity });
        const compared = yield* comparePageLookup(ids, runtime, companyA, [
          { effectiveAt: at, exactKey: pricedKey },
          { effectiveAt: at, exactKey: { ...pricedKey, unitBasis: unitBasisOf('1.000000000') } },
          { effectiveAt: at, exactKey: keyOf(ids, variants.absent, companyA) },
          { effectiveAt: at, exactKey: keyOf(ids, variants.retired, companyA) },
          { effectiveAt: at, exactKey: keyOf(ids, variants.future, companyA) },
          { effectiveAt: at, exactKey: { ...pricedKey, unitBasis: unitBasisOf('0') } },
          { effectiveAt: at, exactKey: { ...pricedKey, currencyCode: 'EUR' } },
          { effectiveAt: at, exactKey: keyOf(ids, variants.absent, companyB) },
          { effectiveAt: futureFrom, exactKey: pricedKey },
          { effectiveAt: '2026-08-01T00:00:00.000Z', exactKey: pricedKey },
          { effectiveAt: '2026-09-10T00:00:00.000Z', exactKey: keyOf(ids, variants.retired, companyA) },
        ]);
        expect(compared).toHaveLength(11);
        expect(compared.map((row) => row['page'])).toEqual(compared.map((row) => row['single']));
        expect(compared.slice(0, 10).map((row) => row['page'])).toMatchObject([
          { _tag: 'FOUND', priceRef: priced },
          { _tag: 'FOUND', priceRef: priced },
          { _tag: 'ABSENT' },
          { _tag: 'ABSENT' },
          { _tag: 'ABSENT', evidence: { nextApplicabilityBoundary: futureFrom } },
          { _tag: 'INVALID', reason: 'UNSUPPORTED_UNIT_BASIS' },
          { _tag: 'INVALID', reason: 'UNSUPPORTED_CURRENCY' },
          { _tag: 'INVALID', reason: 'PRICE_KEY_MISMATCH' },
          { _tag: 'UNVERIFIABLE', reason: 'CURRENTNESS_UNVERIFIABLE' },
          { _tag: 'INVALID', reason: 'UNSUPPORTED_CURRENCY' },
        ]);

        // Only a price that was Current under exactly the asked key has ended: not one that is still to come, was never
        // defined, stands under another channel, currency or unit or belongs to another company.
        const retiredKey = keyOf(ids, variants.retired, companyA);
        const endedOf = (legalEntityId: string, keys: readonly PriceIdentityKey[], effectiveAt = at) =>
          withCrypto(
            inScope(ids, runtime, legalEntityId, (transaction) =>
              endedPricesForScope(
                transaction,
                tenantId,
                legalEntityId,
              )(keys.map((exactKey) => ({ effectiveAt, exactKey }))),
            ),
          );
        const ended = yield* endedOf(companyA, [
          retiredKey,
          keyOf(ids, variants.absent, companyA),
          keyOf(ids, variants.future, companyA),
        ]);
        expect([...ended.keys()]).toEqual([variants.retired]);
        // Revision 1 was the price; its retirement is revision 2, which closes the period of the price.
        expect(ended.get(variants.retired)).toMatchObject({ revision: 2 });
        for (const changed of [
          { ...retiredKey, commercialScope: { ...retiredKey.commercialScope, channelId: 'B2B' as const } },
          { ...retiredKey, currencyCode: 'EUR' },
          { ...retiredKey, unitBasis: { ...retiredKey.unitBasis, quantity: '10' } },
        ]) {
          expect((yield* endedOf(companyA, [changed])).size).toBe(0);
        }
        expect((yield* endedOf(companyB, [retiredKey])).size).toBe(0);
        expect([...(yield* endedOf(companyA, [keyOf(ids, variants.future, companyA)], futureFrom)).keys()]).toEqual([
          variants.future,
        ]);
        // Company B sees its own price of the same variant, and none of company A's.
        const otherPage = yield* pricedPage(
          yield* withCrypto(
            readPage(ids, runtime, companyB, {
              ...request,
              items: [itemOf(ids, variants.absent), itemOf(ids, variants.priced)],
            }),
          ),
        );
        expect(otherPage.prices.map(answerOf).map(({ kind }) => kind)).toEqual(['PRICE_FOUND', 'NO_APPLICABLE_PRICE']);
        expect(priceDecimalValuesEqual(amountOf(yield* nth(otherPage.prices, 0)), '70')).toBe(true);

        // A signed-in customer whose profile Commerce assigns the group: the group's own Price from the owner's
        // store where it has one, and the no-group Price only where the group is proven to have none.
        const priceGroupRef = {
          moduleId: 'pricing.price-group-catalog',
          resourceId: ids.priceGroupId,
          resourceType: 'pricing.price-group-catalog.price-group',
          tenantId,
        } as const;
        // A second SKU of the same Product: zero is a price, not a miss. Neither the public Prices nor
        // the other company's Prices participate in the group. Paging is over variants, not revisions.
        yield* withCrypto(
          definePrice(
            ids,
            runtime,
            companyA,
            keyOf(ids, yield* withCrypto(nextId), companyA, { kind: 'PRICE_GROUP', priceGroupRef }),
            '0',
          ),
        );
        const lists = { groups: [priceGroupRef], unitBasis: pricedItem.unitBasis } as const;
        const browse = { ...request, items: [], priceLists: lists };
        const summary = yield* withCrypto(readPage(ids, runtime, companyA, browse));
        expect(summary).toMatchObject({
          priceLists: { counts: [{ priceGroupRef, products: 1, variants: 2 }], entries: [] },
        });
        const detail = yield* withCrypto(
          readPage(ids, runtime, companyA, {
            ...browse,
            priceLists: { ...lists, page: { limit: 1, offset: 1, sort: 'lowest' } },
          }),
        );
        expect(detail).toMatchObject({
          priceLists: { entries: [{ amount: '99.000000000', catalogSelection: pricedItem.catalogSelection }] },
        });
        expect(yield* withCrypto(readPage(ids, runtime, companyB, browse))).toMatchObject({
          priceLists: { counts: [{ products: 0, variants: 0 }] },
        });
        expect(yield* withCrypto(readPage(ids, runtime, companyA, { ...browse, marketId: 'sk' }))).toMatchObject({
          priceLists: { counts: [{ products: 0, variants: 0 }] },
        });
        const customer = {
          authorizationSubject: { kind: 'RETAIL' },
          profile: {
            kind: 'RETAIL',
            moduleId: 'commerce.customer-context',
            resourceId: yield* withCrypto(nextId),
            resourceType: 'commerce.customer-context.retail-customer-profile',
            tenantId,
          },
        } as const;
        const trusted = { legalEntityId: companyA, tenantId, trustedOperationAt: yield* DateTime.now };
        const effectiveAt = DateTime.formatIso(trusted.trustedOperationAt);
        const compatibility = {
          catalogRevision: 1,
          definitionEffectivePeriod: { effectiveFrom: supportFrom, effectiveTo: null },
          definitionRevisionId: yield* withCrypto(nextId),
          definitionRevisionNumber: 1,
          meaningFingerprint: 'b'.repeat(64),
          priceGroupRef,
          requiredContract: { contractId: 'commerce.customer-price-group-assignment.v1', version: 1 },
          trustedOperationAt: effectiveAt,
          verifiedAt: effectiveAt,
        };
        const customerVariants = yield* customerCatalogPageVariants(request, customer, trusted, {
          resolve: () =>
            Effect.succeed({
              effectiveAt,
              profile: customer.profile,
              resolution: {
                _tag: 'ASSIGNED',
                assignmentRef: {
                  moduleId: 'commerce.customer-context',
                  resourceId: ids.principalId,
                  resourceType: 'commerce.customer-context.customer-price-group-assignment',
                  tenantId,
                },
                assignmentRevision: 1,
                compatibility,
                effectiveFrom: supportFrom,
                effectiveTo: null,
                priceGroupRef,
              },
            }),
        });
        const asked: string[] = [];
        const customerPage = yield* pricedPage(
          yield* withCrypto(
            inScope(ids, runtime, companyA, (transaction, scope) => {
              const counted: ScopedTransactionExecutor = {
                ...transaction,
                invoke: (routine, values) => {
                  asked.push(routine.name);
                  return transaction.invoke(routine, values);
                },
              };
              return getReadServiceFactory(catalogPagePricesRead)(counted, scope, compositionRevision).pipe(
                Effect.flatMap((services) => readCatalogPagePrices(trusted, services, customerVariants)),
              );
            }),
          ),
        );
        // One statement per question of the page, never one per variant: the group Price, the no-group Price where the
        // group has none, and the Tiers of what was found.
        expect(asked).toEqual([
          'catalog_page_currency_proof_v1',
          'lookup_exact_current_prices_v1',
          'lookup_exact_current_prices_v1',
          'read_current_quantity_tier_sets_v1',
        ]);
        expect(customerPage.prices.map(answerOf).map(({ kind }) => kind)).toEqual([
          'PRICE_FOUND',
          'NO_APPLICABLE_PRICE',
          'NO_APPLICABLE_PRICE',
          'PRICE_FOUND',
        ]);
        const groupPrice = yield* nth(customerPage.prices, 0);
        expect(answerOf(groupPrice)).toMatchObject({ priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef } });
        expect(priceDecimalValuesEqual(amountOf(groupPrice), '99')).toBe(true);
        const fallbackPrice = yield* nth(customerPage.prices, 3);
        expect(answerOf(fallbackPrice)).toMatchObject({ priceGroupSelector: { kind: 'NO_GROUP' }, priceRef: tiered });
        expect(priceDecimalValuesEqual(amountOf(fallbackPrice), '100')).toBe(true);
      }),
    ),
);

/** A found CZK Price as the lookup's payload spells it. */
const found = (priceRef: PriceRef, amount: string) => ({
  _tag: 'FOUND',
  priceRef,
  priceRevision: { monetaryAmount: { amount, currencyCode: 'CZK' } },
});

it.live('gives the one-item lookup answer for every group, scope, period and position of a full page', () =>
  Effect.scoped(
    Effect.gen(function* pageLookupComparison() {
      const crypto = yield* Layer.build(NodeCrypto.layer);
      const withCrypto = <Value, Failure>(program: Effect.Effect<Value, Failure, SecureRandom.SecureRandom>) =>
        program.pipe(Effect.provideContext(crypto));
      const ids = yield* withCrypto(fixtureIds);
      const { companyA, tenantId, variants } = ids;
      // The same company, products and variants under another Tenant: only the Tenant tells the two apart.
      const otherTenant: FixtureIds = { ...ids, tenantId: yield* withCrypto(nextId) };
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);

      const now = yield* DateTime.now;
      const at = DateTime.formatIso(now);
      const nextRevisionFrom = now.pipe(DateTime.add({ days: 1 }), DateTime.formatIso);
      const nextSupportFrom = now.pipe(DateTime.add({ days: 2 }), DateTime.formatIso);
      const currentSupportFrom = '2026-09-10T00:00:00.000Z';
      const pastRevisionFrom = '2026-09-20T00:00:00.000Z';
      yield* withCrypto(
        seedCurrencySupport(admin, ids, [
          {
            currencies: ['CZK', 'EUR'],
            effectivePeriod: { effectiveFrom: supportFrom, effectiveTo: currentSupportFrom },
          },
          {
            currencies: ['CZK'],
            effectivePeriod: { effectiveFrom: currentSupportFrom, effectiveTo: nextSupportFrom },
          },
          { currencies: ['EUR'], effectivePeriod: { effectiveFrom: nextSupportFrom, effectiveTo: null } },
        ]),
      );
      yield* withCrypto(
        seedCurrencySupport(admin, otherTenant, [
          { currencies: ['CZK'], effectivePeriod: { effectiveFrom: supportFrom, effectiveTo: null } },
        ]),
      );

      const groupKeyOf = (priceGroupId: string) =>
        keyOf(ids, variants.priced, companyA, {
          kind: 'PRICE_GROUP',
          priceGroupRef: {
            moduleId: 'pricing.price-group-catalog',
            resourceId: priceGroupId,
            resourceType: 'pricing.price-group-catalog.price-group',
            tenantId,
          },
        });
      const pricedKey = keyOf(ids, variants.priced, companyA);
      const groupKey = groupKeyOf(ids.priceGroupId);
      const otherTenantKey = keyOf(otherTenant, variants.priced, companyA);
      const priced = yield* withCrypto(definePrice(ids, runtime, companyA, pricedKey, '120.5'));
      const grouped = yield* withCrypto(definePrice(ids, runtime, companyA, groupKey, '99'));
      const foreign = yield* withCrypto(definePrice(otherTenant, runtime, companyA, otherTenantKey, '75'));

      // One Price whose first Revision is over, whose second is Current and whose third has not begun.
      const revisedKey = keyOf(ids, variants.tiered, companyA);
      const revisedCommand = yield* withCrypto(defineCommand(ids, revisedKey, '10', priceFrom));
      const revised = yield* withCrypto(applyDefinition(ids, runtime, companyA, revisedCommand));
      const currentAssertionId = yield* withCrypto(
        scheduleRevision(ids, runtime, companyA, revisedCommand, {
          amount: '20',
          effectiveFrom: pastRevisionFrom,
          expectedScheduleRevision: 1,
          supersededSourceAssertionId: revisedCommand.actionInvocationId,
        }),
      );
      yield* withCrypto(
        scheduleRevision(ids, runtime, companyA, revisedCommand, {
          amount: '30',
          effectiveFrom: nextRevisionFrom,
          expectedScheduleRevision: 2,
          supersededSourceAssertionId: currentAssertionId,
        }),
      );

      // A Current Price whose only source does not hold yet.
      const unprovenKey = keyOf(ids, variants.future, companyA);
      const unprovenCommand = yield* withCrypto(defineCommand(ids, unprovenKey, '40', priceFrom, nextRevisionFrom));
      yield* withCrypto(applyDefinition(ids, runtime, companyA, unprovenCommand));

      const inScopeOf = (scope: Partial<PriceIdentityKey['commercialScope']>): PriceIdentityKey => ({
        ...pricedKey,
        commercialScope: { ...pricedKey.commercialScope, ...scope },
      });
      const euroKey: PriceIdentityKey = { ...pricedKey, currencyCode: 'EUR' };
      const inFirstPeriod = '2026-09-05T00:00:00.000Z';
      const cases = [
        [{ effectiveAt: at, exactKey: groupKey }, found(grouped, '99.000000000')],
        [{ effectiveAt: at, exactKey: groupKeyOf(yield* withCrypto(nextId)) }, { _tag: 'ABSENT' }],
        [{ effectiveAt: at, exactKey: inScopeOf({ marketId: 'sk' }) }, { _tag: 'ABSENT' }],
        [{ effectiveAt: at, exactKey: inScopeOf({ channelId: 'B2B' }) }, { _tag: 'ABSENT' }],
        [
          { effectiveAt: at, exactKey: otherTenantKey },
          { _tag: 'INVALID', reason: 'PRICE_KEY_MISMATCH' },
        ],
        // The same question twice on one page, with the end of the Current support period as its next boundary.
        [
          { effectiveAt: at, exactKey: pricedKey },
          { ...found(priced, '120.500000000'), evidence: { nextApplicabilityBoundary: nextSupportFrom } },
        ],
        [
          { effectiveAt: at, exactKey: pricedKey },
          { ...found(priced, '120.500000000'), evidence: { nextApplicabilityBoundary: nextSupportFrom } },
        ],
        // The next Revision begins before the support period ends.
        [
          { effectiveAt: at, exactKey: revisedKey },
          { ...found(revised, '20.000000000'), evidence: { nextApplicabilityBoundary: nextRevisionFrom } },
        ],
        [{ effectiveAt: pastRevisionFrom, exactKey: revisedKey }, found(revised, '20.000000000')],
        [{ effectiveAt: inFirstPeriod, exactKey: revisedKey }, found(revised, '10.000000000')],
        [
          { effectiveAt: at, exactKey: unprovenKey },
          { _tag: 'INVALID', reason: 'INVALID_CANONICAL_PRICE' },
        ],
        // EUR was supported in the first period, is not now, and will be again.
        [{ effectiveAt: inFirstPeriod, exactKey: euroKey }, { _tag: 'ABSENT' }],
        [
          { effectiveAt: currentSupportFrom, exactKey: euroKey },
          { _tag: 'INVALID', reason: 'UNSUPPORTED_CURRENCY' },
        ],
        [
          { effectiveAt: at, exactKey: euroKey },
          { _tag: 'INVALID', reason: 'UNSUPPORTED_CURRENCY' },
        ],
      ] satisfies readonly (readonly [ExactPriceLookupRequest, object])[];
      const compared = yield* comparePageLookup(
        ids,
        runtime,
        companyA,
        cases.map(([request]) => request),
      );
      expect(compared).toHaveLength(cases.length);
      expect(compared.map((row) => row['page'])).toEqual(compared.map((row) => row['single']));
      expect(compared.map((row) => row['page'])).toMatchObject(cases.map(([, answer]) => answer));

      // The other Tenant gets its own Price of the same company and variant, never this Tenant's.
      const foreignPage = yield* comparePageLookup(otherTenant, runtime, companyA, [
        { effectiveAt: at, exactKey: otherTenantKey },
        { effectiveAt: at, exactKey: pricedKey },
      ]);
      expect(foreignPage.map((row) => row['page'])).toEqual(foreignPage.map((row) => row['single']));
      expect(foreignPage.map((row) => row['page'])).toMatchObject([
        found(foreign, '75.000000000'),
        { _tag: 'INVALID', reason: 'PRICE_KEY_MISMATCH' },
      ]);

      // The largest page: every answer stays at the position of its question, found Prices at both ends included.
      const missing = yield* withCrypto(Effect.all(Array.from({ length: 500 }, () => nextId)));
      const pricedAt = new Map([
        [0, pricedKey],
        [250, revisedKey],
        [499, groupKey],
      ]);
      const fullPage = missing.map((variantId, position) => ({
        effectiveAt: at,
        exactKey: pricedAt.get(position) ?? keyOf(ids, variantId, companyA),
      }));
      const full = yield* comparePageLookup(ids, runtime, companyA, fullPage);
      expect(full).toHaveLength(500);
      expect(full.map((row) => row['page'])).toEqual(full.map((row) => row['single']));
      expect(full.map((row) => row['page'])).toMatchObject(
        fullPage.map((request, position) => ({ _tag: pricedAt.has(position) ? 'FOUND' : 'ABSENT', request })),
      );

      // Which index the planner takes follows from the size and the statistics of the table. Four Prices without an
      // ANALYZE of their own leave both to chance, so the plan is read over a company that sells, with statistics.
      yield* Effect.forEach(
        Array.from({ length: 300 }),
        () =>
          withCrypto(
            nextId.pipe(
              Effect.flatMap((variantId) => definePrice(ids, runtime, companyA, keyOf(ids, variantId, companyA), '50')),
            ),
          ),
        { concurrency: 4, discard: true },
      );
      yield* admin.execute(sql`analyze pricing.prices`, 'objects');
      const plan = yield* explainPageLookup(ids, runtime, companyA, fullPage);
      const identityScans = plan.filter((node) => node['Index Name'] === 'pricing_prices_identity_lookup_idx');
      const planned = plan.flatMap((node) => node['Index Name'] ?? []).join(', ');
      expect(identityScans, `indexes of the plan: ${planned}`).toHaveLength(1);
      expect(identityScans[0]?.['Index Cond']).toContain('price_identity_hash_v1');
    }),
  ),
);
