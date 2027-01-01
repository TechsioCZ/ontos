import { defineScopedRoutine, ReadHandlerUnavailable, ReadRuntime } from '@app/core-runtime';
import type {
  CatalogPageCustomer,
  CatalogPagePricesPage,
  CatalogPagePricesUse,
} from '@app/pricing-contracts/catalog-page-prices';
import { CATALOG_PAGE_PRICES_USE_HEADER } from '@app/pricing-contracts/catalog-page-prices';
import { executeCatalogPagePricesWithAuthorization } from '@app/pricing-contracts/catalog-page-prices/client';
import type { EffectBffClientOptions } from '@app/shared-contracts/client-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { PortalCounterpartySubjectsResponseSchema } from '../../../shared/apis/portal-counterparty-subjects.ts';
import type { PortalCounterpartySubjectsResponse } from '../../../shared/apis/portal-counterparty-subjects.ts';
import { portalCounterpartySubjectsRead } from '../../../src/api/portal-counterparty-subjects.read.ts';
import { COUNTERPARTY_PRICE_PERMISSION } from '../../../src/services/storefront-purchasing-context.service.ts';
import { DealerDiscountBpsSchema } from '../../../shared/domain/customer-profile-source.ts';
import { attemptUnavailable } from '../../../src/enrollment/attempts/errors.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from '../../../src/enrollment/orchestration/owner-transition-production.ts';
import { admittedCustomerPrincipal } from './own-customer-principal.ts';
import type { CustomerOwnPortalScope } from './own-customer-principal.ts';

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: "The signed-in customer's catalogue page Prices are unavailable",
    }),
    'cause',
    { configurable: true, value: cause },
  );

const discountRoutine = defineScopedRoutine({
  name: 'read_profile_dealer_discount',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: Schema.Struct({ dealer_discount_bps: DealerDiscountBpsSchema }),
  routineKey: 'profile.dealer-discount.read',
  schema: 'commerce_customer_context',
});

const readDealerDiscount = Effect.fn('CustomerOwnCatalogPagePrices.discount')(function* readDealerDiscount(
  scope: CustomerOwnPortalScope,
  customer: CatalogPageCustomer,
) {
  const runner = yield* CommerceEnrollmentOwnerTransactionRunner;
  const rows = yield* runner
    .run(scope, (transaction) =>
      transaction
        .invoke(discountRoutine, [
          scope.authority.principalId,
          scope.authority.authBindingId,
          customer.profile.resourceId,
          customer.profile.kind,
        ])
        .pipe(Effect.mapError((cause) => attemptUnavailable('Customer discount unavailable', undefined, cause))),
    )
    .pipe(Effect.mapError(unavailable));
  const [row] = rows;
  if (row === undefined || rows.length !== 1) {
    return yield* unavailable();
  }
  return row.dealer_discount_bps;
});

/** A storefront without a company picker cannot choose among two employers, or use a Retail price instead. */
export const companyPriceCustomer = (
  subjects: PortalCounterpartySubjectsResponse,
  tenantId: string,
): CatalogPageCustomer | undefined => {
  if (!('counterparties' in subjects) || subjects.counterparties.length !== 1) {
    return undefined;
  }
  const [company] = subjects.counterparties;
  if (
    company?.state !== 'ACTIVE' ||
    !company.permissions.includes(COUNTERPARTY_PRICE_PERMISSION) ||
    company.counterpartyRef.tenantId !== tenantId ||
    company.profileRef.tenantId !== tenantId
  ) {
    return undefined;
  }
  return {
    authorizationSubject: { counterpartyRef: company.counterpartyRef, kind: 'COUNTERPARTY' },
    profile: { ...company.profileRef, kind: 'COUNTERPARTY' },
  };
};

/** The release Shell issued for the call, and beside the call what the page is used for, when that was stated. */
const pricingTransport = (
  { apiBaseUrl, compositionRevision }: { readonly apiBaseUrl: string; readonly compositionRevision: string },
  pricesUse: Option.Option<CatalogPagePricesUse>,
): Pick<EffectBffClientOptions, 'baseUrl' | 'compositionRevision' | 'transformClient'> => {
  const release = { baseUrl: new URL(apiBaseUrl), compositionRevision };
  return Option.match(pricesUse, {
    onNone: () => release,
    onSome: (use) => ({
      ...release,
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader(CATALOG_PAGE_PRICES_USE_HEADER, use)),
    }),
  });
};

const priceCustomer = Effect.fn('CustomerOwnCatalogPagePrices.customer')(function* priceCustomer(
  scope: CustomerOwnPortalScope,
  page: CatalogPagePricesPage,
) {
  const principal = yield* admittedCustomerPrincipal(scope, unavailable);
  if (page.channelId !== 'B2B') {
    return {
      authorizationSubject: { kind: 'RETAIL' },
      profile: {
        kind: 'RETAIL',
        moduleId: 'commerce.customer-context',
        resourceId: scope.authority.profileId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId: scope.tenantId,
      },
    } satisfies CatalogPageCustomer;
  }
  const runtime = yield* ReadRuntime;
  const correlationId = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
  const subjects = yield* runtime
    .runRead({
      audience: 'commerce-customer-context',
      input: {},
      principal,
      registration: portalCounterpartySubjectsRead,
      transport: { correlationId },
    })
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(PortalCounterpartySubjectsResponseSchema)),
      Effect.mapError(unavailable),
    );
  const customer = companyPriceCustomer(subjects, scope.tenantId);
  if (customer === undefined) {
    return yield* unavailable();
  }
  return customer;
});

/**
 * Pricing's catalogue page Prices for the signed-in customer. The session's customer is freshly admitted first; the
 * call to Pricing is then made for the Storefront client whose request carried that session (the request's own
 * admitted workload, as the profile routes call Party), because the Shell delegates only a subject it authenticated
 * itself, and a portal session is this module's own. The profile comes only from the current customer's owner facts, never a browser selector.
 */
export const readCustomerOwnCatalogPagePrices = Effect.fn('CustomerOwnCatalogPagePrices.read')(function* read(
  scope: CustomerOwnPortalScope,
  page: CatalogPagePricesPage,
  /** What the admitted storefront API uses of the answer, when it stated it. */
  pricesUse: Option.Option<CatalogPagePricesUse>,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const { customer, requestCorrelation } = yield* Effect.all(
    { customer: priceCustomer(scope, page), requestCorrelation: crypto.uuidV4() },
    { concurrency: 2 },
  );
  // The discount depends only on the admitted profile, not the delegated Pricing round trip.
  const [result, discount] = yield* Effect.all(
    [
      Effect.gen(function* pagePrices() {
        const issued = yield* acquireDelegatedGatewayContext(
          {
            audience: 'pricing',
            callingAppId: 'commerce-customer-context',
            legalEntityScope: 'subject',
            requestCorrelation,
            subject: { _tag: 'Assertion', scope: scope.workloadPrincipal },
          },
          crypto,
        ).pipe(Effect.mapError(unavailable));
        return yield* executeCatalogPagePricesWithAuthorization(
          {
            ...page,
            customer,
          },
          issued.authorization,
          requestCorrelation,
          pricingTransport(issued, pricesUse),
        ).pipe(Effect.mapError(unavailable));
      }),
      Effect.result(readDealerDiscount(scope, customer)),
    ],
    { concurrency: 2 },
  );
  if (!('prices' in result)) {
    return result;
  }
  const dealerDiscountBps = yield* Effect.fromResult(discount);
  return dealerDiscountBps === 0 ? result : { ...result, dealerDiscountBps };
});
