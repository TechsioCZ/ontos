import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Deferred, Effect, Layer, Metric, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontRetailAddressBookAddResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/retail-address-book.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { PORTAL_PASSWORD, seedPortalAccount, seedRetailProfile } from '../support/commerce-storefront-customer.ts';
import { expectCatalogued } from '../support/commerce-storefront-problems.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  assortment,
  catalog,
  customerContext,
  diagnostics,
  during,
  edge,
  expectProducts,
  isOwnerCall,
  makeWorld,
  nothingShared,
  productRequests,
  registry,
  send,
  signIn,
  storefrontCorrelationId,
  unavailableOwner,
  uuid,
  withRouteDeadline,
} from '../support/commerce-storefront-world.ts';
import type { Answer, ShellInterceptor, Unit, World } from '../support/commerce-storefront-world.ts';
import {
  captureShellLog,
  entriesOf,
  expectOwnersCalled,
  expectServedReads,
  expectsPathIdentifierToBeCaught,
  keepsSecretsOutOfLogs,
  keepsSecretsOutOfTelemetry,
  logOf,
  logsOf,
  makeLedger,
  remember,
  rememberAccessToken,
  rememberClient,
  rememberEnvironment,
  rememberGuestCookie,
  recordsOf,
  rememberSession,
  seen,
} from '../support/commerce-storefront-evidence.ts';
import type { Ledger } from '../support/commerce-storefront-evidence.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * Diagnostics, privacy, customer-owner outages and bounds of the composed Commerce Storefront API (#1425, #1426; #1427
 * rows SEC-01, SEC-02, RD-06, RD-08, RD-09, RD-10). One run collects everything every process logs; the last step reads
 * it back: each followed request is found again, and no credential or personal value is in any of it.
 */

const DEADLINE_ROUTE = 'retail-profile.address-defaults.read';
const PROVOKED_DEADLINE_MILLIS = 20_000;
const IN_FLIGHT_LIMIT = 2;

const AddedSchema = Schema.fromJsonString(StorefrontRetailAddressBookAddResponseSchema);
const LimitsSchema = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Struct({ maxBodyBytes: Schema.Number, maxOwnerAttempts: Schema.Number })),
);

const expectStatus = Effect.fn(function* expectStatus(world: World, answer: Answer, status: number) {
  const log =
    answer.status === status
      ? ''
      : `${status} expected, got ${answer.status}: ${answer.text}\n${yield* diagnostics(world)}`;
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
});

const accessTokenOf = Effect.fn(function* accessTokenOf(
  world: World,
  ledger: Ledger,
  client: World['storefront'] = world.storefront,
) {
  const bearer = yield* world.accessToken(client);
  rememberAccessToken(ledger, bearer);
  rememberClient(ledger, client);
  return bearer;
});

interface Trace {
  readonly correlationId?: string;
  readonly traceparent?: string;
}

/** One person with a bound profile whose saved address carries markers found nowhere else. */
const seedShopper = Effect.fn(function* seedShopper(world: World, ledger: Ledger, marker: string) {
  const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
  const account = yield* seedPortalAccount(world.accessCase, scope);
  const profile = yield* seedRetailProfile(world.accessCase, scope, account.principalId, account);
  const bearer = yield* accessTokenOf(world, ledger);
  const cookie = yield* signIn(world, account.email);
  rememberSession(ledger, cookie);
  remember(ledger, 'customer e-mail', account.email);
  // The profile is in the path of every route of this person: no log of any process may state it.
  remember(ledger, 'retail profile id', profile.profileId);
  remember(ledger, 'retail profile party id', profile.partyId);
  const postal = {
    addressLine1: `Soukroma-${marker} 12`,
    city: `Mesto-${marker}`,
    countryCode: 'CZ',
    postalCode: '11000',
  };
  const label = `Stitek-${marker}`;
  for (const [name, value] of [
    ['address line', postal.addressLine1],
    ['city', postal.city],
    ['label', label],
  ] as const) {
    remember(ledger, name, value);
  }
  const base = `retail-profiles/${profile.profileId}`;
  const change = (
    path: string,
    body: Schema.JsonObject,
    idempotencyKey: string,
    trace: Trace = {},
    revision?: { readonly ifMatch: string; readonly method: 'PATCH' },
  ) =>
    world
      .storefrontCall({
        bearer,
        body,
        cookie,
        idempotencyKey,
        ifMatch: revision?.ifMatch,
        method: revision?.method ?? 'POST',
        path: `${base}/${path}`,
        ...trace,
      })
      .pipe(Effect.map((answer) => seen(ledger, answer)));
  const read = (path = '', trace: Trace = {}) =>
    world
      .storefrontCall({ bearer, cookie, path: `${base}${path}`, ...trace })
      .pipe(Effect.map((answer) => seen(ledger, answer)));
  const added = yield* change('addresses', { label, postalAddress: postal, purposes: ['DELIVERY'] }, `seed-${marker}`);
  yield* expectStatus(world, added, 201);
  const { addressId } = (yield* Schema.decodeUnknownEffect(AddedSchema)(added.text)).address;
  return { account, addressId, bearer, change, cookie, label, marker, postal, profile, read };
});

