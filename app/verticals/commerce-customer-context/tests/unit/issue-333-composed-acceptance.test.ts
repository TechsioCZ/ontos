import { CurrentPaymentTermsResponseSchema } from '@app/payment-term-catalog-contracts';
import type { PaymentTermDefinition } from '@app/payment-term-catalog-contracts';
import { CurrentSupportedCurrenciesResponseSchema } from '@app/pricing-contracts';
import type { GatewayDelegationRequest } from '@app/shared-contracts/gateway-context-server';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { Effect, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CZECH_LAUNCH_COMMERCE_FIXTURE,
  validateCzechLaunchActivation,
  validateCzechLaunchFixtureContracts,
} from '../../../../scripts/czech-launch-commerce-fixture.mts';
import {
  CustomerCommercePolicyChangedTagSchema,
  CustomerCommercePolicyTrustedActionContextSchema,
  PaymentTermPolicyAdministrationPayloadSchema,
  PurchaseCurrencyPolicyAdministrationPayloadSchema,
  administerPaymentTermPolicy,
  administerPurchaseCurrencyPolicy,
  currentPaymentTermPolicySet,
  currentPurchaseCurrencyPolicySet,
  emptyCustomerCommercePolicySet,
  toTrustedPaymentTermPolicyAdministrationCommand,
  toTrustedPurchaseCurrencyPolicyAdministrationCommand,
} from '../../shared/domain/customer-commerce-policy-administration.ts';
import type { CustomerCommercePolicySet } from '../../shared/domain/customer-commerce-policy-administration.ts';
import type {
  PaymentTermPolicyRevision,
  PurchaseCurrencyPolicyRevision,
} from '../../shared/domain/customer-commerce-policy.ts';
import { unavailablePurchaseCurrencyPurchasingContextPort } from '../../shared/domain/purchase-currency-context-port.ts';
import { PurchaseCurrencyDependencyUnavailable } from '../../shared/domain/purchase-currency-dependency.ts';
import { customerCommercePaymentTermsPolicyResolver } from '../../src/integrations/customer-commerce-payment-terms-policy.ts';
import { paymentTermCatalogPortFromEnvironment } from '../../src/integrations/payment-term-catalog.ts';
import { purchaseCurrencyPolicyPortForRepository } from '../../src/integrations/purchase-currency-policy.ts';
import { purchaseCurrencyPricingPortFromEnvironment } from '../../src/integrations/purchase-currency-pricing.ts';
import {
  fakeDelegatedAcquire,
  issuedDelegatedContext,
  originatorSubject,
} from '../support/delegated-gateway-acquisition.fixture.ts';

const effectiveAt = '2026-10-01T00:00:00.000Z';
const fixtureScope = CZECH_LAUNCH_COMMERCE_FIXTURE.scope;
const fixturePricingCurrencies = CZECH_LAUNCH_COMMERCE_FIXTURE.ownerFacts.pricingCurrencies;
const fixturePricingVerificationRef = `commerce.pricing.currency-support-proof:${fixturePricingCurrencies.supportRevisionRef.resourceId}`;
const activationOwnerFacts = {
  ...CZECH_LAUNCH_COMMERCE_FIXTURE.ownerFacts,
  pricingCurrencies: {
    ...fixturePricingCurrencies,
    factProofs: [
      {
        factRef: fixturePricingCurrencies.supportRootRef.resourceId,
        factRevisionRef: fixturePricingCurrencies.supportRevisionRef.resourceId,
        verificationRef: fixturePricingVerificationRef,
      },
    ],
    verificationRef: fixturePricingVerificationRef,
  },
};
const [paymentTermDefinition] = CZECH_LAUNCH_COMMERCE_FIXTURE.ownerFacts.paymentTermCatalog.current;

const requireFixtureOwner = <Value>(value: Value | undefined, owner: string): Value => {
  if (value === undefined) {
    throw new Error(`Czech Launch fixture is missing ${owner} evidence`);
  }
  return value;
};

const currentPaymentTerm = requireFixtureOwner(paymentTermDefinition, 'Payment Term');

