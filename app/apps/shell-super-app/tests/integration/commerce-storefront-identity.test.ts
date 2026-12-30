import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { decodeJwt } from 'jose';

import { COMMERCE_PORTAL_COOKIE_PREFIX } from '../../../../packages/commerce-customer-context-contracts/src/portal-session.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { seedPortalAccount, seedRetailProfile } from '../support/commerce-storefront-customer.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  ComposedFixtureFailure,
  ContextSchema,
  diagnostics,
  expectProblem,
  expectProducts,
  makeWorld,
  productRequests,
  seedMarket,
  seedStorefront,
  send,
  sharedAdmissionEnds,
  signIn,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { Answer, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * Identity on the composed Commerce Storefront API (#1417, #1418; #1427 rows ID-02, ID-03, ID-04): two Current
 * registered applications of one Tenant, an expired access token, a withdrawn Channel, a Shell outage, and a customer
 * session or Principal Auth Binding that stopped being usable. Every refusal is asserted at the real edge process.
 */

const SECOND_APP = 'shop-eu';
const postalAddress = { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };
const newAddress = { label: 'Doma', postalAddress, purposes: ['DELIVERY'] };

/** The token endpoint's refusal states the OAuth `error` beside the Problem Details. */
const TokenRefusalSchema = Schema.fromJsonString(Schema.Struct({ error: Schema.String }));

const expectStatus = Effect.fn(function* expectStatus(world: World, answer: Answer, status: number) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
});

const expectContext = Effect.fn(function* expectContext(world: World, answer: Answer) {
  yield* expectStatus(world, answer, 200);
  return yield* Schema.decodeUnknownEffect(ContextSchema)(answer.text);
});

const tokenRequest = (
  world: World,
  credential: { readonly principalId: string; readonly secret: string },
  body = 'grant_type=client_credentials',
) => {
  const basic = Buffer.from(`${credential.principalId}:${credential.secret}`).toString('base64');
  return send(`${world.shellOrigin}/shell-super-app-api/auth/oauth2/token`, {
    body,
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
      'x-forwarded-for': '203.0.113.8',
    },
    method: 'POST',
  });
};

const expectTokenRefusal = (answer: Answer, status: number, error: string) => {
  expect({ status: answer.status, text: answer.text }).toMatchObject({ status });
  expect(Schema.decodeUnknownSync(TokenRefusalSchema)(answer.text)).toMatchObject({ error });
  expect(answer.text).not.toContain('access_token');
};

/** A Current registration of the world's Tenant: the next Revision of one application. */
const reviseApplication = Effect.fn(function* reviseApplication(
  world: World,
  input: {
    readonly applicationId: string;
    readonly channels: string;
    readonly lifecycle?: 'ACTIVE' | 'SUSPENDED';
    readonly revision: number;
  },
) {
  const { applicationId, channels, lifecycle = 'ACTIVE', revision } = input;
  yield* world.sql(
    `insert into storefront_registry.storefront_application_revisions
       (tenant_id, storefront_application_id, revision_number, allowed_channels, lifecycle, effective_from, reason,
        action_invocation_id, acting_principal_id)
     values ('${world.tenantA}', '${applicationId}', ${revision}, '${channels}'::jsonb, '${lifecycle}',
             now() - interval '1 hour', 'D24 fixture', '${yield* uuid}', '${yield* uuid}')`,
  );
  yield* world.sql(
    `update storefront_registry.storefront_applications set current_revision = ${revision}
     where storefront_application_id = '${applicationId}'`,
  );
});

const secondClientOf = (world: World) => {
  const [second] = world.additionalStorefronts;
  return second === undefined
    ? Effect.die(new ComposedFixtureFailure({ reason: 'The world has no second storefront' }))
    : Effect.succeed(second);
};