type Shopper = Effect.Success<ReturnType<typeof seedShopper>>;

const addressBody = (shopper: Shopper, suffix: string) => ({
  label: `${shopper.label}-${suffix}`,
  postalAddress: { ...shopper.postal, addressLine1: `${shopper.postal.addressLine1}${suffix}` },
  purposes: ['DELIVERY'],
});

const savedAddresses = (world: World, shopper: Shopper) =>
  world.accessCase.admin
    .unsafe<{ readonly total: number }>(
      `select count(*)::int as total from commerce_customer_context.saved_addresses
       where tenant_id = '${world.tenantA}' and customer_profile_id = '${shopper.profile.profileId}'`,
    )
    .pipe(
      Effect.map(([row]) => row?.total ?? -1),
      Effect.orDie,
    );

/**
 * What one request costs: the credential exchanges the edge makes with its own module key, which its attempt budget
 * bounds, and every owner call the Shell relays for it, the owners' own calls to each other included.
 */
const callsOf = Effect.fn(function* callsOf<Failure, Requirements>(
  world: World,
  request: Effect.Effect<Answer, Failure, Requirements>,
) {
  const calls: string[] = [];
  const edgeAttempts: string[] = [];
  const answer = yield* during(
    world,
    (call, forward) => {
      calls.push(call.pathname);
      if (call.headers.get('x-api-key') === world.edgeModule.secret) {
        edgeAttempts.push(call.pathname);
      }
      return forward;
    },
    request,
  );
  return { answer, calls, edgeAttempts };
});

interface Followed extends Required<Trace> {
  readonly name: string;
}

const follow = Effect.fn(function* follow(name: string) {
  const id = yield* uuid;
  const hex = id.replaceAll('-', '');
  return {
    correlationId: `d24-${name}-${hex.slice(0, 16)}`,
    name,
    traceparent: `00-${hex}-${hex.slice(0, 16)}-01`,
  } satisfies Followed;
});

const traceOf = ({ correlationId, traceparent }: Followed) => ({ correlationId, traceparent });

/**
 * The requests SEC-01 follows: a read, a change, a refused change, an unconfirmed change with its recovery and a
 * refused read, each under its own correlation id.
 */
const makesFollowedRequests = Effect.fn(function* makesFollowedRequests(
  world: World,
  ledger: Ledger,
  { neighbour, shopper }: { readonly neighbour: Shopper; readonly shopper: Shopper },
) {
  const read = yield* follow('read');
  const change = yield* follow('change');
  const rejected = yield* follow('rejected');
  const unconfirmed = yield* follow('unconfirmed');
  const recovered = yield* follow('recovered');
  const refused = yield* follow('refused');

  yield* nothingShared;
  yield* expectStatus(world, yield* shopper.read('/addresses', traceOf(read)), 200);
  // The change's Shell and owner calls carry its correlation id and stay in its trace.
  const propagated: (readonly [string, string | null, string | null])[] = [];
  yield* expectStatus(
    world,
    yield* during(
      world,
      (call, forward) => {
        propagated.push([call.pathname, call.headers.get('x-correlation-id'), call.headers.get('traceparent')]);
        return forward;
      },
      shopper.change('addresses', addressBody(shopper, '-b'), `change-${shopper.marker}`, traceOf(change)),
    ),
    201,
  );
  // Storefront Registry, Customer Context's record of the key, and the Action itself.
  expect(propagated.filter(([pathname]) => isOwnerCall(pathname))).toHaveLength(3);
  expect(propagated.map(([, correlationId]) => correlationId)).toStrictEqual(
    propagated.map(() => change.correlationId),
  );
  const [, traceId] = change.traceparent.split('-');
  for (const [pathname, , traceparent] of propagated) {
    expect(traceparent?.split('-')[1], pathname).toBe(traceId);
  }
  yield* expectCatalogued(
    world,
    yield* shopper.change(
      `addresses/${shopper.addressId}`,
      { label: `${shopper.label}-stale` },
      `stale-${shopper.marker}`,
      traceOf(rejected),
      { ifMatch: '"7"', method: 'PATCH' },
    ),
    { code: 'ACTION_REVISION_CONFLICT', correlationId: rejected.correlationId, status: 412 },
  );
  const lost = addressBody(shopper, '-c');
  const lostAnswer = yield* during(
    world,
    (call, forward) =>
      call.pathname.endsWith('/actions/add-saved-address')
        ? forward.pipe(Effect.as(new Response(null, { status: 503 })))
        : forward,
    shopper.change('addresses', lost, `lost-${shopper.marker}`, traceOf(unconfirmed)),
  );
  yield* expectCatalogued(world, lostAnswer, {
    code: 'ACTION_COMMIT_UNCONFIRMED',
    correlationId: unconfirmed.correlationId,
    status: 503,
  });
  // The storefront repeats the same request with the same key: the owner answers the commit it made.
  const repeated = yield* shopper.change('addresses', lost, `lost-${shopper.marker}`, traceOf(recovered));
  yield* expectStatus(world, repeated, 201);
  expect(repeated.headers.get('idempotent-replayed')).toBe('true');
  yield* expectCatalogued(
    world,
    seen(
      ledger,
      yield* world.storefrontCall({
        bearer: shopper.bearer,
        cookie: shopper.cookie,
        path: `retail-profiles/${neighbour.profile.profileId}`,
        ...traceOf(refused),
      }),
    ),
    { code: 'PROFILE_ACCESS_DENIED', correlationId: refused.correlationId, status: 403 },
  );

  // Another Tenant's storefront stating the same correlation id learns nothing of that request.
  const foreignBearer = yield* accessTokenOf(world, ledger, world.foreignShop);
  const foreign = seen(
    ledger,
    yield* world.storefrontCall({
      bearer: foreignBearer,
      cookie: shopper.cookie,
      path: `retail-profiles/${shopper.profile.profileId}/addresses`,
      ...traceOf(change),
    }),
  );
  yield* expectCatalogued(world, foreign, {
    code: 'PROFILE_ACCESS_DENIED',
    correlationId: change.correlationId,
    status: 403,
  });
  expect(foreign.text).not.toContain(shopper.marker);
  return { change, read, recovered, refused, rejected, unconfirmed };
});