const trustedPolicyContext = Schema.decodeUnknownSync(CustomerCommercePolicyTrustedActionContextSchema)({
  actionInvocationId: '71000000-0000-4000-8000-000000000001',
  actorPrincipalId: '71000000-0000-4000-8000-000000000002',
  sellingLegalEntityId: fixtureScope.sellingLegalEntityId,
  tenantId: fixtureScope.tenantId,
});

const persistedCzechLaunchPolicyStates = () => {
  let purchaseCurrency: CustomerCommercePolicySet<PurchaseCurrencyPolicyRevision> =
    emptyCustomerCommercePolicySet('PURCHASE_CURRENCY');
  for (const fixturePayload of CZECH_LAUNCH_COMMERCE_FIXTURE.policies.purchaseCurrency) {
    const payload = Schema.decodeUnknownSync(PurchaseCurrencyPolicyAdministrationPayloadSchema)(fixturePayload);
    const result = administerPurchaseCurrencyPolicy(
      purchaseCurrency,
      toTrustedPurchaseCurrencyPolicyAdministrationCommand(payload, trustedPolicyContext, effectiveAt),
    );
    if (!Schema.is(CustomerCommercePolicyChangedTagSchema)(result)) {
      throw new Error(`Czech Launch Purchase Currency policy command was rejected: ${result._tag}`);
    }
    purchaseCurrency = result.state;
  }

  let paymentTerm: CustomerCommercePolicySet<PaymentTermPolicyRevision> =
    emptyCustomerCommercePolicySet('PAYMENT_TERM');
  for (const fixturePayload of CZECH_LAUNCH_COMMERCE_FIXTURE.policies.paymentTerm) {
    const payload = Schema.decodeUnknownSync(PaymentTermPolicyAdministrationPayloadSchema)(fixturePayload);
    const result = administerPaymentTermPolicy(
      paymentTerm,
      toTrustedPaymentTermPolicyAdministrationCommand(payload, trustedPolicyContext, effectiveAt),
    );
    if (!Schema.is(CustomerCommercePolicyChangedTagSchema)(result)) {
      throw new Error(`Czech Launch Payment Term policy command was rejected: ${result._tag}`);
    }
    paymentTerm = result.state;
  }

  return { paymentTerm, purchaseCurrency };
};

it.effect('validates Czech Launch activation and reports unavailable purchasing context', () =>
  Effect.gen(function* composedLaunch() {
    yield* validateCzechLaunchFixtureContracts();
    yield* validateCzechLaunchActivation(activationOwnerFacts);

    const { channelId, marketId, sellingLegalEntityId, storefrontId, tenantId } = CZECH_LAUNCH_COMMERCE_FIXTURE.scope;
    const purchasingContextFailure = yield* unavailablePurchaseCurrencyPurchasingContextPort()
      .resolveCurrent({
        claimedContext: {
          cartId: 'czech-launch-cart',
          channelId,
          marketId,
          sellingLegalEntityId,
          storefrontId,
          tenantId,
        },
        claimedContextRevision: 'commerce.cart.context:czech-launch-v1',
        claimedSubject: {
          guestEvidenceRef: 'commerce.customer-context.guest-evidence:czech-launch',
          guestSessionRef: 'commerce.cart.guest-session:czech-launch',
          kind: 'GUEST',
        },
        observedAt: '2026-10-01T00:00:00.000Z',
        scope: { legalEntityId: sellingLegalEntityId, storefrontId, tenantId },
      })
      .pipe(Effect.flip);
    expect(Schema.is(PurchaseCurrencyDependencyUnavailable)(purchasingContextFailure)).toBe(true);
    if (Schema.is(PurchaseCurrencyDependencyUnavailable)(purchasingContextFailure)) {
      expect(purchasingContextFailure.code).toBe('purchasing_context_unavailable');
      expect(purchasingContextFailure.retryable).toBe(true);
    }
  }),
);

