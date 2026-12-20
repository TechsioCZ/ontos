import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Array as EffectArray, Effect, Layer, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontMeReadResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/me.ts';
import { StorefrontProductsDetailResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/products.ts';
import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import { RetailPortalPermissionMutationResultSchema } from '../../../../verticals/commerce-customer-context/shared/actions/retail-portal-permission-mutation.ts';
import { RetailPortalPermissionStatesResponseSchema } from '../../../../verticals/commerce-customer-context/shared/apis/retail-portal-permission-states.ts';
import type { RetailPortalPermissionStatesResponse } from '../../../../verticals/commerce-customer-context/shared/apis/retail-portal-permission-states.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  openRetailReconciliation,
  recoverRetailBinding,
  revokeRetailBinding,
  seedPortalAccount,
  seedRetailProfile,
} from '../support/commerce-storefront-customer.ts';
import {
  allowUnrecordedVariantValue,
  assortmentPolicyOf,
  seedCatalogProducts,
} from '../support/commerce-storefront-products.ts';
import {
  ComposedFixtureFailure,
  ContextSchema,
  customerContext,
  diagnostics,
  expectProblem,
  makeWorld,
  productRequests,
  seedMarket,
  seedStorefront,
  send,
  signIn,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { Answer, ShellInterceptor, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * Permissions and context on the composed Commerce Storefront API (#1419, #1420; #1427 rows ID-07, ID-09, RD-01): two
 * Retail profiles of one customer under a Permission revoked by Customer Context's published Action, a profile under
 * reconciliation, several eligible Markets and several selling companies, and a Variant combination Catalog never
 * recorded.
 */

const MULTI_APP = 'shop-multi';
const postalAddress = { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };
const newAddress = { label: 'Doma', postalAddress, purposes: ['DELIVERY'] };

const expectStatus = Effect.fn(function* expectStatus(world: World, answer: Answer, status: number) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
});

const decoded = Effect.fn(function* decoded<Value, Encoded>(
  world: World,
  answer: Answer,
  schema: Schema.Codec<Value, Encoded>,
) {
  yield* expectStatus(world, answer, 200);
  return Schema.decodeUnknownSync(schema)(answer.text);
});

const GatewaySchema = Schema.fromJsonString(GatewayContextResponseSchema);
const PermissionStatesSchema = Schema.fromJsonString(Schema.toEncoded(RetailPortalPermissionStatesResponseSchema));
const TransitionSchema = Schema.fromJsonString(Schema.toEncoded(RetailPortalPermissionMutationResultSchema));
const ProfilesSchema = Schema.fromJsonString(StorefrontMeReadResponseSchema);

type Permission = RetailPortalPermissionStatesResponse['permissions'][number]['permissionCode'];

/**
 * A staff administrator's own requests to Customer Context, with their own API key and a gateway context of the
 * production Shell: the governed Permission states read and the published revoke Action.
 */
const portalAdministrator = (world: World, secret: string) => {
  const post = Effect.fn('PortalAdministrator.post')(function* post(path: string, body: Schema.JsonObject) {
    const context = yield* send(`${world.shellOrigin}/shell-super-app-api/auth/api-key/gateway-context`, {
      body: JSON.stringify({
        audience: 'commerce-customer-context',
        compositionRevision: world.compositionRevision,
        legalEntityId: world.companyA,
      }),
      headers: { 'content-type': 'application/json', 'x-api-key': secret },
      method: 'POST',
    });
    if (context.status !== 200) {
      return context;
    }
    const { apiBaseUrl, compositionRevision, token } = Schema.decodeUnknownSync(GatewaySchema)(context.text);
    return yield* send(`${world.shellOrigin}${apiBaseUrl}${path}`, {
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': yield* uuid,
        'x-correlation-id': 'd24-portal-admin',
        'x-ontos-composition-revision': compositionRevision,
      },
      method: 'POST',
    });
  });
  const bindingRef = (bindingId: string) => ({
    moduleId: 'commerce.customer-context',
    resourceId: bindingId,
    resourceType: 'commerce.customer-context.retail-portal-profile-binding',
    tenantId: world.tenantA,
  });
  const states = (bindingId: string) =>
    post('/reads/retail-portal-permission-states', { bindingRef: bindingRef(bindingId) });
  const revoke = (input: {
    readonly bindingId: string;
    readonly bindingRevision: number;
    readonly grantRevision: number | null;
    readonly permissionCode: Permission;
  }) =>
    post('/commerce-customer-context/actions/revoke-retail-portal-permission', {
      bindingRef: bindingRef(input.bindingId),
      expectedBindingRevision: input.bindingRevision,
      expectedGrantRevision: input.grantRevision,
      permissionCode: input.permissionCode,
      reason: 'D24 composed proof',
    });
  return { revoke, states };
};

type Administrator = ReturnType<typeof portalAdministrator>;

const permissionOf = Effect.fn(function* permissionOf(
  world: World,
  administrator: Administrator,
  input: { readonly bindingId: string; readonly permissionCode: Permission },
) {
  const { bindingRevision, permissions } = yield* decoded(
    world,
    yield* administrator.states(input.bindingId),
    PermissionStatesSchema,
  );
  const permission = permissions.find(({ permissionCode }) => permissionCode === input.permissionCode);
  if (permission === undefined) {
    return yield* new ComposedFixtureFailure({ reason: `No state of ${input.permissionCode}` });
  }
  return { bindingRevision, grantRevision: permission.grantRevision, state: permission.state };
});

const revokePublished = Effect.fn(function* revokePublished(
  world: World,
  administrator: Administrator,
  input: { readonly bindingId: string; readonly permissionCode: Permission },
) {
  const before = yield* permissionOf(world, administrator, input);
  expect(before.state).toBe('GRANTED');
  const transition = yield* decoded(world, yield* administrator.revoke({ ...input, ...before }), TransitionSchema);
  expect(transition).toMatchObject({ outcome: 'PERMISSION_REVOKED', permissionCode: input.permissionCode });
  const after = yield* permissionOf(world, administrator, input);
  expect(after).toMatchObject({ grantRevision: transition.grantRevision, state: 'REVOKED' });
  return after;
});

/** One person with their Retail profiles of the world's company, each bound by the owner's own routine. */
const seedCustomer = Effect.fn(function* seedCustomer(world: World) {
  const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
  const account = yield* seedPortalAccount(world.accessCase, scope);
  const bind = () => seedRetailProfile(world.accessCase, scope, account.principalId, account);
  return { account, bind, first: yield* bind(), scope, second: yield* bind() };
});

/** The saved addresses the owner holds for a profile: a refused change leaves the number unchanged. */
const savedAddresses = (world: World, profileId: string) =>
  world.accessCase.admin
    .unsafe<{ readonly total: number }>(
      `select count(*)::int as total from commerce_customer_context.saved_addresses
       where tenant_id = '${world.tenantA}' and customer_profile_id = '${profileId}'`,
    )
    .pipe(
      Effect.map(([row]) => row?.total ?? -1),
      Effect.orDie,
    );

const customerRequests = (world: World, input: { readonly bearer: string; readonly cookie: string }) => {
  const { bearer, cookie } = input;
  const read = (path: string) => world.storefrontCall({ bearer, cookie, path });
  const profile = (profileId: string, suffix = '') => read(`retail-profiles/${profileId}${suffix}`);
  return {
    add: (profileId: string) =>
      uuid.pipe(
        Effect.flatMap((key) =>
          world.storefrontCall({
            bearer,
            body: newAddress,
            cookie,
            idempotencyKey: `permission-${key}`,
            path: `retail-profiles/${profileId}/addresses`,
          }),
        ),
      ),
    listed: Effect.gen(function* listedProfiles() {
      const subjects = yield* decoded(world, yield* read('me'), ProfilesSchema);
      // A `B2C` request is answered Retail profiles; the Counterparty answer would fail the comparison.
      return 'retailProfiles' in subjects
        ? subjects.retailProfiles.map(({ profileId }) => profileId)
        : ['counterparties'];
    }),
    me: read('me'),
    profile,
  };
};

const sorted = (...ids: readonly string[]) => EffectArray.sort(ids, Order.String);

const permissionOwnerUnavailable: ShellInterceptor = (call, forward) =>
  call.pathname.includes('/module-api/') && call.pathname.includes(`/${customerContext}`)
    ? Effect.succeed(new Response(null, { status: 503 }))
    : forward;

/** The owner that decides a Retail Permission answers nothing but unavailability for the length of one step. */
const withPermissionOwnerUnavailable = <Value, Failure, Requirements>(
  world: World,
  step: Effect.Effect<Value, Failure, Requirements>,
) => Effect.scoped(world.intercept(permissionOwnerUnavailable).pipe(Effect.andThen(step)));

/**
 * ID-07, two explicit steps after the revocations above. First the first profile's binding is revoked and recovered by
 * the owner: recovery restores no Permission, so that profile stays refused for the unchanged session and for a new
 * sign-in, while the second profile is served unchanged (the second profile after recovery). Then the Permission
 * owner is unavailable: nothing is served or changed from an earlier decision, and when it answers again the same
 * decisions stand.
 */
const keepsTheSecondProfileAfterRecovery = Effect.fn(function* keepsSecondProfile(
  world: World,
  input: {
    readonly account: Effect.Success<ReturnType<typeof seedCustomer>>['account'];
    readonly bearer: string;
    readonly first: { readonly profileId: string };
    readonly scope: { readonly legalEntityId: string; readonly tenantId: string };
    readonly second: { readonly profileId: string };
  },
) {
  const { account, bearer, first, scope, second } = input;
  const { accessCase } = world;
  expect(yield* revokeRetailBinding(accessCase, scope, first.profileId, account)).toBe('BINDING_REVOKED');
  expect(yield* recoverRetailBinding(accessCase, scope, first.profileId, account)).toBe('BINDING_RECOVERED');

  const refusesTheRecoveredProfile = Effect.fn(function* refusesRecovered(held: ReturnType<typeof customerRequests>) {
    const before = yield* savedAddresses(world, first.profileId);
    yield* expectProblem(world, yield* held.profile(first.profileId), 403, 'PROFILE_ACCESS_DENIED');
    yield* expectProblem(world, yield* held.profile(first.profileId, '/addresses'), 403, 'PROFILE_ACCESS_DENIED');
    yield* expectProblem(world, yield* held.add(first.profileId), 403, 'ACTION_PERMISSION_DENIED');
    expect(yield* savedAddresses(world, first.profileId)).toBe(before);
  });
  const servesTheSecondProfile = Effect.fn(function* servesSecond(held: ReturnType<typeof customerRequests>) {
    expect(yield* held.listed).toStrictEqual([second.profileId]);
    yield* expectStatus(world, yield* held.profile(second.profileId), 200);
    yield* expectStatus(world, yield* held.profile(second.profileId, '/addresses'), 200);
    yield* expectStatus(world, yield* held.add(second.profileId), 201);
  });
  const held = customerRequests(world, { bearer, cookie: yield* signIn(world, account.email) });
  yield* refusesTheRecoveredProfile(held);
  yield* servesTheSecondProfile(held);

  const outage = customerRequests(world, { bearer, cookie: yield* signIn(world, account.email) });
  const savedBefore = [yield* savedAddresses(world, first.profileId), yield* savedAddresses(world, second.profileId)];
  yield* withPermissionOwnerUnavailable(
    world,
    Effect.gen(function* duringTheOutage() {
      for (const { profileId } of [first, second]) {
        yield* expectProblem(world, yield* outage.profile(profileId), 503, 'CUSTOMER_DATA_UNAVAILABLE');
        // The owner cannot answer what it recorded for the change, so the change is not sent: it is unavailable,
        // never applied or denied.
        yield* expectProblem(world, yield* outage.add(profileId), 503, 'ACTION_SERVICE_UNAVAILABLE');
      }
      yield* expectProblem(world, yield* outage.me, 503, 'CUSTOMER_DATA_UNAVAILABLE');
    }),
  );
  expect([yield* savedAddresses(world, first.profileId), yield* savedAddresses(world, second.profileId)]).toStrictEqual(
    savedBefore,
  );
  // The outage granted nothing and withdrew nothing.
  yield* refusesTheRecoveredProfile(outage);
  yield* servesTheSecondProfile(outage);
});

/**
 * ID-07: a Permission revoked by the published Action stops the next request of the unchanged session for that profile
 * and that Permission alone, and nothing grants it again.
 */
const followsThePublishedRevocation = Effect.fn(function* followsRevocation(world: World) {
  const { account, first, scope, second } = yield* seedCustomer(world);
  const person = world.accessCase.ids.get('member')?.principalId ?? '';
  const { secret } = yield* world.bindKey(person, world.tenantA);
  const administrator = portalAdministrator(world, secret);

  // Without the role the published Action changes nothing.
  expect(
    (yield* administrator.revoke({
      bindingId: first.bindingId,
      bindingRevision: 1,
      grantRevision: 1,
      permissionCode: 'retail.address_book.manage',
    })).status,
  ).toBe(403);
  yield* world.accessCase.assignRole({
    capabilityKeys: [
      'commerce.customer-context.retail-portal-permission.read',
      'commerce.customer-context.retail-portal-permission.revoke',
    ],
    legalEntityId: world.companyA,
    persona: 'member',
  });

  const bearer = yield* world.accessToken(world.storefront);
  const requests = customerRequests(world, { bearer, cookie: yield* signIn(world, account.email) });
  expect(yield* requests.listed).toStrictEqual(sorted(first.profileId, second.profileId));
  for (const { profileId } of [first, second]) {
    yield* expectStatus(world, yield* requests.profile(profileId), 200);
    yield* expectStatus(world, yield* requests.add(profileId), 201);
  }

  const manage = { bindingId: first.bindingId, permissionCode: 'retail.address_book.manage' } as const;
  const revokedManage = yield* revokePublished(world, administrator, manage);
  const refusesTheRevokedChange = Effect.fn(function* refusesChange(held: typeof requests) {
    const before = yield* savedAddresses(world, first.profileId);
    // The earlier served change is counted, so an unchanged count means no further one.
    expect(before).toBe(1);
    yield* expectProblem(world, yield* held.add(first.profileId), 403, 'ACTION_PERMISSION_DENIED');
    expect(yield* savedAddresses(world, first.profileId)).toBe(before);
  });
  yield* refusesTheRevokedChange(requests);
  // Only that Permission of only that profile: its other operations and the other profile go on.
  yield* expectStatus(world, yield* requests.profile(first.profileId), 200);
  yield* expectStatus(world, yield* requests.profile(first.profileId, '/addresses'), 200);
  yield* expectStatus(world, yield* requests.add(second.profileId), 201);

  const profileRead = { bindingId: first.bindingId, permissionCode: 'retail.profile.read' } as const;
  const revokedRead = yield* revokePublished(world, administrator, profileRead);
  const refusesBoth = Effect.fn(function* refusesBoth(held: typeof requests) {
    yield* expectProblem(world, yield* held.profile(first.profileId), 403, 'PROFILE_ACCESS_DENIED');
    yield* refusesTheRevokedChange(held);
    expect(yield* held.listed).toStrictEqual([second.profileId]);
    yield* expectStatus(world, yield* held.profile(first.profileId, '/addresses'), 200);
    yield* expectStatus(world, yield* held.profile(second.profileId), 200);
    yield* expectStatus(world, yield* held.add(second.profileId), 201);
  });
  yield* refusesBoth(requests);

  // No later sign-in or request grants either code again.
  yield* refusesBoth(customerRequests(world, { bearer, cookie: yield* signIn(world, account.email) }));
  expect(yield* permissionOf(world, administrator, manage)).toStrictEqual(revokedManage);
  expect(yield* permissionOf(world, administrator, profileRead)).toStrictEqual(revokedRead);
  const [ledger] = yield* world.accessCase.admin
    .unsafe<{ readonly after_revoke: number }>(
      `select count(*)::int as after_revoke
       from commerce_customer_context.retail_portal_permission_grant_transitions later
       where later.tenant_id = '${world.tenantA}' and later.retail_portal_profile_binding_id = '${first.bindingId}'
         and later.permission_code in ('retail.address_book.manage', 'retail.profile.read')
         and later.revision > 2`,
    )
    .pipe(Effect.orDie);
  expect(ledger).toStrictEqual({ after_revoke: 0 });
  yield* keepsTheSecondProfileAfterRecovery(world, { account, bearer, first, scope, second });
});

/**
 * A profile under reconciliation (#327, #1419): neither it nor another profile in its place is served, and no change
 * reaches it.
 */
const refusesAProfileUnderReconciliation = Effect.fn(function* refusesUnderReconciliation(world: World) {
  const { account, bind, first, scope, second } = yield* seedCustomer(world);
  const unaffected = yield* bind();
  const bearer = yield* world.accessToken(world.storefront);
  const requests = customerRequests(world, { bearer, cookie: yield* signIn(world, account.email) });
  yield* expectStatus(world, yield* requests.profile(first.profileId), 200);
  yield* expectStatus(world, yield* requests.add(first.profileId), 201);

  expect(yield* openRetailReconciliation(world.accessCase, scope, [first, second], account.principalId)).toBe(
    'RECONCILIATION_OPENED',
  );
  const me = yield* requests.me;
  yield* expectProblem(world, me, 409, 'PROFILE_RECONCILIATION_REQUIRED');
  for (const { profileId } of [first, second, unaffected]) {
    expect(me.text).not.toContain(profileId);
  }
  for (const { partyId, profileId } of [first, second]) {
    const before = yield* savedAddresses(world, profileId);
    for (const suffix of ['', '/addresses', '/default-addresses']) {
      const answer = yield* requests.profile(profileId, suffix);
      yield* expectProblem(world, answer, 403, 'PROFILE_ACCESS_DENIED');
      expect(answer.text).not.toContain(partyId);
      expect(answer.text).not.toContain('Dlouhá');
    }
    yield* expectProblem(world, yield* requests.add(profileId), 403, 'ACTION_PERMISSION_DENIED');
    expect(yield* savedAddresses(world, profileId)).toBe(before);
  }
  // The case blocks its own profiles; a profile outside it keeps its own answer.
  yield* expectStatus(world, yield* requests.profile(unaffected.profileId), 200);
});

const selection = (marketId: string, sellingLegalEntityId: string) =>
  `?marketId=${marketId}&sellingLegalEntityId=${sellingLegalEntityId}`;

const context = Effect.fn(function* context(
  world: World,
  bearer: string,
  options: Parameters<World['context']>[1] = {},
) {
  return yield* decoded(world, yield* world.context(bearer, options), ContextSchema);
});

const multiClientOf = (world: World) => {
  const [client] = world.additionalStorefronts;
  return client === undefined
    ? Effect.die(new ComposedFixtureFailure({ reason: 'The world has no storefront of several companies' }))
    : Effect.succeed(client);
};

/**
 * A storefront selling for two companies: two B2C and two B2B Markets of the first, one B2C Market of the second.
 */
const seedMultiStorefront = Effect.fn(function* seedMultiStorefront(world: World) {
  yield* seedStorefront(world.accessCase, {
    allowedChannels: '["B2C","B2B"]',
    appId: MULTI_APP,
    client: world.additionalStorefronts.at(0),
    tenantId: world.tenantA,
  });
  const market = (businessCode: string, channel: 'B2B' | 'B2C', sellingLegalEntityId: string) =>
    seedMarket(world.accessCase, {
      appId: MULTI_APP,
      businessCode,
      channel,
      sellingLegalEntityId,
      tenantId: world.tenantA,
    });
  return {
    business: [
      yield* market('D24_B2B_1', 'B2B', world.companyA),
      yield* market('D24_B2B_2', 'B2B', world.companyA),
    ] as const,
    first: yield* market('D24_M1', 'B2C', world.companyA),
    second: yield* market('D24_M2', 'B2C', world.companyA),
    sibling: yield* market('D24_S1', 'B2C', world.siblingCompany),
  };
});

type Markets = Effect.Success<ReturnType<typeof seedMultiStorefront>>;

/**
 * Demo admits a Storefront Client as a module call's subject only in the one company its active binding registers (D6,
 * O73), and a Storefront has one active client: a storefront configured for several companies serves its first, and
 * the Shell refuses every exchange of a token for another one before any owner is asked.
 */
const refusedOtherCompany = (world: World, answer: Answer) =>
  expectProblem(world, answer, 403, 'STOREFRONT_NOT_PERMITTED');

/** ID-09: the storefront's token for its first company sees only that company's Markets; another company's is refused. */
const keepsSellingCompaniesApart = Effect.fn(function* keepsCompaniesApart(world: World, markets: Markets) {
  const client = yield* multiClientOf(world);
  const { companyA, siblingCompany } = world;

  // With two configured companies none is chosen for the storefront.
  const basic = Buffer.from(`${client.principalId}:${client.secret}`).toString('base64');
  const unnamed = yield* send(`${world.shellOrigin}/shell-super-app-api/auth/oauth2/token`, {
    body: 'grant_type=client_credentials',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
      'x-forwarded-for': '203.0.113.9',
    },
    method: 'POST',
  });
  expect(unnamed.status, unnamed.text).toBe(400);
  expect(unnamed.text).toContain('invalid_request');

  const firstSeller = yield* world.accessToken(client, companyA);
  const otherSeller = yield* world.accessToken(client, siblingCompany);
  const choice = (marketId: string, channel: 'B2B' | 'B2C' = 'B2C') => ({
    channel,
    marketId,
    sellingLegalEntityId: companyA,
  });

  // Several eligible Markets: a selection is required and no default is made up.
  const open = yield* context(world, firstSeller);
  expect(open.status).toBe('SELECTION_REQUIRED');
  expect(open.market).toBeUndefined();
  expect(open.choices.toSorted((a, b) => a.marketId.localeCompare(b.marketId))).toStrictEqual(
    sorted(markets.first, markets.second).map((marketId) => choice(marketId)),
  );
  for (const marketId of [markets.first, markets.second]) {
    const chosen = yield* context(world, firstSeller, { query: selection(marketId, companyA) });
    expect(chosen.market).toStrictEqual({ marketId, selectionSource: 'EXPLICIT', sellingLegalEntityId: companyA });
  }
  // The other company's token is refused (D6): it reaches neither that company's Market nor the first one's.
  const other = yield* world.context(otherSeller);
  yield* refusedOtherCompany(world, other);
  for (const marketId of [markets.sibling, markets.first, markets.second]) {
    expect(other.text).not.toContain(marketId);
  }
  // Rewriting the seller or the Market in the request switches neither.
  for (const query of [selection(markets.sibling, siblingCompany), selection(markets.sibling, companyA)]) {
    yield* expectProblem(world, yield* world.context(firstSeller, { query }), 422, 'MARKET_UNAVAILABLE_FOR_SELECTION');
  }
  for (const query of [selection(markets.first, companyA), selection(markets.first, siblingCompany)]) {
    yield* refusedOtherCompany(world, yield* world.context(otherSeller, { query }));
  }

  // B2B: its own Markets, the same rule, and no Retail route.
  const business = yield* context(world, firstSeller, { channel: 'B2B' });
  expect(business.status).toBe('SELECTION_REQUIRED');
  expect(business.choices.toSorted((a, b) => a.marketId.localeCompare(b.marketId))).toStrictEqual(
    sorted(...markets.business).map((marketId) => choice(marketId, 'B2B')),
  );
  const [businessMarket] = markets.business;
  const chosenBusiness = yield* context(world, firstSeller, {
    channel: 'B2B',
    query: selection(businessMarket, companyA),
  });
  expect(chosenBusiness).toMatchObject({ channel: 'B2B', market: { marketId: businessMarket }, status: 'RESOLVED' });
  yield* expectProblem(
    world,
    yield* world.context(firstSeller, { channel: 'B2B', query: selection(markets.first, companyA) }),
    422,
    'MARKET_UNAVAILABLE_FOR_SELECTION',
  );
  // Nor on B2B: nothing is borrowed from the first company.
  const unconfigured = yield* world.context(otherSeller, { channel: 'B2B' });
  yield* refusedOtherCompany(world, unconfigured);
  for (const marketId of [...markets.business, markets.first]) {
    expect(unconfigured.text).not.toContain(marketId);
  }
  yield* expectProblem(
    world,
    yield* world.storefrontCall({
      bearer: firstSeller,
      channel: 'B2B',
      path: `retail-profiles/${world.customer.profileId}`,
    }),
    403,
    'STOREFRONT_CHANNEL_FORBIDDEN',
  );
});

