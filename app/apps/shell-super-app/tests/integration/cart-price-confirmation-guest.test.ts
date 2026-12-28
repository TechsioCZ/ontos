import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  addBodyOf,
  decodeAcknowledgement,
  problemCodeOf,
  seedPurchasableVariant,
} from '../support/cart-visibility-world.ts';
import type { Purchasable } from '../support/cart-visibility-world.ts';
import { revisePriceNow } from '../support/commerce-storefront-price-revision.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { makeWorld } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * E29 Price Reconfirmation of a Cart, in both directions, through the real D24 route `POST /carts/current/price-confirmation`
 * (#2000, #1972, #1955, #898; #1906): the production Shell, the real D24 edge, Commerce Cart, Customer Context, Assortment,
 * Availability, Pricing, TAX and Payment Terms as real processes over one case database, with two Guest visitors.
 *
 * Real: every call (Shell, D24, owners, PostgreSQL, SpiceDB) and Pricing's own write of each price revision. Substituted:
 * the owner seeds (SQL) and the staff admission of the price revision (a job scope, as `revisePriceNow` documents).
 * Not driven: a valid Pricing Quotation (no world helper creates one by an owner's routine; GUARANTEED_TERMS_RETAINED is
 * proven by Pricing's and the Cart's unit suites only).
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

const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);

const ReadSchema = Schema.Struct({
  amounts: Schema.optionalKey(Schema.Struct({ termsRef: Schema.String, total: Schema.String })),
  readiness: Schema.optionalKey(
    Schema.Struct({
      blockers: Schema.Array(Schema.Struct({ code: Schema.String })),
      state: Schema.String,
    }),
  ),
  revision: Schema.optionalKey(Schema.Number),
  state: Schema.String,
});
const decodeRead = Schema.decodeUnknownSync(Schema.fromJsonString(ReadSchema));
const EntrySchema = Schema.Struct({ entry: Schema.String, termsRef: Schema.optionalKey(Schema.String) });
const decodeEntry = Schema.decodeUnknownSync(Schema.fromJsonString(EntrySchema));

interface Visitor {
  readonly cartId: string;
  readonly session: string;
}

interface Context {
  readonly bearer: string;
  readonly market: string;
  readonly purchase: Purchasable;
  readonly world: World;
}

const addFor = (context: Context) =>
  Effect.gen(function* add() {
    const { bearer, market, purchase, world } = context;
    const answer = yield* world.storefrontCall({
      bearer,
      body: addBodyOf(purchase, '2'),
      idempotencyKey: randomUUID(),
      path: `carts/current/lines?${market}`,
    });
    expect(answer.status, answer.text).toBe(200);
    const ack = decodeAcknowledgement(answer.text);
    return { cartId: ack.cartId, session: ack.guest?.guestSessionRef ?? '' } satisfies Visitor;
  });

const readFor = (context: Context, visitor: Visitor) =>
  Effect.gen(function* read() {
    const answer = yield* context.world.storefrontCall({
      bearer: context.bearer,
      guestSession: visitor.session,
      path: `carts/current?${context.market}`,
    });
    expect(answer.status, answer.text).toBe(200);
    const view = decodeRead(answer.text);
    return {
      codes: (view.readiness?.blockers ?? []).map(({ code }) => code),
      etag: answer.headers.get('etag') ?? '',
      state: view.readiness?.state ?? '',
      termsRef: view.amounts?.termsRef ?? '',
      total: view.amounts?.total ?? '',
    };
  });

const confirmFor = (context: Context, visitor: Visitor, termsRef: string, etag: string, key: string = randomUUID()) =>
  context.world.storefrontCall({
    bearer: context.bearer,
    body: { termsRef },
    guestSession: visitor.session,
    idempotencyKey: key,
    ifMatch: etag,
    method: 'POST',
    path: `carts/current/price-confirmation?${context.market}`,
  });

const entryFor = (context: Context, visitor: Visitor) =>
  Effect.gen(function* entry() {
    const answer = yield* context.world.storefrontCall({
      bearer: context.bearer,
      guestSession: visitor.session,
      path: `carts/current/checkout-entry?${context.market}`,
    });
    expect(answer.status, answer.text).toBe(200);
    return decodeEntry(answer.text);
  });

const confirmationRows = (world: World, cartId: string) =>
  world.accessCase.admin
    .unsafe<{ readonly terms_ref: string }>(
      `select terms ->> 'termsRef' as terms_ref from commerce_cart.cart_price_confirmations
        where tenant_id = '${world.tenantA}' and cart_id = '${cartId}' order by ordinal`,
    )
    .pipe(
      Effect.map((rows) => rows.map(({ terms_ref: ref }) => ref)),
      Effect.orDie,
    );

const priceIs = (context: Context, amount: string) =>
  revisePriceNow(context.world.accessCase, {
    amount,
    legalEntityId: context.world.companyA,
    tenantId: context.world.tenantA,
    variantId: context.purchase.variantId,
  });