it.effect('proves #333 Current Currency and Payment Term owner ports independently of future Cart composition', () =>
  Effect.gen(function* currentPolicyPorts() {
    const states = persistedCzechLaunchPolicyStates();
    const purchasingContext = {
      channelId: fixtureScope.channelId,
      marketId: fixtureScope.marketId,
      sellingLegalEntityId: fixtureScope.sellingLegalEntityId,
      storefrontId: fixtureScope.storefrontId,
    };
    const currencyPort = purchaseCurrencyPolicyPortForRepository({
      loadPurchaseCurrencyPolicyState: Effect.succeed(states.purchaseCurrency),
    });
    const currency = yield* currencyPort.resolveCurrent({
      context: {
        contextRevision: 'commerce.cart.context:czech-launch-v1',
        purchasingContext: { ...purchasingContext, tenantId: fixtureScope.tenantId },
      },
      observedAt: effectiveAt,
      subject: {
        guestEvidenceRef: 'commerce.customer-context.guest-evidence:czech-launch',
        guestSessionRef: 'commerce.cart.guest-session:czech-launch',
        kind: 'GUEST',
      },
    });
    const paymentTermResolver = customerCommercePaymentTermsPolicyResolver(
      'PROFILE',
      { tenantId: fixtureScope.tenantId, trustedStorefrontId: fixtureScope.storefrontId },
      {
        readCurrentPaymentTermPolicy: (at) => Effect.succeed(currentPaymentTermPolicySet(states.paymentTerm, at)),
      },
    );
    const paymentTerm = yield* paymentTermResolver.resolve({ at: effectiveAt, purchasingContext });

    expect(currentPurchaseCurrencyPolicySet(states.purchaseCurrency, effectiveAt)).toEqual(
      CZECH_LAUNCH_COMMERCE_FIXTURE.ownerFacts.customerCommercePolicies.purchaseCurrency,
    );
    expect(currency).toEqual({
      allowedCurrencies: ['CZK'],
      completeness: CZECH_LAUNCH_COMMERCE_FIXTURE.ownerFacts.customerCommercePolicies.purchaseCurrency.completeness,
      defaultCurrency: 'CZK',
      policyRevisionIds:
        CZECH_LAUNCH_COMMERCE_FIXTURE.ownerFacts.customerCommercePolicies.purchaseCurrency.candidates.map(
          ({ policyRevisionId }) => policyRevisionId,
        ),
    });
    expect(currentPaymentTermPolicySet(states.paymentTerm, effectiveAt)).toEqual(
      CZECH_LAUNCH_COMMERCE_FIXTURE.ownerFacts.customerCommercePolicies.paymentTerm,
    );
    expect(paymentTerm).toEqual({
      eligiblePaymentTermRefs: [currentPaymentTerm.paymentTermRef],
      explicitlyPermittedPaymentTermRefs: [],
      fallbackPaymentTermRefs: [currentPaymentTerm.paymentTermRef],
      policyRevision: 'PAYMENT_TERM:2',
      policySource: 'commerce.customer-context/payment-term-policy-current',
    });
  }),
);

