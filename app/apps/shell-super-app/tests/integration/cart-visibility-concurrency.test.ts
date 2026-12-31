import { randomUUID } from 'node:crypto';

import { storefrontProblemCatalogue } from '@app/commerce-storefront-api-contracts/error-catalogue';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Array as Arr, Effect, FileSystem, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CartOwnerKeySchema } from '../../../../packages/commerce-cart-contracts/src/domain/cart-evaluation.ts';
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
  cartCounts,
  decodeHeldCart,
  makeSections,
  problemCodeOf,
  seedPurchasableVariant,
} from '../support/cart-visibility-world.ts';
import type { Observed, Purchasable } from '../support/cart-visibility-world.ts';
import { cartWorldOptions, seedGuestSession } from '../support/commerce-storefront-cart-fixtures.ts';
import {
  assortment,
  availability,
  cart,
  catalog,
  customerContext,
  during,
  makeWorld,
  pricing,
  signIn,
  tax,
} from '../support/commerce-storefront-world.ts';
import type { Answer, ShellInterceptor, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * Concurrency of the first add (#1925, #1973): two overlapping first adds of one scope (a Guest session under two keys, the
 * same key twice, a signed-in Retail Customer under two keys) give exactly one OPEN Cart; no add is lost or doubled: every
 * answer is a 200 or a typed 409/412, and the quantity the Cart holds is the sum of the adds that answered 200. Two visitors
 * that arrive at once each get a Cart of their own. Real: Shell, D24, the owners, Cart, PostgreSQL, SpiceDB, truly overlapping
 * HTTP requests. Substituted: the owner seeds, and the Guest session (written where Customer Context's own Action records
 * one, so that two requests can present the same scope).
 * Two Buyers of one company: not run, the world holds no B2B Storefront application, Market association or Buyer.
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

const ALLOWED = new Set([200, 409, 412]);

interface Race {
  readonly bearer: string;
  readonly lines: string;
  readonly market: string;
  readonly observed: Observed;
  readonly purchase: Purchasable;
  readonly world: World;
}

const answersOf = (answers: readonly Answer[]) =>
  answers.map(({ status, text }) => ({ code: problemCodeOf(text), status }));

/** The amount each answer added if it answered 200, in the order sent, and nothing for a typed refusal. */
const addedBy = (answers: readonly Answer[], amounts: readonly number[]) =>
  answers.map(({ status }, index) => (status === 200 ? (amounts[index] ?? 0) : 0));

const total = (amounts: readonly number[]) => {
  let sum = 0;
  for (const amount of amounts) {
    sum += amount;
  }
  return sum;
};

const expectTyped = (answers: readonly Answer[], diagnostic?: string) => {
  for (const answer of answers) {
    expect(ALLOWED.has(answer.status), diagnostic ?? `${answer.status} ${answer.text}`).toBe(true);
  }
};

const guestSession = (race: Race) =>
  seedGuestSession(race.world.accessCase, {
    legalEntityId: race.world.companyA,
    storefrontAppId: race.world.storefrontAppId,
    storefrontPrincipalId: race.world.storefront.principalId,
    tenantId: race.world.tenantA,
  });

const guestAdd = (race: Race, session: string, key: string, amount: string) =>
  race.world.storefrontCall({
    bearer: race.bearer,
    body: addBodyOf(race.purchase, amount),
    guestSession: session,
    idempotencyKey: key,
    path: race.lines,
  });

/** Two keys, one Guest scope, truly overlapping. */
const guestTwoKeys = (race: Race) =>
  Effect.gen(function* twoKeys() {
    const { bearer, market, observed, world } = race;
    const session = yield* guestSession(race);
    const before = yield* cartCounts(world);
    const answers = yield* Effect.all(
      [guestAdd(race, session, randomUUID(), '2'), guestAdd(race, session, randomUUID(), '3')],
      {
        concurrency: 2,
      },
    );
    const after = yield* cartCounts(world);
    observed['twoKeys'] = { answers: answersOf(answers), cartsOpened: after.open - before.open };
    expect(after.open - before.open, 'exactly one OPEN Cart').toBe(1);
    expect(after.carts - before.carts, 'exactly one Cart').toBe(1);
    expectTyped(answers);
    const added = addedBy(answers, [2, 3]);
    expect(total(added), 'at least one add took effect').toBeGreaterThan(0);
    const held = decodeHeldCart(
      (yield* world.storefrontCall({ bearer, guestSession: session, path: `carts/current?${market}` })).text,
    );
    expect(held.state).toBe('OPEN_CART');
    expect(Number(held.lines?.[0]?.quantity.amount), 'the Cart holds exactly the adds that answered 200').toBe(
      total(added),
    );
    expect(held.lines?.length).toBe(1);
  });

/** One key twice, one Guest scope: one effect, one revision. */
const guestSameKey = (race: Race) =>
  Effect.gen(function* sameKey() {
    const { bearer, market, observed, world } = race;
    const session = yield* guestSession(race);
    const key = randomUUID();
    const before = yield* cartCounts(world);
    const answers = yield* Effect.all([guestAdd(race, session, key, '2'), guestAdd(race, session, key, '2')], {
      concurrency: 2,
    });
    const after = yield* cartCounts(world);
    observed['sameKey'] = { answers: answersOf(answers), revisionsWritten: after.revisions - before.revisions };
    expect(after.open - before.open, 'one OPEN Cart').toBe(1);
    expect(after.revisions - before.revisions, 'one effect').toBe(1);
    expectTyped(answers);
    expect(answers.some(({ status }) => status === 200)).toBe(true);
    const held = decodeHeldCart(
      (yield* world.storefrontCall({ bearer, guestSession: session, path: `carts/current?${market}` })).text,
    );
    expect(held.lines?.[0]?.quantity.amount).toBe('2');
  });

/** Two visitors that arrive at once without any session each get their own Cart and Guest scope (no cross-talk). */
const twoVisitors = (race: Race) =>
  Effect.gen(function* visitors() {
    const { bearer, lines, observed, purchase, world } = race;
    const before = yield* cartCounts(world);
    const send = () =>
      world.storefrontCall({ bearer, body: addBodyOf(purchase, '1'), idempotencyKey: randomUUID(), path: lines });
    const answers = yield* Effect.all([send(), send()], { concurrency: 2 });
    const after = yield* cartCounts(world);
    observed['twoVisitors'] = { answers: answers.map(({ status }) => status), cartsOpened: after.open - before.open };
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    expect(after.open - before.open).toBe(2);
  });

// The first verification opens the read; the next judges the add. Never keep the receipt or the owner's reply.
const decodeVerdict = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      owner: Schema.optionalKey(CartOwnerKeySchema),
      status: Schema.Literals(['VERIFIED', 'CONFLICT', 'REJECTED', 'UNVERIFIABLE']),
    }),
  ),
);
const verdictOf = (response: Response) =>
  Effect.tryPromise(() => response.clone().text()).pipe(
    Effect.flatMap(decodeVerdict),
    Effect.match({
      onFailure: () => 'UNREADABLE',
      onSuccess: ({ owner, status }) => (owner === undefined ? status : `${status}:${owner}`),
    }),
  );

