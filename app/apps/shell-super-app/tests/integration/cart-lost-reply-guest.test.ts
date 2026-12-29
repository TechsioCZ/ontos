import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer } from 'effect';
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
  cartCounts,
  decodeAcknowledgement,
  decodeHeldCart,
  makeSections,
  problemCodeOf,
  recordOwnerCalls,
  seedPurchasableVariant,
} from '../support/cart-visibility-world.ts';
import type { Observed, Purchasable } from '../support/cart-visibility-world.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { makeWorld } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * E29 lost-reply proofs, Guest part (#1973, #1906): a visitor whose reply was lost repeats a versioned change or a removal
 * (the same Idempotency-Key, body, line and original If-Match) after the Cart has moved on, and is answered the stored reply:
 * the same revision, no further one. What must still be refused is refused: a request nothing was recorded for (412), the
 * key used for another intent (422), another visitor's repeat, and a visitor whose continuity is gone. Real: the production
 * Shell (in the suite's process), the real D24 edge, Commerce Cart, Customer Context, Assortment, Availability, Pricing, TAX
 * and the other owners as processes over one case database, PostgreSQL and SpiceDB. Substituted: the owner seeds (SQL) and
 * the expiry of a Guest session (SQL on Customer Context's table, as the visibility suite does).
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
const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);
const GUEST_REF_PREFIX = 'ccc:guest-session:';

interface Context {
  readonly bearer: string;
  readonly current: string;
  readonly lines: string;
  readonly market: string;
  readonly observed: Observed;
  readonly purchase: Purchasable;
  readonly trail: Effect.Success<ReturnType<typeof recordOwnerCalls>>;
  readonly world: World;
}

/** One visitor's Cart as it was left: the continuity, the Cart, and the first change and the removal it sent. */
interface Journey {
  readonly cartId: string;
  readonly change: { readonly etag: string; readonly key: string; readonly lineId: string; readonly revision: number };
  readonly session: string;
}

const readOf = (context: Context, session: string) =>
  context.world.storefrontCall({ bearer: context.bearer, guestSession: session, path: context.current });

const heldOf = (context: Context, session: string) =>
  Effect.gen(function* held() {
    const read = yield* readOf(context, session);
    const cart = decodeHeldCart(read.text);
    return {
      amount: cart.lines?.[0]?.quantity.amount,
      etag: read.headers.get('etag') ?? '',
      lineId: cart.lines?.[0]?.lineId ?? '',
      revision: cart.revision,
    };
  });

const changeOf = (
  context: Context,
  input: {
    readonly amount: string;
    readonly etag: string;
    readonly key: string;
    readonly lineId: string;
    readonly session: string;
  },
) =>
  context.world.storefrontCall({
    bearer: context.bearer,
    body: { quantity: { amount: input.amount, unitId: context.purchase.unitId } },
    guestSession: input.session,
    idempotencyKey: input.key,
    ifMatch: input.etag,
    method: 'PATCH',
    path: `carts/current/lines/${input.lineId}?${context.market}`,
  });

const removeOf = (
  context: Context,
  input: { readonly etag: string; readonly key: string; readonly lineId: string; readonly session: string },
) =>
  context.world.storefrontCall({
    bearer: context.bearer,
    guestSession: input.session,
    idempotencyKey: input.key,
    ifMatch: input.etag,
    method: 'DELETE',
    path: `carts/current/lines/${input.lineId}?${context.market}`,
  });

const addOf = (context: Context, key: string, amount: string, session?: string) =>
  context.world.storefrontCall({
    bearer: context.bearer,
    body: addBodyOf(context.purchase, amount),
    guestSession: session,
    idempotencyKey: key,
    path: context.lines,
  });

/** 1 and 2: add, then a change whose reply is lost: its repeat is the stored reply with no further revision. */
const addAndLostChange = (context: Context) =>
  Effect.gen(function* lostChange() {
    const { observed, world } = context;
    const add = yield* addOf(context, randomUUID(), '2');
    expect(add.status, add.text).toBe(200);
    const ack = decodeAcknowledgement(add.text);
    const session = ack.guest?.guestSessionRef ?? '';
    expect(session).toMatch(/^ccc:guest-session:/u);
    const first = yield* heldOf(context, session);
    expect(first.revision).toBe(1);
    const key = randomUUID();
    const changed = yield* changeOf(context, { amount: '3', etag: first.etag, key, lineId: first.lineId, session });
    expect(changed.status, changed.text).toBe(200);
    const changedAck = decodeAcknowledgement(changed.text);
    expect(changedAck.revision).toBe(2);
    const before = yield* cartCounts(world);
    yield* context.trail.reset;
    // The reply is lost: the same key, body, line and original If-Match, now that the Cart is at revision 2.
    const retry = yield* changeOf(context, { amount: '3', etag: first.etag, key, lineId: first.lineId, session });
    observed['changeRetry'] = {
      code: problemCodeOf(retry.text),
      replayed: retry.headers.get('idempotent-replayed'),
      status: retry.status,
    };
    observed['changeRetryCalls'] = (yield* context.trail.calls).map(
      ({ owner, path, status }) => `${owner}:${path}:${status}`,
    );
    expect(retry.status, `${retry.text} ${JSON.stringify(observed['changeRetryCalls'])}`).toBe(200);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(decodeAcknowledgement(retry.text)).toMatchObject({
      cartId: ack.cartId,
      outcome: changedAck.outcome,
      revision: 2,
    });
    expect(retry.headers.get('etag')).toBe(changed.headers.get('etag'));
    expect(retry.headers.get('cache-control')).toBe('no-store');
    expect(yield* cartCounts(world), 'the repeat wrote no second revision').toEqual(before);
    expect((yield* heldOf(context, session)).revision).toBe(2);
    return {
      cartId: ack.cartId,
      change: { etag: first.etag, key, lineId: first.lineId, revision: 2 },
      session,
    } satisfies Journey;
  });

/** 3: another change moved the Cart on: the repeat of the first is still its stored reply (revision 2), never a revision 4. */
const retryAfterAnotherChange = (context: Context, journey: Journey) =>
  Effect.gen(function* movedOn() {
    const { observed, world } = context;
    const now = yield* heldOf(context, journey.session);
    const second = yield* changeOf(context, {
      amount: '4',
      etag: now.etag,
      key: randomUUID(),
      lineId: now.lineId,
      session: journey.session,
    });
    expect(second.status, second.text).toBe(200);
    expect(decodeAcknowledgement(second.text).revision).toBe(3);
    const before = yield* cartCounts(world);
    const retry = yield* changeOf(context, {
      amount: '3',
      etag: journey.change.etag,
      key: journey.change.key,
      lineId: journey.change.lineId,
      session: journey.session,
    });
    observed['changeRetryAfterAnotherChange'] = {
      code: problemCodeOf(retry.text),
      replayed: retry.headers.get('idempotent-replayed'),
      status: retry.status,
    };
    expect(retry.status, retry.text).toBe(200);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(decodeAcknowledgement(retry.text)).toMatchObject({
      cartId: journey.cartId,
      revision: journey.change.revision,
    });
    expect(yield* cartCounts(world), 'the repeat wrote no further revision').toEqual(before);
    const held = yield* heldOf(context, journey.session);
    expect(
      { amount: held.amount, revision: held.revision },
      'the stored revision is not shown as the current one',
    ).toEqual({
      amount: '4',
      revision: 3,
    });
  });

/** 4: a removal whose reply is lost: its repeat is the stored 204, also after yet another change moved the Cart on. */
const lostRemoval = (context: Context, journey: Journey) =>
  Effect.gen(function* removal() {
    const { observed, world } = context;
    const now = yield* heldOf(context, journey.session);
    const key = randomUUID();
    const removed = yield* removeOf(context, { etag: now.etag, key, lineId: now.lineId, session: journey.session });
    expect(removed.status, removed.text).toBe(204);
    const before = yield* cartCounts(world);
    const retry = yield* removeOf(context, { etag: now.etag, key, lineId: now.lineId, session: journey.session });
    observed['removeRetry'] = {
      code: problemCodeOf(retry.text),
      replayed: retry.headers.get('idempotent-replayed'),
      status: retry.status,
    };
    expect(retry.status, retry.text).toBe(204);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(retry.headers.get('etag')).toBe(removed.headers.get('etag'));
    expect(yield* cartCounts(world), 'the repeat of the removal wrote no revision').toEqual(before);
    const added = yield* addOf(context, randomUUID(), '1', journey.session);
    expect(added.status, added.text).toBe(200);
    const afterMove = yield* cartCounts(world);
    const late = yield* removeOf(context, { etag: now.etag, key, lineId: now.lineId, session: journey.session });
    observed['removeRetryAfterAnotherChange'] = {
      code: problemCodeOf(late.text),
      replayed: late.headers.get('idempotent-replayed'),
      status: late.status,
    };
    expect(late.status, late.text).toBe(204);
    expect(late.headers.get('idempotent-replayed')).toBe('true');
    expect(yield* cartCounts(world), 'the late repeat wrote no revision').toEqual(afterMove);
    expect((yield* heldOf(context, journey.session)).amount, 'the Cart holds the later addition').toBe('1');
  });

/** 5 and 6: nothing recorded is refused as stale and never reaches the Action; a used key with another intent is 422. */
const refusedRepeats = (context: Context, journey: Journey) =>
  Effect.gen(function* refused() {
    const { observed, trail, world } = context;
    const before = yield* cartCounts(world);
    yield* trail.reset;
    const staleChange = yield* changeOf(context, {
      amount: '6',
      etag: journey.change.etag,
      key: randomUUID(),
      lineId: journey.change.lineId,
      session: journey.session,
    });
    const staleRemoval = yield* removeOf(context, {
      etag: journey.change.etag,
      key: randomUUID(),
      lineId: journey.change.lineId,
      session: journey.session,
    });
    const asked = (yield* trail.calls).map(({ path }) => path);
    observed['neverRecorded'] = {
      change: staleChange.status,
      removal: staleRemoval.status,
      writes: asked.filter((path) => path.startsWith('commerce-cart/actions/')),
    };
    for (const answer of [staleChange, staleRemoval]) {
      expect(answer.status, answer.text).toBe(412);
      expect(problemCodeOf(answer.text)).toBe('ACTION_REVISION_CONFLICT');
      expect(answer.headers.get('idempotent-replayed')).toBeNull();
      expect(answer.headers.get('etag')).toBeNull();
    }
    expect(
      asked.filter((path) => path.startsWith('commerce-cart/actions/')),
      'no Cart Action was asked',
    ).toEqual([]);
    const other = yield* changeOf(context, {
      amount: '9',
      etag: journey.change.etag,
      key: journey.change.key,
      lineId: journey.change.lineId,
      session: journey.session,
    });
    observed['sameKeyOtherIntent'] = { code: problemCodeOf(other.text), status: other.status };
    expect(other.status, other.text).toBe(422);
    expect(problemCodeOf(other.text)).toBe('ACTION_IDEMPOTENCY_CONFLICT');
    expect(yield* cartCounts(world), 'nothing was written').toEqual(before);
  });

/** 7: another visitor repeating the first visitor's request is not answered with its stored reply or any of its Cart. */
const foreignHolder = (context: Context, journey: Journey) =>
  Effect.gen(function* foreign() {
    const { observed, world } = context;
    const own = yield* addOf(context, randomUUID(), '1');
    expect(own.status, own.text).toBe(200);
    const ownAck = decodeAcknowledgement(own.text);
    const session = ownAck.guest?.guestSessionRef ?? '';
    expect(ownAck.cartId).not.toBe(journey.cartId);
    const before = yield* cartCounts(world);
    const theirs = yield* heldOf(context, journey.session);
    const stolen = yield* changeOf(context, {
      amount: '3',
      etag: journey.change.etag,
      key: journey.change.key,
      lineId: journey.change.lineId,
      session,
    });
    observed['foreignRepeat'] = {
      code: problemCodeOf(stolen.text),
      replayed: stolen.headers.get('idempotent-replayed'),
      status: stolen.status,
    };
    expect(stolen.status, stolen.text).toBeGreaterThanOrEqual(400);
    expect(stolen.headers.get('idempotent-replayed')).toBeNull();
    expect(stolen.text).not.toContain(journey.cartId);
    expect(stolen.text).not.toContain(journey.change.lineId);
    const foreignOwn = yield* heldOf(context, session);
    const ownKey = yield* changeOf(context, {
      amount: '3',
      etag: foreignOwn.etag,
      key: journey.change.key,
      lineId: foreignOwn.lineId,
      session,
    });
    observed['foreignKeyOnOwnLine'] = { code: problemCodeOf(ownKey.text), status: ownKey.status };
    expect(ownKey.status, ownKey.text).toBe(422);
    expect(ownKey.text).not.toContain(journey.cartId);
    expect(yield* cartCounts(world), 'the foreign repeats wrote nothing').toEqual(before);
    expect(yield* heldOf(context, journey.session), 'the first visitor holds its Cart as before').toEqual(theirs);
  });

/** 8: a visitor whose Guest session Customer Context no longer holds current is answered no stored reply and no content. */
const lostContinuity = (context: Context, journey: Journey, accessCase: AccessAdminCase) =>
  Effect.gen(function* lost() {
    const { observed, world } = context;
    yield* accessCase.admin
      .unsafe(
        `update commerce_customer_context.guest_sessions set expires_at = now() - interval '1 second'
         where guest_session_id = '${journey.session.replace(GUEST_REF_PREFIX, '')}'`,
      )
      .pipe(Effect.orDie);
    const before = yield* cartCounts(world);
    const retry = yield* changeOf(context, {
      amount: '3',
      etag: journey.change.etag,
      key: journey.change.key,
      lineId: journey.change.lineId,
      session: journey.session,
    });
    observed['retryWithoutContinuity'] = {
      code: problemCodeOf(retry.text),
      replayed: retry.headers.get('idempotent-replayed'),
      status: retry.status,
    };
    expect(retry.status, retry.text).toBeGreaterThanOrEqual(400);
    expect(retry.headers.get('idempotent-replayed')).toBeNull();
    expect(retry.text).not.toContain(journey.cartId);
    expect(retry.text).not.toContain(journey.change.lineId);
    expect(retry.headers.get('cache-control')).toBe('no-store');
    expect(yield* cartCounts(world), 'nothing was written').toEqual(before);
  });

const lostReplyGuest = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* guest() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      const purchase = yield* seedPurchasableVariant(accessCase, world);
      const bearer = yield* world.accessToken(world.storefront);
      const market = `marketId=${world.marketId}`;
      const { problems, section } = makeSections();
      const context: Context = {
        bearer,
        current: `carts/current?${market}`,
        lines: `carts/current/lines?${market}`,
        market,
        observed: {},
        purchase,
        trail: yield* recordOwnerCalls(world),
        world,
      };
      // 1 and 2 are the base of everything after them: a failure there ends the proof.
      const journey = yield* addAndLostChange(context);
      yield* section('3 retry after another change', retryAfterAnotherChange(context, journey));
      yield* section('4 lost removal', lostRemoval(context, journey));
      yield* section('5 and 6 refused repeats', refusedRepeats(context, journey));
      yield* section('7 another holder', foreignHolder(context, journey));
      yield* section('8 lost continuity', lostContinuity(context, journey, accessCase));

      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-lost-reply`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-lost-reply/guest.json`,
        JSON.stringify({ observed: context.observed, problems }, undefined, 2),
      );
      expect(problems, 'every section of the proof held').toEqual([]);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'the composed lost-reply proofs, Guest',
  (suite) => {
    describe('Guest', () => {
      suite.effect(
        'answers the repeat of a change and of a removal from the stored reply after the Cart moved on, and refuses what was never recorded',
        () => lostReplyGuest,
        1_800_000,
      );
    });
  },
);
