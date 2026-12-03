import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontProductsDetailResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/products.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { customerConfigurationId, seedStock } from '../support/commerce-storefront-availability.ts';
import { seedDisplayPrices, unitOfVariant } from '../support/commerce-storefront-price.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  ComposedFixtureFailure,
  availability,
  diagnostics,
  makeWorld,
  pricing,
  productRequests,
} from '../support/commerce-storefront-world.ts';
import type { Answer, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The optional components of the Product detail beside one visible Product (#1422 RD-03, #1427): Availability and
 * Pricing as real processes over one case database, each taken down in turn. The Product answers 200 with its own
 * facts every time; a component that cannot answer is stated unverified by its own notice and never as a negative.
 * Content has no owner contract in this tree, so its degradation (`OPTIONAL_CONTENT_UNAVAILABLE`, RD-07) cannot be
 * exercised here.
 */
const controlledEntry = new URL('../support/availability-controlled-owners-entry.ts', import.meta.url).pathname;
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

const answered = Effect.fn(function* answered(world: World, answer: Answer) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  return Schema.decodeUnknownSync(DetailSchema)(answer.text);
});

const stop = Effect.fn(function* stop(world: World, unit: typeof availability | typeof pricing) {
  const process = world.processes.get(unit);
  if (process === undefined) {
    return yield* new ComposedFixtureFailure({ reason: `${unit} is not running` });
  }
  return yield* process.child.kill().pipe(Effect.orDie);
});

const optionalComponents = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* detailComponents() {
      const world = yield* makeWorld(accessCase, composed, {
        availability: { apiModule: controlledEntry, customerConfigurationId, purchasingContextKey },
        pricing: { purchasingContextKey, relay: false },
        routeDeadlineMillis: 60_000,
      });
      const [seeded] = yield* seedCatalogProducts(accessCase, { count: 1, tenantId: world.tenantA });
      if (seeded === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce a Product' });
      }
      const bind = yield* assortmentPolicyOf(accessCase, {
        legalEntityId: world.companyA,
        marketId: world.marketId,
        storefrontApplicationId: world.applicationId,
        tenantId: world.tenantA,
      });
      yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
      const [row] = yield* accessCase.admin
        .unsafe<{ readonly variant_id: string }>(
          `select variant_id from catalog.product_variants
           where product_id = '${seeded.productId}' and lifecycle_state = 'ACTIVE' and combination_key is not null
           order by variant_id`,
        )
        .pipe(Effect.orDie);
      const variantId = row?.variant_id ?? '';
      const unitId = yield* unitOfVariant(accessCase, variantId);
      const { productId } = seeded;
      yield* seedStock(accessCase, {
        legalEntityId: world.companyA,
        marketId: world.marketId,
        storefrontAppId: 'shop-cz',
        tenantId: world.tenantA,
        unitId,
        variants: [{ positions: [{ onHand: '3', shared: true }], productId, variantId }],
      });
      yield* seedDisplayPrices(accessCase, {
        currencyCode: 'CZK',
        legalEntityId: world.companyA,
        marketId: world.marketId,
        tenantId: world.tenantA,
        variants: [{ amount: '100', productId, unitId, variantId }],
      });
      const requests = productRequests(world, yield* world.accessToken(world.storefront));
      const detail = (quantity: string) =>
        requests.detail(productId, `locale=en&variantId=${variantId}&quantity=${quantity}&unitId=${unitId}`);

      // Every component answers: 3 usable units cover 2, and Pricing prices them.
      const whole = yield* answered(world, yield* detail('2'));
      expect(whole.availability).toMatchObject({ authority: 'INFORMATIONAL_ONLY', outcome: 'AVAILABLE' });
      expect(whole.price).toMatchObject({ amount: '200', outcome: 'PRICED' });
      expect(whole.notices).toStrictEqual([]);

      // An informational negative is not a proven one: the Product states it unverified, never as unavailable.
      const short = yield* answered(world, yield* detail('5'));
      expect(short.availability).toMatchObject({ authority: 'INFORMATIONAL_ONLY', outcome: 'INDETERMINATE' });
      expect(short.notices.map(({ code }) => code)).toStrictEqual(['AVAILABILITY_INDETERMINATE']);
      expect(short.notices.map(({ code }) => code)).not.toContain('PRODUCT_NOT_AVAILABLE');
      expect(short.price).toMatchObject({ amount: '500', outcome: 'PRICED' });

      // Availability down: the Product and its price are still answered.
      yield* stop(world, availability);
      const withoutStock = yield* answered(world, yield* detail('2'));
      expect(withoutStock.name).toBe('Observed sample');
      expect(withoutStock.availability).toMatchObject({ outcome: 'INDETERMINATE' });
      expect(withoutStock.notices.map(({ code }) => code)).toStrictEqual(['AVAILABILITY_INDETERMINATE']);
      expect(withoutStock.price).toMatchObject({ amount: '200', outcome: 'PRICED' });

      // Pricing down as well: the Product still answers, with both components unverified and no amount.
      yield* stop(world, pricing);
      const bare = yield* answered(world, yield* detail('2'));
      expect(bare.name).toBe('Observed sample');
      expect(bare.availability).toMatchObject({ outcome: 'INDETERMINATE' });
      expect(bare.price).toMatchObject({ outcome: 'INDETERMINATE' });
      expect(bare.price).not.toHaveProperty('amount');
      expect(bare.notices.map(({ code }) => code).toSorted()).toStrictEqual([
        'AVAILABILITY_INDETERMINATE',
        'PRICE_TEMPORARILY_UNAVAILABLE',
      ]);
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'optional components of the Product detail on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'answers the Product with each optional component down, and states a negative without proof as unverified',
      () => optionalComponents,
      1_200_000,
    );
  },
);
