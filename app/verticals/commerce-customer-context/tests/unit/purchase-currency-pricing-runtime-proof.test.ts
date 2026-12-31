import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { getReadStages } from '../../../../packages/core-runtime/src/reads/definition.ts';
import {
  insideDatabaseTransaction,
  refuseInsideDatabaseTransaction,
} from '../../../../packages/core-runtime/src/db/transaction-io-guard.ts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { CurrentSupportedCurrenciesResponseSchema } from '@app/pricing-contracts';
import { Layer, Effect, Match, Predicate, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { PurchaseCurrencyPurchasingContextPort } from '../../shared/domain/purchase-currency-context-port.ts';
import { PurchaseCurrencyDependencyUnavailable } from '../../shared/domain/purchase-currency-dependency.ts';
import { PurchaseCurrencyPolicyPort } from '../../shared/domain/purchase-currency-policy-port.ts';
import { PurchaseCurrencyPricingPort } from '../../shared/domain/purchase-currency-pricing-port.ts';
import type { PurchaseCurrencyPricingPortService } from '../../shared/domain/purchase-currency-pricing-port.ts';
import {
  ExplicitPurchaseCurrencyChoiceInvalid,
  InconsistentPurchaseCurrencyPolicy,
  PricingCurrencySupportSchema,
} from '../../shared/domain/purchase-currency-resolution.ts';
import {
  handlePurchaseCurrencyResolution,
  purchaseCurrencyResolutionRead,
  makePurchaseCurrencyResolutionServices,
} from '../../src/api/purchase-currency-resolution.read.ts';
import { purchaseCurrencyPricingPortFromEnvironment } from '../../src/integrations/purchase-currency-pricing.ts';
import {
  fakeDelegatedAcquire,
  issuedDelegatedContext,
  originatorSubject,
} from '../support/delegated-gateway-acquisition.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '20000000-0000-4000-8000-000000000001';
const sellingLegalEntityId = '40000000-0000-4000-8000-000000000001';
const supportRootId = '30000000-0000-4000-8000-000000000001';
const supportRevisionId = '31000000-0000-4000-8000-000000000001';
const verificationRef = 'commerce.pricing.currency-support-proof:32000000-0000-4000-8000-000000000001';
const purchasingContext = {
  cartId: 'cart-czk-launch',
  channelId: 'web',
  marketId: 'cz',
  sellingLegalEntityId,
  storefrontId: 'tenant-a-cz',
  tenantId,
};
const subject = {
  authorizationSubject: { kind: 'RETAIL' as const },
  kind: 'PROFILE' as const,
  profileRef: {
    moduleId: 'commerce.customer-context' as const,
    resourceId: '10000000-0000-4000-8000-000000000001',
    resourceType: 'commerce.customer-context.retail-customer-profile' as const,
    tenantId,
  },
};
const request = {
  contextRevision: 'context:cz-launch:7',
  purchasingContext,
  requestedAt: '2026-09-22T10:00:00.000Z',
  subject,
};
const policy = {
  allowedCurrencies: ['CZK', 'EUR'] as const,
  completeness: {
    observedAt: '2026-09-22T10:00:00.000Z',
    ownerRevision: 'PURCHASE_CURRENCY:7',
    scope: {
      kind: 'EXACT_PREDICATE' as const,
      predicateRef: 'commerce.customer-context.policy.purchase_currency.current',
    },
  },
  defaultCurrency: 'CZK' as const,
  policyRevisionIds: ['10000000-0000-4000-8000-000000000007'] as const,
};
const issued = issuedDelegatedContext({ compositionRevision: 'a'.repeat(64), token: 'pricing-owner-issued' });
const acquire = fakeDelegatedAcquire(issued);
const pricingSubject = originatorSubject('a'.repeat(64), '20000000-0000-4000-8000-000000000001');
const handlerScope = {
  authMethod: 'system' as const,
  correlationId: 'pricing-runtime-proof',
  legalEntityId: sellingLegalEntityId,
  principalId: '50000000-0000-4000-8000-000000000001',
  tenantId,
  trustedStorefrontId: purchasingContext.storefrontId,
};

const currentPricingResponse = (effectiveAt: string) =>
  Schema.decodeUnknownSync(CurrentSupportedCurrenciesResponseSchema)({
    completenessEvidence: {
      nextApplicabilityBoundary: '2026-10-01T00:00:00.000Z',
      observedAt: effectiveAt,
      ownerRevision: supportRevisionId,
      scope: {
        kind: 'EXACT_PREDICATE',
        predicateRef: `commerce.pricing.current-supported-currencies:${tenantId}`,
      },
    },
    currentnessEvidence: {
      evaluatedAt: effectiveAt,
      evaluationMode: 'CURRENT_WITH_REVALIDATION',
      observedAt: effectiveAt,
      revalidatedAt: effectiveAt,
      scheduleRevision: 11,
      supportRevisionRef: {
        moduleId: 'commerce.pricing',
        resourceId: supportRevisionId,
        resourceType: 'commerce.pricing.currency-support-revision',
        supportRootId,
        tenantId,
      },
      supportRootRef: {
        moduleId: 'commerce.pricing',
        resourceId: supportRootId,
        resourceType: 'commerce.pricing.currency-support',
        tenantId,
      },
    },
    effectiveAt,
    effectivePeriod: {
      effectiveFrom: '1970-01-01T00:00:00.000Z',
      effectiveTo: null,
    },
    factProofs: [{ factRef: supportRootId, factRevisionRef: supportRevisionId, verificationRef }],
    generation: 11,
    nextApplicabilityBoundary: '2026-10-01T00:00:00.000Z',
    observedAt: effectiveAt,
    outcome: 'SUPPORTED_CURRENCIES_CURRENT',
    pricingRevision: 'pricing:cz-launch:11',
    scheduleRevision: 11,
    supportedCurrencies: ['CZK'],
    supportRevisionRef: {
      moduleId: 'commerce.pricing',
      resourceId: supportRevisionId,
      resourceType: 'commerce.pricing.currency-support-revision',
      supportRootId,
      tenantId,
    },
    supportRootRef: {
      moduleId: 'commerce.pricing',
      resourceId: supportRootId,
      resourceType: 'commerce.pricing.currency-support',
      tenantId,
    },
    tenantId,
    verificationRef,
  });

const runtimeServices = (pricingPort: PurchaseCurrencyPricingPortService) =>
  makePurchaseCurrencyResolutionServices({
    scope: {
      legalEntityId: sellingLegalEntityId,
      storefrontId: purchasingContext.storefrontId,
      tenantId,
    },
  }).pipe(
    Effect.provideService(PurchaseCurrencyPurchasingContextPort, {
      resolveCurrent: () =>
        Effect.succeed({
          contextRevision: request.contextRevision,
          purchasingContext,
          subject,
        }),
    }),
    Effect.provideService(PurchaseCurrencyPolicyPort, {
      resolveCurrent: () => Effect.succeed(policy),
    }),
    Effect.provideService(PurchaseCurrencyPricingPort, pricingPort),
  );

describe('Purchase Currency Pricing runtime proof', () => {
  it.effect('resolves CZK through the Tenant support read while keeping purchase context separate', () =>
    Effect.gen(function* validCzk() {
      const observedAt = '2026-09-22T10:01:00.000Z';
      yield* TestClock.setTime(Date.parse(observedAt));
      const pricingCalls: unknown[] = [];
      const pricingPort = yield* purchaseCurrencyPricingPortFromEnvironment(
        {
          requestCorrelation: handlerScope.correlationId,
          subject: pricingSubject,
        },
        (payload, credential, correlation, options) => {
          pricingCalls.push({ correlation, credential: Redacted.value(credential), options, payload });
          return Effect.succeed(currentPricingResponse(payload.effectiveAt));
        },
        acquire,
      ).pipe(Effect.provideContext(yield* Layer.build(nodeCryptoLayer)));
      const services = yield* runtimeServices(pricingPort);
      const response = yield* handlePurchaseCurrencyResolution(request, {
        readKey: 'commerce.customer-context.api.purchase-currency-resolution',
        scope: handlerScope,
        services: { ...services, issueEvidence: () => Effect.die('A stored Cart needs no candidate write') },
      });
      const currentOwnerResponse = currentPricingResponse(observedAt);
      if (currentOwnerResponse.outcome !== 'SUPPORTED_CURRENCIES_CURRENT') {
        throw new Error('The test owner response must be Current');
      }
      const { outcome: _ownerOutcome, ...expectedPricingSupport } = currentOwnerResponse;

      expect(pricingCalls).toEqual([
        {
          correlation: handlerScope.correlationId,
          credential: 'Bearer pricing-owner-issued',
          options: { baseUrl: new URL('https://shell.example.test/owner-api'), compositionRevision: 'a'.repeat(64) },
          payload: {
            effectiveAt: observedAt,
            tenantId,
          },
        },
      ]);
      expect(response).toEqual({
        evidence: { resultCount: 1 },
        result: {
          _tag: 'PURCHASE_CURRENCY_RESOLVED',
          currencyCode: 'CZK',
          evidence: {
            contextRevision: request.contextRevision,
            policyCompleteness: policy.completeness,
            policyRevisionIds: policy.policyRevisionIds,
            pricingSupport: expectedPricingSupport,
            requestedAt: observedAt,
          },
          source: 'POLICY_DEFAULT',
        },
      });
      expect(JSON.stringify(response)).not.toContain('pricing-owner-issued');
      if (!Predicate.isTagged(pricingSubject, 'Originator')) {
        throw new Error('Expected an originator fixture');
      }
      expect(JSON.stringify(response)).not.toContain(pricingSubject.actionInvocationId);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects explicit EUR when Pricing supports only CZK without falling back to the CZK default', () =>
    Effect.gen(function* unsupportedExplicitCurrency() {
      const pricingPort = yield* purchaseCurrencyPricingPortFromEnvironment(
        {
          requestCorrelation: handlerScope.correlationId,
          subject: pricingSubject,
        },
        (payload) => Effect.succeed(currentPricingResponse(payload.effectiveAt)),
        acquire,
      ).pipe(Effect.provideContext(yield* Layer.build(nodeCryptoLayer)));
      const services = yield* runtimeServices(pricingPort);
      const failure = yield* handlePurchaseCurrencyResolution(
        { ...request, explicitChoice: 'EUR' },
        {
          readKey: 'commerce.customer-context.api.purchase-currency-resolution',
          scope: handlerScope,
          services,
        },
      ).pipe(Effect.flip);

      expect(Schema.is(ExplicitPurchaseCurrencyChoiceInvalid)(failure)).toBe(true);
      expect(
        Match.value(failure).pipe(
          Match.tag('EXPLICIT_CHOICE_INVALID', ({ currencyCode, reason }) => ({ currencyCode, reason })),
          Match.orElse(() => null),
        ),
      ).toEqual({
        currencyCode: 'EUR',
        reason: 'PRICING_UNSUPPORTED',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('opens an evidence transaction only for a resolved candidate, not a 409 or 422', () =>
    Effect.gen(function* candidateIssuance() {
      const observedAt = '2026-09-22T10:01:00.000Z';
      yield* TestClock.setTime(Date.parse(observedAt));
      const pricing = yield* Schema.decodeUnknownEffect(PricingCurrencySupportSchema)(
        currentPricingResponse(observedAt),
      );
      const { cartId: _cartId, ...scope } = purchasingContext;
      const candidate = {
        ...request,
        purchasingContext: { ...scope, candidateDigest: 'a'.repeat(64), channelId: 'B2C' },
        subject: {
          guestEvidenceRef: `ccc:guest-evidence:${supportRootId}`,
          guestSessionRef: `ccc:guest-session:${supportRootId}`,
          kind: 'GUEST' as const,
        },
      };
      const outage = new PurchaseCurrencyDependencyUnavailable({
        code: 'currency_policy_unavailable',
        reason: 'evidence transaction unavailable',
        retryable: true,
      });
      const context = {
        readKey: purchaseCurrencyResolutionRead.descriptor.readKey,
        scope: handlerScope,
        services: {
          issueEvidence: () => Effect.fail(outage),
          loadCurrent: () => Effect.succeed({ ...candidate, policy, pricing }),
        },
      };
      const resolve = (choices: { readonly contextRevision?: string; readonly explicitChoice?: 'EUR' }) =>
        handlePurchaseCurrencyResolution({ ...candidate, ...choices }, context).pipe(Effect.flip);
      expect(Schema.is(InconsistentPurchaseCurrencyPolicy)(yield* resolve({ contextRevision: 'stale' }))).toBe(true);
      expect(Schema.is(ExplicitPurchaseCurrencyChoiceInvalid)(yield* resolve({ explicitChoice: 'EUR' }))).toBe(true);
      expect(yield* resolve({})).toBe(outage);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('fails closed for stale and unavailable Pricing evidence', () =>
    Effect.gen(function* nonCurrentPricingEvidence() {
      for (const [outcome, code] of [
        ['SUPPORTED_CURRENCIES_STALE', 'pricing_currency_support_stale'],
        ['SUPPORTED_CURRENCIES_UNAVAILABLE', 'pricing_currency_support_unavailable'],
      ] as const) {
        const pricingPort = yield* purchaseCurrencyPricingPortFromEnvironment(
          {
            requestCorrelation: handlerScope.correlationId,
            subject: pricingSubject,
          },
          (payload) =>
            Effect.succeed(
              Schema.decodeUnknownSync(CurrentSupportedCurrenciesResponseSchema)(
                outcome === 'SUPPORTED_CURRENCIES_STALE'
                  ? {
                      code: 'pricing_currency_support_stale',
                      observedAt: payload.effectiveAt,
                      outcome,
                      pricingRevision: 'pricing:cz-launch:10',
                      reason: 'Pricing evidence crossed its applicability boundary',
                      retryable: true,
                    }
                  : {
                      code: 'pricing_currency_support_unavailable',
                      outcome,
                      reason: 'No exact Current Pricing support set exists',
                      retryable: true,
                    },
              ),
            ),
          acquire,
        ).pipe(Effect.provideContext(yield* Layer.build(nodeCryptoLayer)));
        const services = yield* runtimeServices(pricingPort);
        const failure = yield* handlePurchaseCurrencyResolution(request, {
          readKey: 'commerce.customer-context.api.purchase-currency-resolution',
          scope: handlerScope,
          services,
        }).pipe(Effect.flip);

        expect(Schema.is(PurchaseCurrencyDependencyUnavailable)(failure)).toBe(true);
        expect(failure).toMatchObject({ code, retryable: true });
      }
    }).pipe(withStandInDatabaseClock),
  );
});

it.effect('commits the registered Currency load before resolving the Cart purchasing context', () =>
  Effect.flatMap(Layer.build(nodeCryptoLayer), (cryptoServices) =>
    Effect.provideContext(
      Effect.gen(function* committedCurrency() {
        const { readKey } = purchaseCurrencyResolutionRead.descriptor;
        const executor: ScopedTransactionExecutor = Object.assign(Object.create(null), {
          invoke: () => Effect.die('the initial transaction must not be used by a resolution'),
        });
        const load = yield* getReadStages(purchaseCurrencyResolutionRead)(request, {
          readKey,
          scope: handlerScope,
          transaction: () => Effect.die('a refused context must not read policy'),
        });
        const finish = yield* getReadServiceFactory(purchaseCurrencyResolutionRead)(
          executor,
          handlerScope,
          'composition-revision-1',
        ).pipe(Effect.flatMap(load), insideDatabaseTransaction(readKey));
        const failure = yield* Effect.flip(finish);
        expect(Schema.is(PurchaseCurrencyDependencyUnavailable)(failure)).toBe(true);
        expect(failure).toMatchObject({ reason: 'cart unavailable' });
      }).pipe(
        Effect.provideService(PurchaseCurrencyPurchasingContextPort, {
          resolveCurrent: () =>
            refuseInsideDatabaseTransaction('module-transport', 'cart').pipe(
              Effect.andThen(
                Effect.fail(
                  new PurchaseCurrencyDependencyUnavailable({
                    code: 'purchasing_context_unavailable',
                    reason: 'cart unavailable',
                    retryable: true,
                  }),
                ),
              ),
            ),
        }),
      ),
      cryptoServices,
    ),
  ).pipe(withStandInDatabaseClock),
);