/** A second Current registered application of the same Tenant, with a B2C and a B2B Market of its own. */
const seedSecondApplication = Effect.fn(function* seedSecondApplication(world: World) {
  const scope = { sellingLegalEntityId: world.companyA, tenantId: world.tenantA };
  const applicationId = yield* seedStorefront(world.accessCase, {
    allowedChannels: '["B2C","B2B"]',
    appId: SECOND_APP,
    client: world.additionalStorefronts.at(0),
    tenantId: world.tenantA,
  });
  const marketId = yield* seedMarket(world.accessCase, { ...scope, appId: SECOND_APP, businessCode: 'D24_EU' });
  const businessMarketId = yield* seedMarket(world.accessCase, {
    ...scope,
    appId: SECOND_APP,
    businessCode: 'D24_EU_B2B',
    channel: 'B2B',
  });
  return { applicationId, businessMarketId, marketId };
});

type SecondApplication = Effect.Success<ReturnType<typeof seedSecondApplication>>;

const selectionOf = (world: World, marketId: string) => `?marketId=${marketId}&sellingLegalEntityId=${world.companyA}`;

/** ID-02: each application's credential and token open its own scope and nothing of the other. */
const keepsApplicationsApart = Effect.fn(function* keepsApplicationsApart(world: World, second: SecondApplication) {
  const secondClient = yield* secondClientOf(world);
  const first = yield* world.accessToken(world.storefront);
  const other = yield* world.accessToken(secondClient);
  expect(decodeJwt(first)['principal']).toMatchObject({
    principalId: world.storefront.principalId,
    trustedStorefrontId: 'shop-cz',
  });
  expect(decodeJwt(other)['principal']).toMatchObject({
    principalId: secondClient.principalId,
    trustedStorefrontId: SECOND_APP,
  });

  // One application's secret does not authenticate the other client, and a token names no company outside its binding.
  expectTokenRefusal(
    yield* tokenRequest(world, { principalId: world.storefront.principalId, secret: secondClient.secret }),
    401,
    'invalid_client',
  );
  expectTokenRefusal(
    yield* tokenRequest(
      world,
      world.storefront,
      `grant_type=client_credentials&legal_entity_id=${world.siblingCompany}`,
    ),
    400,
    'invalid_request',
  );

  const owned = [
    { bearer: first, marketId: world.marketId, others: [second.marketId, second.businessMarketId] },
    { bearer: other, marketId: second.marketId, others: [world.marketId] },
  ] as const;
  for (const { bearer, marketId, others } of owned) {
    const answer = yield* world.context(bearer);
    expect((yield* expectContext(world, answer)).choices).toStrictEqual([
      { channel: 'B2C', marketId, sellingLegalEntityId: world.companyA },
    ]);
    const selected = yield* expectContext(world, yield* world.context(bearer, { query: selectionOf(world, marketId) }));
    expect(selected.market?.marketId).toBe(marketId);
    // The other application's Market is refused, and its identifier is in neither answer.
    for (const foreignMarket of others) {
      const refused = yield* world.context(bearer, { query: selectionOf(world, foreignMarket) });
      yield* expectProblem(world, refused, 422, 'MARKET_UNAVAILABLE_FOR_SELECTION');
      expect(refused.text).not.toContain(foreignMarket);
      expect(answer.text).not.toContain(foreignMarket);
    }
  }

  // Naming the other application is no selector, and rewriting the signed claim ends the token.
  yield* expectProblem(
    world,
    yield* world.context(first, { query: `?storefrontAppId=${SECOND_APP}` }),
    400,
    'REQUEST_INVALID',
  );
  const [header = '', payload = '', signature = ''] = first.split('.');
  const rewritten = Buffer.from(payload, 'base64url').toString('utf-8').replaceAll('shop-cz', SECOND_APP);
  yield* expectProblem(
    world,
    yield* world.context(`${header}.${Buffer.from(rewritten).toString('base64url')}.${signature}`),
    401,
    'STOREFRONT_AUTHENTICATION_FAILED',
  );

  // Cross-Channel: B2B is the second application's alone, with its own Market.
  yield* expectProblem(world, yield* world.context(first, { channel: 'B2B' }), 403, 'STOREFRONT_CHANNEL_FORBIDDEN');
  const business = yield* expectContext(world, yield* world.context(other, { channel: 'B2B' }));
  expect(business).toMatchObject({
    channel: 'B2B',
    choices: [{ channel: 'B2B', marketId: second.businessMarketId, sellingLegalEntityId: world.companyA }],
    status: 'RESOLVED',
  });
});