/**
 * RD-06 and RD-09: another customer's records answer like absent ones, and a record served a moment ago is not served
 * again while its owner cannot answer.
 */
const keepsCustomerDataToItsOwner = Effect.fn(function* keepsCustomerData(
  world: World,
  ledger: Ledger,
  { neighbour, shopper }: { readonly neighbour: Shopper; readonly shopper: Shopper },
) {
  const unknown = yield* uuid;
  const asShopper = (path: string) =>
    world
      .storefrontCall({ bearer: shopper.bearer, cookie: shopper.cookie, path })
      .pipe(Effect.map((answer) => seen(ledger, answer)));
  for (const suffix of [`/addresses/${neighbour.addressId}`, '/default-addresses']) {
    const foreign = yield* asShopper(`retail-profiles/${neighbour.profile.profileId}${suffix}`);
    const absent = yield* asShopper(`retail-profiles/${unknown}${suffix}`);
    yield* expectCatalogued(world, foreign, { code: 'PROFILE_ACCESS_DENIED', status: 403 });
    expect(absent.text).toBe(foreign.text);
    expect(foreign.text).not.toContain(neighbour.marker);
  }
  // The neighbour's address under the shopper's own profile is not found, like one nobody holds.
  const borrowed = yield* shopper.read(`/addresses/${neighbour.addressId}`);
  yield* expectCatalogued(world, borrowed, { code: 'CUSTOMER_DATA_NOT_FOUND', status: 404 });
  expect((yield* shopper.read(`/addresses/${unknown}`)).text).toBe(borrowed.text);

  const reads = ['', '/addresses', `/addresses/${shopper.addressId}`, '/default-addresses'];
  for (const suffix of reads) {
    const served = yield* shopper.read(suffix);
    yield* expectStatus(world, served, 200);
    expect(served.headers.get('cache-control')).toBe('no-store');
    const down = yield* during(world, unavailableOwner(customerContext), shopper.read(suffix));
    yield* expectCatalogued(world, down, { code: 'CUSTOMER_DATA_UNAVAILABLE', status: 503 });
    expect(down.text).not.toContain(shopper.marker);
    expect(down.text).not.toContain(shopper.profile.partyId);
  }
});

/** RD-02 and RD-09: a cursor handed out before a visibility change never reaches what is now hidden. */
const followsVisibilityOnAnOldCursor = Effect.fn(function* followsVisibility(world: World, ledger: Ledger) {
  const seeded = yield* seedCatalogProducts(world.accessCase, { count: 3, tenantId: world.tenantA });
  const [first, second, third] = seeded.map(({ productId }) => productId);
  const bind = yield* assortmentPolicyOf(world.accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontApplicationId: world.applicationId,
    tenantId: world.tenantA,
  });
  yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
  const requests = productRequests(world, yield* accessTokenOf(world, ledger));
  const before = yield* expectProducts(world, yield* requests.list('locale=en&limit=1'));
  expect(before.items.map(({ productId }) => productId)).toStrictEqual([first]);
  const cursor = before.nextCursor ?? '';
  const continued = `locale=en&limit=1&cursor=${cursor}`;
  const next = yield* expectProducts(world, yield* requests.list(continued));
  expect(next.items.map(({ productId }) => productId)).toStrictEqual([second]);
  yield* expectStatus(world, yield* requests.detail(second ?? ''), 200);

  yield* bind({ effect: 'DENY', selector: { productId: second ?? '' } }).pipe(Effect.orDie);
  const after = yield* requests.list(continued);
  expect((yield* expectProducts(world, after)).items.map(({ productId }) => productId)).toStrictEqual([third]);
  expect(after.text).not.toContain(second);
  yield* expectCatalogued(world, seen(ledger, yield* requests.detail(second ?? '')), {
    code: 'PRODUCT_NOT_FOUND_OR_VISIBLE',
    status: 404,
  });

  // Catalog down: the list answers its own unavailability, with no Product.
  const down = yield* during(world, unavailableOwner(catalog), requests.list());
  yield* expectCatalogued(world, seen(ledger, down), { code: 'PRODUCT_DATA_UNAVAILABLE', status: 503 });
  expect(down.text).not.toContain(first);
});

