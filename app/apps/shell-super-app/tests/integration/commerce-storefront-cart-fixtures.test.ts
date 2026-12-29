import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Option, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { StorefrontProductVariantPriceResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/products.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  CZ_STANDARD_CLASSIFICATION,
  cartWorldOptions,
  catalogTaxCategoryOf,
  counterpartyGrantOf,
  grantCounterpartyCartRead,
  retailGrantState,
  revokeCounterpartyCartRead,
  revokeRetailCartPermission,
  seedGuestSession,
  seedPurchasable,
  seedTaxCategory,
  seedTaxState,
  taxStateOf,
} from '../support/commerce-storefront-cart-fixtures.ts';
import { seedCounterpartyProfile, seedCounterpartyRepresentative } from '../support/commerce-storefront-customer.ts';
import { unitOfVariant } from '../support/commerce-storefront-price.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  ComposedFixtureFailure,
  diagnostics,
  makeWorld,
  productRequests,
} from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The seeds and identities of the Cart acceptance world (E29, #1906): each fact is written by its owner's own persistence
 * or routine and read back by the owner's own Read, against PostgreSQL, in the world that hosts the Cart and TAX.
 */
const composed = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

const PriceSchema = Schema.fromJsonString(StorefrontProductVariantPriceResponseSchema);

const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);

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

const taxAndCatalogFacts = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* facts() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      const [product] = yield* seedCatalogProducts(accessCase, { count: 1, tenantId: world.tenantA });
      if (product === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce a Product' });
      }
      const purchase = yield* variantOf(accessCase, product.productId);
      const subject = { productId: purchase.productId, tenantId: world.tenantA, variantId: purchase.variantId };
      expect(yield* catalogTaxCategoryOf(accessCase, subject)).toEqual({ outcome: 'NOT_STATED' });
      yield* seedTaxCategory(accessCase, subject);
      expect(yield* catalogTaxCategoryOf(accessCase, subject)).toMatchObject({
        category: CZ_STANDARD_CLASSIFICATION,
        outcome: 'STATED',
      });

      yield* seedTaxState(accessCase, {
        nonPayerCompanyId: world.siblingCompany,
        payerCompanyId: world.companyA,
        tenantId: world.tenantA,
      });
      const payer = yield* taxStateOf(accessCase, { legalEntityId: world.companyA, tenantId: world.tenantA });
      expect(Option.getOrUndefined(payer.regime)?.selection).toMatchObject({ regime: 'VAT_PAYER' });
      expect(payer.rules).toMatchObject({ outcome: 'SELECTED' });
      expect(payer.rules.applicable.map(({ ratePercent }) => ratePercent)).toEqual(['21']);
      expect(payer.rules.completeness.predicate.taxClassificationCode).toBe(CZ_STANDARD_CLASSIFICATION);
      const nonPayer = yield* taxStateOf(accessCase, {
        legalEntityId: world.siblingCompany,
        tenantId: world.tenantA,
      });
      expect(Option.getOrUndefined(nonPayer.regime)?.selection).toMatchObject({ regime: 'NON_PAYER' });
      expect(nonPayer.rules).toMatchObject({ outcome: 'TAX_RULE_MISSING' });
      return yield* Effect.void;
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