/**
 * ID-02, data: a rule narrowed to one application hides a Product there alone, and a list position belongs to the
 * application it was given to.
 */
const answersEachApplicationItsOwnProducts = Effect.fn(function* ownProducts(world: World, second: SecondApplication) {
  const secondClient = yield* secondClientOf(world);
  const seeded = yield* seedCatalogProducts(world.accessCase, { count: 3, tenantId: world.tenantA });
  const [hiddenFromFirst = '', hiddenFromSecond = '', shared = ''] = seeded.map(({ productId }) => productId);
  const bind = yield* assortmentPolicyOf(world.accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontApplicationId: world.applicationId,
    tenantId: world.tenantA,
  });
  yield* Effect.all(
    [
      bind({ effect: 'ALLOW' }),
      bind({ effect: 'DENY', selector: { productId: hiddenFromFirst }, storefront: world.applicationId }),
      bind({ effect: 'DENY', selector: { productId: hiddenFromSecond }, storefront: second.applicationId }),
    ],
    { concurrency: 1 },
  ).pipe(Effect.orDie);

  const first = productRequests(world, yield* world.accessToken(world.storefront));
  const other = productRequests(world, yield* world.accessToken(secondClient));
  const views = [
    { hidden: hiddenFromFirst, listed: [hiddenFromSecond, shared], requests: first },
    { hidden: hiddenFromSecond, listed: [hiddenFromFirst, shared], requests: other },
  ] as const;
  const cursors: string[] = [];
  for (const { hidden, listed, requests } of views) {
    const answer = yield* requests.list();
    const decoded = yield* expectProducts(world, answer);
    expect(decoded.items.map(({ productId }) => productId)).toStrictEqual(listed);
    expect(answer.text).not.toContain(hidden);
    yield* expectProblem(world, yield* requests.detail(hidden), 404, 'PRODUCT_NOT_FOUND_OR_VISIBLE');
    cursors.push((yield* expectProducts(world, yield* requests.list('locale=en&limit=1'))).nextCursor ?? '');
  }
  const [firstCursor = '', otherCursor = ''] = cursors;
  expect(firstCursor).not.toBe('');
  expect(otherCursor).not.toBe('');
  yield* expectProblem(world, yield* other.list(`locale=en&limit=1&cursor=${firstCursor}`), 400, 'REQUEST_INVALID');
  yield* expectProblem(world, yield* first.list(`locale=en&limit=1&cursor=${otherCursor}`), 400, 'REQUEST_INVALID');
  yield* expectStatus(world, yield* first.list(`locale=en&limit=1&cursor=${firstCursor}`), 200);
  return { shared };
});

/** ID-02, lifecycle: one application's suspension and revoked credential are its own. */
const stopsOneApplicationAlone = Effect.fn(function* stopsOneApplicationAlone(world: World, second: SecondApplication) {
  const secondClient = yield* secondClientOf(world);
  const first = yield* world.accessToken(world.storefront);
  const other = yield* world.accessToken(secondClient);

  yield* reviseApplication(world, {
    applicationId: second.applicationId,
    channels: '["B2C","B2B"]',
    lifecycle: 'SUSPENDED',
    revision: 2,
  });
  yield* sharedAdmissionEnds;
  yield* expectProblem(world, yield* world.context(other), 403, 'STOREFRONT_NOT_CURRENT');
  yield* expectStatus(world, yield* world.context(first), 200);
  yield* reviseApplication(world, { applicationId: second.applicationId, channels: '["B2C","B2B"]', revision: 3 });

  yield* world.sql(`update auth.apikey set enabled = false where id = '${secondClient.providerKeyId}'`);
  yield* expectProblem(world, yield* world.context(other), 401, 'STOREFRONT_AUTHENTICATION_FAILED');
  yield* expectStatus(world, yield* world.context(first), 200);
  yield* world.sql(`update auth.apikey set enabled = true where id = '${secondClient.providerKeyId}'`);
  yield* expectStatus(world, yield* world.context(other), 200);
});

