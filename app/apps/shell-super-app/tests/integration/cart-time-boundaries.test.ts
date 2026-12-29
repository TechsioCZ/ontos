import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Duration, Effect, FileSystem, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, acquireAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  addBodyOf,
  ageCart,
  ageRecordedInvocation,
  decodeAcknowledgement,
  decodeHeldCart,
  makeSections,
  problemCodeOf,
  seedPurchasableVariant,
} from '../support/cart-visibility-world.ts';
import type { Observed, Purchasable } from '../support/cart-visibility-world.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * E29 Cart time boundaries (#1997 B3, #1998 B1, #2002 B2, decision H10): each boundary of time is crossed through the
 * real public path (D24 to the Cart owner, Shell gateway, Customer Context, Core's Action runtime): the owner's stored
 * time fact is put 20 s (the session's, 15 s) before the boundary, the owner answers "not yet", the test waits on the real
 * clock until the boundary has passed, and the same owner answers "reached". Each owner decides from its own stored facts
 * against its own real clock:
 *
 *   - the Guest Cart's 30 days and the Retail Customer's 90 days (the Cart's `decideCartInactivity` from the stored
 *     `recordedAt` of its revisions, the class stored with the Cart; a Guest Cart is closed at 30 days when a Retail one
 *     of the same age is not),
 *   - the 7 day window of a saved reply (Core's Action runtime from the stored `completed_at` of the invocation),
 *   - the expiry of a Guest session (Customer Context from the stored `expires_at`), crossed in real wall-clock time.
 *
 * What is NOT real, and why (E29 w76, `process-clock.ts`): no process and no database clock is moved. The one rewrite the
 * world makes is of the owner's own stored time facts (`ageCart`, `ageRecordedInvocation`, the session's `expires_at`),
 * because every cross-process proof (identity admission, Application Composition lease, assertion redemption, the SQL
 * `trust.*` routines on `clock_timestamp()`) is bound to the one wall clock and refuses a shifted process with 401.
 * Substituted as in every composed Cart proof: the owner seeds (SQL) and the customer's portal sign-in (the realm's route).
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

const appRoot = new URL('../../../../', import.meta.url).pathname;

const GUEST_REF_PREFIX = 'ccc:guest-session:';
const DAY = 86_400;
const SEVEN_DAYS = 7 * DAY;
/**
 * The boundary is crossed by the passage of real time, not by a second rewrite: the stored fact is put `RUN_UP` seconds
 * before the boundary (a margin that a slow composed request cannot eat), the owner answers "not yet", the test waits
 * `RUN_UP + 1` real seconds, and the same owner at its own real clock now answers "reached".
 */
const RUN_UP = 20;
const SHORT = -RUN_UP;
/** Well past a boundary the stored fact is put 1 s beyond it (a Guest boundary for a Retail Cart that must outlive it). */
const PAST = 1;
const EXPIRED = '{"state":"CART_EXPIRED"}';

interface Context {
  readonly bearer: string;
  readonly cookie: string;
  readonly current: string;
  /** What is checked after the one real wait: each section states its second half here. */
  readonly later: (readonly [string, Effect.Effect<void>])[];
  readonly lines: string;
  readonly observed: Observed;
  readonly purchase: Purchasable;
  readonly world: World;
}

const CartStatus = Schema.Array(Schema.Struct({ status: Schema.String }));

const statusOf = (context: Context, cartId: string) =>
  context.world.accessCase.admin
    .unsafe(
      `select status from commerce_cart.carts where tenant_id = '${context.world.tenantA}' and cart_id = '${cartId}'`,
    )
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(CartStatus)),
      Effect.map((rows) => rows[0]?.status ?? 'MISSING'),
      Effect.orDie,
    );

const guestRead = (context: Context, session: string) =>
  context.world.storefrontCall({ bearer: context.bearer, guestSession: session, path: context.current });
const retailRead = (context: Context) =>
  context.world.storefrontCall({ bearer: context.bearer, cookie: context.cookie, path: context.current });