const retailLeg = () => ({ adds: 0, nonOk: new Set<string>(), verdicts: Arr.empty<string>() });
const retailOwners = [cart, catalog, customerContext, assortment, availability, pricing, tax];
const retailTrace = () => {
  const first = retailLeg();
  const second = retailLeg();
  const legs = new Map([
    ['retail-first', first],
    ['retail-second', second],
  ]);
  const intercept: ShellInterceptor = (call, forward) => {
    const owner = retailOwners.find((unit) => call.pathname.startsWith(`/module-api/${unit}/`));
    const add = owner === cart && call.pathname.endsWith('/actions/add-cart-item');
    if (owner === undefined || !(add || call.pathname.includes('/reads/'))) {
      return forward;
    }
    const leg = legs.get(call.headers.get('x-correlation-id') ?? '');
    if (leg === undefined) {
      return forward;
    }
    const verify = owner === cart && call.pathname.endsWith('/reads/verify-purchase-candidate');
    if (add) {
      leg.adds += 1;
    }
    return forward.pipe(
      Effect.tap(
        Effect.fnUntraced(function* observe(response: Response) {
          if (!response.ok) {
            const hop = verify ? 'VERIFY' : owner;
            leg.nonOk.add(`${add ? 'ADD' : hop}:${Math.floor(response.status / 100)}xx`);
          } else if (verify) {
            leg.verdicts.push(yield* verdictOf(response));
          }
        }),
      ),
    );
  };
  const summary = (leg: ReturnType<typeof retailLeg>) => ({ ...leg, nonOk: [...leg.nonOk] });
  return { intercept, summary: () => ({ first: summary(first), second: summary(second) }) };
};