/** One person's profiles in the two companies: the first company's token lists and opens only its own. */
const keepsEachCompanysProfiles = Effect.fn(function* keepsCompanysProfiles(world: World) {
  const client = yield* multiClientOf(world);
  const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
  const account = yield* seedPortalAccount(world.accessCase, scope);
  const own = yield* seedRetailProfile(world.accessCase, scope, account.principalId, account);
  const sibling = yield* seedRetailProfile(
    world.accessCase,
    { ...scope, legalEntityId: world.siblingCompany },
    account.principalId,
    account,
  );
  const cookie = yield* signIn(world, account.email);
  const requests = customerRequests(world, { bearer: yield* world.accessToken(client, world.companyA), cookie });
  expect(yield* requests.listed).toStrictEqual([own.profileId]);
  yield* expectStatus(world, yield* requests.profile(own.profileId), 200);
  const refused = yield* requests.profile(sibling.profileId);
  yield* expectProblem(world, refused, 403, 'PROFILE_ACCESS_DENIED');
  expect(refused.text).not.toContain(sibling.partyId);
  yield* expectProblem(world, yield* requests.add(sibling.profileId), 403, 'ACTION_PERMISSION_DENIED');
  // The other company's token opens neither profile, its own company's included (D6).
  const other = customerRequests(world, { bearer: yield* world.accessToken(client, world.siblingCompany), cookie });
  for (const answer of [
    yield* other.me,
    yield* other.profile(sibling.profileId),
    yield* other.profile(own.profileId),
  ]) {
    yield* refusedOtherCompany(world, answer);
    for (const { partyId } of [own, sibling]) {
      expect(answer.text).not.toContain(partyId);
    }
  }
});