const guestAdd = (context: Context, key: string) =>
  context.world.storefrontCall({
    bearer: context.bearer,
    body: addBodyOf(context.purchase, '1'),
    idempotencyKey: key,
    path: context.lines,
  });

const OPEN_CART = 'OPEN_CART';
const NO_OPEN_CART = '{"state":"NO_OPEN_CART"}';

/** The 7 day window of a saved reply: a repeat 1 s inside gets the reply, 1 s past gets the typed refusal. */
const sevenDayWindow = (context: Context) =>
  Effect.gen(function* window() {
    const { observed, world } = context;
    const key = randomUUID();
    const first = yield* guestAdd(context, key);
    expect(first.status, first.text).toBe(200);
    const added = decodeAcknowledgement(first.text);
    yield* ageRecordedInvocation(world, { idempotencyKey: key, seconds: SEVEN_DAYS + SHORT });
    const inside = yield* guestAdd(context, key);
    expect(inside.status, inside.text).toBe(200);
    expect(decodeAcknowledgement(inside.text).cartId).toBe(added.cartId);
    context.later.push([
      '7 day window, past it',
      Effect.gen(function* past() {
        const outside = yield* guestAdd(context, key);
        observed['sevenDayWindow'] = {
          insideStatus: inside.status,
          outsideCode: problemCodeOf(outside.text),
          outsideStatus: outside.status,
        };
        expect(outside.status, outside.text).toBe(409);
        expect(problemCodeOf(outside.text)).toBe('ACTION_ALREADY_COMMITTED');
        expect(outside.text).not.toContain(added.cartId);
      }),
    ]);
  });

/** The Guest session ends in real time: its stored expiry is a few seconds ahead, the read after it gives nothing. */
const guestSessionExpiry = (context: Context) =>
  Effect.gen(function* expiry() {
    const { observed, world } = context;
    const added = yield* guestAdd(context, randomUUID());
    expect(added.status, added.text).toBe(200);
    const session = decodeAcknowledgement(added.text).guest?.guestSessionRef ?? '';
    expect(session).toMatch(/^ccc:guest-session:/u);
    const id = session.replace(GUEST_REF_PREFIX, '');
    yield* world.accessCase.admin
      .unsafe(
        `update commerce_customer_context.guest_sessions set expires_at = now() + interval '15 seconds' where guest_session_id = '${id}'`,
      )
      .pipe(Effect.orDie);
    const before = yield* guestRead(context, session);
    expect(decodeHeldCart(before.text).state, 'a second before the expiry the session still restores the Cart').toBe(
      OPEN_CART,
    );
    context.later.push([
      'Guest session expiry, past it',
      Effect.gen(function* past() {
        const after = yield* guestRead(context, session);
        observed['guestSessionExpiry'] = {
          afterStatus: after.status,
          afterText: after.text,
          beforeStatus: before.status,
        };
        expect({ status: after.status, text: after.text }).toMatchObject({ status: 200, text: NO_OPEN_CART });
      }),
    ]);
  });

/** A Guest Cart reaches its boundary at 30 days: 20 s short it is the visitor's, after the real wait the owner says it expired. */
const guestThirtyDays = (context: Context) =>
  Effect.gen(function* guest30() {
    const { observed, world } = context;
    const added = yield* guestAdd(context, randomUUID());
    expect(added.status, added.text).toBe(200);
    const { cartId, guest } = decodeAcknowledgement(added.text);
    const session = guest?.guestSessionRef ?? '';
    yield* ageCart(world, { cartId, daysAgo: 30, extraSeconds: SHORT, revision: 1 });
    expect(decodeHeldCart((yield* guestRead(context, session)).text).state).toBe(OPEN_CART);
    context.later.push([
      'Guest 30 days, past it',
      Effect.gen(function* past() {
        const read = yield* guestRead(context, session);
        expect({ status: read.status, text: read.text }).toMatchObject({ status: 200, text: EXPIRED });
        // Whether the next write of a Guest after the boundary opens another Cart is NOT asserted here: it answers 503
        // (the Cart's population consistency trigger refuses the commit, E29 w96 finding), which no boundary proof may hide.
        observed['guestThirtyDays'] = { readAfter: read.text, readBefore: OPEN_CART };
      }),
    ]);
  });