/**
 * SEC-01: the two public reads, each under its own correlation id, for their owners' records. SEC-02: both carry the
 * visitor's own technical Guest cookie, and so does a refused request, so that the scan holds its value.
 */
const followsPublicReads = Effect.fn(function* followsPublicReads(world: World, ledger: Ledger) {
  const bearer = yield* accessTokenOf(world, ledger);
  const context = yield* follow('context');
  const products = yield* follow('products');
  const guestCookie = `storefront-guest=visitor-${(yield* uuid).slice(0, 12)}`;
  rememberGuestCookie(ledger, guestCookie);
  yield* nothingShared;
  const contextAnswer = yield* world.storefrontCall({ bearer, guestCookie, path: 'context', ...traceOf(context) });
  yield* nothingShared;
  const answered = [
    contextAnswer,
    yield* world.storefrontCall({ bearer, guestCookie, path: 'products?locale=en', ...traceOf(products) }),
  ];
  for (const answer of answered) {
    yield* expectStatus(world, answer, 200);
  }
  const refused = seen(
    ledger,
    yield* world.storefrontCall({ bearer, guestCookie, path: `products/${yield* uuid}?locale=en` }),
  );
  yield* expectCatalogued(world, refused, { code: 'PRODUCT_NOT_FOUND_OR_VISIBLE', status: 404 });
  return { context, products };
});

/**
 * RD-10: the route's body limit, the client's requests in flight, the route deadline and the fan-out. This receiver
 * mounts the owner without `server/modern.server.ts`, so it reads a whole body before the route refuses it; refusing
 * one before it is read is that server guard's, which this suite does not run.
 */