/** One Retail customer of its own, so that a case ending its session or binding touches no other. */
const seedShopper = Effect.fn(function* seedShopper(world: World) {
  const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
  const account = yield* seedPortalAccount(world.accessCase, scope);
  const profile = yield* seedRetailProfile(world.accessCase, scope, account.principalId, account);
  return { ...account, ...profile };
});

type Shopper = Effect.Success<ReturnType<typeof seedShopper>>;

/** Actions Core has recorded for the person, and saved addresses of the profile: a refused change adds neither. */
const effectsOf = (world: World, shopper: Shopper) =>
  world.accessCase.admin
    .unsafe<{ readonly addresses: number; readonly invocations: number }>(
      `select
         (select count(*)::int from core.action_invocations where principal_id = '${shopper.principalId}') as invocations,
         (select count(*)::int from commerce_customer_context.saved_addresses
            where tenant_id = '${world.tenantA}') as addresses`,
    )
    .pipe(
      Effect.map(([row]) => row ?? { addresses: -1, invocations: -1 }),
      Effect.orDie,
    );

/** The protected requests of one person's own profile, as a storefront backend sends them. */
const protectedRequests = (world: World, bearer: string, shopper: Shopper) => {
  const profile = `retail-profiles/${shopper.profileId}`;
  const read = (path: string, cookie?: string) =>
    world.storefrontCall(cookie === undefined ? { bearer, path } : { bearer, cookie, path });
  return {
    change: (cookie?: string) =>
      Effect.gen(function* changeAddressBook() {
        const call = {
          bearer,
          body: newAddress,
          idempotencyKey: `identity-${yield* uuid}`,
          path: `${profile}/addresses`,
        };
        return yield* world.storefrontCall(cookie === undefined ? call : { ...call, cookie });
      }),
    reads: (cookie?: string) => Effect.forEach(['me', profile, `${profile}/addresses`], (path) => read(path, cookie)),
  };
};

/**
 * Every protected read and change answers the same refusal, no profile data, and nothing is changed. The public routes
 * ignore the presented session: they answer as they do to a visitor who presents none.
 */
const refusesTheSession = Effect.fn(function* refusesTheSession(
  world: World,
  input: {
    readonly bearer: string;
    readonly change: readonly [status: number, code: string];
    readonly cookie: string;
    readonly read: readonly [status: number, code: string];
    readonly shopper: Shopper;
  },
) {
  const { bearer, cookie, shopper } = input;
  const requests = protectedRequests(world, bearer, shopper);
  const before = yield* effectsOf(world, shopper);
  for (const answer of yield* requests.reads(cookie)) {
    yield* expectProblem(world, answer, ...input.read);
    expect(answer.text).not.toContain(shopper.profileId);
    expect(answer.text).not.toContain(shopper.partyId);
  }
  yield* expectProblem(world, yield* requests.change(cookie), ...input.change);
  for (const path of ['context', 'products?locale=en']) {
    const alone = yield* world.storefrontCall({ bearer, path });
    const presented = yield* world.storefrontCall({ bearer, cookie, path });
    expect({ status: presented.status, text: presented.text }).toStrictEqual({
      status: alone.status,
      text: alone.text,
    });
  }
  expect(yield* effectsOf(world, shopper)).toStrictEqual(before);
});