/**
 * The company's one Catalog-ready Product, shown by an ALLOW rule. RD-01: allowing a combination no Variant records
 * changes nothing a visitor is answered, which names the recorded Variants alone and states no availability.
 */
interface RecordedVariantRow {
  readonly package_option_id: string | null;
  readonly unit_id: string;
  readonly variant_id: string;
}

const presentsNoUnrecordedCombination = Effect.fn(function* presentsNoUnrecorded(world: World) {
  const [product] = yield* seedCatalogProducts(world.accessCase, { count: 1, tenantId: world.tenantA });
  if (product === undefined) {
    return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce a Product' });
  }
  const { productId } = product;
  const bind = yield* assortmentPolicyOf(world.accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontApplicationId: world.applicationId,
    tenantId: world.tenantA,
  });
  yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
  const requests = productRequests(world, yield* world.accessToken(world.storefront));
  const recorded = yield* world.accessCase.admin
    .unsafe<RecordedVariantRow>(
      `select v.variant_id, d.unit_id, p.package_definition_id as package_option_id from catalog.product_variants v
       join catalog.variant_unit_divisibility d on d.tenant_id = v.tenant_id and d.variant_id = v.variant_id
       left join catalog.package_definitions p on p.tenant_id = v.tenant_id and p.variant_id = v.variant_id
       where v.product_id = '${productId}' and v.lifecycle_state = 'ACTIVE' and v.combination_key is not null
       order by v.variant_id`,
    )
    .pipe(Effect.orDie);
  expect(recorded).toHaveLength(2);
  const expected = {
    channel: 'B2C',
    locale: 'en',
    name: 'Observed sample',
    notices: [],
    productId,
    provenance: {
      product: 'commerce.catalog.api.customer-product-detail',
      visibility: 'commerce.assortment.api.storefront-product-visibility',
    },
    // Each Variant states the Unit it counts in and that Unit's own label; the fixture records no localized Variant name.
    variants: recorded.map(({ package_option_id: packageOptionId, unit_id: unitId, variant_id: variantId }) => {
      const variant = { unitId, unitLabel: 'Sample piece', variantId };
      return packageOptionId === null
        ? variant
        : { ...variant, packageOptions: [{ packageOptionId, unitId, unitLabel: 'Sample piece' }] };
    }),
    visibilityContext: 'PUBLIC',
  };
  const answered = Effect.fn(function* answeredProduct() {
    const detail = yield* requests.detail(productId);
    yield* expectStatus(world, detail, 200);
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(detail.text)).toStrictEqual(expected);
    Schema.decodeUnknownSync(Schema.fromJsonString(StorefrontProductsDetailResponseSchema))(detail.text);
    const list = yield* requests.list();
    yield* expectStatus(world, list, 200);
    return [detail.text, list.text] as const;
  });
  const before = yield* answered();

  // Surface finish may now also be `satin`; no Variant of that finish is recorded.
  expect(yield* allowUnrecordedVariantValue(world.accessCase, { productId, tenantId: world.tenantA })).toStrictEqual({
    allowedValues: 3,
  });
  const after = yield* answered();
  expect(after).toStrictEqual(before);
  for (const text of after) {
    expect(text).not.toContain('satin');
    expect(text.toLowerCase()).not.toContain('availab');
  }
  return productId;
});