/** The signed-in scope: one Retail Customer, two overlapping first adds under two keys with the customer's own session. */
const retailTwoKeys = (race: Race) =>
  Effect.gen(function* retail() {
    const { bearer, lines, market, observed, purchase, world } = race;
    const cookie = yield* signIn(world);
    const before = yield* cartCounts(world);
    const trace = retailTrace();
    const send = (amount: string, correlationId: string) =>
      world.storefrontCall({
        bearer,
        body: addBodyOf(purchase, amount),
        cookie,
        correlationId,
        idempotencyKey: randomUUID(),
        path: lines,
      });
    const answers = yield* during(
      world,
      trace.intercept,
      Effect.all([send('2', 'retail-first'), send('3', 'retail-second')], { concurrency: 2 }),
    );
    const after = yield* cartCounts(world);
    const outcomes = answersOf(answers).map(({ code, status }) => ({
      code: code === '' || Object.hasOwn(storefrontProblemCatalogue, code) ? code : 'UNKNOWN',
      status,
    }));
    const diagnostic = JSON.stringify({ outcomes, ...trace.summary() });
    observed['retailTwoKeys'] = { answers: outcomes, cartsOpened: after.open - before.open };
    expect(after.open - before.open, `exactly one OPEN Cart for the signed-in scope: ${diagnostic}`).toBe(1);
    expectTyped(answers, diagnostic);
    const added = addedBy(answers, [2, 3]);
    expect(total(added), diagnostic).toBeGreaterThan(0);
    const held = decodeHeldCart(
      (yield* world.storefrontCall({ bearer, cookie, path: `carts/current?${market}` })).text,
    );
    expect(Number(held.lines?.[0]?.quantity.amount), diagnostic).toBe(total(added));
  });

const concurrency = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* race() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true, true));
      const market = `marketId=${world.marketId}`;
      const context: Race = {
        bearer: yield* world.accessToken(world.storefront),
        lines: `carts/current/lines?${market}`,
        market,
        observed: {},
        purchase: yield* seedPurchasableVariant(accessCase, world),
        world,
      };
      const { problems, section } = makeSections();
      yield* section('guest two keys', guestTwoKeys(context));
      yield* section('guest same key', guestSameKey(context));
      yield* section('two visitors', twoVisitors(context));
      yield* section('retail two keys', retailTwoKeys(context));

      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-visibility`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-visibility/concurrency.json`,
        JSON.stringify({ observed: context.observed, problems }, undefined, 2),
      );
      expect(problems, 'every section of the proof held').toEqual([]);
    }).pipe(Effect.orDie),
  ),
);

it.layer(Layer.mergeAll(accessAdminTemplateLayer, NodeCrypto.layer, NodeServices.layer), {
  excludeTestServices: true,
  timeout: '600 seconds',
})('the composed Cart concurrency proofs', (suite) => {
  describe('first add', () => {
    suite.effect(
      'gives one OPEN Cart and no lost or doubled add for overlapping first adds of one scope',
      () => concurrency,
      1_800_000,
    );
  });
});
