import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer, Metric, Schema } from 'effect';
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
  ageCart,
  ageRecordedInvocation,
  cacheFacts,
  cartCounts,
  decodeAcknowledgement,
  decodeHeldCart,
  isSharedCacheable,
  keysOf,
  makeSections,
  problemCodeOf,
  protectedValuesOf,
  recordOwnerCalls,
  seedPurchasableVariant,
} from '../support/cart-visibility-world.ts';
import type { Observed, Purchasable } from '../support/cart-visibility-world.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import {
  captureShellLog,
  keepsSecretsOutOfLogs,
  keepsSecretsOutOfTelemetry,
  logOf,
  logsOf,
  makeLedger,
  recordingWorld,
  remember,
  rememberAccessToken,
  rememberingEnvironment,
} from '../support/commerce-storefront-evidence.ts';
import type { Ledger } from '../support/commerce-storefront-evidence.ts';
import { cart, edge, makeWorld } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * E29 Cart visibility, restore and idempotency proofs, Guest part (#1979, #1980, #1977, #1973; #1906): the production
 * Shell, the real D24 edge, Commerce Cart, Customer Context, Assortment, Availability, Pricing, TAX and Payment Terms as
 * real processes over one case database, with one Guest visitor that holds a Cart and one that does not.
 *
 * What each section observed is written to `.cache/cart-visibility/guest.json`. Real: every call (Shell, D24, owners,
 * PostgreSQL, SpiceDB). Substituted: the owner seeds (SQL), the exact-seconds ageing of a Cart and of a recorded Action
 * invocation (SQL on the owners' own tables, as the Cart's harness does), and the expiry of a Guest session (SQL on Customer
 * Context's table). The Shell runs in the suite's own process: its log is the console, captured.
 * Known defects are asserted as observed and listed in `defects`: the day they are fixed the assertion names them (#1973 is
 * fixed: the lost-reply retries are asserted as the stored reply and the lost-reply suites prove them in full).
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
const IDENTIFIER = /[0-9a-f]{8}-[0-9a-f-]{27}/gu;
const SEVEN_DAYS = 7 * 86_400;

interface Context {
  readonly bearer: string;
  readonly current: string;
  readonly defects: string[];
  readonly ledger: Ledger;
  readonly lines: string;
  readonly market: string;
  readonly observed: Observed;
  readonly purchase: Purchasable;
  readonly trail: Effect.Success<ReturnType<typeof recordOwnerCalls>>;
  readonly world: World;
}

/** A visitor that holds a Cart: its first answer, its continuity and what the first read of it showed. */
interface Visitor {
  readonly cartId: string;
  readonly etag: string;
  readonly key: string;
  readonly lineId: string;
  readonly session: string;
}

const ownerCallsOf = (context: Context) =>
  context.trail.calls.pipe(Effect.map((calls) => calls.map(({ owner, path, status }) => `${owner}:${path}:${status}`)));

const readOf = (context: Context, session?: string) =>
  context.world.storefrontCall({ bearer: context.bearer, guestSession: session, path: context.current });

/** 1 and 2: PREPARE answers an acknowledgement only; READ gives content with the continuity and nothing without it. */
const prepareAndRead = (context: Context) =>
  Effect.gen(function* prepared() {
    const { bearer, lines, observed, purchase, trail, world } = context;
    const key = randomUUID();
    const add = yield* world.storefrontCall({
      bearer,
      body: addBodyOf(purchase, '2'),
      idempotencyKey: key,
      path: lines,
    });
    expect(add.status, add.text).toBe(200);
    const ack = decodeAcknowledgement(add.text);
    const session = ack.guest?.guestSessionRef ?? '';
    expect(session).toMatch(/^ccc:guest-session:/u);
    remember(context.ledger, 'guest session ref A', session);
    remember(context.ledger, 'guest session id A', session.replace(GUEST_REF_PREFIX, ''));
    for (const value of protectedValuesOf(yield* trail.calls)) {
      remember(context.ledger, 'owner receipt, context or evidence reference', value);
    }
    expect(keysOf(add.text)).toEqual(['cartId', 'guest', 'outcome', 'revision']);
    observed['prepareAnswer'] = { keys: [...keysOf(add.text)], ...cacheFacts(add) };
    expect(isSharedCacheable(add), 'the add answer is not storable by a shared cache').toBe(false);

    const read = yield* readOf(context, session);
    const held = decodeHeldCart(read.text);
    expect({ lines: held.lines?.length, quantity: held.lines?.[0]?.quantity.amount, state: held.state }).toEqual({
      lines: 1,
      quantity: '2',
      state: 'OPEN_CART',
    });
    expect(read.headers.get('etag'), 'the read states its revision').toBeTruthy();
    expect(isSharedCacheable(read), 'a Cart read is not storable by a shared cache').toBe(false);
    observed['readWithContinuity'] = { status: read.status, ...cacheFacts(read) };
    const lineId = held.lines?.[0]?.lineId ?? '';
    remember(context.ledger, 'line id A', lineId);
    const bare = yield* readOf(context);
    expect({ status: bare.status, text: bare.text }).toMatchObject({ status: 200, text: '{"state":"NO_OPEN_CART"}' });
    expect(isSharedCacheable(bare)).toBe(false);
    const forged = yield* readOf(context, `${GUEST_REF_PREFIX}${randomUUID()}`);
    observed['readWithForgedContinuity'] = { status: forged.status, text: forged.text, ...cacheFacts(forged) };
    expect(forged.text).not.toContain(ack.cartId);
    expect(forged.text).not.toContain(lineId);
    expect(isSharedCacheable(forged)).toBe(false);
    return { cartId: ack.cartId, etag: read.headers.get('etag') ?? '', key, lineId, session } satisfies Visitor;
  });

/** 3: another visitor holds a Cart of its own; A's line and A's Cart are unfound for it exactly as nonexistent ones are. */
const foreignVisitor = (context: Context, visitorA: Visitor) =>
  Effect.gen(function* foreign() {
    const { bearer, lines, market, observed, purchase, world } = context;
    const add = yield* world.storefrontCall({
      bearer,
      body: addBodyOf(purchase, '1'),
      idempotencyKey: randomUUID(),
      path: lines,
    });
    expect(add.status, add.text).toBe(200);
    const ack = decodeAcknowledgement(add.text);
    const session = ack.guest?.guestSessionRef ?? '';
    remember(context.ledger, 'guest session ref B', session);
    expect(ack.cartId).not.toBe(visitorA.cartId);
    const read = yield* readOf(context, session);
    const held = decodeHeldCart(read.text);
    expect({ cartIsOwn: held.cartId === ack.cartId, quantity: held.lines?.[0]?.quantity.amount }).toEqual({
      cartIsOwn: true,
      quantity: '1',
    });
    expect(read.text).not.toContain(visitorA.cartId);
    expect(read.text).not.toContain(visitorA.lineId);
    const lineId = held.lines?.[0]?.lineId ?? '';
    const etag = read.headers.get('etag') ?? '';
    const changeOf = (target: string) =>
      world.storefrontCall({
        bearer,
        body: { quantity: { amount: '4', unitId: purchase.unitId } },
        guestSession: session,
        idempotencyKey: randomUUID(),
        ifMatch: etag,
        method: 'PATCH',
        path: `carts/current/lines/${target}?${market}`,
      });
    const foreignLine = yield* changeOf(visitorA.lineId);
    const unknownLine = yield* changeOf(randomUUID());
    expect(foreignLine.status).toBe(unknownLine.status);
    expect(foreignLine.status, foreignLine.text).toBeGreaterThanOrEqual(400);
    expect(foreignLine.text.replaceAll(IDENTIFIER, '<id>')).toBe(unknownLine.text.replaceAll(IDENTIFIER, '<id>'));
    expect(foreignLine.text).not.toContain(visitorA.cartId);
    expect(foreignLine.headers.get('cache-control')).toBe('no-store');
    expect(foreignLine.headers.get('etag')).toBeNull();
    context.observed['foreignVersusUnknownLine'] = {
      foreign: { code: problemCodeOf(foreignLine.text), status: foreignLine.status },
      unknown: { code: problemCodeOf(unknownLine.text), status: unknownLine.status },
    };
    expect((yield* readOf(context, visitorA.session)).text).toContain('"amount":"2"');
    observed['visitorBHoldsOwnCart'] = true;
    return { cartId: ack.cartId, etag, key: '', lineId, session } satisfies Visitor;
  });

/** 4: idempotency at D24: 428 without a key, 428 without If-Match, 412 on a stale one, 422 on another body, the lost-reply retry. */
const idempotencyAtD24 = (context: Context, visitorA: Visitor) =>
  Effect.gen(function* idempotent() {
    const { bearer, lines, market, observed, purchase, trail, world } = context;
    const noKey = yield* world.storefrontCall({ bearer, body: addBodyOf(purchase, '2'), path: lines });
    expect(noKey.status, noKey.text).toBe(428);
    expect(problemCodeOf(noKey.text)).toBe('ACTION_IDEMPOTENCY_KEY_REQUIRED');
    const patch = (init: {
      readonly amount: string;
      readonly ifMatch?: string;
      readonly key: string;
      readonly lineId: string;
    }) =>
      world.storefrontCall({
        bearer,
        body: { quantity: { amount: init.amount, unitId: purchase.unitId } },
        guestSession: visitorA.session,
        idempotencyKey: init.key,
        ifMatch: init.ifMatch,
        method: 'PATCH',
        path: `carts/current/lines/${init.lineId}?${market}`,
      });
    const original = { lineId: visitorA.lineId };
    const noMatch = yield* patch({ amount: '3', key: randomUUID(), ...original });
    expect(noMatch.status, noMatch.text).toBe(428);
    expect(problemCodeOf(noMatch.text)).toBe('ACTION_REVISION_REQUIRED');
    const keyChange = randomUUID();
    const changed = yield* patch({ amount: '3', ifMatch: visitorA.etag, key: keyChange, ...original });
    expect(changed.status, changed.text).toBe(200);
    // The first etag is now behind: a new intent on it is the 412.
    const stale = yield* patch({ amount: '5', ifMatch: visitorA.etag, key: randomUUID(), ...original });
    expect(stale.status, stale.text).toBe(412);
    expect(problemCodeOf(stale.text)).toBe('ACTION_REVISION_CONFLICT');
    // A change replaces the line (a new line id): the caller reads again and holds the Cart as it is now.
    const readNow = yield* readOf(context, visitorA.session);
    const lineNow = decodeHeldCart(readNow.text).lines?.[0]?.lineId ?? '';
    observed['lineIdAfterChange'] = { replaced: lineNow !== visitorA.lineId };
    // The same key with another body, at the Cart as it is now, is the 422 conflict and nothing is written.
    yield* trail.reset;
    const conflict = yield* patch({
      amount: '9',
      ifMatch: readNow.headers.get('etag') ?? '',
      key: keyChange,
      lineId: lineNow,
    });
    observed['conflictOwnerCalls'] = [...(yield* ownerCallsOf(context))];
    expect(conflict.status, conflict.text).toBe(422);
    expect(problemCodeOf(conflict.text)).toBe('ACTION_IDEMPOTENCY_CONFLICT');
    expect(decodeHeldCart((yield* readOf(context, visitorA.session)).text)).toMatchObject({ revision: 2 });
    // The lost-reply retry repeats key, body, line and the ORIGINAL If-Match although the Cart has moved on (#1973): the
    // Cart's record of the key is looked up before the new change is judged, and the Action answers the stored reply.
    yield* trail.reset;
    const repeated = yield* patch({ amount: '3', ifMatch: visitorA.etag, key: keyChange, ...original });
    observed['repeatWithOriginalIfMatch'] = {
      calls: [...(yield* ownerCallsOf(context))],
      code: problemCodeOf(repeated.text),
      status: repeated.status,
    };
    expect(
      decodeHeldCart((yield* readOf(context, visitorA.session)).text),
      'the repeat wrote no revision',
    ).toMatchObject({
      revision: 2,
    });
    expect(repeated.status, repeated.text).toBe(200);
    expect(repeated.headers.get('idempotent-replayed')).toBe('true');
    expect(decodeAcknowledgement(repeated.text)).toMatchObject({ revision: 2 });
    for (const refusal of [noKey, noMatch, stale, conflict]) {
      expect(refusal.headers.get('cache-control')).toBe('no-store');
      expect(refusal.headers.get('etag')).toBeNull();
      expect(refusal.headers.get('set-cookie')).toBeNull();
    }
    observed['idempotencyAtD24'] = {
      conflict: conflict.status,
      missingIfMatch: noMatch.status,
      missingKey: noKey.status,
      staleIfMatch: stale.status,
    };
    observed['replayHeaders'] = {
      repeatedChange: cacheFacts(repeated),
      replayedFlag: repeated.headers.get('idempotent-replayed'),
    };
    expect(isSharedCacheable(repeated), 'a replayed reply is not storable by a shared cache').toBe(false);
  });

/** 4b: the lost reply of a removal: the same key, the same line, the original If-Match, after the line is gone. */
const removalRetry = (context: Context, visitorB: Visitor) =>
  Effect.gen(function* removing() {
    const { bearer, market, observed, world } = context;
    const keyRemove = randomUUID();
    const remove = () =>
      world.storefrontCall({
        bearer,
        guestSession: visitorB.session,
        idempotencyKey: keyRemove,
        ifMatch: visitorB.etag,
        method: 'DELETE',
        path: `carts/current/lines/${visitorB.lineId}?${market}`,
      });
    const first = yield* remove();
    expect(first.status, first.text).toBe(204);
    const retry = yield* remove();
    observed['removeRetryAfterEffect'] = {
      code: problemCodeOf(retry.text),
      replayed: retry.headers.get('idempotent-replayed'),
      status: retry.status,
    };
    expect(retry.headers.get('cache-control')).toBe('no-store');
    expect(retry.text).not.toContain(visitorB.cartId);
    expect(retry.status, retry.text).toBe(204);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
  });

/** 5: a retry of the first add after later changes: the stored reply, no further revision; the seven-day window. */
const replayWindow = (context: Context, visitorA: Visitor) =>
  Effect.gen(function* windowed() {
    const { bearer, lines, observed, purchase, world } = context;
    const replayAdd = () =>
      world.storefrontCall({ bearer, body: addBodyOf(purchase, '2'), idempotencyKey: visitorA.key, path: lines });
    const replay = yield* replayAdd();
    expect(replay.status, replay.text).toBe(200);
    expect(decodeAcknowledgement(replay.text)).toMatchObject({
      cartId: visitorA.cartId,
      outcome: 'CREATED',
      revision: 1,
    });
    expect(isSharedCacheable(replay)).toBe(false);
    expect(decodeHeldCart((yield* readOf(context, visitorA.session)).text)).toMatchObject({ revision: 2 });
    const revisionsBefore = (yield* cartCounts(world)).revisions;
    const inside = yield* ageRecordedInvocation(world, { idempotencyKey: visitorA.key, seconds: SEVEN_DAYS - 120 });
    observed['recordedAddInvocations'] = inside;
    expect(inside, 'a recorded add invocation exists to age').toBeGreaterThan(0);
    const stillInside = yield* replayAdd();
    expect(stillInside.status, stillInside.text).toBe(200);
    expect(decodeAcknowledgement(stillInside.text).cartId).toBe(visitorA.cartId);
    yield* ageRecordedInvocation(world, { idempotencyKey: visitorA.key, seconds: SEVEN_DAYS + 120 });
    const outside = yield* replayAdd();
    observed['replayPastSevenDays'] = {
      code: problemCodeOf(outside.text),
      status: outside.status,
      text: outside.text,
    };
    expect(outside.status, outside.text).toBe(409);
    expect(problemCodeOf(outside.text)).toBe('ACTION_ALREADY_COMMITTED');
    expect(outside.text).not.toContain(visitorA.cartId);
    expect(outside.text).not.toContain(visitorA.session);
    expect(outside.headers.get('cache-control')).toBe('no-store');
    // A recorded invocation without an available body (inside the window) is the same typed answer, never a guess.
    yield* ageRecordedInvocation(world, { dropBody: true, idempotencyKey: visitorA.key, seconds: 60 });
    const bodiless = yield* replayAdd();
    observed['replayWithoutBody'] = { code: problemCodeOf(bodiless.text), status: bodiless.status };
    expect(bodiless.status, bodiless.text).toBe(409);
    expect(problemCodeOf(bodiless.text)).toBe('ACTION_ALREADY_COMMITTED');
    expect(
      (yield* cartCounts(world)).revisions,
      'neither the replays inside the window nor the refused ones wrote a revision',
    ).toBe(revisionsBefore);
  });

/** 6: restore: a second device with the continuity gets the same Cart and the exact quantity; none without it; expiry. */
const restore = (context: Context, visitorA: Visitor) =>
  Effect.gen(function* restoring() {
    const { observed, world } = context;
    const secondDevice = yield* readOf(context, visitorA.session);
    expect(decodeHeldCart(secondDevice.text)).toMatchObject({
      cartId: visitorA.cartId,
      lines: [{ quantity: { amount: '3' } }],
      revision: 2,
      state: 'OPEN_CART',
    });
    expect((yield* readOf(context)).text).toBe('{"state":"NO_OPEN_CART"}');
    // Expiry: shortly inside the boundary the Cart is still restorable; past it the read gives no content and says only
    // that the Cart expired (CART_EXPIRED, #1977).
    yield* ageCart(world, { cartId: visitorA.cartId, daysAgo: 30, extraSeconds: -60, revision: 2 });
    expect(decodeHeldCart((yield* readOf(context, visitorA.session)).text).state).toBe('OPEN_CART');
    yield* ageCart(world, { cartId: visitorA.cartId, daysAgo: 31, revision: 2 });
    const expired = yield* readOf(context, visitorA.session);
    observed['readAfterExpiry'] = { status: expired.status, text: expired.text };
    expect({ status: expired.status, text: expired.text }).toMatchObject({
      status: 200,
      text: '{"state":"CART_EXPIRED"}',
    });
  });

/** 7: a Guest session that Customer Context no longer holds current gives no content (the continuity is the right). */
const expiredContinuity = (context: Context, visitorB: Visitor, accessCase: AccessAdminCase) =>
  Effect.gen(function* expiring() {
    yield* accessCase.admin
      .unsafe(
        `update commerce_customer_context.guest_sessions set expires_at = now() - interval '1 second'
         where guest_session_id = '${visitorB.session.replace(GUEST_REF_PREFIX, '')}'`,
      )
      .pipe(Effect.orDie);
    const lost = yield* readOf(context, visitorB.session);
    context.observed['readWithExpiredGuestSession'] = { status: lost.status, text: lost.text };
    expect(lost.text).not.toContain(visitorB.cartId);
    expect(lost.text).not.toContain(visitorB.lineId);
    expect(isSharedCacheable(lost)).toBe(false);
  });

const DiagnosticRows = Schema.Array(
  Schema.Struct({
    classification: Schema.String,
    effect_identity: Schema.String,
    request_ref: Schema.String,
  }),
);

/** 9: one effect behind two correlation ids is one accepted diagnostic record of the Cart, and no protected value is in any. */
const oneEffectTwoCorrelations = (context: Context) =>
  Effect.gen(function* correlated() {
    const { bearer, lines, observed, purchase, world } = context;
    const key = randomUUID();
    const send = (correlationId: string) =>
      world.storefrontCall({ bearer, body: addBodyOf(purchase, '1'), correlationId, idempotencyKey: key, path: lines });
    const first = yield* send('visibility-corr-one');
    expect(first.status, first.text).toBe(200);
    const second = yield* send('visibility-corr-two');
    expect(second.status, second.text).toBe(200);
    expect(decodeAcknowledgement(second.text).cartId).toBe(decodeAcknowledgement(first.text).cartId);
    const rows = yield* world.accessCase.admin
      .unsafe(
        `select classification, coalesce(effect_identity::text, '') as effect_identity, request_ref from commerce_cart.cart_diagnostic_records
         where tenant_id = '${world.tenantA}' and request_ref in ('visibility-corr-one', 'visibility-corr-two')
         order by observed_at`,
      )
      .pipe(Effect.orDie);
    const records = yield* Schema.decodeUnknownEffect(DiagnosticRows)(rows).pipe(Effect.orDie);
    observed['diagnosticRowsOfTwoRequests'] = records.map(
      ({ classification, effect_identity: effect, request_ref: request }) => ({
        classification,
        effectRecorded: effect !== '',
        request,
      }),
    );
    const accepted = records.filter(({ classification }) => classification === 'ACCEPTED');
    expect(accepted, 'one effect is one accepted diagnostic record, whatever the correlation ids').toHaveLength(1);
    expect(new Set(accepted.map(({ effect_identity: effect }) => effect)).size).toBe(1);
  });

/** Every stored diagnostic record of the Tenant, as text, to be scanned for protected values. */
const storedDiagnostics = (world: World) =>
  world.accessCase.admin
    .unsafe<{ readonly record: string }>(
      `select to_jsonb(r)::text as record from commerce_cart.cart_diagnostic_records r where tenant_id = '${world.tenantA}'`,
    )
    .pipe(
      Effect.map((rows) => rows.map(({ record }) => record).join('\n')),
      Effect.orDie,
    );

const STORED_DIAGNOSTICS = 'cart diagnostic records';
const CART_PRICE_FIELD = /"?(?:unitPrice|lineTotal|total)"?\s*[:=]/u;
const LOG_RECORD_START = /^(?=\[\d{2}:\d{2}:\d{2}\.\d{3}\] )/mu;

/** 8: redaction: nothing protected is in any log of any process, in the Shell's log, or in its metrics. */
const redaction = (context: Context, visitorA: Visitor, shellLog: readonly string[]) =>
  Effect.gen(function* redacted() {
    const { ledger, observed, purchase, world } = context;
    const logs = [...(yield* logsOf(world, shellLog)), [STORED_DIAGNOSTICS, yield* storedDiagnostics(world)] as const];
    const found: string[] = [];
    for (const [value, name] of ledger.secrets) {
      for (const [source, text] of logs) {
        if (text.includes(value)) {
          found.push(`${name} in the log of ${source}`);
        }
      }
    }
    // The Cart's reference of a Cart is no secret; the Cart's own diagnostic record names it by design (#1980), no other record may.
    for (const [source, text] of logs.filter(([name]) => name !== STORED_DIAGNOSTICS)) {
      const carrying = text
        .split(LOG_RECORD_START)
        .filter((entry) => entry.includes(visitorA.cartId) && !entry.includes('commerce.cart.diagnostic'));
      if (carrying.length > 0) {
        found.push(`cart id A outside the Cart's diagnostic record, in the log of ${source}`);
      }
    }
    observed['protectedValuesChecked'] = ledger.secrets.size;
    observed['logLeaks'] = [...new Set(found)];
    expect([...new Set(found)].join('; '), 'a protected value in a log').toBe('');
    keepsSecretsOutOfLogs(ledger, logs, [edge, cart]);
    keepsSecretsOutOfTelemetry(ledger, JSON.stringify(yield* Metric.snapshot));
    for (const [source, text] of logs.filter(([name]) => [edge, cart, 'shell'].includes(name))) {
      expect(text, `${source} states no price or amount of the Cart`).not.toMatch(CART_PRICE_FIELD);
      expect(text, `${source} states no Product of the Cart`).not.toContain(purchase.productId);
      expect(text).not.toContain(purchase.variantId);
    }
    observed['logBytes'] = Object.fromEntries(logs.map(([source, text]) => [source, text.length]));
    observed['edgeLogHasRequestRecords'] = logOf(logs, edge).includes('Commerce storefront request');
  });

const guestVisibility = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* guest() {
      const shellLog: string[] = [];
      yield* captureShellLog(shellLog);
      const ledger = makeLedger();
      const plain = yield* makeWorld(accessCase, composed, {
        ...cartWorldOptions(true),
        unitEnvironment: rememberingEnvironment(ledger),
      });
      const world = recordingWorld(plain, ledger);
      const purchase = yield* seedPurchasableVariant(accessCase, world);
      const bearer = yield* world.accessToken(world.storefront);
      rememberAccessToken(ledger, bearer);
      const market = `marketId=${world.marketId}`;
      const { problems, section } = makeSections();
      const context: Context = {
        bearer,
        current: `carts/current?${market}`,
        defects: [],
        ledger,
        lines: `carts/current/lines?${market}`,
        market,
        observed: {},
        purchase,
        trail: yield* recordOwnerCalls(world),
        world,
      };

      // 1 to 3 are the base of everything after them: a failure there ends the proof.
      const visitorA = yield* prepareAndRead(context);
      const visitorB = yield* foreignVisitor(context, visitorA);
      yield* section('4 idempotency at D24', idempotencyAtD24(context, visitorA));
      yield* section('4b removal retry', removalRetry(context, visitorB));
      yield* section('5 replay window', replayWindow(context, visitorA));
      yield* section('6 restore', restore(context, visitorA));
      yield* section('7 expired continuity', expiredContinuity(context, visitorB, accessCase));
      yield* section('9 one effect, two correlation ids', oneEffectTwoCorrelations(context));
      yield* section('8 redaction', redaction(context, visitorA, shellLog));

      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-visibility`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-visibility/guest.json`,
        JSON.stringify({ defects: context.defects, observed: context.observed, problems }, undefined, 2),
      );
      expect(problems, 'every section of the proof held').toEqual([]);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'the composed Cart visibility proofs, Guest',
  (suite) => {
    describe('Guest', () => {
      suite.effect(
        'discloses by the read and prepare matrix, replays safely, restores by continuity, maps the idempotency refusals and logs nothing protected',
        () => guestVisibility,
        1_800_000,
      );
    });
  },
);