/** The person is served now, so the refusal that follows has one cause. */
const signedInAndServed = Effect.fn(function* signedInAndServed(world: World, bearer: string, shopper: Shopper) {
  const cookie = yield* signIn(world, shopper.email);
  for (const answer of yield* protectedRequests(world, bearer, shopper).reads(cookie)) {
    yield* expectStatus(world, answer, 200);
  }
  return cookie;
});

/** ID-04: a missing, expired, revoked or signed-out session and a revoked binding, on reads and a change. */
const refusesUnusableSessions = Effect.fn(function* refusesUnusableSessions(world: World) {
  const bearer = yield* world.accessToken(world.storefront);
  const shopper = yield* seedShopper(world);
  const requests = protectedRequests(world, bearer, shopper);
  const ofShopper = `user_id = (select id from commerce_auth."user" where email = '${shopper.email}')`;
  const invalid = [401, 'CUSTOMER_SESSION_INVALID'] as const;

  // No session at all: nothing protected is served and no change is forwarded.
  const before = yield* effectsOf(world, shopper);
  for (const answer of yield* requests.reads()) {
    yield* expectProblem(world, answer, 401, 'CUSTOMER_SESSION_REQUIRED');
    expect(answer.headers.get('www-authenticate')).toBe('OntosCustomerSession');
  }
  yield* expectProblem(world, yield* requests.change(), 401, 'ACTION_AUTHENTICATION_REQUIRED');
  expect(yield* effectsOf(world, shopper)).toStrictEqual(before);

  // The control: a served change is what both counts see. The realm allows few sign-ins a minute, so each is used.
  const expired = yield* signedInAndServed(world, bearer, shopper);
  yield* expectStatus(world, yield* requests.change(expired), 201);
  expect(yield* effectsOf(world, shopper)).toStrictEqual({
    addresses: before.addresses + 1,
    invocations: before.invocations + 1,
  });

  // The realm's own expiry instant has passed.
  yield* world.sql(`update commerce_auth.session set expires_at = now() - interval '1 minute' where ${ofShopper}`);
  yield* refusesTheSession(world, { bearer, change: invalid, cookie: expired, read: invalid, shopper });

  // The realm revoked the session: its record is gone, as the owner's revocation leaves it.
  const revoked = yield* signedInAndServed(world, bearer, shopper);
  yield* world.sql(`delete from commerce_auth.session where ${ofShopper}`);
  yield* refusesTheSession(world, { bearer, change: invalid, cookie: revoked, read: invalid, shopper });

  const signedOut = yield* signedInAndServed(world, bearer, shopper);
  yield* expectStatus(world, yield* world.portal('sign-out', { body: {}, cookie: signedOut }), 200);
  yield* refusesTheSession(world, { bearer, change: invalid, cookie: signedOut, read: invalid, shopper });

  // Only a portal-realm cookie is a customer session: neither a staff-realm name nor the storefront's token is one.
  const live = yield* signedInAndServed(world, bearer, shopper);
  for (const presented of [
    live.replaceAll(COMMERCE_PORTAL_COOKIE_PREFIX, 'better-auth'),
    `${COMMERCE_PORTAL_COOKIE_PREFIX}.session_token=${bearer}`,
  ]) {
    expect(presented).not.toBe(live);
    for (const answer of yield* requests.reads(presented)) {
      yield* expectProblem(world, answer, ...invalid);
    }
  }

  // The session stays live at the realm, but the Tenant's Principal Auth Binding is revoked.
  yield* world.sql(
    `update core.principal_auth_bindings set status = 'revoked', revoked_at = now()
     where principal_auth_binding_id = '${shopper.authBindingId}'`,
  );
  const noAccess = [403, 'PROFILE_ACCESS_DENIED'] as const;
  yield* refusesTheSession(world, {
    bearer,
    change: noAccess,
    cookie: live,
    read: noAccess,
    shopper,
  });
  // Signing in again proves the same account and still no Principal of this Tenant.
  yield* refusesTheSession(world, {
    bearer,
    change: noAccess,
    cookie: yield* signIn(world, shopper.email),
    read: noAccess,
    shopper,
  });
});