const purchasableVariant = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* purchasable() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      const [product] = yield* seedCatalogProducts(accessCase, { count: 1, tenantId: world.tenantA });
      if (product === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce a Product' });
      }
      const purchase = yield* variantOf(accessCase, product.productId);
      const visibility = yield* assortmentPolicyOf(accessCase, {
        legalEntityId: world.companyA,
        marketId: world.marketId,
        storefrontApplicationId: world.applicationId,
        tenantId: world.tenantA,
      });
      yield* visibility({ effect: 'ALLOW' }).pipe(Effect.orDie);
      yield* seedPurchasable(accessCase, {
        amount: '100',
        applicationId: world.applicationId,
        legalEntityId: world.companyA,
        marketId: world.marketId,
        onHand: '25',
        productId: purchase.productId,
        storefrontAppId: world.storefrontAppId,
        tenantId: world.tenantA,
        unitId: purchase.unitId,
        variantId: purchase.variantId,
      });
      // Assortment holds the PURCHASE rule: not only the display the Storefront proofs seed.
      const [rule] = yield* accessCase.admin
        .unsafe<{ readonly total: number }>(
          `select count(*)::int as total from assortment.assortment_rule_revisions
           where tenant_id = '${world.tenantA}' and purpose = 'PURCHASE'`,
        )
        .pipe(Effect.orDie);
      expect(rule?.total).toBeGreaterThan(0);
      // Pricing's own Read of the price, and Availability's own Read of the stock.
      const requests = productRequests(world, yield* world.accessToken(world.storefront));
      const selectors = `locale=en&quantity=2&unitId=${purchase.unitId}`;
      const price = yield* requests.price(purchase.productId, purchase.variantId, selectors);
      const log = price.status === 200 ? '' : yield* diagnostics(world);
      expect({ status: price.status, text: price.text }, log).toMatchObject({ status: 200 });
      expect(Schema.decodeUnknownSync(PriceSchema)(price.text).price).toMatchObject({
        amount: '200',
        outcome: 'PRICED',
      });
      const stock = yield* requests.availability(purchase.productId, purchase.variantId, selectors);
      expect(stock.status, stock.text).toBe(200);
      // A Guest session the owner holds is verified by the same owner Reads.
      const guestSession = yield* seedGuestSession(accessCase, {
        legalEntityId: world.companyA,
        storefrontAppId: world.storefrontAppId,
        storefrontPrincipalId: world.storefront.principalId,
        tenantId: world.tenantA,
      });
      const guestPrice = yield* requests.price(purchase.productId, purchase.variantId, selectors, guestSession);
      expect(guestPrice.status, guestPrice.text).toBe(200);
      expect(Schema.decodeUnknownSync(PriceSchema)(guestPrice.text).price).toMatchObject({ outcome: 'PRICED' });
      return yield* Effect.void;
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

const cartGrants = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* grants() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      const { bindingId } = world.customer;
      const actorPrincipalId = world.customer.principalId;
      const retail = (code: 'retail.cart.prepare' | 'retail.cart.read') =>
        retailGrantState(accessCase, { bindingId, code });
      // The enrollment bootstrap of the Retail binding recorded both Self-Service Cart permissions.
      expect(yield* retail('retail.cart.read')).toBe('GRANTED');
      expect(yield* retail('retail.cart.prepare')).toBe('GRANTED');
      const revoke = (code: 'retail.cart.prepare' | 'retail.cart.read') =>
        revokeRetailCartPermission(accessCase, {
          actorPrincipalId,
          bindingId,
          code,
          legalEntityId: world.companyA,
          tenantId: world.tenantA,
        });
      // Each right goes alone.
      expect(yield* revoke('retail.cart.read')).toBe('PERMISSION_REVOKED');
      expect(yield* retail('retail.cart.read')).toBe('REVOKED');
      expect(yield* retail('retail.cart.prepare')).toBe('GRANTED');
      expect(yield* revoke('retail.cart.prepare')).toBe('PERMISSION_REVOKED');
      expect(yield* retail('retail.cart.prepare')).toBe('REVOKED');

      const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
      const buyer = yield* seedCounterpartyRepresentative(accessCase, scope);
      const profile = yield* seedCounterpartyProfile(accessCase, scope, buyer.principalId);
      const input = {
        actorPrincipalId: buyer.principalId,
        counterpartyId: profile.counterpartyId,
        legalEntityId: world.companyA,
        principalId: buyer.principalId,
        tenantId: world.tenantA,
      };
      expect(yield* counterpartyGrantOf(accessCase, { code: 'counterparty.cart.read', ...input })).toBeUndefined();
      yield* grantCounterpartyCartRead(accessCase, input);
      const granted = yield* counterpartyGrantOf(accessCase, { code: 'counterparty.cart.read', ...input });
      expect(granted?.lifecycle).toBe('ACTIVE');
      yield* revokeCounterpartyCartRead(accessCase, { ...input, grantId: granted?.grantId ?? randomUUID() });
      expect((yield* counterpartyGrantOf(accessCase, { code: 'counterparty.cart.read', ...input }))?.lifecycle).toBe(
        'REVOKED',
      );
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'the seeds and identities of the Cart acceptance world',
  (suite) => {
    describe('owner facts', () => {
      suite.effect(
        'states the Catalog tax category, the TAX regimes and the applicable Tax Rules through their owners’ reads',
        () => taxAndCatalogFacts,
        1_200_000,
      );
      suite.effect(
        'makes a Variant purchasable with a price, stock and a PURCHASE rule its owners read back',
        () => purchasableVariant,
        1_200_000,
      );
    });
    describe('identities', () => {
      suite.effect(
        'holds the Retail and Counterparty Cart grants through the owners’ routines and loses each on revoke',
        () => cartGrants,
        1_200_000,
      );
    });
  },
);
