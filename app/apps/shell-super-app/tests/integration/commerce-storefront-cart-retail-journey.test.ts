import { randomUUID } from 'node:crypto';

import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { addBodyOf, platform, seeded, trail } from '../support/commerce-storefront-cart-journey-kit.ts';
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The Retail customer's journeys that need two Carts or a changed price (E29, #1906, #1934, #1975), on the real composed
 * world of `commerce-storefront-cart-journey.test.ts`: the Guest-to-Retail transfer with both authorities in one request,
 * (a price change the customer confirms is not run here: see the evidence).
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

const TransferCartId = Schema.String.pipe(Schema.brand('CartId'));
const TransferSchema = Schema.Struct({
  cartId: Schema.optionalKey(TransferCartId),
  outcome: Schema.String,
  revision: Schema.optionalKey(Schema.Number),
});
const decodeTransfer = Schema.decodeUnknownEffect(Schema.fromJsonString(TransferSchema));
const guestSessionOf = (text: string) => /"guestSessionRef":"(?<ref>[^"]+)"/u.exec(text)?.groups?.['ref'] ?? '';
const lineIdOf = (text: string) => /"lineId":"(?<id>[^"]+)"/u.exec(text)?.groups?.['id'] ?? '';

const transferJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* transfer() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true, true));
      const purchase = yield* seeded(accessCase, world);
      const traced = yield* trail(world);
      const bearer = yield* world.accessToken(world.storefront);
      const cookie = yield* signIn(world);
      const market = `marketId=${world.marketId}`;
      const line = { productId: purchase.productId, unitId: purchase.unitId, variantId: purchase.variantId };

      const guestAdd = (amount: string, guestSession?: string) =>
        world.storefrontCall({
          bearer,
          body: addBodyOf(line, amount),
          guestSession,
          idempotencyKey: randomUUID(),
          path: `carts/current/lines?${market}`,
        });
      const transferOf = (guestSession: string, choice?: 'KEEP_RETAIL' | 'USE_GUEST') =>
        world.storefrontCall({
          bearer,
          body: choice === undefined ? {} : { choice },
          cookie,
          guestSession,
          idempotencyKey: randomUUID(),
          path: `carts/current/transfer?${market}`,
        });
      const readRetail = () => world.storefrontCall({ bearer, cookie, path: `carts/current?${market}` });

      // 1. A visitor fills a Guest Cart; the customer holds none: the transfer moves it and closes the Guest Cart.
      const first = yield* guestAdd('2');
      expect(first.status, first.text).toBe(200);
      const guestSession = guestSessionOf(first.text);
      expect(guestSession).not.toBe('');
      expect((yield* readRetail()).text).toContain('NO_OPEN_CART');
      traced.reset();
      const moved = yield* transferOf(guestSession);
      expect(moved.status, moved.text).toBe(200);
      const movedBody = yield* decodeTransfer(moved.text);
      expect(movedBody.outcome).toBe('TRANSFERRED');
      const afterMove = yield* readRetail();
      expect(afterMove.text).toContain('"state":"OPEN_CART"');
      expect(afterMove.text).toContain('"amount":"2"');
      // The Guest's own Cart is closed: it reads no open Cart any more.
      const guestRead = yield* world.storefrontCall({ bearer, guestSession, path: `carts/current?${market}` });
      expect(guestRead.text, 'the closed Guest Cart is no open Cart').toContain('NO_OPEN_CART');

      // 2. Both Carts hold content: the transfer asks for a choice and changes nothing.
      const second = yield* guestAdd('3', guestSession);
      expect(second.status, second.text).toBe(200);
      const retailBefore = (yield* readRetail()).text;
      const asked = yield* transferOf(guestSession);
      expect(asked.status, asked.text).toBe(200);
      expect((yield* decodeTransfer(asked.text)).outcome).toBe('CHOICE_REQUIRED');
      expect((yield* readRetail()).text, 'nothing is merged or changed before the choice').toBe(retailBefore);

      // 3. KEEP_RETAIL keeps the customer's Cart; USE_GUEST on the next round replaces it with the Guest's.
      const kept = yield* transferOf(guestSession, 'KEEP_RETAIL');
      expect(kept.status, kept.text).toBe(200);
      expect((yield* decodeTransfer(kept.text)).outcome).toBe('KEPT_TARGET');
      const third = yield* guestAdd('4', guestSession);
      expect(third.status, third.text).toBe(200);
      const used = yield* transferOf(guestSession, 'USE_GUEST');
      expect(used.status, used.text).toBe(200);
      expect((yield* decodeTransfer(used.text)).outcome).toBe('TRANSFERRED');
      const final = yield* readRetail();
      // KEEP_RETAIL left the Guest Cart open, so the Guest's next add joined its line (3 + 4); USE_GUEST then replaced the
      // customer's own line (2) with that Guest Cart, merging nothing into it.
      expect(final.text).toContain('"resultingAmount":"7"');
      expect(final.text, 'nothing was merged').not.toContain('"resultingAmount":"9"');
      // The target context was judged again for the customer: the owners were asked for the customer, not the Guest.
      expect(traced.calls.some(({ path }) => path.endsWith('admit-purchase-candidate'))).toBe(true);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

const mergeJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* merge() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true, true));
      const purchase = yield* seeded(accessCase, world);
      const bearer = yield* world.accessToken(world.storefront);
      const cookie = yield* signIn(world);
      const market = `marketId=${world.marketId}`;
      const line = { productId: purchase.productId, unitId: purchase.unitId, variantId: purchase.variantId };
      const add = (amount: string) =>
        world.storefrontCall({
          bearer,
          body: addBodyOf(line, amount),
          cookie,
          idempotencyKey: randomUUID(),
          path: `carts/current/lines?${market}`,
        });
      const read = () => world.storefrontCall({ bearer, cookie, path: `carts/current?${market}` });
      expect((yield* add('1')).status).toBe(200);
      expect((yield* add('1')).status).toBe(200);
      const afterMerge = yield* read();
      expect(afterMerge.text, 'two adds of one Variant are one line of 2').toContain('"resultingAmount":"2"');
      const lineId = lineIdOf(afterMerge.text);
      const changed = yield* world.storefrontCall({
        bearer,
        body: { quantity: { amount: '3', unitId: line.unitId } },
        cookie,
        idempotencyKey: randomUUID(),
        ifMatch: afterMerge.headers.get('etag') ?? '',
        method: 'PATCH',
        path: `carts/current/lines/${lineId}?${market}`,
      });
      expect(changed.status, changed.text).toBe(200);
      const afterChange = yield* read();
      expect(afterChange.text).toContain('"resultingAmount":"3"');
      // A change of the Quantity states the line under a new identity: the removal names the one the Cart holds now.
      const heldLineId = lineIdOf(afterChange.text);
      expect(heldLineId).not.toBe('');
      const removed = yield* world.storefrontCall({
        bearer,
        cookie,
        idempotencyKey: randomUUID(),
        ifMatch: afterChange.headers.get('etag') ?? '',
        method: 'DELETE',
        path: `carts/current/lines/${heldLineId}?${market}`,
      });
      expect(removed.status).toBe(204);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'the composed Retail Cart journeys',
  (suite) => {
    describe('Retail customer', () => {
      suite.effect(
        'transfers a Guest Cart into the customer’s Cart, asks for a choice when both hold content and merges nothing',
        () => transferJourney,
        1_200_000,
      );
      suite.effect('merges two adds of one Variant into one line', () => mergeJourney, 1_200_000);
    });
  },
);