/** The same signed claims, moved an hour into the past: a token of this release that has expired. */
const expiredTwinOf = Effect.fn(function* expiredTwinOf(world: World, token: string) {
  const claims = decodeJwt(token);
  const { exp = 0, iat = 0, nbf } = claims;
  const hour = 3600;
  const shifted = { ...claims, exp: exp - hour, iat: iat - hour, jti: yield* uuid };
  expect(exp - hour).toBeLessThan(iat);
  return yield* world.signed(nbf === undefined ? shifted : { ...shifted, nbf: nbf - hour });
});

/** The requests of every route form, as one storefront backend with a signed-in customer sends them. */
const everyRouteForm = (world: World, input: { readonly cookie: string; readonly shopper: Shopper }) => {
  const { cookie, shopper } = input;
  return Effect.fn(function* answers(bearer: string, productId: string) {
    const products = productRequests(world, bearer);
    const requests = protectedRequests(world, bearer, shopper);
    return {
      change: yield* requests.change(cookie),
      reads: [
        yield* world.context(bearer),
        yield* products.list(),
        yield* products.detail(productId),
        ...(yield* requests.reads(cookie)),
      ],
    };
  });
};

const refusesEveryRouteForm = Effect.fn(function* refusesEveryRouteForm(
  world: World,
  input: {
    readonly bearer: string;
    readonly code: string;
    readonly cookie: string;
    readonly productId: string;
    readonly shopper: Shopper;
    readonly status: number;
  },
) {
  const { bearer, code, productId, shopper, status } = input;
  // A read may be admitted on the application and binding of the last five seconds, so the refusal is owed after them.
  yield* sharedAdmissionEnds;
  const before = yield* effectsOf(world, shopper);
  const { change, reads } = yield* everyRouteForm(world, input)(bearer, productId);
  for (const answer of [...reads, change]) {
    yield* expectProblem(world, answer, status, code);
    expect(answer.text).not.toContain(world.marketId);
    expect(answer.text).not.toContain(shopper.profileId);
    expect(answer.text).not.toContain(productId);
  }
  expect(yield* effectsOf(world, shopper)).toStrictEqual(before);
});

/** Every read of the signed-in storefront is answered again; the public ones without the customer. */
const servesEveryRouteForm = Effect.fn(function* servesEveryRouteForm(
  world: World,
  input: {
    readonly bearer: string;
    readonly cookie: string;
    readonly productId: string;
    readonly shopper: Shopper;
  },
) {
  const { bearer, cookie, productId, shopper } = input;
  const products = productRequests(world, bearer);
  for (const answer of [
    yield* world.context(bearer),
    yield* products.list(),
    yield* products.detail(productId),
    ...(yield* protectedRequests(world, bearer, shopper).reads(cookie)),
  ]) {
    yield* expectStatus(world, answer, 200);
  }
});

/** ID-03: an expired access token and a Channel withdrawn after a success are refused on the next request. */
const refusesExpiredTokenAndWithdrawnChannel = Effect.fn(function* refusesExpiredAndWithdrawn(
  world: World,
  productId: string,
) {
  const shopper = yield* seedShopper(world);
  const bearer = yield* world.accessToken(world.storefront);
  const cookie = yield* signedInAndServed(world, bearer, shopper);
  const served = { bearer, cookie, productId, shopper };
  yield* servesEveryRouteForm(world, served);

  // The re-signed twin with unchanged times is accepted, so the expiry alone refuses the shifted one.
  yield* expectStatus(
    world,
    yield* world.context(yield* world.signed({ ...decodeJwt(bearer), jti: yield* uuid })),
    200,
  );
  const expired = yield* expiredTwinOf(world, bearer);
  yield* refusesEveryRouteForm(world, {
    ...served,
    bearer: expired,
    code: 'STOREFRONT_AUTHENTICATION_FAILED',
    status: 401,
  });
  expect((yield* world.context(expired)).headers.get('www-authenticate')).toBe('Bearer');

  yield* reviseApplication(world, { applicationId: world.applicationId, channels: '["B2B"]', revision: 2 });
  yield* refusesEveryRouteForm(world, { ...served, code: 'STOREFRONT_CHANNEL_FORBIDDEN', status: 403 });
  yield* reviseApplication(world, { applicationId: world.applicationId, channels: '["B2C"]', revision: 3 });
  yield* sharedAdmissionEnds;
  yield* servesEveryRouteForm(world, served);
  return served;
});