it.layer(nodeCryptoLayer)((suite) => {
  suite.effect('uses the Payment Term production adapter with the exact owner reference and semantic revision', () => {
    const gatewayRequests: GatewayDelegationRequest[] = [];
    const ownerCalls: unknown[] = [];
    const ownerResponse = Schema.decodeUnknownSync(CurrentPaymentTermsResponseSchema)({
      ...CZECH_LAUNCH_COMMERCE_FIXTURE.ownerFacts.paymentTermCatalog,
      referenceOutcomes: [
        {
          definition: currentPaymentTerm,
          kind: 'USABLE',
          requestedPaymentTermRef: currentPaymentTerm.paymentTermRef,
        },
      ],
    });

    return Effect.gen(function* paymentTermOwnerAdapter() {
      const port = yield* paymentTermCatalogPortFromEnvironment(
        {
          compositionRevision: 'a'.repeat(64),
          legalEntityId: fixtureScope.sellingLegalEntityId,
          requestCorrelation: 'czech-launch-payment-term',
          subject: originatorSubject('a'.repeat(64), fixtureScope.tenantId),
        },
        (payload, credential, correlation) => {
          ownerCalls.push({ correlation, credential: Redacted.value(credential), payload });
          return Effect.succeed(ownerResponse);
        },
        fakeDelegatedAcquire(
          issuedDelegatedContext({ compositionRevision: 'a'.repeat(64), token: 'payment-term-owner-issued' }),
          gatewayRequests,
        ),
      );
      const definitions = yield* port.resolveDefinitions([
        {
          at: effectiveAt,
          expectedSemanticRevisionId: currentPaymentTerm.semanticRevisionId,
          paymentTermRef: currentPaymentTerm.paymentTermRef,
        },
      ]);

      expect(ownerCalls).toEqual([
        {
          correlation: 'czech-launch-payment-term',
          credential: 'Bearer payment-term-owner-issued',
          payload: {
            at: effectiveAt,
            limit: 1,
            references: [
              {
                expectedSemanticRevisionId: currentPaymentTerm.semanticRevisionId,
                paymentTermRef: currentPaymentTerm.paymentTermRef,
              },
            ],
          },
        },
      ]);
      expect(gatewayRequests).toEqual([
        {
          audience: 'payment-term-catalog',
          callingAppId: 'commerce-customer-context',
          legalEntityScope: 'subject',
          requestCorrelation: 'czech-launch-payment-term',
          subject: originatorSubject('a'.repeat(64), fixtureScope.tenantId),
        },
      ]);
      expect(definitions).toEqual([currentPaymentTerm satisfies PaymentTermDefinition]);
    });
  });

  suite.effect('uses the Pricing production adapter with the exact purchasing context and owner revision', () => {
    const gatewayRequests: GatewayDelegationRequest[] = [];
    const ownerCalls: unknown[] = [];
    const pricingOwnerResponse = Schema.decodeUnknownSync(CurrentSupportedCurrenciesResponseSchema)(
      activationOwnerFacts.pricingCurrencies,
    );
    if (pricingOwnerResponse.outcome !== 'SUPPORTED_CURRENCIES_CURRENT') {
      throw new Error('The Czech Launch fixture must contain Current Pricing Currency Support');
    }
    const { outcome: _ownerOutcome, ...expectedPricingSupport } = pricingOwnerResponse;
    const purchasingContext = {
      cartId: 'czech-launch-cart',
      channelId: fixtureScope.channelId,
      marketId: fixtureScope.marketId,
      sellingLegalEntityId: fixtureScope.sellingLegalEntityId,
      storefrontId: fixtureScope.storefrontId,
      tenantId: fixtureScope.tenantId,
    };
    return Effect.gen(function* pricingOwnerAdapter() {
      const port = yield* purchaseCurrencyPricingPortFromEnvironment(
        {
          requestCorrelation: 'czech-launch-pricing',
          subject: originatorSubject('a'.repeat(64), purchasingContext.tenantId),
        },
        (payload, credential, correlation, options) => {
          ownerCalls.push({ correlation, credential: Redacted.value(credential), options, payload });
          return Effect.succeed(pricingOwnerResponse);
        },
        fakeDelegatedAcquire(
          issuedDelegatedContext({ compositionRevision: 'a'.repeat(64), token: 'pricing-owner-issued' }),
          gatewayRequests,
        ),
      );
      const pricing = yield* port.resolveCurrent({
        effectiveAt,
        tenantId: purchasingContext.tenantId,
      });

      expect(ownerCalls).toEqual([
        {
          correlation: 'czech-launch-pricing',
          credential: 'Bearer pricing-owner-issued',
          options: { baseUrl: new URL('https://shell.example.test/owner-api'), compositionRevision: 'a'.repeat(64) },
          payload: {
            effectiveAt,
            tenantId: purchasingContext.tenantId,
          },
        },
      ]);
      expect(gatewayRequests).toEqual([
        {
          audience: 'pricing',
          callingAppId: 'commerce-customer-context',
          legalEntityScope: 'tenant',
          requestCorrelation: 'czech-launch-pricing',
          subject: originatorSubject('a'.repeat(64), purchasingContext.tenantId),
        },
      ]);
      expect(pricing).toEqual(expectedPricingSupport);
    });
  });
});
