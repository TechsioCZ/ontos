import { DecideGuestDiscoveryNowRequestSchema } from '@app/assortment-contracts/decide-guest-discovery-now';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  OperationalScopeTransaction,
  installOperationalScopeFromTransactionService,
} from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  AssortmentGuestPurchaseContextSchema,
  AssortmentOwnerResourceRefSchema,
  AssortmentTrustedCommerceContextSchema,
  CatalogProductRefSchema,
} from '../../shared/domain/decision-contracts.ts';
import { runDecideGuestDiscoveryNow } from '../../src/api/decide-guest-discovery-now.read.ts';
import { evaluateGuestBuildBatch } from '../../src/services/discovery-build-decisions.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * Search's lean live decision for a page of a resealing lane decides each Product exactly as Assortment's coverage
 * evaluator would seal it now, from the slice of Assortment's own stored build.
 */

const id = (sequence: number) => `018f8b4e-35a2-7b51-8d56-${String(sequence).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const marketId = id(5);
const storefrontApplicationId = id(6);
const storefrontAppId = 'storefront-1';
const languageTag = 'cs-CZ';
const basisKey = `v1:${'a'.repeat(64)}`;
const sealedEpoch = '12';
const liveEpoch = '13';
const at = '2026-09-22T10:00:00.000Z';
const justBefore = '2026-09-22T09:59:59.000Z';
const longAgo = '2026-01-01T00:00:00.000Z';
const scheduled = '2026-09-22T10:05:00.000Z';
const product = (sequence: number) => ({
  moduleId: 'commerce.catalog',
  resourceId: id(sequence),
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const kept = product(11);
const unpublished = product(12);
const published = product(13);
const denied = product(14);
const unknown = product(15);
const page = [kept, unpublished, published, denied, unknown];

const binding = (
  sequence: number,
  productRef: typeof kept,
  revisionEffect: 'ALLOW' | 'DENY',
  effectiveFrom: string,
  bindingEnd: string | null = null,
) => ({
  bindingEnd,
  bindingId: id(sequence),
  channelResourceId: 'B2C',
  effectiveFrom,
  marketResourceId: null,
  revisionEffect,
  revisionId: id(sequence + 1),
  revisionNumber: 1,
  revisionPurpose: 'VISIBILITY',
  selectorKind: 'PRODUCT',
  selectorOwnerModuleId: productRef.moduleId,
  selectorResourceId: productRef.resourceId,
  selectorResourceType: productRef.resourceType,
  semanticFingerprint: `rule-${sequence}`,
  stableRuleId: id(sequence + 2),
  stableRuleRetiredAt: null,
  storefrontResourceId: null,
});
/** The live policy: one Product's Binding ended just now, another's was created just now, one is denied later. */
const bindings = [
  binding(100, kept, 'ALLOW', longAgo),
  binding(110, unpublished, 'ALLOW', longAgo, justBefore),
  binding(120, published, 'ALLOW', justBefore),
  binding(130, denied, 'DENY', longAgo),
  binding(140, kept, 'DENY', scheduled),
];
const isCurrent = (operationAt: number, includeScheduled: boolean) => (stored: (typeof bindings)[number]) =>
  (includeScheduled || DateTime.toEpochMillis(DateTime.makeUnsafe(stored.effectiveFrom)) <= operationAt) &&
  (stored.bindingEnd === null || DateTime.toEpochMillis(DateTime.makeUnsafe(stored.bindingEnd)) > operationAt);

const sealWire = {
  catalogBasis: 'catalog-basis-1',
  classificationBasis: 'assignments:1;hierarchy:5',
  digest: `v1-${'a'.repeat(64)}`,
  policyEpoch: sealedEpoch,
  setId: id(20),
  sliceBasisKey: basisKey,
  validFrom: longAgo,
  validUntil: '2026-09-23T00:00:00.000Z',
};
const build = {
  buildId: id(21),
  channel: 'B2C',
  counterpartyId: null,
  languageTag,
  legalEntityId,
  marketId,
  storefrontAppId,
  storefrontApplicationId,
  tenantId,
};
const PopulationInputSchema = Schema.Tuple([
  Schema.Struct({ includeScheduled: Schema.optionalKey(Schema.Literal(true)), operationTime: Schema.String }),
]);

const seller: OperationalScope = {
  authBindingId: id(30),
  authContextRef: 'storefront-key',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'test-decide-guest-discovery-now',
  legalEntityId,
  principalId: id(31),
  tenantId,
  trustedStorefrontId: storefrontAppId,
};
/** One scoped transaction whose owner routines answer from the fixtures above. */
const scopedTransaction = Effect.fnUntraced(function* makeTransaction(storedBuild = build) {
  const connection = testSqlConnection(() => Effect.die('The live decision issues no SQL outside its routines'));
  const pg = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Effect.provideContext(makeWithDefaults(), pg);
  const answer = (routine: { readonly name: string }, values: readonly unknown[]) => {
    if (routine.name === 'read_guest_coverage_verification') {
      return [
        {
          payload: {
            generation: liveEpoch,
            sealed: { build: storedBuild, members: [], seal: { ...sealWire, buildId: storedBuild.buildId } },
          },
        },
      ];
    }
    if (routine.name === 'lock_decision_set_fence') {
      return [{ generation: liveEpoch }];
    }
    const [{ includeScheduled, operationTime }] = Schema.decodeUnknownSync(PopulationInputSchema)(values);
    const operationAt = DateTime.toEpochMillis(DateTime.makeUnsafe(operationTime));
    return [
      {
        payload: {
          bindings: bindings.filter(isCurrent(operationAt, includeScheduled === true)),
          generation: liveEpoch,
        },
      },
    ];
  };
  return yield* installOperationalScopeFromTransactionService(seller).pipe(
    Effect.provideService(OperationalScopeTransaction, {
      delete: database.delete.bind(database),
      insert: database.insert.bind(database),
      install: () => Effect.succeed('session_setting' as const),
      scopedRoutineInvoker: () => ({
        invoke: (routine, values) =>
          Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(answer(routine, values)).pipe(Effect.orDie),
      }),
      select: database.select.bind(database),
      update: database.update.bind(database),
      verify: Effect.succeed(Option.some({ legal_entity_id: legalEntityId, tenant_id: tenantId })),
    }),
  );
});

const relayedBySearch = trustVerifiedGatewayPrincipalContext(seller, 'c'.repeat(64), undefined, {
  appId: 'commerce-search',
  buildMarker: 'test-build',
  principalId: seller.principalId,
});

const request = Schema.decodeUnknownSync(DecideGuestDiscoveryNowRequestSchema)({
  channel: 'B2C',
  languageTag,
  marketId,
  productRefs: page,
  seal: sealWire,
});

const decide = (storedBuild = build) =>
  runDecideGuestDiscoveryNow(request, {
    scope: relayedBySearch,
    transaction: (body) =>
      scopedTransaction(storedBuild).pipe(
        Effect.scoped,
        Effect.orDie,
        Effect.flatMap((transaction) => body({ transaction }, { operationAt: DateTime.makeUnsafe(at), sequence: 1 })),
      ),
  });

/** The Guest policy context a coverage build of the same slice evaluates under. */
const buildContext = Schema.decodeUnknownSync(
  Schema.toType(
    Schema.Struct({
      subject: AssortmentGuestPurchaseContextSchema,
      trustedContext: Schema.Struct({
        ...AssortmentTrustedCommerceContextSchema.fields,
        commerceMarketRef: AssortmentOwnerResourceRefSchema,
        storefrontRef: AssortmentOwnerResourceRefSchema,
      }),
    }),
  ),
)({
  subject: {
    guestEvidence: {
      evidenceRef: {
        moduleId: 'commerce.customer-context',
        resourceId: basisKey,
        resourceType: 'commerce.customer-context.guest-material-basis',
        tenantId,
      },
      ownerModuleId: 'commerce.customer-context',
    },
    kind: 'GUEST_PURCHASE_CONTEXT',
  },
  trustedContext: {
    channelRef: { moduleId: 'commerce.channel', resourceId: 'B2C', resourceType: 'commerce.channel.channel', tenantId },
    commerceMarketRef: {
      moduleId: 'commerce.market-catalog',
      resourceId: marketId,
      resourceType: 'commerce.market-catalog.market',
      tenantId,
    },
    operationTime: DateTime.makeUnsafe(at),
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    storefrontRef: {
      moduleId: 'commerce.storefront-registry',
      resourceId: storefrontApplicationId,
      resourceType: 'commerce.storefront-registry.storefront-application',
      tenantId,
    },
    tenantId,
  },
});

it.effect('decides the page exactly as the coverage evaluator would seal it under the live policy', () =>
  Effect.gen(function* check() {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
    const { result } = yield* decide();
    const transaction = yield* scopedTransaction();
    const sealedNow = yield* evaluateGuestBuildBatch(
      transaction,
      buildContext,
      (yield* Schema.decodeUnknownEffect(Schema.Array(CatalogProductRefSchema))(page)).map((productRef) => ({
        productRef,
      })),
    );
    const eligibleNow = sealedNow.decisions.flatMap(({ outcome, productRef }) =>
      outcome === 'ELIGIBLE' ? [productRef.resourceId] : [],
    );
    expect(result).toStrictEqual({
      eligibleProductIds: eligibleNow,
      policyEpoch: liveEpoch,
      status: 'DECIDED',
      validUntil: DateTime.makeUnsafe(scheduled),
    });
    // The Product whose Binding just ended is dropped; the one just published is admitted before any reseal.
    expect(eligibleNow).toStrictEqual([kept.resourceId, published.resourceId]);
    expect(sealedNow.policyEpoch).toBe(liveEpoch);
  }).pipe(withStandInDatabaseClock),
);

it.effect.each([
  ['another storefront', { ...build, storefrontAppId: 'storefront-2' }],
  ['another market', { ...build, marketId: id(7) }],
  ['another seller', { ...build, legalEntityId: id(8) }],
] as const)('refuses a seal built for %s', ([, storedBuild]) =>
  Effect.gen(function* check() {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
    const { result } = yield* decide(storedBuild);
    expect(result).toStrictEqual({ status: 'UNVERIFIABLE' });
  }).pipe(withStandInDatabaseClock),
);