/**
 * ID-03: while the Shell, which issues every token and owner credential, does not answer, each request is an
 * unavailable authority: never served, never refused as an invalid credential, never continued as a visitor.
 */
const answersUnavailableWithoutTheShell = Effect.fn(function* answersUnavailable(
  world: World,
  served: Effect.Success<ReturnType<typeof refusesExpiredTokenAndWithdrawnChannel>>,
) {
  const unavailable = { ...served, code: 'AUTHORIZATION_UNAVAILABLE', status: 503 };
  const { bearer, cookie, shopper } = served;

  yield* world.shellOutage.failing(() => true);
  yield* refusesEveryRouteForm(world, unavailable);
  yield* world.shellOutage.restored;
  yield* servesEveryRouteForm(world, served);

  // Only the owner credential exchange of the storefront workload fails.
  yield* world.shellOutage.failing((pathname) => pathname.endsWith('/auth/delegated/gateway-context'));
  yield* refusesEveryRouteForm(world, unavailable);
  // Only the customer exchange fails: public reads go on, the customer's requests do not fall back to them.
  yield* world.shellOutage.failing((pathname) => pathname.endsWith('/auth/identity/external/gateway-context'));
  yield* expectStatus(world, yield* world.context(bearer), 200);
  const requests = protectedRequests(world, bearer, shopper);
  const before = yield* effectsOf(world, shopper);
  for (const answer of [...(yield* requests.reads(cookie)), yield* requests.change(cookie)]) {
    yield* expectProblem(world, answer, 503, 'AUTHORIZATION_UNAVAILABLE');
    expect(answer.text).not.toContain(shopper.profileId);
  }
  expect(yield* effectsOf(world, shopper)).toStrictEqual(before);
  yield* world.shellOutage.restored;
  yield* servesEveryRouteForm(world, served);

  // The Shell is gone altogether: its connections are refused. This is final for the world.
  yield* world.shellOutage.stopped;
  yield* refusesEveryRouteForm(world, unavailable);
});

it.layer(Layer.mergeAll(accessAdminTemplateLayer, NodeCrypto.layer, NodeServices.layer), {
  excludeTestServices: true,
  timeout: '240 seconds',
})('identity on the Commerce Storefront API', (suite) => {
  suite.effect(
    'keeps applications apart and refuses expired, withdrawn, revoked and unverifiable identity without downgrade',
    () =>
      withAccessAdminCase((accessCase) =>
        Effect.scoped(
          Effect.gen(function* storefrontIdentity() {
            const [companyA = ''] = accessCase.companies;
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
              {
                additionalStorefronts: [{ sellingLegalEntityIds: [companyA], storefrontAppId: SECOND_APP }],
                routeDeadlineMillis: 60_000,
              },
            );
            const second = yield* seedSecondApplication(world);
            yield* keepsApplicationsApart(world, second);
            const { shared } = yield* answersEachApplicationItsOwnProducts(world, second);
            yield* stopsOneApplicationAlone(world, second);
            yield* refusesUnusableSessions(world);
            const served = yield* refusesExpiredTokenAndWithdrawnChannel(world, shared);
            // Last: the Shell stays down.
            yield* answersUnavailableWithoutTheShell(world, served);
          }).pipe(Effect.orDie),
        ),
      ),
    1_200_000,
  );
});