const boundsEveryRequest = Effect.fn(function* boundsEveryRequest(
  world: World,
  ledger: Ledger,
  input: { readonly limits: typeof LimitsSchema.Type; readonly shopper: Shopper },
) {
  const { limits, shopper } = input;
  const maxBodyBytes = limits['retail-address-book.add']?.maxBodyBytes ?? 0;
  expect(maxBodyBytes).toBeGreaterThan(0);
  const url = `${world.edgeOrigin}/commerce-storefront-api-api/storefront/v1/retail-profiles/${shopper.profile.profileId}/addresses`;
  const headers = (bearer: string) => ({
    authorization: `Bearer ${bearer}`,
    'content-type': 'application/json',
    'idempotency-key': `bounds-${shopper.marker}`,
    'ontos-channel': 'B2C',
    'ontos-customer-session': shopper.cookie,
    'x-correlation-id': 'd24-composed',
  });
  const before = yield* savedAddresses(world, shopper);
  const invocations = world.accessCase.admin
    .unsafe<{ readonly total: number }>(
      `select count(*)::int as total from core.action_invocations where principal_id = '${shopper.account.principalId}'`,
    )
    .pipe(
      Effect.map(([row]) => row?.total ?? -1),
      Effect.orDie,
    );
  const recorded = yield* invocations;
  // Exactly the limit is read and judged by its content; one byte more is too large.
  const padded = (bytes: number) => {
    const frame = JSON.stringify({ label: '', postalAddress: shopper.postal, purposes: ['DELIVERY'] });
    return JSON.stringify({
      label: 'x'.repeat(bytes - Buffer.byteLength(frame)),
      postalAddress: shopper.postal,
      purposes: ['DELIVERY'],
    });
  };
  const sendRaw = (body: string, bearer = shopper.bearer) =>
    send(url, { body, headers: headers(bearer), method: 'POST' }).pipe(Effect.map((answer) => seen(ledger, answer)));
  expect(Buffer.byteLength(padded(maxBodyBytes))).toBe(maxBodyBytes);
  yield* expectCatalogued(world, yield* sendRaw(padded(maxBodyBytes)), { code: 'REQUEST_INVALID', status: 400 });
  // A body that is not JSON is judged by the edge, after the token: the declared problem, and nothing recorded.
  const malformed = '{"label":';
  yield* expectCatalogued(world, yield* sendRaw(malformed), { code: 'REQUEST_INVALID', status: 400 });
  yield* expectCatalogued(world, yield* sendRaw(malformed, 'not-a-token'), {
    code: 'STOREFRONT_AUTHENTICATION_FAILED',
    status: 401,
  });
  for (const bytes of [maxBodyBytes + 1, 1_048_576]) {
    yield* expectCatalogued(world, yield* sendRaw(padded(bytes)), { code: 'REQUEST_TOO_LARGE', status: 413 });
  }
  expect(yield* savedAddresses(world, shopper)).toBe(before);
  expect(yield* invocations).toBe(recorded);

  // One request's fan-out: the edge stays within the attempt budget its route states, and the owner calls it causes
  // are counted.
  const fanOut: Record<string, readonly [edgeAttempts: number, relayedOwnerCalls: number]> = {};
  for (const [routeKey, request] of [
    ['context.read', world.context(shopper.bearer)],
    ['retail-profile.read', shopper.read()],
    ['retail-address-book.add', shopper.change('addresses', addressBody(shopper, '-d'), `fan-${shopper.marker}`)],
    ['products.list', productRequests(world, shopper.bearer).list()],
  ] as const) {
    yield* nothingShared;
    // The declared length is judged first: not even the token is verified, and nothing is called. Asked here, where no
    // earlier read has a renewal left that could be taken for a call of this request.
    const unverified = yield* callsOf(world, sendRaw(padded(maxBodyBytes + 1), 'not-a-token'));
    yield* expectCatalogued(world, unverified.answer, { code: 'REQUEST_TOO_LARGE', status: 413 });
    expect(unverified.calls).toStrictEqual([]);
    const { answer, calls, edgeAttempts } = yield* callsOf(world, request);
    yield* expectStatus(world, answer, routeKey === 'retail-address-book.add' ? 201 : 200);
    expect(edgeAttempts.length, routeKey).toBeGreaterThan(0);
    expect(edgeAttempts.length, routeKey).toBeLessThanOrEqual(limits[routeKey]?.maxOwnerAttempts ?? 0);
    if (routeKey === 'products.list') {
      expect(calls.filter((path) => path.endsWith('/reads/storefront-application-hosts'))).toHaveLength(1);
    }
    fanOut[routeKey] = [edgeAttempts.length, calls.filter((pathname) => isOwnerCall(pathname)).length];
  }
  // Observed with nothing shared from an earlier read and three Products, one of them hidden; a changed figure is a changed downstream load.
  expect(fanOut).toStrictEqual({
    'context.read': [2, 4],
    'products.list': [5, 11],
    'retail-address-book.add': [3, 3],
    'retail-profile.read': [2, 2],
  });

  // The deadline of one read: no data, and the same read may be repeated.
  const gate = yield* Deferred.make<boolean>();
  const timedOut = yield* during(
    world,
    (call, forward) =>
      isOwnerCall(call.pathname, customerContext) ? Deferred.await(gate).pipe(Effect.andThen(forward)) : forward,
    shopper.read('/default-addresses'),
  );
  yield* Deferred.succeed(gate, true);
  yield* expectCatalogued(world, timedOut, { code: 'OWNER_SERVICE_TIMEOUT', status: 504 });

  // A client over its requests in flight is refused before any module or owner call; another client is served.
  const release = yield* Deferred.make<boolean>();
  const reached = yield* Deferred.make<boolean>();
  const ownerCalls: string[] = [];
  const addresses = yield* savedAddresses(world, shopper);
  const foreignBearer = yield* accessTokenOf(world, ledger, world.foreignShop);
  const limited = addressBody(shopper, '-limit');
  const holdTheFirstRequests: ShellInterceptor = (call, forward) => {
    // Each request asks Customer Context itself; both wait for one shared Registry answer.
    if (!isOwnerCall(call.pathname, customerContext)) {
      return forward;
    }
    const position = ownerCalls.push(call.pathname);
    const arrived = position === IN_FLIGHT_LIMIT ? Deferred.succeed(reached, true) : Effect.void;
    const held = position <= IN_FLIGHT_LIMIT ? Deferred.await(release) : Effect.void;
    return arrived.pipe(Effect.andThen(held), Effect.andThen(forward));
  };
  const [held, refusals] = yield* during(
    world,
    holdTheFirstRequests,
    Effect.all(
      [
        Effect.all([world.context(shopper.bearer), world.context(shopper.bearer)], { concurrency: 2 }),
        Effect.gen(function* overTheLimit() {
          yield* Deferred.await(reached);
          const read = seen(ledger, yield* world.context(shopper.bearer));
          const change = yield* shopper.change('addresses', limited, `limit-${shopper.marker}`);
          const callsWhileRefused = ownerCalls.length;
          const other = yield* world.context(foreignBearer);
          yield* Deferred.succeed(release, true);
          return { callsWhileRefused, change, other, read };
        }),
      ],
      { concurrency: 2 },
    ),
  );
  for (const answer of [refusals.read, refusals.change]) {
    yield* expectCatalogued(world, answer, { code: 'REQUEST_LIMIT_EXCEEDED', status: 429 });
    expect(answer.headers.get('retry-after')).toBe('1');
  }
  expect(refusals.callsWhileRefused).toBe(IN_FLIGHT_LIMIT);
  // Another Tenant's application is not limited by this one: it is answered on its own facts.
  expect(refusals.other.status, refusals.other.text).not.toBe(429);
  for (const answer of held) {
    yield* expectStatus(world, answer, 200);
  }
  // Nothing of the refused change was forwarded, so the same key now commits it once.
  expect(yield* savedAddresses(world, shopper)).toBe(addresses);
  yield* expectStatus(world, yield* shopper.change('addresses', limited, `limit-${shopper.marker}`), 201);
  expect(yield* savedAddresses(world, shopper)).toBe(addresses + 1);
});