/** A Retail Customer's Cart outlives 30 days and is closed at 90: the stored class, not the age alone, decides. */
const retailNinetyDays = (context: Context) =>
  Effect.gen(function* retail90() {
    const { bearer, cookie, lines, observed, purchase, world } = context;
    const added = yield* world.storefrontCall({
      bearer,
      body: addBodyOf(purchase, '2'),
      cookie,
      idempotencyKey: randomUUID(),
      path: lines,
    });
    expect(added.status, added.text).toBe(200);
    const { cartId } = decodeAcknowledgement(added.text);
    // Past the Guest's 30 days a Retail Cart is still the customer's.
    yield* ageCart(world, { cartId, daysAgo: 30, extraSeconds: PAST, revision: 1 });
    expect(
      decodeHeldCart((yield* retailRead(context)).text).state,
      '30 days and 1 s: a Retail Cart is not closed',
    ).toBe(OPEN_CART);
    yield* ageCart(world, { cartId, daysAgo: 90, extraSeconds: SHORT, revision: 1 });
    expect(decodeHeldCart((yield* retailRead(context)).text).state, '90 days minus 20 s: still open').toBe(OPEN_CART);
    context.later.push([
      'Retail 90 days, past it',
      Effect.gen(function* past() {
        const read = yield* retailRead(context);
        expect({ status: read.status, text: read.text }).toMatchObject({ status: 200, text: EXPIRED });
        const next = yield* world.storefrontCall({
          bearer,
          body: addBodyOf(purchase, '1'),
          cookie,
          idempotencyKey: randomUUID(),
          path: lines,
        });
        expect(next.status, next.text).toBe(200);
        observed['retailNinetyDays'] = {
          closed: yield* statusOf(context, cartId),
          successorIsNew: decodeAcknowledgement(next.text).cartId !== cartId,
        };
        expect(yield* statusOf(context, cartId)).toBe('CLOSED');
        expect(decodeAcknowledgement(next.text).cartId).not.toBe(cartId);
      }),
    ]);
  });

// A live registration: the boundaries are crossed by waiting on the real clock, which no TestClock can do.
it.layer(Layer.mergeAll(accessAdminTemplateLayer, NodeCrypto.layer, NodeServices.layer), {
  excludeTestServices: true,
  timeout: '1800 seconds',
})((suite) => {
  suite.effect(
    'the composed Cart time boundaries cross the Guest 30 days, the Retail 90 days, the 7 day reply window and the Guest session expiry, a few seconds short and, after real waiting, past',
    () =>
      Effect.scoped(
        Effect.gen(function* boundaries() {
          const accessCase = yield* acquireAccessAdminCase();
          const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true, true));
          const purchase = yield* seedPurchasableVariant(accessCase, world);
          const market = `marketId=${world.marketId}`;
          const context: Context = {
            bearer: yield* world.accessToken(world.storefront),
            cookie: yield* signIn(world),
            current: `carts/current?${market}`,
            later: [],
            lines: `carts/current/lines?${market}`,
            observed: {},
            purchase,
            world,
          };
          const { problems, section } = makeSections();
          yield* section('7 day window', sevenDayWindow(context));
          yield* section('Guest session expiry', guestSessionExpiry(context));
          yield* section('Guest 30 days', guestThirtyDays(context));
          yield* section('Retail 90 days', retailNinetyDays(context));
          // One real wait for every boundary: each stored fact stands RUN_UP seconds (the session's 15 s) before its boundary.
          yield* Effect.sleep(Duration.seconds(RUN_UP + 1));
          for (const [name, check] of context.later) {
            yield* section(name, check);
          }

          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-visibility`, { recursive: true });
          yield* fileSystem.writeFileString(
            `${appRoot}.cache/cart-visibility/time-boundaries.json`,
            JSON.stringify({ observed: context.observed, problems }, undefined, 2),
          );
          expect(problems, 'every boundary held').toEqual([]);
        }).pipe(Effect.orDie),
      ),
    1_800_000,
  );
});