const priceConfirmation = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* confirmation() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      const purchase = yield* seedPurchasableVariant(accessCase, world);
      const bearer = yield* world.accessToken(world.storefront);
      const context: Context = { bearer, market: `marketId=${world.marketId}`, purchase, world };

      const guestA = yield* addFor(context);
      const guestB = yield* addFor(context);
      expect(guestB.cartId).not.toBe(guestA.cartId);

      // At the price the Cart was added at, the same priced content has the same terms: no reconfirmation, READY.
      const first = yield* readFor(context, guestA);
      expect({ codes: first.codes, state: first.state }, 'unchanged price needs no confirmation').toEqual({
        codes: [],
        state: 'READY',
      });
      expect((yield* entryFor(context, guestA)).entry).toBe('ALLOWED');

      // Price UP: Pricing issues new terms; the Cart names the change and holds readiness back.
      yield* priceIs(context, '120');
      const up = yield* readFor(context, guestA);
      expect(up.codes).toContain('PRICE_RECONFIRMATION');
      expect(up.state).not.toBe('READY');
      expect(up.termsRef).not.toBe(first.termsRef);
      expect((yield* entryFor(context, guestA)).entry, 'no Checkout entry on an unconfirmed price').toBe('NOT_ALLOWED');
      const upOther = yield* readFor(context, guestB);
      expect(upOther.codes).toContain('PRICE_RECONFIRMATION');
      expect(upOther.termsRef, 'the terms of another holder are other terms').not.toBe(up.termsRef);
      const rowsAtStart = yield* confirmationRows(world, guestA.cartId);

      // Terms that are not the Cart's own are refused: the owner answers `409 cart_price_terms_changed`, and the edge states
      // it as `412 ACTION_REVISION_CONFLICT` because the caller named its revision (If-Match): read again and decide.
      // Another holder's terms are refused for this Cart; nothing is recorded.
      const foreign = yield* confirmFor(context, guestA, upOther.termsRef, up.etag);
      expect(foreign.status, foreign.text).toBe(412);
      expect(problemCodeOf(foreign.text)).toBe('ACTION_REVISION_CONFLICT');
      expect(yield* confirmationRows(world, guestA.cartId)).toEqual(rowsAtStart);
      // Terms nobody proposed are refused likewise.
      const invented = yield* confirmFor(context, guestA, 'pricing:terms:never-proposed', up.etag);
      expect(invented.status, invented.text).toBe(412);

      // The exact proposed terms are accepted (the defect: the owner answered 409 cart_price_terms_changed every time).
      const key = randomUUID();
      const accepted = yield* confirmFor(context, guestA, up.termsRef, up.etag, key);
      expect(accepted.status, `price UP confirmation: ${accepted.text}`).toBe(200);
      const afterUp = yield* readFor(context, guestA);
      expect({ codes: afterUp.codes, state: afterUp.state, termsRef: afterUp.termsRef }).toEqual({
        codes: [],
        state: 'READY',
        termsRef: up.termsRef,
      });
      expect(afterUp.total).toBe(up.total);
      const entered = yield* entryFor(context, guestA);
      expect(entered).toEqual({ entry: 'ALLOWED', termsRef: up.termsRef });
      const rowsAfterUp = yield* confirmationRows(world, guestA.cartId);
      expect(rowsAfterUp).toEqual([...rowsAtStart, up.termsRef]);

      // The same key replays the stored reply: one more nothing recorded.
      const replay = yield* confirmFor(context, guestA, up.termsRef, up.etag, key);
      expect({ status: replay.status, text: replay.text }).toEqual({ status: accepted.status, text: accepted.text });
      expect(yield* confirmationRows(world, guestA.cartId)).toEqual(rowsAfterUp);

      // Price DOWN: a later change of terms needs a new confirmation; the one before is kept (append-only).
      yield* priceIs(context, '90');
      const down = yield* readFor(context, guestA);
      expect(down.codes).toContain('PRICE_RECONFIRMATION');
      expect(down.termsRef).not.toBe(up.termsRef);
      expect((yield* entryFor(context, guestA)).entry).toBe('NOT_ALLOWED');

      // The price moves again before the confirmation arrives: the terms shown are stale and refused.
      yield* priceIs(context, '95');
      const stale = yield* confirmFor(context, guestA, down.termsRef, down.etag);
      expect(stale.status, stale.text).toBe(412);
      expect(yield* confirmationRows(world, guestA.cartId)).toEqual(rowsAfterUp);
      const moved = yield* readFor(context, guestA);
      expect(moved.termsRef).not.toBe(down.termsRef);
      const acceptedDown = yield* confirmFor(context, guestA, moved.termsRef, moved.etag);
      expect(acceptedDown.status, `price DOWN confirmation: ${acceptedDown.text}`).toBe(200);
      const afterDown = yield* readFor(context, guestA);
      expect({ codes: afterDown.codes, state: afterDown.state, termsRef: afterDown.termsRef }).toEqual({
        codes: [],
        state: 'READY',
        termsRef: moved.termsRef,
      });
      expect(yield* entryFor(context, guestA)).toEqual({ entry: 'ALLOWED', termsRef: moved.termsRef });
      expect(yield* confirmationRows(world, guestA.cartId)).toEqual([...rowsAfterUp, moved.termsRef]);

      // The other visitor never confirmed: its Cart is still held back at the same price.
      const stillOther = yield* readFor(context, guestB);
      expect(stillOther.codes).toContain('PRICE_RECONFIRMATION');
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'the composed Price Reconfirmation proofs, Guest',
  (suite) => {
    describe('Guest', () => {
      suite.effect(
        'holds a changed price back until the exact terms are confirmed, up and down, refuses stale and foreign terms and keeps every confirmation',
        () => priceConfirmation,
        1_800_000,
      );
    });
  },
);