/**
 * SEC-02: a failure inside the owner whose own error carries the customer's row, and an expired session. Neither the
 * answer nor any log may repeat what the customer sent. The first failed write is followed for SEC-01.
 */
const fails = Effect.fn(function* failsWithPersonalData(world: World, ledger: Ledger, shopper: Shopper) {
  const marker = `Selhani-${shopper.marker}`;
  remember(ledger, 'value of the failed row', marker);
  const followed = yield* follow('failed');
  yield* world.sql(
    `alter table commerce_customer_context.saved_addresses
     add constraint d24_refuses_marked_rows check (position('${marker}' in coalesce(label, '')) = 0)`,
  );
  const body = { ...addressBody(shopper, '-e'), label: marker };
  const addresses = yield* savedAddresses(world, shopper);
  const failed = yield* shopper.change('addresses', body, `fail-${shopper.marker}`, traceOf(followed));
  const retried = yield* shopper.change('addresses', body, `fail-${shopper.marker}`);
  yield* world.sql('alter table commerce_customer_context.saved_addresses drop constraint d24_refuses_marked_rows');
  for (const [answer, correlationId] of [
    [failed, followed.correlationId],
    [retried, storefrontCorrelationId],
  ] as const) {
    yield* expectCatalogued(world, answer, {
      code: 'ACTION_SERVICE_UNAVAILABLE',
      correlationId,
      retryable: true,
      status: 503,
    });
    expect(answer.text).not.toContain(shopper.marker);
    expect(answer.text).not.toContain('d24_refuses_marked_rows');
  }
  expect(yield* savedAddresses(world, shopper)).toBe(addresses);
  const age = (times: string) =>
    world.sql(
      `update commerce_auth.session set ${times}
       where user_id = (select id from commerce_auth."user" where email = '${shopper.account.email}')`,
    );
  // A session the provider still returns but the realm no longer admits: here past its absolute lifetime.
  yield* age(`created_at = now() - interval '400 days'`);
  yield* expectCatalogued(world, yield* shopper.read(), { code: 'CUSTOMER_SESSION_EXPIRED', status: 401 });
  // The provider answers an expired session like an unknown one, so neither the realm nor the edge can name it expired.
  yield* age(`expires_at = now() - interval '1 day'`);
  yield* expectCatalogued(world, yield* shopper.read(), { code: 'CUSTOMER_SESSION_INVALID', status: 401 });
  return followed;
});

/**
 * SEC-01: Core keeps a refused or failed change's invocation open without an outcome, so the owner's own log names it:
 * the invocation, what it was refused or failed with, and the metadata of a routine that could not write.
 */
const findsOwnerOutcomes = Effect.fn(function* findsOwnerOutcomes(
  world: World,
  input: {
    readonly failed: Followed;
    readonly rejected: Followed;
    readonly shopper: Shopper;
    readonly transcript: string;
  },
) {
  const { failed, rejected, shopper, transcript } = input;
  for (const [request, principalId, code] of [
    [rejected, undefined, 'saved_address_conflict'],
    [failed, shopper.account.principalId, 'address_book_unavailable'],
  ] as const) {
    const owned = principalId === undefined ? '' : `and principal_id = '${principalId}'`;
    const rows = yield* world.accessCase.admin
      .unsafe<{ readonly action_invocation_id: string; readonly status: string; readonly trace_id: string | null }>(
        `select action_invocation_id::text, status, trace_id from core.action_invocations
         where correlation_id = '${request.correlationId}' ${owned}`,
      )
      .pipe(Effect.orDie);
    const [, traceId] = request.traceparent.split('-');
    expect(rows, request.name).toMatchObject([{ status: 'received', trace_id: traceId }]);
    const records = entriesOf(transcript, request.correlationId).filter(
      (record) => record['invocationId'] !== undefined && record['tag'] !== undefined,
    );
    expect(records, request.name).toMatchObject([{ code, invocationId: rows[0]?.action_invocation_id, traceId }]);
  }
  expect(entriesOf(transcript, failed.correlationId)).toContainEqual(
    expect.objectContaining({
      constraint: 'd24_refuses_marked_rows',
      ownerModuleKey: 'commerce.customer-context',
      postgresCode: '23514',
    }),
  );
});