/** ID-09 for a read that needs a Market: several eligible ones require the choice, and the choice is verified. */
const requiresTheMarketForProducts = Effect.fn(function* requiresTheMarket(
  world: World,
  input: { readonly markets: Markets; readonly productId: string },
) {
  const { markets, productId } = input;
  const client = yield* multiClientOf(world);
  const requests = productRequests(world, yield* world.accessToken(client, world.companyA));
  for (const answer of [yield* requests.list(), yield* requests.detail(productId)]) {
    yield* expectProblem(world, answer, 409, 'MARKET_SELECTION_REQUIRED');
    expect(answer.text).not.toContain(productId);
  }
  for (const marketId of [markets.first, markets.second]) {
    const chosen = `locale=en&marketId=${marketId}`;
    yield* expectStatus(world, yield* requests.detail(productId, chosen), 200);
    const list = yield* requests.list(chosen);
    yield* expectStatus(world, list, 200);
    expect(list.text).toContain(productId);
  }
  yield* expectProblem(
    world,
    yield* requests.list(`locale=en&marketId=${markets.sibling}`),
    422,
    'MARKET_UNAVAILABLE_FOR_SELECTION',
  );
  // An anonymous visitor of the other company gets nothing the first company's rule shows (#1794): its token is refused.
  const sibling = productRequests(world, yield* world.accessToken(client, world.siblingCompany));
  for (const answer of [yield* sibling.list(), yield* sibling.detail(productId)]) {
    yield* refusedOtherCompany(world, answer);
    expect(answer.text).not.toContain(productId);
  }
});

