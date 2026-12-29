import { randomUUID } from 'node:crypto';

import {
  StorefrontCheckoutReadResponseSchema,
  StorefrontCheckoutReviewSchema,
} from '@app/commerce-storefront-api-contracts/checkout';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { addBodyOf, decodeAcknowledgement, seedPurchasableVariant } from '../support/cart-visibility-world.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { makeWorld } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

const composed = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);

const readResponse = Schema.decodeUnknownSync(Schema.fromJsonString(StorefrontCheckoutReadResponseSchema));
const readReview = Schema.decodeUnknownSync(Schema.fromJsonString(StorefrontCheckoutReviewSchema));

// E33 #2173/#2177. Only the purchasable product and shop are seeded. The first visit, Guest session,
// authority, purchase evidence, checkout and refusal run through Shell, D24 and the installed modules.
const guestCheckout = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* guestVisit() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      const purchase = yield* seedPurchasableVariant(accessCase, world);
      const bearer = yield* world.accessToken(world.storefront);
      const market = `marketId=${world.marketId}`;
      const path = `checkouts/current?${market}`;
      const empty = yield* world.storefrontCall({ bearer, path });
      expect(empty.status, empty.text).toBe(200);
      expect(readResponse(empty.text)).toEqual({ state: 'NO_OPEN_CART' });

      const added = yield* world.storefrontCall({
        bearer,
        body: addBodyOf(purchase, '1'),
        idempotencyKey: randomUUID(),
        path: `carts/current/lines?${market}`,
      });
      expect(added.status, added.text).toBe(200);
      const { cartId, guest } = decodeAcknowledgement(added.text);
      const guestSession = guest?.guestSessionRef ?? '';
      expect(guestSession).not.toBe('');
      const current = yield* world.storefrontCall({ bearer, guestSession, path });
      expect(current.status, current.text).toBe(200);
      expect(readReview(current.text).cartId).toBe(cartId);
      const address = {
        addressLine1: 'Testovací 1',
        city: 'Praha',
        countryCode: 'CZ',
        postalCode: '11000',
        recipientName: 'Test Guest',
      };
      const choices = {
        contact: { email: 'guest@example.test', name: address.recipientName },
        destination: address,
        invoice: address,
      };
      const changed = yield* world.storefrontCall({
        bearer,
        body: choices,
        guestSession,
        idempotencyKey: randomUUID(),
        ifMatch: current.headers.get('etag') ?? '',
        method: 'PUT',
        path: `checkouts/current/choices?${market}`,
      });
      expect(changed.status, changed.text).toBe(200);
      const review = readReview(changed.text);
      expect(review.choices).toEqual(choices);
      expect(review.canSubmit).toBe(false);
      for (const field of ['invoice', 'destination', 'delivery', 'payment']) {
        expect(review.problems).toContainEqual({ field, reason: 'UNAVAILABLE' });
      }

      const submitKey = randomUUID();
      const submit = world.storefrontCall({
        bearer,
        body: { cartId, reviewId: review.reviewId },
        guestSession,
        idempotencyKey: submitKey,
        ifMatch: changed.headers.get('etag') ?? '',
        method: 'POST',
        path: `checkouts/current/submissions?${market}`,
      });
      const refused = yield* submit;
      expect(refused.status, refused.text).toBe(200);
      expect(readReview(refused.text).canSubmit).toBe(false);
      const replay = yield* submit;
      expect(replay.status, replay.text).toBe(200);
      expect(readReview(replay.text)).toEqual(readReview(refused.text));
      const reopened = yield* world.storefrontCall({ bearer, guestSession, path });
      expect(reopened.status, reopened.text).toBe(200);
      expect(readReview(reopened.text)).toMatchObject({ cartId, choices, revision: review.revision });
      const submissions = yield* accessCase.admin.unsafe(
        `select 1 from commerce_cart.cart_checkout_submissions where tenant_id = '${world.tenantA}' and cart_id = '${cartId}'`,
      );
      expect(submissions).toHaveLength(0);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Checkout through the installed storefront',
  (suite) => {
    suite.effect(
      'keeps the Guest Cart open when the purchase owners cannot supply the choices',
      () => guestCheckout,
      1_800_000,
    );
  },
);