/** SEC-01: each owner of a followed Read recorded under that correlation id what became of it. */
const findsOwnerReads = (
  logs: readonly (readonly [string, string])[],
  followed: Readonly<Record<'context' | 'products' | 'read' | 'refused', Followed>>,
) => {
  const currentApplication = {
    readKey: 'commerce.storefront-registry.api.current-storefront-application',
    unit: registry,
  } as const;
  expectServedReads(logs, followed.context.correlationId, [
    currentApplication,
    { readKey: 'commerce.customer-context.api.market-bootstrap-resolution', unit: customerContext },
  ]);
  expectServedReads(logs, followed.products.correlationId, [
    currentApplication,
    { readKey: 'commerce.catalog.api.customer-product-page', unit: catalog },
    { readKey: 'commerce.assortment.api.storefront-product-listing', unit: assortment },
  ]);
  expectServedReads(logs, followed.read.correlationId, [
    currentApplication,
    { readKey: 'commerce.customer-context.api.saved-address-list', unit: customerContext },
  ]);
  const refusals = entriesOf(logOf(logs, customerContext), followed.refused.correlationId);
  expect(refusals).toContainEqual(expect.objectContaining({ readKey: expect.any(String), tag: expect.any(String) }));
};

/**
 * SEC-01: from a correlation id alone, the edge's record names the route, safe outcome, scope, owner and release, and
 * Core's invocation of a change names the owner outcome.
 */
const findsEveryFollowedRequest = Effect.fn(function* findsFollowed(
  world: World,
  followed: Effect.Success<ReturnType<typeof makesFollowedRequests>>,
  input: { readonly shopper: Shopper; readonly transcript: string },
) {
  const { shopper, transcript } = input;
  const scope = {
    channel: 'B2C',
    clientPrincipalId: world.storefront.principalId,
    compositionRevision: world.compositionRevision,
    storefrontAppId: 'shop-cz',
    tenantId: world.tenantA,
  };
  const record = (request: Followed) => {
    const records = recordsOf(transcript, request.correlationId).filter((found) => found['tenantId'] === world.tenantA);
    expect(records, request.name).toHaveLength(1);
    return records[0];
  };
  const invocations = (request: Followed) =>
    world.accessCase.admin
      .unsafe<{
        readonly action_invocation_id: string;
        readonly action_key: string;
        readonly outcomes: string;
        readonly status: string;
        readonly trace_id: string | null;
      }>(
        `select i.action_invocation_id::text, i.action_key, i.status, i.trace_id,
                coalesce((select string_agg(distinct a.outcome, ',') from core.audit_events a
                           where a.action_invocation_id = i.action_invocation_id), '') as outcomes
         from core.action_invocations i
         where i.correlation_id = '${request.correlationId}' and i.principal_id = '${shopper.account.principalId}'`,
      )
      .pipe(Effect.orDie);

  expect(record(followed.read)).toMatchObject({
    ...scope,
    actorKind: 'retail',
    outcomeClass: 'success',
    outcomeCode: 'SUCCESS',
    routeKey: 'retail-profile.address.list',
    status: '200',
  });
  for (const request of [followed.read, followed.change]) {
    expectOwnersCalled(record(request), ['storefront-registry', 'commerce-customer-context']);
  }
  expect(record(followed.change)).toMatchObject({
    ...scope,
    outcomeCode: 'SUCCESS',
    routeKey: 'retail-address-book.add',
    status: '201',
  });
  expect(record(followed.rejected)).toMatchObject({
    ...scope,
    failedOwner: 'commerce-customer-context',
    outcomeClass: 'rejected',
    outcomeCode: 'ACTION_REVISION_CONFLICT',
    status: '412',
  });
  // A change reads Customer Context's record of it before the Action, so the record names the owner, not one capability.
  expect(record(followed.rejected)).not.toHaveProperty('ownerCapability');
  expect(record(followed.unconfirmed)).toMatchObject({
    ...scope,
    outcomeClass: 'commit_unconfirmed',
    outcomeCode: 'ACTION_COMMIT_UNCONFIRMED',
    status: '503',
  });
  expect(record(followed.recovered)).toMatchObject({ ...scope, outcomeCode: 'SUCCESS', status: '201' });
  expect(record(followed.refused)).toMatchObject({
    ...scope,
    outcomeClass: 'rejected',
    outcomeCode: 'PROFILE_ACCESS_DENIED',
    status: '403',
  });
  // The other Tenant's request under the same correlation id is recorded under its own scope.
  const tenants = recordsOf(transcript, followed.change.correlationId).map((found) => found['tenantId']);
  expect(tenants).toHaveLength(2);
  expect(new Set(tenants).size).toBe(2);

  const changed = yield* invocations(followed.change);
  expect(changed).toMatchObject([
    {
      action_key: expect.stringContaining('add-saved-address'),
      status: 'succeeded',
      trace_id: followed.change.traceparent.split('-')[1],
    },
  ]);
  expect(changed[0]?.outcomes).toContain('succeeded');
  const conflicted = yield* invocations(followed.rejected);
  expect(conflicted).toHaveLength(1);
  expect(conflicted[0]?.status).not.toBe('succeeded');
  // The unconfirmed change is found committed under its own correlation id; its repeat added no invocation.
  expect(yield* invocations(followed.unconfirmed)).toMatchObject([{ status: 'succeeded' }]);
  expect(yield* invocations(followed.recovered)).toStrictEqual([]);
});