/**
 * ID-09: the owner's Current Market facts decide. A suspended Market leaves the choice, and two Current associations
 * of one seller, Market and Channel are a configuration conflict answered without any Market.
 */
const answersAMarketConflictAsUnavailable = Effect.fn(function* answersConflict(
  world: World,
  input: { readonly markets: Markets; readonly productId: string },
) {
  const { markets, productId } = input;
  const { companyA, tenantA } = world;
  const client = yield* multiClientOf(world);
  const bearer = yield* world.accessToken(client, companyA);

  yield* world.sql(
    `insert into commerce_market_catalog.market_lifecycle_periods
       (tenant_id, market_id, selling_legal_entity_id, revision_number, lifecycle, effective_from, reason,
        action_invocation_id, acting_principal_id, recorded_at)
     values ('${tenantA}', '${markets.second}', '${companyA}', 2, 'SUSPENDED', now() - interval '1 hour', 'D24 fixture',
             '${yield* uuid}', '${yield* uuid}', now() - interval '1 hour')`,
  );
  expect((yield* context(world, bearer)).market).toStrictEqual({
    marketId: markets.first,
    selectionSource: 'SOLE_ELIGIBLE',
    sellingLegalEntityId: companyA,
  });
  yield* expectProblem(
    world,
    yield* world.context(bearer, { query: selection(markets.second, companyA) }),
    422,
    'MARKET_UNAVAILABLE_FOR_SELECTION',
  );

  // The owner's own routine refuses this overlap, so the fixture writes the inconsistent pair directly.
  const duplicate = yield* uuid;
  yield* world.sql(
    `insert into commerce_market_catalog.storefront_associations
       (storefront_association_id, tenant_id, selling_legal_entity_id, created_by_action_invocation_id,
        created_by_principal_id, recorded_at)
     values ('${duplicate}', '${tenantA}', '${companyA}', '${yield* uuid}', '${yield* uuid}', now() - interval '2 day')`,
  );
  yield* world.sql(
    `insert into commerce_market_catalog.storefront_association_revisions
       (tenant_id, storefront_association_id, revision_number, market_id, market_definition_revision_id,
        selling_legal_entity_id, storefront_app_id, channel, effective_from, provenance_kind, provenance_reference,
        reason, action_invocation_id, acting_principal_id, recorded_at)
     select tenant_id, '${duplicate}', 1, market_id, market_definition_revision_id, selling_legal_entity_id,
            storefront_app_id, channel, effective_from, provenance_kind, 'd24-conflict', reason, '${yield* uuid}',
            acting_principal_id, recorded_at
     from commerce_market_catalog.storefront_association_revisions
     where tenant_id = '${tenantA}' and market_id = '${markets.first}' and storefront_app_id = '${MULTI_APP}'`,
  );
  for (const query of ['', selection(markets.first, companyA)]) {
    const answer = yield* world.context(bearer, { query });
    yield* expectProblem(world, answer, 503, 'AUTHORIZATION_UNAVAILABLE');
    expect(answer.text).not.toContain(markets.first);
  }
  const products = productRequests(world, bearer);
  const detail = yield* products.detail(productId, `locale=en&marketId=${markets.first}`);
  yield* expectProblem(world, detail, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
  expect(detail.text).not.toContain('Observed sample');
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'permissions and context on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'follows the published revocation, reconciliation, several Markets and sellers, and recorded Variants alone',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* storefrontPermissionsAndContext() {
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
                  additionalStorefronts: [{ sellingLegalEntityIds: accessCase.companies, storefrontAppId: MULTI_APP }],
                  routeDeadlineMillis: 60_000,
                },
              );
              yield* followsThePublishedRevocation(world);
              yield* refusesAProfileUnderReconciliation(world);
              const productId = yield* presentsNoUnrecordedCombination(world);
              const markets = yield* seedMultiStorefront(world);
              yield* keepsSellingCompaniesApart(world, markets);
              yield* keepsEachCompanysProfiles(world);
              yield* requiresTheMarketForProducts(world, { markets, productId });
              // Last: it leaves the Market configuration inconsistent.
              yield* answersAMarketConflictAsUnavailable(world, { markets, productId });
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
