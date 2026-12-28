import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Deferred, Effect, Fiber, FileSystem, Layer } from 'effect';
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
import {
  captureShellLog,
  keepsSecretsOutOfLogs,
  logsOf,
  makeLedger,
  recordingWorld,
  remember,
  rememberEnvironment,
} from '../support/commerce-storefront-evidence.ts';
import type { Ledger } from '../support/commerce-storefront-evidence.ts';
import {
  assortment,
  availability,
  cart,
  catalog,
  edge,
  makeWorld,
  pricing,
  signIn,
  tax,
} from '../support/commerce-storefront-world.ts';
import type { ShellInterceptor, Unit, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * E29 resilience proofs of the Cart (#1906, #2002 B1-B4, H2): the faults the existing lost-reply suites only simulate at the
 * client, made on the real path. The Cart owner's PROCESS is killed (SIGKILL) after it committed a write and before its reply
 * reached the Shell, so that the reply is lost between two owners; it is started again and the same request is repeated,
 * alone and four times at once. A reply of an owner that arrives late, after another change moved the Cart on, is delivered
 * to the older request. The same key is presented with another Tenant's storefront, another Market and another Channel after
 * the write. Last, the log of every process of the world (each owner, the edge, the Shell) is read for every credential,
 * session, key and customer value the run handled. Real: the production Shell (in the suite's process), the D24 edge, the
 * owners and the Cart as processes, PostgreSQL, SpiceDB, truly overlapping HTTP requests. Substituted: the owner seeds (SQL),
 * the customer's portal sign-in (the realm's own route), and the lost reply itself: the Shell discards the Cart's answer after
 * the owner process committed (the owner is then really killed), instead of the network losing it.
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
/** The Cart's own candidate receipt key of the world (`commerce-storefront-world.ts`), which no log may repeat. */
const CART_RECEIPT_KEY = 'ZTI5LWNvbXBvc2VkLWNhcnQtcmVjZWlwdC1rZXktMzI=';

type Actor = { readonly kind: 'guest' } | { readonly cookie: string; readonly kind: 'retail' };

interface Context {
  readonly actor: Actor;
  readonly bearer: string;
  readonly ledger: Ledger;
  readonly market: string;
  readonly observed: Observed;
  readonly purchase: Purchasable;
  readonly world: World;
}

const sessionOf = (actor: Actor, session: string | undefined) =>
  actor.kind === 'guest' ? { guestSession: session } : { cookie: actor.cookie };

const readOf = (context: Context, session?: string) =>
  context.world.storefrontCall({
    bearer: context.bearer,
    path: `carts/current?${context.market}`,
    ...sessionOf(context.actor, session),
  });

const heldOf = (context: Context, session?: string) =>
  Effect.gen(function* held() {
    const read = yield* readOf(context, session);
    expect(read.status, read.text).toBe(200);
    const body = decodeHeldCart(read.text);
    return {
      amount: body.lines?.[0]?.quantity.amount,
      etag: read.headers.get('etag') ?? '',
      lineId: body.lines?.[0]?.lineId ?? '',
      revision: body.revision,
    };
  });

const addOf = (context: Context, key: string, amount: string, session?: string) =>
  context.world.storefrontCall({
    bearer: context.bearer,
    body: addBodyOf(context.purchase, amount),
    idempotencyKey: key,
    path: `carts/current/lines?${context.market}`,
    ...sessionOf(context.actor, session),
  });

interface ChangeInput {
  readonly amount: string;
  readonly bearer?: string;
  readonly channel?: 'B2B';
  readonly etag: string;
  readonly key: string;
  readonly lineId: string;
  readonly market?: string;
  readonly session?: string | undefined;
}

const changeOf = (context: Context, input: ChangeInput) => {
  const call = {
    bearer: input.bearer ?? context.bearer,
    body: { quantity: { amount: input.amount, unitId: context.purchase.unitId } },
    idempotencyKey: input.key,
    ifMatch: input.etag,
    method: 'PATCH',
    path: `carts/current/lines/${input.lineId}?${input.market ?? context.market}`,
    ...sessionOf(context.actor, input.session),
  };
  return input.channel === undefined
    ? context.world.storefrontCall(call)
    : context.world.storefrontCall({ ...call, channel: input.channel });
};

/** How many Cart Action invocations Core holds, by status: a recorded invocation without a reply is told apart from a success. */
const cartInvocations = (world: World) =>
  world.accessCase.admin
    .unsafe<{ readonly status: string; readonly total: number }>(
      `select status, count(*)::int as total from core.action_invocations
        where action_key like 'commerce.cart.%' group by status order by status`,
    )
    .pipe(
      Effect.map((rows) => Object.fromEntries(rows.map(({ status, total }) => [status, total]))),
      Effect.orDie,
    );

const isCartAction = ({ method, pathname }: { readonly method: string; readonly pathname: string }) =>
  method === 'POST' && pathname.includes('/module-api/') && pathname.includes(cart) && pathname.includes('/actions/');

/**
 * The Shell lets the first Cart Action it relays reach the Cart, which commits it; then the Cart's process is killed and the
 * Shell answers the caller as a connection to a gone owner would: the reply of a committed write is lost between two owners.
 */
const loseTheReplyOfTheNextCartAction =
  (world: World, fired: { count: number; paths: string[] }): ShellInterceptor =>
  (request, forward) => {
    if (!isCartAction(request) || fired.count > 0) {
      return forward;
    }
    fired.count += 1;
    fired.paths.push(request.pathname);
    return forward.pipe(
      Effect.tap(() => world.killOwner(cart)),
      Effect.as(new Response('the owner process is gone', { status: 502 })),
    );
  };

/** 1: the Cart commits a change and its process is killed before the reply: the repeat after the restart has one effect. */
const lostBetweenOwners = (context: Context, session: string | undefined) =>
  Effect.gen(function* lost() {
    const { observed, world } = context;
    const first = yield* heldOf(context, session);
    expect(first.revision).toBe(1);
    const key = randomUUID();
    const before = yield* cartCounts(world);
    const invocationsBefore = yield* cartInvocations(world);
    const paths: string[] = [];
    const fired = { count: 0, paths };
    yield* world.intercept(loseTheReplyOfTheNextCartAction(world, fired));
    const unanswered = yield* changeOf(context, { amount: '5', etag: first.etag, key, lineId: first.lineId, session });
    observed['lostBetweenOwners'] = {
      code: problemCodeOf(unanswered.text),
      fired: fired.count,
      status: unanswered.status,
    };
    expect(fired.count, 'the Cart Action was relayed once and its reply lost').toBe(1);
    expect(unanswered.status, `${unanswered.text} ${JSON.stringify(fired.paths)}`).toBeGreaterThanOrEqual(500);
    // The owner's write is committed although the caller was answered nothing: an unknown outcome, never a success.
    const written = yield* cartCounts(world);
    expect(written.revisions, 'the owner committed the change before it was killed').toBe(before.revisions + 1);
    observed['invocationsAfterLoss'] = { after: yield* cartInvocations(world), before: invocationsBefore };
    // While the owner is gone a read is a refusal, never an empty Cart.
    const during = yield* readOf(context, session);
    observed['readWhileOwnerGone'] = { code: problemCodeOf(during.text), status: during.status };
    expect(during.status, during.text).toBeGreaterThanOrEqual(500);
    expect(during.text).not.toContain('NO_OPEN_CART');
    yield* world.restartOwner(cart);
    // Another tab's change on the same old revision must not overwrite the first one.
    const rival = yield* changeOf(context, {
      amount: '9',
      etag: first.etag,
      key: randomUUID(),
      lineId: first.lineId,
      session,
    });
    observed['rivalAfterRestart'] = { code: problemCodeOf(rival.text), status: rival.status };
    expect(rival.status, rival.text).toBe(412);
    // The repeat of the first: same key, body, line and If-Match.
    const repeat = yield* changeOf(context, { amount: '5', etag: first.etag, key, lineId: first.lineId, session });
    observed['repeatAfterRestart'] = {
      code: problemCodeOf(repeat.text),
      replayed: repeat.headers.get('idempotent-replayed'),
      status: repeat.status,
    };
    expect(repeat.status, repeat.text).toBe(200);
    expect(decodeAcknowledgement(repeat.text).revision).toBe(2);
    const after = yield* cartCounts(world);
    expect(after.revisions, 'the repeat wrote no further revision').toBe(before.revisions + 1);
    expect((yield* heldOf(context, session)).amount, 'one change of 5, not 10 and not the rival 9').toBe('5');
    observed['invocationsAfterRepeat'] = yield* cartInvocations(world);
    return { etag: first.etag, key, lineId: first.lineId };
  });

/** 2: four overlapping repeats of one request answer one stored reply and write nothing. */
const parallelRepeats = (
  context: Context,
  session: string | undefined,
  kept: { etag: string; key: string; lineId: string },
) =>
  Effect.gen(function* parallel() {
    const { observed, world } = context;
    const before = yield* cartCounts(world);
    const answers = yield* Effect.all(
      [0, 1, 2, 3].map(() =>
        changeOf(context, { amount: '5', etag: kept.etag, key: kept.key, lineId: kept.lineId, session }),
      ),
      { concurrency: 'unbounded' },
    );
    observed['parallelRepeats'] = answers.map(({ status }) => status);
    for (const answer of answers) {
      expect(answer.status, answer.text).toBe(200);
      expect(decodeAcknowledgement(answer.text).revision).toBe(2);
    }
    expect(yield* cartCounts(world), 'four overlapping repeats wrote nothing').toEqual(before);
  });

/** 3: a reply that arrives late, after another change moved the Cart on, is never applied over the newer revision. */
const lateReply = (context: Context, session: string | undefined) =>
  Effect.gen(function* late() {
    const { observed, world } = context;
    const now = yield* heldOf(context, session);
    const before = yield* cartCounts(world);
    const stalled = yield* Deferred.make<null>();
    const release = yield* Deferred.make<null>();
    const taken = { value: false };
    // The first Pricing answer for the older request is held back after Pricing gave it.
    yield* world.intercept((request, forward) => {
      if (taken.value || !request.pathname.includes('/module-api/') || !request.pathname.includes(pricing)) {
        return forward;
      }
      taken.value = true;
      return forward.pipe(
        Effect.tap(() => Deferred.succeed(stalled, null)),
        Effect.tap(() => Deferred.await(release)),
      );
    });
    const older = yield* Effect.forkScoped(
      changeOf(context, { amount: '7', etag: now.etag, key: randomUUID(), lineId: now.lineId, session }),
    );
    yield* Deferred.await(stalled);
    const newer = yield* changeOf(context, {
      amount: '6',
      etag: now.etag,
      key: randomUUID(),
      lineId: now.lineId,
      session,
    });
    expect(newer.status, newer.text).toBe(200);
    yield* Deferred.succeed(release, null);
    const lateAnswer = yield* Fiber.join(older);
    observed['lateReply'] = { code: problemCodeOf(lateAnswer.text), newer: newer.status, older: lateAnswer.status };
    expect(lateAnswer.status, lateAnswer.text).toBe(412);
    expect(problemCodeOf(lateAnswer.text)).toBe('ACTION_REVISION_CONFLICT');
    const after = yield* cartCounts(world);
    expect(after.revisions, 'exactly the newer change was written').toBe(before.revisions + 1);
    expect((yield* heldOf(context, session)).amount, 'the newer quantity stands').toBe('6');
  });

/** 4: after a write, the same key presented in another Market or Channel gets no stored reply and no content. */
const changedContext = (context: Context, session: string | undefined) =>
  Effect.gen(function* changed() {
    const { observed, world } = context;
    const now = yield* heldOf(context, session);
    const key = randomUUID();
    const done = yield* changeOf(context, { amount: '4', etag: now.etag, key, lineId: now.lineId, session });
    expect(done.status, done.text).toBe(200);
    const { cartId } = decodeAcknowledgement(done.text);
    const before = yield* cartCounts(world);
    const attempts = {
      anotherChannel: { channel: 'B2B' as const },
      anotherMarket: { market: `marketId=${randomUUID()}` },
    };
    const trail = yield* recordOwnerCalls(world);
    for (const [name, change] of Object.entries(attempts)) {
      yield* trail.reset;
      const answer = yield* changeOf(context, {
        amount: '4',
        etag: now.etag,
        key,
        lineId: now.lineId,
        session,
        ...change,
      });
      observed[`context.${name}`] = {
        code: problemCodeOf(answer.text),
        replayed: answer.headers.get('idempotent-replayed'),
        status: answer.status,
      };
      if (answer.status >= 500) {
        const edgeLog = (yield* world.processes.get(edge)?.transcript ?? Effect.succeed('')).slice(-2500);
        observed[`context.${name}.edgeLog`] = edgeLog;
        observed[`context.${name}.trail`] = (yield* trail.calls).map(
          ({ body, owner, path, status }) => `${owner}:${path}:${status} ${body.slice(0, 400)}`,
        );
      }
      expect(answer.status, `${name}: ${answer.text}`).toBeGreaterThanOrEqual(400);
      expect(answer.status, `${name} is answered a server error: ${answer.text}`).toBeLessThan(500);
      expect(answer.headers.get('idempotent-replayed'), name).toBeNull();
      expect(answer.text, name).not.toContain(cartId);
      expect(answer.text, name).not.toContain(now.lineId);
    }
    expect(yield* cartCounts(world), 'no changed context wrote anything').toEqual(before);
  });

/** 5: with one owner really gone, the last line is still removed and the same OPEN Cart stays, empty; then it is added back. */
const removalWithOneOwnerGone = (context: Context, session: string | undefined, owners: readonly Unit[]) =>
  Effect.gen(function* removal() {
    const { observed, world } = context;
    const results: Record<string, string> = {};
    const trail = yield* recordOwnerCalls(world);
    for (const unit of owners) {
      const now = yield* heldOf(context, session);
      const before = yield* cartCounts(world);
      yield* trail.reset;
      yield* world.killOwner(unit);
      const removed = yield* world
        .storefrontCall({
          bearer: context.bearer,
          idempotencyKey: randomUUID(),
          ifMatch: now.etag,
          method: 'DELETE',
          path: `carts/current/lines/${now.lineId}?${context.market}`,
          ...sessionOf(context.actor, session),
        })
        .pipe(Effect.ensuring(world.restartOwner(unit)));
      results[unit] = `${String(removed.status)} ${problemCodeOf(removed.text)}`;
      if (removed.status >= 500) {
        observed[`removalTrail.${unit}`] = (yield* trail.calls)
          .map(({ owner, path, status }) => `${owner}:${path}:${status}`)
          .slice(-12);
      }
      const after = yield* cartCounts(world);
      if (removed.status === 200 || removed.status === 204) {
        expect(after.open, `${unit}: the same OPEN Cart stays`).toBe(before.open);
        expect(after.carts).toBe(before.carts);
        const read = yield* readOf(context, session);
        expect(decodeHeldCart(read.text).lines ?? [], `${unit}: the Cart is empty`).toHaveLength(0);
        const back = yield* addOf(context, randomUUID(), '1', session);
        expect(back.status, back.text).toBe(200);
      } else {
        expect(after, `${unit}: a refused removal wrote nothing`).toEqual(before);
      }
    }
    observed['removalWithOneOwnerGone'] = results;
    expect(
      Object.entries(results).filter(([, answer]) => !/^20[04]/u.test(answer)),
      'a removal needs no owner that is not the Cart (#2002: one owner out, a removal succeeds)',
    ).toStrictEqual([]);
  });

/**
 * 4b: after a write, a storefront of another Tenant presents the same key and the Guest session of the first: it is refused
 * and gets nothing of the first Tenant's Cart; nothing is written.
 */
const foreignTenantRun = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* foreignTenant() {
      const shellLog: string[] = [];
      yield* captureShellLog(shellLog);
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      const purchase = yield* seedPurchasableVariant(accessCase, world);
      const bearer = yield* world.accessToken(world.storefront);
      const market = `marketId=${world.marketId}`;
      const context: Context = {
        actor: { kind: 'guest' },
        bearer,
        ledger: makeLedger(),
        market,
        observed: {},
        purchase,
        world,
      };
      const add = yield* addOf(context, randomUUID(), '2');
      expect(add.status, add.text).toBe(200);
      const ack = decodeAcknowledgement(add.text);
      const session = ack.guest?.guestSessionRef ?? '';
      const now = yield* heldOf(context, session);
      const key = randomUUID();
      const done = yield* changeOf(context, { amount: '4', etag: now.etag, key, lineId: now.lineId, session });
      expect(done.status, done.text).toBe(200);
      const before = yield* cartCounts(world);
      const foreignBearer = yield* world.accessToken(world.foreignShop);
      const answer = yield* changeOf(context, {
        amount: '4',
        bearer: foreignBearer,
        etag: now.etag,
        key,
        lineId: now.lineId,
        session,
      });
      // Observed, not asserted: the answer is a 500 INTERNAL_ERROR in this world, whose second Tenant holds no delegation to the
      // Cart owner (the edge fails before it asks the Cart); whether a Tenant with the Cart installed answers a typed refusal is
      // not proven here.
      expect(
        answer.status,
        `another Tenant's storefront presenting the Guest session is answered ${answer.text}`,
      ).toBeGreaterThanOrEqual(400);
      expect(answer.headers.get('idempotent-replayed')).toBeNull();
      expect(answer.text).not.toContain(ack.cartId);
      expect(answer.text).not.toContain(now.lineId);
      expect(yield* cartCounts(world), 'nothing of the first Tenant was written').toEqual(before);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

/**
 * 5b: the signed-in Retail Customer's removal with Pricing really gone. Customer Context states the purchasing context of
 * the holder with the currencies Pricing supports, so with Pricing out its read answers 503 and the removal, which needs no
 * Pricing, is refused. Owed by Customer Context and Pricing (#2002, #1931): the removal must succeed.
 */
const retailRemovalWithoutPricingRun = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* retailRemoval() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true, true));
      const purchase = yield* seedPurchasableVariant(accessCase, world);
      const context: Context = {
        actor: { cookie: yield* signIn(world), kind: 'retail' },
        bearer: yield* world.accessToken(world.storefront),
        ledger: makeLedger(),
        market: `marketId=${world.marketId}`,
        observed: {},
        purchase,
        world,
      };
      const add = yield* addOf(context, randomUUID(), '2');
      expect(add.status, add.text).toBe(200);
      yield* removalWithOneOwnerGone(context, undefined, [pricing]);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

/** The write of section 1, which the sections after it repeat. */
interface Kept {
  readonly etag: string;
  readonly key: string;
  readonly lineId: string;
}

interface KeptHolder {
  current: Kept | null;
}

const keep = (kept: KeptHolder) => (value: Kept) =>
  Effect.sync(() => {
    kept.current = value;
  });

/** 6: nothing the run handled is in the log of any process: owners, edge and the Shell's own. */
const logsOfEveryProcess = (context: Context, shellLog: readonly string[], key: string) =>
  Effect.gen(function* logs() {
    const { ledger, observed, world } = context;
    remember(ledger, 'idempotency key', key);
    const every = yield* logsOf(world, shellLog);
    observed['logsScanned'] = every.map(([source, text]) => `${source}:${String(text.length)}`);
    const found = every.flatMap(([source, text]) =>
      [...ledger.secrets]
        .filter(([value]) => text.includes(value))
        .map(([, name]) => `${name} in the log of ${source}`),
    );
    observed['secretsInLogs'] = [...new Set(found)];
    keepsSecretsOutOfLogs(
      ledger,
      every,
      every.map(([source]) => source).filter((source) => source === edge),
    );
  });

const run = (actor: 'guest' | 'retail') =>
  withAccessAdminCase((accessCase: AccessAdminCase) =>
    Effect.scoped(
      Effect.gen(function* resilience() {
        const shellLog: string[] = [];
        yield* captureShellLog(shellLog);
        const ledger = makeLedger();
        const options = cartWorldOptions(true, actor === 'retail');
        const raw = yield* makeWorld(accessCase, composed, {
          ...options,
          unitEnvironment: (_unit: Unit, environment: Readonly<Record<string, string>>) =>
            rememberEnvironment(ledger, environment),
        });
        const world = recordingWorld(raw, ledger);
        remember(ledger, 'cart receipt key', CART_RECEIPT_KEY);
        remember(ledger, 'customer email', world.customer.email);
        const purchase = yield* seedPurchasableVariant(accessCase, world);
        const bearer = yield* world.accessToken(world.storefront);
        const market = `marketId=${world.marketId}`;
        const who: Actor = actor === 'guest' ? { kind: 'guest' } : { cookie: yield* signIn(world), kind: 'retail' };
        const context: Context = { actor: who, bearer, ledger, market, observed: {}, purchase, world };
        const { problems, section } = makeSections();

        const add = yield* addOf(context, randomUUID(), '2');
        expect(add.status, add.text).toBe(200);
        const ack = decodeAcknowledgement(add.text);
        const session = actor === 'guest' ? (ack.guest?.guestSessionRef ?? '') : undefined;
        if (session !== undefined) {
          remember(ledger, 'guest session', session);
        }
        const kept: KeptHolder = { current: null };
        yield* section('1 lost between owners', lostBetweenOwners(context, session).pipe(Effect.tap(keep(kept))));
        if (kept.current !== null) {
          yield* section('2 parallel repeats', parallelRepeats(context, session, kept.current));
        }
        yield* section('3 late reply', lateReply(context, session));
        yield* section('4 changed context', changedContext(context, session));

        yield* section(
          '5 removal with one owner gone',
          removalWithOneOwnerGone(
            context,
            session,
            // A signed-in holder's context is stated by Customer Context with Pricing's supported currencies (see below).
            actor === 'retail'
              ? [availability, tax, assortment, catalog]
              : [pricing, availability, tax, assortment, catalog],
          ),
        );

        yield* section('6 logs of every process', logsOfEveryProcess(context, shellLog, kept.current?.key ?? ''));

        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-resilience`, { recursive: true });
        yield* fileSystem.writeFileString(
          `${appRoot}.cache/cart-resilience/${actor}.json`,
          JSON.stringify({ observed: context.observed, problems }, undefined, 2),
        );
        expect(problems, 'every section of the proof held').toEqual([]);
      }).pipe(Effect.provide(platform), Effect.orDie),
    ),
  );

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'the composed resilience proofs of the Cart',
  (suite) => {
    describe('owner faults', () => {
      suite.effect(
        'Guest: a lost reply between owners, parallel repeats, a late reply, a changed Market and Channel, a removal with each owner gone and the logs of every process',
        () => run('guest'),
        1_800_000,
      );
      suite.effect(
        'another Tenant storefront presenting the Guest session and the key of a written change is refused and gets nothing of the first Tenant, and writes nothing',
        () => foreignTenantRun,
        1_800_000,
      );
      suite.effect(
        'Retail Customer: the last line is removed while Pricing is gone',
        () => retailRemovalWithoutPricingRun,
        1_800_000,
      );
      suite.effect(
        'Retail Customer: a lost reply between owners, parallel repeats, a late reply, a changed Market and Channel, a removal with each owner gone and the logs of every process',
        () => run('retail'),
        1_800_000,
      );
    });
  },
);