it.layer(Layer.mergeAll(accessAdminTemplateLayer, NodeCrypto.layer, NodeServices.layer), {
  excludeTestServices: true,
  timeout: '240 seconds',
})('diagnostics and bounds of the Commerce Storefront API', (suite) => {
  suite.effect(
    'follows each request to its owner outcome, leaks nothing, serves no stale data and stays within its bounds',
    () =>
      withAccessAdminCase((accessCase) =>
        Effect.scoped(
          Effect.gen(function* storefrontDiagnostics() {
            const shellLog: string[] = [];
            yield* captureShellLog(shellLog);
            const ledger = makeLedger();
            let limits: typeof LimitsSchema.Type = {};
            const unitEnvironment = (unit: Unit, environment: Readonly<Record<string, string>>) => {
              rememberEnvironment(ledger, environment);
              if (unit !== edge) {
                return environment;
              }
              const provoked = withRouteDeadline(
                environment['ONTOS_STOREFRONT_ROUTE_LIMITS'] ?? '',
                [DEADLINE_ROUTE],
                PROVOKED_DEADLINE_MILLIS,
              );
              limits = Schema.decodeUnknownSync(LimitsSchema)(provoked);
              return {
                ...environment,
                ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT: String(IN_FLIGHT_LIMIT),
                ONTOS_STOREFRONT_ROUTE_LIMITS: provoked,
              };
            };
            const world = yield* makeWorld(
              accessCase,
              {
                makeAuthDatabase,
                makeAuthenticationServiceDouble,
                makeCompositionSnapshot,
                makeExternalIdentityProviderDeployment,
                makeGatewayIssuerLayer,
                makeInstalledModuleCatalogLoader,
                makeShellAuthenticationApiRuntime,
              },
              { routeDeadlineMillis: 90_000, unitEnvironment },
            );
            for (const [name, value] of [
              ['portal password', PORTAL_PASSWORD],
              ['edge module key', world.edgeModule.secret],
              ['customer module key', world.customerModule.secret],
            ] as const) {
              remember(ledger, name, value);
            }
            const marker = (yield* uuid).slice(0, 8);
            const shopper = yield* seedShopper(world, ledger, `${marker}a`);
            const neighbour = yield* seedShopper(world, ledger, `${marker}b`);

            const followed = yield* makesFollowedRequests(world, ledger, { neighbour, shopper });
            yield* keepsCustomerDataToItsOwner(world, ledger, { neighbour, shopper });
            yield* followsVisibilityOnAnOldCursor(world, ledger);
            const publicReads = yield* followsPublicReads(world, ledger);
            yield* boundsEveryRequest(world, ledger, { limits, shopper });
            const failed = yield* fails(world, ledger, neighbour);

            // The customer's owner is gone: what it served before is not served from anywhere else.
            yield* world.processes.get(customerContext)?.child.kill().pipe(Effect.orDie) ?? Effect.void;
            for (const suffix of ['', '/addresses', `/addresses/${shopper.addressId}`]) {
              const gone = yield* shopper.read(suffix);
              expect(gone.status, gone.text).toBe(503);
              expect(gone.text).not.toContain(shopper.marker);
            }

            const logs = yield* logsOf(world, shellLog);
            const edgeLog = logOf(logs, edge);
            yield* findsEveryFollowedRequest(world, followed, { shopper, transcript: edgeLog });
            findsOwnerReads(logs, { ...publicReads, read: followed.read, refused: followed.refused });
            const ownerLog = logOf(logs, customerContext);
            yield* findsOwnerOutcomes(world, {
              failed,
              rejected: followed.rejected,
              shopper: neighbour,
              transcript: ownerLog,
            });
            keepsSecretsOutOfLogs(
              ledger,
              logs,
              logs.map(([source]) => source),
            );
            // SEC-02: the span and metric surface of this process, and the control that the scan catches a path.
            keepsSecretsOutOfTelemetry(ledger, JSON.stringify(yield* Metric.snapshot));
            expectsPathIdentifierToBeCaught(ledger);
          }).pipe(Effect.orDie),
        ),
      ),
    1_200_000,
  );
});
