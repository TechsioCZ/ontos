import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  StorefrontProductVariantAvailabilityResponseSchema,
  StorefrontProductVariantPriceResponseSchema,
  StorefrontProductsDetailResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/products.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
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
 * The optional components beside one visible Product (#1422 RD-03, #1427): Availability and Pricing as real processes
 * over one case database, each taken down in turn. The Product detail answers 200 with its own facts every time and
 * asks neither; the Variant's price and availability routes answer 200 too, and a component that cannot answer is
 * stated unverified by its own notice and never as a negative. Content is read on its own routes
 * (`commerce-storefront-content.test.ts`).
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

const purchasingContextKey = 'ZDI0LWNvbXBvc2VkLXB1cmNoYXNpbmctY29udGV4dCE=';
const DetailSchema = Schema.fromJsonString(StorefrontProductsDetailResponseSchema);
const PriceSchema = Schema.fromJsonString(StorefrontProductVariantPriceResponseSchema);
const AvailabilitySchema = Schema.fromJsonString(StorefrontProductVariantAvailabilityResponseSchema);

const answered = Effect.fn(function* answered<Decoded>(
  world: World,
  answer: Answer,
  schema: Schema.Codec<Decoded, string>,
) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  return Schema.decodeUnknownSync(schema)(answer.text);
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
        availability: { customerConfigurationId, purchasingContextKey },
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
      yield* bind({ effect: 'ALLOW', purpose: 'PURCHASE' }).pipe(Effect.orDie);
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
      const purchase = (quantity: string) => `locale=en&quantity=${quantity}&unitId=${unitId}`;
      const detail = Effect.flatMap(requests.detail(productId), (answer) => answered(world, answer, DetailSchema));
      const price = (quantity: string) =>
        Effect.flatMap(requests.price(productId, variantId, purchase(quantity)), (answer) =>
          answered(world, answer, PriceSchema),
        );
      const stock = (quantity: string) =>
        Effect.flatMap(requests.availability(productId, variantId, purchase(quantity)), (answer) =>
          answered(world, answer, AvailabilitySchema),
        );

      // Every component answers: 3 usable units cover 2, and Pricing prices them.
      const product = yield* detail;
      expect(product.variants).toContainEqual(expect.objectContaining({ unitId, variantId }));
      expect(product.notices).toStrictEqual([]);
      const whole = yield* stock('2');
      expect(whole.availability).toMatchObject({ authority: 'INFORMATIONAL_ONLY', outcome: 'AVAILABLE' });
      expect(whole.availability).not.toHaveProperty('informationalOutcome');
      expect(whole.notices).toStrictEqual([]);
      const priced = yield* price('2');
      expect(priced.price).toMatchObject({ amount: '200', outcome: 'PRICED' });
      expect(priced.notices).toStrictEqual([]);

      // An informational negative is not a proven one: the availability is stated unverified, never as unavailable.
      // Proposed, not approved (CHANNEL_PUBLICATION_GAPS.md): only `informationalOutcome` tells a Current shortage
      // Availability stated from an availability nobody could verify. If it is refused, the field and this go.
      const short = yield* stock('5');
      const asked = {
        authority: 'INFORMATIONAL_ONLY',
        quantity: '5',
        reservationProof: 'NOT_PROVIDED',
        unitId,
        variantId,
      };
      expect(short.productId).toBe(productId);
      expect(short.availability).toMatchObject({
        ...asked,
        informationalOutcome: 'UNAVAILABLE',
        outcome: 'INDETERMINATE',
      });
      expect(short.availability.evaluatedAt).toBeDefined();
      expect(short.notices.map(({ code }) => code)).toStrictEqual(['AVAILABILITY_INDETERMINATE']);
      expect((yield* price('5')).price).toMatchObject({ amount: '500', outcome: 'PRICED' });

      // Availability down: the Product and its price are still answered, the availability unverified.
      yield* stop(world, availability);
      expect((yield* detail).name).toBe('Observed sample');
      const withoutStock = yield* stock('2');
      expect(withoutStock.availability).toMatchObject({ outcome: 'INDETERMINATE' });
      expect(withoutStock.availability).not.toHaveProperty('informationalOutcome');
      const shortWithoutStock = yield* stock('5');
      expect(shortWithoutStock.productId).toBe(productId);
      expect(shortWithoutStock.availability).toStrictEqual({ ...asked, outcome: 'INDETERMINATE' });
      expect(shortWithoutStock.notices.map(({ code }) => code)).toStrictEqual(['AVAILABILITY_INDETERMINATE']);
      expect(shortWithoutStock.provenance).toStrictEqual({
        visibility: 'commerce.assortment.api.storefront-product-visibility',
      });
      expect(withoutStock.notices.map(({ code }) => code)).toStrictEqual(['AVAILABILITY_INDETERMINATE']);
      expect((yield* price('2')).price).toMatchObject({ amount: '200', outcome: 'PRICED' });

      // Pricing down as well: the Product still answers, and the price is unverified with no amount.
      yield* stop(world, pricing);
      const bare = yield* detail;
      expect(bare.name).toBe('Observed sample');
      expect(bare.notices).toStrictEqual([]);
      const unpriced = yield* price('2');
      expect(unpriced.price).toMatchObject({ outcome: 'INDETERMINATE' });
      expect(unpriced.price).not.toHaveProperty('amount');
      expect(unpriced.notices.map(({ code }) => code)).toStrictEqual(['PRICE_TEMPORARILY_UNAVAILABLE']);
      expect((yield* stock('2')).availability).toMatchObject({ outcome: 'INDETERMINATE' });
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'optional components of the Product detail on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'answers the Product and its Variant routes with each optional owner down, and states a negative without proof as unverified',
      () => optionalComponents,
      1_200_000,
    );
  },
);
