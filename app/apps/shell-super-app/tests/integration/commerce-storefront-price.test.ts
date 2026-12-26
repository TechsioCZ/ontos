import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  StorefrontProductVariantPriceResponseSchema,
  StorefrontProductsDetailResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/products.ts';
import { StorefrontMarketsResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/markets.ts';
import { CurrentPricingDecisionResponseSchema } from '../../../../packages/pricing-contracts/src/apis/current-pricing-decision.ts';
import { StorefrontRetailProductPriceReadResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/retail-product-price.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { grantPortalCapabilities, revokeRetailBinding } from '../support/commerce-storefront-customer.ts';
import { seedDisplayPrices, unitOfVariant } from '../support/commerce-storefront-price.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  ComposedFixtureFailure,
  customerContext,
  diagnostics,
  during,
  edge,
  expectProblem,
  makeWorld,
  pricing,
  productRequests,
  seedMarket,
  seedStorefront,
  signIn,
  storefrontCorrelationId,
  unavailableOwner,
} from '../support/commerce-storefront-world.ts';
import { logOf, logsOf, recordsOf } from '../support/commerce-storefront-evidence.ts';
import type { Answer, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The display price through the storefront API (ADR-0036, #895), through the real Shell, edge, Customer Context,
 * Catalog, Market Catalog, Assortment and Pricing processes over one case database. An anonymous visitor and a
 * signed-in Retail customer get Pricing's own decision for a Variant without a price (`NO_PRICE`) and for one with a
 * Current price (`PRICED`, 200 CZK for two units of 100), a hidden Product is refused, and a signed-in customer is
 * refused while the operator has not switched Pricing's relay on by name.
 *
 * Pricing's other outcomes: a purchase currency Pricing does not support is its `CONFIGURATION_ERROR`; a Pricing process
 * that is down leaves the anonymous Variant price `INDETERMINATE` and refuses the signed-in customer's read; `STALE`, `CONFLICT`
 * and `CONFIGURATION_ERROR` need Pricing state no owner write produces here (Launch is CZK-only and Customer Context
 * refuses a currency Pricing does not support before Pricing is asked), so the Shell answers exactly the wire union
 * of `current-pricing-decision` for them. Pricing needs Catalog's purpose
 * equivalence for a Current price (`verticals/catalog/src/api/pricing-purpose-equivalence.read.ts`).
 */
const composed = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCommerceExternalIdentityDeployment,
  makeCompositionSnapshot,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

const purchasingContextKey = 'ZDI0LWNvbXBvc2VkLXB1cmNoYXNpbmctY29udGV4dCE=';
const DetailSchema = Schema.fromJsonString(StorefrontProductsDetailResponseSchema);
const PriceSchema = Schema.fromJsonString(StorefrontProductVariantPriceResponseSchema);
const RetailPriceSchema = Schema.fromJsonString(StorefrontRetailProductPriceReadResponseSchema);
const MarketsSchema = Schema.fromJsonString(StorefrontMarketsResponseSchema);

const answered = Effect.fn(function* answered(world: World, answer: Answer) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  return answer.text;
});

/** The Variants Catalog recorded for a seeded Product. */
const variantOf = Effect.fn(function* variantOf(accessCase: AccessAdminCase, productId: string) {
  const [row] = yield* accessCase.admin
    .unsafe<{ readonly variant_id: string }>(
      `select variant_id from catalog.product_variants
       where product_id = '${productId}' and lifecycle_state = 'ACTIVE' and combination_key is not null
       order by variant_id`,
    )
    .pipe(Effect.orDie);
  const variantId = row?.variant_id ?? '';
  return { productId, unitId: yield* unitOfVariant(accessCase, variantId), variantId };
});

/**
 * One company's three Products: one shown with a Current price, one shown without any, one hidden by its Assortment
 * although it has a price.
 */
const priceWorld = Effect.fn(function* priceWorld(
  accessCase: AccessAdminCase,
  relay: boolean,
  secondApplication?: string,
  promotion = false,
) {
  const base = { pricing: { promotion, purchasingContextKey, relay }, routeDeadlineMillis: 60_000 };
  const world = yield* makeWorld(
    accessCase,
    composed,
    secondApplication === undefined
      ? base
      : {
          ...base,
          additionalStorefronts: [
            { sellingLegalEntityIds: [accessCase.companies[0] ?? ''], storefrontAppId: secondApplication },
          ],
        },
  );
  const [first, second, third] = yield* seedCatalogProducts(accessCase, { count: 3, tenantId: world.tenantA });
  if (first === undefined || second === undefined || third === undefined) {
    return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce three Products' });
  }
  const bind = yield* assortmentPolicyOf(accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontApplicationId: world.applicationId,
    tenantId: world.tenantA,
  });
  yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
  yield* bind({ effect: 'DENY', selector: { productId: third.productId } }).pipe(Effect.orDie);
  const requests = productRequests(world, yield* world.accessToken(world.storefront));

  // The storefront takes the Variant and its Unit from the published detail alone.
  const published = Effect.fn(function* published(productId: string) {
    const detail = Schema.decodeUnknownSync(DetailSchema)(yield* answered(world, yield* requests.detail(productId)));
    const [variant] = detail.variants;
    return variant?.unitId === undefined
      ? yield* new ComposedFixtureFailure({ reason: 'The Product detail stated no Variant with a Unit' })
      : { productId, unitId: variant.unitId, variantId: variant.variantId };
  });
  const priced = yield* published(first.productId);
  const unpriced = yield* published(second.productId);
  const hidden = yield* variantOf(accessCase, third.productId);
  const [price] = yield* seedDisplayPrices(accessCase, {
    currencyCode: 'CZK',
    legalEntityId: world.companyA,
    marketId: world.marketId,
    tenantId: world.tenantA,
    variants: [
      { ...priced, amount: '100' },
      { ...hidden, amount: '100' },
    ],
  });
  yield* grantPortalCapabilities(accessCase, {
    capabilityKeys: ['commerce.customer-context.customer-purchasing-context.read', 'commerce.pricing.decision.read'],
    companies: [world.companyA],
    principalId: world.customer.principalId,
    tenantId: world.tenantA,
  });
  if (!price) {
    return yield* new ComposedFixtureFailure({ reason: 'Missing seeded price' });
  }
  return { hidden, price, priced, requests, unpriced, world };
});

type PriceWorld = Effect.Success<ReturnType<typeof priceWorld>>;
type Purchase = PriceWorld['priced'];

const query = ({ unitId }: Purchase, quantity = '2') => `locale=en&quantity=${quantity}&unitId=${unitId}`;

/** The anonymous display price of one Variant, at its own route. */
const priceOf = (requests: PriceWorld['requests'], purchase: Purchase, selectors = query(purchase)) =>
  requests.price(purchase.productId, purchase.variantId, selectors);

/** The answers without an amount: Pricing's own conclusion that it holds none, and no conclusion at all. */
const noPrice = { notice: 'PRICE_NOT_APPLICABLE', outcome: 'NO_PRICE' } as const;
const unverified = { notice: 'PRICE_TEMPORARILY_UNAVAILABLE', outcome: 'INDETERMINATE' } as const;
/** Pricing's own answers, which no other one stands in for. */
const configurationError = { notice: 'PRICE_CONFIGURATION_ERROR', outcome: 'CONFIGURATION_ERROR' } as const;
const stale = { notice: 'PRICE_STALE', outcome: 'STALE' } as const;
const conflict = { notice: 'PRICE_CONTEXT_CONFLICT', outcome: 'CONFLICT' } as const;
type Expected = typeof noPrice | typeof unverified | typeof configurationError | typeof stale | typeof conflict;

const withoutAmount = ({ unitId, variantId }: Purchase, { outcome }: Expected) => ({
  authority: 'DISPLAY_ONLY',
  outcome,
  quantity: '2',
  unitId,
  variantId,
});

const priceProvenance = ({ outcome }: Expected) => {
  const visibility = 'commerce.assortment.api.storefront-product-visibility';
  return outcome === 'INDETERMINATE'
    ? { visibility }
    : { price: 'commerce.pricing.api.current-pricing-decision', visibility };
};

/** Pricing's Current decision for the seeded unit price of 100 and the two units asked. */
const withAmount = ({ unitId, variantId }: Purchase) => ({
  amount: '200',
  authority: 'DISPLAY_ONLY',
  currencyCode: 'CZK',
  outcome: 'PRICED',
  quantity: '2',
  taxBasis: 'PRE_TAX',
  unitId,
  variantId,
});

const anonymousPrice = Effect.fn(function* anonymousPrice(
  { requests, world }: PriceWorld,
  purchase: Purchase,
  expected: Expected,
) {
  const text = yield* answered(world, yield* priceOf(requests, purchase));
  const body = Schema.decodeUnknownSync(PriceSchema)(text);
  const log = body.price.outcome === expected.outcome ? '' : yield* diagnostics(world);
  expect(body.price, log).toStrictEqual(withoutAmount(purchase, expected));
  expect(body.notices.map(({ code }) => code)).toStrictEqual([expected.notice]);
  expect(body.provenance).toStrictEqual(priceProvenance(expected));
});

const anonymousAmount = Effect.fn(function* anonymousAmount({ requests, world }: PriceWorld, purchase: Purchase) {
  const text = yield* answered(world, yield* priceOf(requests, purchase));
  const body = Schema.decodeUnknownSync(PriceSchema)(text);
  expect(body).toMatchObject({ channel: 'B2C', productId: purchase.productId, visibilityContext: 'PUBLIC' });
  expect(body.price).toMatchObject(withAmount(purchase));
  expect(body.notices.map(({ code }) => code)).not.toContain('PRICE_TEMPORARILY_UNAVAILABLE');
  // The amount is Pricing's answer and the visibility Assortment's.
  expect(body.provenance).toStrictEqual({
    price: 'commerce.pricing.api.current-pricing-decision',
    visibility: 'commerce.assortment.api.storefront-product-visibility',
  });
});

const retailCalls = Effect.fn(function* retailCalls({ world }: PriceWorld) {
  const bearer = yield* world.accessToken(world.storefront);
  const cookie = yield* signIn(world);
  const ask = (purchase: Purchase, profileId: string = world.customer.profileId, selected = '') =>
    world.storefrontCall({
      bearer,
      cookie,
      path: `retail-profiles/${profileId}/products/${purchase.productId}/variants/${purchase.variantId}/price?${query(purchase)}${selected}`,
    });
  const expectPrice = Effect.fn(function* expectPrice(purchase: Purchase, expected: Expected) {
    const body = Schema.decodeUnknownSync(RetailPriceSchema)(yield* answered(world, yield* ask(purchase)));
    const log = body.price.outcome === expected.outcome ? '' : yield* diagnostics(world);
    expect(body, log).toMatchObject({
      channel: 'B2C',
      price: withoutAmount(purchase, expected),
      productId: purchase.productId,
      profileId: world.customer.profileId,
      visibilityContext: 'PUBLIC',
    });
    expect(body.notices.map(({ code }) => code)).toStrictEqual([expected.notice]);
    expect(body.provenance).toStrictEqual(priceProvenance(expected));
  });
  const expectAmount = Effect.fn(function* expectAmount(purchase: Purchase) {
    const body = Schema.decodeUnknownSync(RetailPriceSchema)(yield* answered(world, yield* ask(purchase)));
    expect(body).toMatchObject({
      channel: 'B2C',
      price: withAmount(purchase),
      productId: purchase.productId,
      profileId: world.customer.profileId,
      provenance: {
        price: 'commerce.pricing.api.current-pricing-decision',
        visibility: 'commerce.assortment.api.storefront-product-visibility',
      },
      visibilityContext: 'PUBLIC',
    });
  });
  return { ask, expectAmount, expectPrice };
});

/** What Customer Context's production composition proved to Pricing: only the parts this suite compares. */
const VerificationSchema = Schema.fromJsonString(
  Schema.Struct({
    evidence: Schema.optionalKey(Schema.Struct({ subjectAuthority: Schema.Record(Schema.String, Schema.Unknown) })),
    outcome: Schema.String,
  }),
);

/** Records every purchase context answer on its way back to Pricing; it changes none. */
const observeVerifications = Effect.fn(function* observeVerifications(world: World) {
  const bodies: string[] = [];
  yield* world.intercept((request, forward) =>
    request.pathname.endsWith('/reads/pricing-purchase-context-verification')
      ? forward.pipe(
          Effect.tap((response) =>
            Effect.promise(async () => {
              bodies.push(await response.clone().text());
            }),
          ),
        )
      : forward,
  );
  return () => bodies.map((body) => Schema.decodeUnknownSync(VerificationSchema)(body));
});

const decidesThroughPricing = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* storefrontPrices() {
      const setup = yield* priceWorld(accessCase, true);
      const { hidden, priced, requests, unpriced, world } = setup;

      const verifications = yield* observeVerifications(world);
      yield* anonymousPrice(setup, unpriced, noPrice);
      yield* anonymousAmount(setup, priced);
      // An anonymous visitor's context is display-only: it names no Guest session and no owner evidence.
      const anonymous = verifications();
      expect(anonymous.length).toBeGreaterThan(0);
      for (const { evidence, outcome } of anonymous) {
        expect(outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
        expect(evidence?.subjectAuthority['guestSessionAuthorityRef']).toMatch(/^ccc:display-only:/u);
        expect(evidence?.subjectAuthority['guestEvidenceAuthorityRef']).toMatch(/^ccc:display-only:/u);
      }
      const retail = yield* retailCalls(setup);
      yield* retail.expectPrice(unpriced, noPrice);
      yield* retail.expectAmount(priced);
      // The signed-in customer's proof comes from the profile record Customer Context holds.
      const signedIn = verifications().slice(anonymous.length);
      expect(signedIn.length).toBeGreaterThan(0);
      for (const { evidence, outcome } of signedIn) {
        expect(outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
        expect(evidence?.subjectAuthority).toMatchObject({
          actorPrincipalId: world.customer.principalId,
          partyAuthorityRef: world.customer.partyId,
          subjectAuthorityRef: world.customer.profileId,
        });
        // Both revisions are the profile record's own, never a constant.
        const subject = evidence?.subjectAuthority;
        expect(subject?.['partyAuthorityRevisionRef']).toMatch(/^[1-9]\d*$/u);
        expect(subject?.['subjectAuthorityRevisionRef']).toBe(subject?.['partyAuthorityRevisionRef']);
      }

      // A hidden Product is priced for nobody, and another person's profile is not the customer's.
      yield* expectProblem(world, yield* priceOf(requests, hidden), 404, 'PRODUCT_NOT_FOUND_OR_VISIBLE');
      yield* expectProblem(world, yield* retail.ask(hidden), 404, 'PRODUCT_NOT_FOUND_OR_VISIBLE');
      yield* expectProblem(
        world,
        yield* retail.ask(unpriced, world.otherProfile.profileId),
        403,
        'PROFILE_ACCESS_DENIED',
      );
      // Revoking the binding ends the customer's price at the next request; the public price is unaffected.
      expect(
        yield* revokeRetailBinding(
          accessCase,
          { legalEntityId: world.companyA, tenantId: world.tenantA },
          world.customer.profileId,
          world.customer,
        ),
      ).toBe('BINDING_REVOKED');
      yield* expectProblem(world, yield* retail.ask(priced), 403, 'PROFILE_ACCESS_DENIED');
      yield* anonymousAmount(setup, priced);
      const revised = yield* setup.price.revise('250');
      expect(revised).toMatchObject({
        provenance: {
          evidence: { lineage: { kind: 'SUPERSESSION', supersededSourceAssertionId: setup.price.sourceAssertionId } },
        },
        revision: {
          definition: {
            identityKey: {
              catalogSelection: { variantRef: { resourceId: priced.variantId } },
              priceGroupSelector: { kind: 'NO_GROUP' },
              unitBasis: { quantity: expect.stringMatching(/^1(?:\.0+)?$/u), unitRef: { resourceId: priced.unitId } },
            },
            priceRef: { resourceId: setup.price.priceId },
            revision: {
              monetaryAmount: { amount: expect.stringMatching(/^250(?:\.0+)?$/u), currencyCode: 'CZK' },
              revision: 2,
            },
          },
        },
      });
      const after = yield* answered(world, yield* priceOf(requests, priced, query(priced, '1')));
      expect(Schema.decodeUnknownSync(PriceSchema)(after).price).toMatchObject({
        ...withAmount(priced),
        amount: '250',
        quantity: '1',
      });
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

/**
 * ID-09: the Market, not the Storefront application, decides the price; with two Markets one must be chosen, and the
 * storefront lists both with their locales, display currency, state and validity.
 */
const decidesPerMarket = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* storefrontPricesPerMarket() {
      const setup = yield* priceWorld(accessCase, true);
      const { priced, requests, world } = setup;
      const other = yield* seedMarket(accessCase, {
        businessCode: 'D24_M2',
        sellingLegalEntityId: world.companyA,
        tenantId: world.tenantA,
      });
      const bind = yield* assortmentPolicyOf(accessCase, {
        legalEntityId: world.companyA,
        marketId: other,
        storefrontApplicationId: world.applicationId,
        tenantId: world.tenantA,
      });
      yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
      const retail = yield* retailCalls(setup);

      yield* expectProblem(world, yield* priceOf(requests, priced), 409, 'MARKET_SELECTION_REQUIRED');
      yield* expectProblem(world, yield* retail.ask(priced), 409, 'MARKET_SELECTION_REQUIRED');

      // The storefront learns the two Markets it may choose from, with what it offers them by.
      const bearer = yield* world.accessToken(world.storefront);
      const listed = Schema.decodeUnknownSync(MarketsSchema)(
        yield* answered(world, yield* world.storefrontCall({ bearer, path: 'markets' })),
      );
      expect(listed.markets.map(({ validity: _validity, ...market }) => market)).toStrictEqual(
        [
          { marketCode: 'D24_CZ', marketId: world.marketId },
          { marketCode: 'D24_M2', marketId: other },
        ]
          .toSorted((left, right) => left.marketId.localeCompare(right.marketId))
          .map((market) => ({
            ...market,
            currencyCode: 'CZK',
            locales: { primary: 'cs-CZ', supported: ['cs-CZ'] },
            sellingLegalEntityId: world.companyA,
            state: 'ACTIVE',
          })),
      );
      expect(listed.markets.every(({ validity }) => validity.until === undefined)).toBe(true);

      // The price is the chosen Market's: the first holds one, the second holds none.
      const priceIn = Effect.fn(function* priceIn(marketId: string) {
        const text = yield* answered(world, yield* priceOf(requests, priced, `${query(priced)}&marketId=${marketId}`));
        return Schema.decodeUnknownSync(PriceSchema)(text).price;
      });
      expect(yield* priceIn(world.marketId)).toMatchObject(withAmount(priced));
      expect(yield* priceIn(other)).toMatchObject(withoutAmount(priced, noPrice));
      const signedIn = Schema.decodeUnknownSync(RetailPriceSchema)(
        yield* answered(world, yield* retail.ask(priced, world.customer.profileId, `&marketId=${world.marketId}`)),
      );
      expect(signedIn.price).toMatchObject(withAmount(priced));
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

const SECOND_APP = 'shop-eu';

/** RD-09: the display context is the calling application's own; another application's Market prices nothing. */
const keepsApplicationsApart = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* storefrontPricesPerApplication() {
      const setup = yield* priceWorld(accessCase, true, SECOND_APP);
      const { priced, world } = setup;
      yield* seedStorefront(accessCase, {
        allowedChannels: '["B2C"]',
        appId: SECOND_APP,
        client: world.additionalStorefronts.at(0),
        tenantId: world.tenantA,
      });
      const euMarket = yield* seedMarket(accessCase, {
        appId: SECOND_APP,
        businessCode: 'D24_EU',
        sellingLegalEntityId: world.companyA,
        tenantId: world.tenantA,
      });
      const [secondClient] = world.additionalStorefronts;
      if (secondClient === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'The world has no second storefront client' });
      }
      const other = productRequests(world, yield* world.accessToken(secondClient));
      const asked = query(priced);

      // The first application's Market is refused to the second, and neither its identifier nor its price is answered.
      const foreign = yield* priceOf(other, priced, `${asked}&marketId=${world.marketId}`);
      yield* expectProblem(world, foreign, 422, 'MARKET_UNAVAILABLE_FOR_SELECTION');
      expect(foreign.text).not.toContain(world.marketId);
      expect(foreign.text).not.toContain('200');
      // Its own Market holds none of the first application's prices.
      const own = yield* answered(world, yield* priceOf(other, priced, `${asked}&marketId=${euMarket}`));
      expect(Schema.decodeUnknownSync(PriceSchema)(own).price.outcome).not.toBe('PRICED');
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

/**
 * RD-03/RD-04: Pricing down. The Product still answers; its anonymous display price is unverified, and the signed-in
 * customer's own price is refused.
 */
const survivesPricingOutage = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* pricingOutage() {
      const setup = yield* priceWorld(accessCase, true);
      const { priced, requests, world } = setup;
      const retail = yield* retailCalls(setup);
      const process = world.processes.get(pricing);
      if (process === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'Pricing is not running' });
      }
      yield* process.child.kill().pipe(Effect.orDie);

      const product = yield* answered(world, yield* requests.detail(priced.productId));
      expect(Schema.decodeUnknownSync(DetailSchema)(product).name).toBe('Observed sample');
      const body = Schema.decodeUnknownSync(PriceSchema)(yield* answered(world, yield* priceOf(requests, priced)));
      expect(body.price).toStrictEqual(withoutAmount(priced, unverified));
      expect(body.notices.map(({ code }) => code)).toContain(unverified.notice);
      // No owner answered the price, so none is named as its supplier; the visibility keeps its own.
      expect(body.provenance).toStrictEqual({ visibility: 'commerce.assortment.api.storefront-product-visibility' });
      yield* expectProblem(world, yield* retail.ask(priced), 503, 'AUTHORIZATION_UNAVAILABLE');
      // Customer Context needs Pricing for the customer's context, so the edge meets the outage at Customer Context: the
      // record names that owner, the one whose answer ended the request, and never Pricing (not called) or the last
      // declared owner. The public code is the route's default for an unreadable owner (AUTHORIZATION_UNAVAILABLE).
      const edgeLog = logOf(yield* logsOf(world, []), edge);
      const record = recordsOf(edgeLog, storefrontCorrelationId).find(
        (found) => found['routeKey'] === 'retail-product-price.read' && found['status'] === '503',
      );
      expect(record, String(record?.['raw'])).toMatchObject({
        failedOwner: 'commerce-customer-context',
        outcomeClass: 'owner_unavailable',
      });
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

/** Catalog cannot state the asked quantity: nothing is priced, and it is not a Pricing conflict. */
const doesNotPriceAnUnpreparedQuantity = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* unpreparedQuantity() {
      const { priced, requests, world } = yield* priceWorld(accessCase, true);
      const text = yield* answered(world, yield* priceOf(requests, priced, query(priced, '1.5')));
      const body = Schema.decodeUnknownSync(PriceSchema)(text);
      expect(body.price).toMatchObject({ outcome: 'NO_PRICE', quantity: '1.5' });
      expect(body.notices.map(({ code }) => code)).toStrictEqual(['PRICE_NOT_APPLICABLE']);
      // Catalog, not Pricing, found the quantity unpriceable, so Catalog's operation is the one named.
      expect(body.provenance.price).toBe('commerce.catalog.api.quantity-preparation');
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

/** The identity inside the reference, as the owner's record is keyed. */
const guestSessionIdOf = (reference: string) => reference.slice(reference.lastIndexOf(':') + 1);

/**
 * #1803: a Guest session Customer Context issued and records reaches Pricing's verification as the owner's own Guest
 * evidence. A session the owner does not hold current is refused; an owner that answers nothing is not that refusal.
 */
const pricesForAGuestSession = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* guestSessionPrices() {
      const setup = yield* priceWorld(accessCase, true);
      const { priced, requests, world } = setup;
      const issued = Effect.fn(function* seedGuestSession() {
        const id = randomUUID();
        yield* world.sql(
          `insert into commerce_customer_context.guest_sessions
             (guest_session_id, tenant_id, legal_entity_id, storefront_app_id, issued_at, expires_at,
              action_invocation_id, actor_principal_id)
           values ('${id}', '${world.tenantA}', '${world.companyA}', '${world.storefrontAppId}', now(),
                   now() + interval '1 hour', gen_random_uuid(), '${world.storefront.principalId}')`,
        );
        return `ccc:guest-session:${id}`;
      });
      const priceFor = (guestSession: string) =>
        requests.price(priced.productId, priced.variantId, query(priced), guestSession);

      const guestSession = yield* issued();
      const verifications = yield* observeVerifications(world);
      const body = Schema.decodeUnknownSync(PriceSchema)(yield* answered(world, yield* priceFor(guestSession)));
      expect(body.price).toMatchObject(withAmount(priced));
      const verified = verifications();
      expect(verified.length).toBeGreaterThan(0);
      for (const { evidence, outcome } of verified) {
        expect(outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
        expect(evidence?.subjectAuthority['guestSessionAuthorityRef']).toBe(guestSession);
        expect(evidence?.subjectAuthority['guestEvidenceAuthorityRef']).toMatch(/^ccc:guest-evidence:/u);
      }
      yield* answered(
        world,
        yield* requests.availability(priced.productId, priced.variantId, query(priced), guestSession),
      );

      const revoked = yield* issued();
      const expired = yield* issued();
      yield* accessCase.admin
        .unsafe(
          `update commerce_customer_context.guest_sessions set revoked_at = now(), current_revision = 2
           where guest_session_id = '${guestSessionIdOf(revoked)}'`,
        )
        .pipe(Effect.orDie);
      yield* accessCase.admin
        .unsafe(
          `update commerce_customer_context.guest_sessions
           set issued_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
           where guest_session_id = '${guestSessionIdOf(expired)}'`,
        )
        .pipe(Effect.orDie);
      for (const refused of [revoked, expired, `ccc:guest-session:${randomUUID()}`, 'not-a-guest-session']) {
        yield* expectProblem(world, yield* priceFor(refused), 400, 'REQUEST_INVALID');
      }
      yield* expectProblem(
        world,
        yield* requests.availability(priced.productId, priced.variantId, query(priced), revoked),
        400,
        'REQUEST_INVALID',
      );

      // Customer Context unavailable: the price is unverified, as without the header, and no session is called invalid.
      const text = yield* during(
        world,
        unavailableOwner(customerContext),
        Effect.gen(function* priceWithoutCustomerContext() {
          return yield* answered(world, yield* priceFor(guestSession));
        }),
      );
      expect(Schema.decodeUnknownSync(PriceSchema)(text).price).toStrictEqual(withoutAmount(priced, unverified));
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

const pricingWire = (
  outcome: 'PRICING_CONFIGURATION_ERROR' | 'PRICING_CONFLICT' | 'PRICING_INDETERMINATE' | 'PRICING_STALE',
) =>
  Schema.decodeUnknownSync(CurrentPricingDecisionResponseSchema)({
    candidate: { occurrenceIds: ['storefront-display'] },
    outcome,
    projectionVersion: 'CURRENT_PRICING_DECISION_CUSTOMER_V1',
    retryable: outcome === 'PRICING_STALE' || outcome === 'PRICING_INDETERMINATE',
  });

/**
 * RD-04: Pricing's `STALE`, `CONFLICT` and `CONFIGURATION_ERROR` reach the public answer as they are, and its
 * `INDETERMINATE` is a price nobody verified. These are substituted answers: the owner's call passes through the Shell,
 * which answers exactly the wire union of `current-pricing-decision` in place of Pricing. They prove the translation at
 * the edge, not that Pricing reaches the outcome.
 */
const keepsStaleAndConflict = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* staleAndConflict() {
      const setup = yield* priceWorld(accessCase, true);
      const { priced, world } = setup;
      const retail = yield* retailCalls(setup);
      for (const [owner, expected] of [
        ['PRICING_STALE', stale],
        ['PRICING_CONFLICT', conflict],
        ['PRICING_CONFIGURATION_ERROR', configurationError],
        ['PRICING_INDETERMINATE', unverified],
      ] as const) {
        for (const read of [anonymousPrice(setup, priced, expected), retail.expectPrice(priced, expected)]) {
          const supplied: string[] = [];
          yield* during(
            world,
            (request, forward) => {
              if (!request.pathname.endsWith('/pricing-api/reads/current-pricing-decision')) {
                return forward;
              }
              const answer = pricingWire(owner);
              supplied.push(answer.outcome);
              return Effect.succeed(Response.json(answer));
            },
            read,
          );
          expect(supplied).toStrictEqual([owner]);
        }
      }
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

/**
 * #1808 with #1803 row 2: Promotion installed as a real process, with no offer published. Pricing asks it on every
 * price calculation, so the anonymous visitor's and the signed-in customer's price both depend on that one call: the
 * visitor under the storefront workload, the customer through the relay of the Shell from Pricing to Promotion.
 */
const pricesWithPromotionInstalled = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* storefrontPricesWithPromotion() {
      const setup = yield* priceWorld(accessCase, true, undefined, true);
      const { priced, unpriced } = setup;
      yield* anonymousPrice(setup, unpriced, noPrice);
      yield* anonymousAmount(setup, priced);
      const retail = yield* retailCalls(setup);
      yield* retail.expectPrice(unpriced, noPrice);
      yield* retail.expectAmount(priced);
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

const refusesWithoutOptIn = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* relayNotOptedIn() {
      const setup = yield* priceWorld(accessCase, false);
      // Pricing decides for the storefront itself: only the relay of the signed-in customer is off.
      yield* anonymousPrice(setup, setup.unpriced, noPrice);
      const retail = yield* retailCalls(setup);
      // The standalone price is not optional: without Pricing's credential there is a refusal, never a degraded 200.
      yield* expectProblem(setup.world, yield* retail.ask(setup.unpriced), 503, 'CUSTOMER_DATA_UNAVAILABLE');
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'display price on the Commerce Storefront API',
  (suite) => {
    describe('Market selection', () => {
      suite.effect(
        'answers an anonymous visitor and a signed-in Retail customer with Pricing’s own decision',
        () => decidesThroughPricing,
        1_200_000,
      );
      suite.effect(
        'prices the Market the customer chose and asks for a choice between two',
        () => decidesPerMarket,
        1_200_000,
      );
      suite.effect(
        'keeps one application from pricing through another application’s Market',
        () => keepsApplicationsApart,
        1_200_000,
      );
    });
    describe('Guest and unavailable prices', () => {
      suite.effect(
        'prices for a Guest session Customer Context verifies and refuses one it does not hold current',
        () => pricesForAGuestSession,
        1_200_000,
      );
      suite.effect(
        'leaves the anonymous Variant price unverified and refuses the customer’s own price while Pricing is down',
        () => survivesPricingOutage,
        1_200_000,
      );
      suite.effect(
        'does not price a quantity Catalog cannot prepare, and does not call it a Pricing conflict',
        () => doesNotPriceAnUnpreparedQuantity,
        1_200_000,
      );
    });
    describe('Pricing outcomes', () => {
      suite.effect(
        'keeps Pricing’s stale, conflict and configuration outcomes as they are answered',
        () => keepsStaleAndConflict,
        1_200_000,
      );
      suite.effect(
        'prices an anonymous visitor and a signed-in customer while Promotion is installed with no offer',
        () => pricesWithPromotionInstalled,
        1_200_000,
      );
      suite.effect(
        'refuses a signed-in customer’s price while Pricing’s relay is not opted in by name',
        () => refusesWithoutOptIn,
        1_200_000,
      );
    });
  },
);
