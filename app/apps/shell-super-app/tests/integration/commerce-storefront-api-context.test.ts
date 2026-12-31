import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Array as EffectArray, Effect, Layer, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { decodeJwt } from 'jose';
import { StorefrontRetailAddressBookAddResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/retail-address-book.ts';
import {
  openRetailReconciliation,
  revokeRetailBinding,
  revokeRetailPermission,
  seedPortalAccount,
  seedRetailProfile,
} from '../support/commerce-storefront-customer.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  registry,
  customerContext,
  marketCatalog,
  assortment,
  ContextSchema,
  ProductDetailSchema,
  sharedAdmissionEnds,
  uuid,
  ComposedFixtureFailure,
  makeWorld,
  diagnostics,
  expectProblem,
  productRequests,
  expectProducts,
  send,
  signIn,
} from '../support/commerce-storefront-world.ts';
import type { World, Answer } from '../support/commerce-storefront-world.ts';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
/*
 * The Commerce Storefront API end to end (#1414, #1417-#1420, #1422, #1423): a token of the production Shell token
 * endpoint, the real edge process, the real Storefront Registry, Customer Context, Market Catalog, Catalog and
 * Assortment processes over one isolated case database, with every module-to-module call delegated and relayed through
 * the Shell on loopback. A signed-in customer is a real Commerce Portal session of the Customer Context process, proven
 * again by the Shell before each customer assertion. The storefront learns its profile selectors from `/me` alone. An
 * anonymous visitor browses Products with the storefront's own token and nothing else (#700, #701).
 */

/** token -> edge -> Registry -> Customer Context -> Market Catalog -> allowlisted answer. */
const answersContext = Effect.fn(function* answersContext(world: World) {
  const token = yield* world.accessToken(world.storefront);
  const answer = yield* world.context(token);
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(answer.headers.get('x-correlation-id')).toBe('d24-composed');
  const choice = { channel: 'B2C', marketId: world.marketId, sellingLegalEntityId: world.companyA };
  expect(yield* Schema.decodeUnknownEffect(ContextSchema)(answer.text)).toStrictEqual({
    channel: 'B2C',
    choices: [choice],
    market: { marketId: world.marketId, selectionSource: 'SOLE_ELIGIBLE', sellingLegalEntityId: world.companyA },
    status: 'RESOLVED',
  });

  const selected = yield* world.context(token, {
    query: `?marketId=${world.marketId}&sellingLegalEntityId=${world.companyA}`,
  });
  expect(selected.status, selected.text).toBe(200);
  expect((yield* Schema.decodeUnknownEffect(ContextSchema)(selected.text)).market?.selectionSource).toBe('EXPLICIT');

  yield* expectProblem(
    world,
    yield* world.context(token, { query: `?marketId=${world.marketId}` }),
    400,
    'REQUEST_INVALID',
  );
  yield* expectProblem(world, yield* world.context(token, { query: '?profileId=other' }), 400, 'REQUEST_INVALID');
  yield* expectProblem(
    world,
    yield* world.context(token, {
      query: `?marketId=${world.marketId}&sellingLegalEntityId=${yield* uuid}`,
    }),
    422,
    'MARKET_UNAVAILABLE_FOR_SELECTION',
  );
  // The public context takes no customer session: a forged one is not looked at, not refused.
  const forged = yield* world.context(token, {
    headers: { 'ontos-customer-session': 'commerce-portal.session=forged' },
  });
  const alone = yield* world.context(token);
  expect({ status: forged.status, text: forged.text }).toStrictEqual({ status: alone.status, text: alone.text });
});

/** Only an actor-less storefront access token identifies a request; nothing else reaches an owner. */
const refusesOtherCredentials = Effect.fn(function* refusesOtherCredentials(world: World) {
  const token = yield* world.accessToken(world.storefront);
  const missing = yield* world.context(null);
  yield* expectProblem(world, missing, 401, 'STOREFRONT_AUTHENTICATION_FAILED');
  expect(missing.headers.get('www-authenticate')).toBe('Bearer');
  yield* expectProblem(world, yield* world.context(world.storefront.secret), 401, 'STOREFRONT_AUTHENTICATION_FAILED');

  const claims = decodeJwt(token);
  const { tokenUse: _tokenUse, ...ordinary } = claims;
  yield* expectProblem(
    world,
    yield* world.context(yield* world.signed({ ...ordinary, jti: yield* uuid })),
    401,
    'STOREFRONT_AUTHENTICATION_FAILED',
  );
  const delegated = yield* world.signed({
    ...ordinary,
    act: {
      appId: customerContext,
      buildMarker: world.markerOf(customerContext),
      principalId: world.customerModule.principalId,
    },
    jti: yield* uuid,
    ver: 3,
  });
  yield* expectProblem(world, yield* world.context(delegated), 401, 'STOREFRONT_AUTHENTICATION_FAILED');
});

/** The wrong Channel, application or Tenant gets nothing, and the Registry's Current state decides each request. */
const refusesOtherContexts = Effect.fn(function* refusesOtherContexts(world: World) {
  const token = yield* world.accessToken(world.storefront);
  yield* expectProblem(world, yield* world.context(token, { channel: 'B2B' }), 403, 'STOREFRONT_CHANNEL_FORBIDDEN');
  yield* expectProblem(
    world,
    yield* world.context(yield* world.accessToken(world.unregistered)),
    403,
    'STOREFRONT_NOT_CURRENT',
  );
  // The other Tenant has the same application id and no registration: nothing of Tenant A is answered.
  const foreign = yield* world.context(yield* world.accessToken(world.foreignStorefront));
  yield* expectProblem(world, foreign, 403, 'STOREFRONT_NOT_CURRENT');
  expect(foreign.text).not.toContain(world.marketId);

  const lifecycle = (state: string, revisionNumber: number) =>
    Effect.gen(function* revise() {
      yield* world.sql(
        `insert into storefront_registry.storefront_application_revisions
           (tenant_id, storefront_application_id, revision_number, allowed_channels, lifecycle, effective_from, reason,
            action_invocation_id, acting_principal_id)
         values ('${world.tenantA}', '${world.applicationId}', ${revisionNumber}, '["B2C"]'::jsonb, '${state}',
                 now() - interval '1 hour', 'D24 fixture', '${yield* uuid}', '${yield* uuid}')`,
      );
      yield* world.sql(
        `update storefront_registry.storefront_applications set current_revision = ${revisionNumber}
         where storefront_application_id = '${world.applicationId}'`,
      );
    });
  yield* lifecycle('SUSPENDED', 2);
  yield* sharedAdmissionEnds;
  yield* expectProblem(world, yield* world.context(token), 403, 'STOREFRONT_NOT_CURRENT');
  yield* lifecycle('ACTIVE', 3);
  expect((yield* world.context(token)).status).toBe(200);

  const moduleState = (state: string) =>
    world.sql(
      `update core.tenant_module_states set state = '${state}'
       where tenant_id = '${world.tenantA}' and module_key = 'commerce.storefront-api'`,
    );
  yield* moduleState('inactive');
  yield* expectProblem(world, yield* world.context(token), 403, 'STOREFRONT_NOT_PERMITTED');
  yield* moduleState('active');
});

const AddedSchema = Schema.fromJsonString(StorefrontRetailAddressBookAddResponseSchema);
const JsonSchema = Schema.fromJsonString(Schema.Unknown);
const postalAddress = { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };

const expectJson = Effect.fn(function* expectJson(world: World, answer: Answer, status: number, body: Schema.Json) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(yield* Schema.decodeUnknownEffect(JsonSchema)(answer.text)).toStrictEqual(body);
});

interface CustomerRequests {
  readonly bearer: string;
  readonly cookie: string;
  readonly profile: string;
  readonly world: World;
}

/** The entity tag of a revision, as `ETag` answers it and `If-Match` states it. */
const entityTag = (revision: number) => `"${revision}"`;

const customerRequests = ({ bearer, cookie, profile, world }: CustomerRequests) => ({
  change: (
    path: string,
    body: Schema.JsonObject | undefined,
    idempotencyKey: string,
    method = 'POST',
    ifMatch?: string,
  ) => world.storefrontCall({ bearer, body, cookie, idempotencyKey, ifMatch, method, path: `${profile}/${path}` }),
  read: (path: string) => world.storefrontCall({ bearer, cookie, path: `${profile}${path}` }),
});

const activeProfiles = (...profiles: readonly { readonly profileId: string }[]) => ({
  retailProfiles: EffectArray.sort(
    profiles.map(({ profileId }) => profileId),
    Order.String,
  ).map((profileId) => ({ profileId, state: 'ACTIVE' })),
});

/**
 * The first call of a signed-in storefront: only the customer's own session, no profile selector. The answer follows
 * the owner's Current bindings and Permissions request by request, and every refusal tells nothing about profiles.
 */
const namesTheCustomersProfiles = Effect.fn(function* namesTheCustomersProfiles(world: World) {
  const { accessCase, tenantA } = world;
  const scope = { legalEntityId: world.companyA, tenantId: tenantA };
  const sibling = { legalEntityId: world.siblingCompany, tenantId: tenantA };
  const bearer = yield* world.accessToken(world.storefront);
  const mine = (cookie: string) => world.storefrontCall({ bearer, cookie, path: 'me' });

  // Exactly the world customer's own binding: neither the unbound profile nor the sibling company's one.
  const cookie = yield* signIn(world);
  const own = yield* mine(cookie);
  yield* expectJson(world, own, 200, activeProfiles(world.customer));
  expect(own.text).not.toContain(world.customer.partyId);
  // The listed selector is what opens the profile routes.
  const opened = yield* world.storefrontCall({ bearer, cookie, path: `retail-profiles/${world.customer.profileId}` });
  expect(opened.status, opened.text).toBe(200);

  // Another person of the same company: admitted, but bound to nothing yet.
  const shopper = yield* seedPortalAccount(accessCase, scope);
  const shopperCookie = yield* signIn(world, shopper.email);
  yield* expectJson(world, yield* mine(shopperCookie), 200, { retailProfiles: [] });

  // Several profiles, none chosen for the storefront; a binding in another company belongs to that company's token.
  const first = yield* seedRetailProfile(accessCase, scope, shopper.principalId, shopper);
  const second = yield* seedRetailProfile(accessCase, scope, shopper.principalId, shopper);
  yield* seedRetailProfile(accessCase, sibling, shopper.principalId, shopper);
  const several = yield* mine(shopperCookie);
  yield* expectJson(world, several, 200, activeProfiles(first, second));
  for (const hidden of [first.partyId, second.partyId, world.customer.profileId]) {
    expect(several.text).not.toContain(hidden);
  }
  yield* expectJson(world, yield* mine(cookie), 200, activeProfiles(world.customer));

  // A revoked Permission or binding removes its profile from the next answer of the unchanged session.
  yield* revokeRetailPermission(accessCase, {
    actorPrincipalId: shopper.principalId,
    bindingId: first.bindingId,
    legalEntityId: world.companyA,
    permissionCode: 'retail.profile.read',
    tenantId: tenantA,
  });
  yield* expectJson(world, yield* mine(shopperCookie), 200, activeProfiles(second));
  expect(yield* revokeRetailBinding(accessCase, scope, second.profileId, shopper)).toBe('BINDING_REVOKED');
  yield* expectJson(world, yield* mine(shopperCookie), 200, { retailProfiles: [] });

  // While two of the person's profiles await reconciliation, no profile is offered in their place.
  const third = yield* seedRetailProfile(accessCase, scope, shopper.principalId, shopper);
  const fourth = yield* seedRetailProfile(accessCase, scope, shopper.principalId, shopper);
  yield* expectJson(world, yield* mine(shopperCookie), 200, activeProfiles(third, fourth));
  expect(yield* openRetailReconciliation(accessCase, scope, [third, fourth], shopper.principalId)).toBe(
    'RECONCILIATION_OPENED',
  );
  const ambiguous = yield* mine(shopperCookie);
  yield* expectProblem(world, ambiguous, 409, 'PROFILE_RECONCILIATION_REQUIRED');
  expect(ambiguous.text).not.toContain(third.profileId);
  expect(ambiguous.text).not.toContain(fourth.profileId);

  // No access to the token's company and no Principal in the token's Tenant answer alike.
  const outsider = yield* seedPortalAccount(accessCase, sibling, [world.siblingCompany]);
  yield* seedRetailProfile(accessCase, sibling, outsider.principalId, outsider);
  const otherSeller = yield* mine(yield* signIn(world, outsider.email));
  yield* expectProblem(world, otherSeller, 403, 'PROFILE_ACCESS_DENIED');
  const otherTenant = yield* world.storefrontCall({
    bearer: yield* world.accessToken(world.foreignShop),
    cookie,
    path: 'me',
  });
  yield* expectProblem(world, otherTenant, 403, 'PROFILE_ACCESS_DENIED');
  expect(otherTenant.text).toBe(otherSeller.text);

  yield* expectProblem(world, yield* world.storefrontCall({ bearer, path: 'me' }), 401, 'CUSTOMER_SESSION_REQUIRED');
  yield* expectProblem(world, yield* mine('commerce-portal.session_token=forged'), 401, 'CUSTOMER_SESSION_INVALID');
  const b2b = yield* world.storefrontCall({ bearer, channel: 'B2B', cookie, path: 'me' });
  yield* expectProblem(world, b2b, 403, 'STOREFRONT_CHANNEL_FORBIDDEN');
  const signedOut = yield* world.portal('sign-out', { body: {}, cookie: shopperCookie });
  expect(signedOut.status, signedOut.text).toBe(200);
  yield* expectProblem(world, yield* mine(shopperCookie), 401, 'CUSTOMER_SESSION_INVALID');
});

/** token -> sign in -> profile -> address list -> add, with the replay and changed-payload answers. */
const servesSignedInCustomer = Effect.fn(function* servesSignedInCustomer(world: World) {
  const bearer = yield* world.accessToken(world.storefront);
  const cookie = yield* signIn(world);
  const profile = `retail-profiles/${world.customer.profileId}`;
  const { change, read } = customerRequests({ bearer, cookie, profile, world });

  const profileAnswer = yield* read('');
  yield* expectJson(world, profileAnswer, 200, {
    completeness: 'PARTIAL',
    profileId: world.customer.profileId,
    revision: 1,
    state: 'ACTIVE',
    unavailableSections: ['PARTY_IDENTITY', 'AUTHORIZATION', 'COMMERCE_SETTINGS'],
  });
  expect(profileAnswer.text).not.toContain(world.customer.partyId);
  yield* expectJson(world, yield* read('/addresses'), 200, { addresses: [] });

  const add = { label: 'Doma', postalAddress, purposes: ['BILLING', 'DELIVERY'] };
  const added = yield* change('addresses', add, 'composed-add');
  const log = added.status === 201 ? '' : yield* diagnostics(world);
  expect({ status: added.status, text: added.text }, log).toMatchObject({ status: 201 });
  const { address, outcome } = yield* Schema.decodeUnknownEffect(AddedSchema)(added.text);
  expect(outcome).toBe('ADDED');
  expect(address).toMatchObject({ label: 'Doma', postalAddress, revision: 1, source: 'COMMERCE' });
  const { addressId } = address;
  // The created address is read where `Location` names it, at the revision `ETag` names.
  expect(added.headers.get('location')).toBe(
    `/commerce-storefront-api-api/storefront/v1/${profile}/addresses/${addressId}`,
  );
  expect(added.headers.get('etag')).toBe(entityTag(1));
  yield* expectJson(world, yield* read('/addresses'), 200, { addresses: [address] });
  const item = yield* read(`/addresses/${addressId}`);
  yield* expectJson(world, item, 200, { address });
  expect(item.headers.get('etag')).toBe(entityTag(1));

  // The same request again answers what the owner committed for its key, marked as a replay; the same key for another
  // change is refused. Neither adds.
  const replayed = yield* change('addresses', add, 'composed-add');
  expect({ status: replayed.status, text: replayed.text }).toStrictEqual({ status: 201, text: added.text });
  expect(replayed.headers.get('idempotent-replayed')).toBe('true');
  expect(replayed.headers.get('location')).toBe(added.headers.get('location'));
  yield* expectProblem(
    world,
    yield* change('addresses', { ...add, label: 'Jinam' }, 'composed-add'),
    422,
    'ACTION_IDEMPOTENCY_CONFLICT',
  );
  yield* expectJson(world, yield* read('/addresses'), 200, { addresses: [address] });
  return { addressId, bearer, cookie, profile };
});

/** The other six changes reach their own owner Actions and answer the owner's current facts. */
const changesTheAddressBook = Effect.fn(function* changesTheAddressBook(
  world: World,
  session: Effect.Success<ReturnType<typeof servesSignedInCustomer>>,
) {
  const { addressId } = session;
  const { change, read } = customerRequests({ ...session, world });
  const answered = Effect.fn(function* answered(answer: Answer, expected: Schema.JsonObject) {
    const log = answer.status === 200 ? '' : yield* diagnostics(world);
    expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
    expect(yield* Schema.decodeUnknownEffect(JsonSchema)(answer.text)).toMatchObject(expected);
  });
  /** A removal answers `204` with no body; what it removed is read afterwards. */
  const removed = Effect.fn(function* removed(answer: Answer) {
    const log = answer.status === 204 ? '' : yield* diagnostics(world);
    expect({ status: answer.status, text: answer.text }, log).toStrictEqual({ status: 204, text: '' });
  });

  const select = { addressId };
  const billing = yield* change('default-addresses/billing', select, 'composed-billing', 'PUT', entityTag(0));
  yield* answered(billing, { defaults: { billingAddressId: addressId, revision: 1 }, outcome: 'SET' });
  expect(billing.headers.get('etag')).toBe(entityTag(1));
  yield* answered(yield* change('default-addresses/delivery', select, 'composed-delivery', 'PUT', entityTag(1)), {
    defaults: { billingAddressId: addressId, deliveryAddressId: addressId, revision: 2 },
    outcome: 'SET',
  });
  const defaults = yield* read('/default-addresses');
  yield* answered(defaults, {
    defaults: { billingAddressId: addressId, deliveryAddressId: addressId, revision: 2 },
  });
  expect(defaults.headers.get('etag')).toBe(entityTag(2));
  yield* removed(
    yield* change('default-addresses/billing', undefined, 'composed-clear-billing', 'DELETE', entityTag(2)),
  );
  yield* removed(
    yield* change('default-addresses/delivery', undefined, 'composed-clear-delivery', 'DELETE', entityTag(3)),
  );
  yield* answered(yield* read('/default-addresses'), { defaults: { revision: 4 } });
  yield* answered(
    yield* change(`addresses/${addressId}`, { label: 'Práce' }, 'composed-update', 'PATCH', entityTag(1)),
    { address: { addressId, label: 'Práce', revision: 2 }, outcome: 'UPDATED' },
  );
  yield* expectProblem(
    world,
    yield* change(`addresses/${addressId}`, { label: 'Staré' }, 'composed-stale', 'PATCH', entityTag(1)),
    412,
    'ACTION_REVISION_CONFLICT',
  );
  yield* expectProblem(
    world,
    yield* change(`addresses/${addressId}`, { label: 'Bez verze' }, 'composed-unversioned', 'PATCH'),
    428,
    'ACTION_REVISION_REQUIRED',
  );
  yield* removed(yield* change(`addresses/${addressId}`, undefined, 'composed-remove', 'DELETE', entityTag(2)));
  yield* expectJson(world, yield* read('/addresses'), 200, { addresses: [] });
});

/** A Medusa store, auth or admin route, as the storefront's former backend might still call it (#1415). */
const medusaRoutes = [
  ['GET', 'store/products'],
  ['GET', 'store/products/prod_01'],
  ['GET', 'store/customers/me'],
  ['POST', 'store/customers'],
  ['POST', 'store/carts'],
  ['POST', 'store/carts/cart_01/line-items'],
  ['POST', 'store/orders'],
  ['POST', 'auth/customer/emailpass'],
  ['GET', 'admin/products'],
] as const;

/** What a Medusa client sends beside the request: its publishable key, access token and cart or region identifiers. */
const medusaHeaders = {
  'x-medusa-access-token': 'medusa_token',
  'x-publishable-api-key': 'pk_medusa_publishable',
};
const medusaBody = {
  cart_id: 'cart_01',
  items: [{ quantity: 1, variant_id: 'variant_01' }],
  metadata: { source: 'medusa' },
  region_id: 'reg_01',
};

const edgePrefix = '/commerce-storefront-api-api';
/** The headers of a signed-in storefront's own request. */
const customerHeaders = ({ bearer, cookie }: { readonly bearer: string; readonly cookie: string }) => ({
  authorization: `Bearer ${bearer}`,
  'content-type': 'application/json',
  'ontos-channel': 'B2C',
  'ontos-customer-session': cookie,
  'x-correlation-id': 'd24-composed',
});

/**
 * #1415: no Medusa-compatible route exists. A Medusa route, at the edge's root and under its own prefix, executes no
 * operation: no owner is asked, no Action is recorded and nothing is answered but the generic refusal.
 *
 * These are the first requests the edge gets. A read shares its admission and renews it once in the background up to
 * 3.5 seconds later, so after a read an owner call could be that renewal; here every owner call is a Medusa route's.
 */
const executesNoMedusaRoute = Effect.fn(function* executesNoMedusaRoute(world: World) {
  const bearer = yield* world.accessToken(world.storefront);
  const authorized = { ...customerHeaders({ bearer, cookie: yield* signIn(world) }), ...medusaHeaders };
  const calls: string[] = [];
  const before = yield* world.customerInvocations;
  const answers = yield* Effect.scoped(
    world
      .intercept((call, forward) => {
        calls.push(call.pathname);
        return forward;
      })
      .pipe(
        Effect.andThen(
          Effect.forEach(
            medusaRoutes.flatMap(([method, path]) => [
              [method, `${world.edgeOrigin}/${path}`],
              [method, `${world.edgeOrigin}${edgePrefix}/${path}`],
              [method, `${world.edgeOrigin}${edgePrefix}/storefront/v1/${path}`],
            ]),
            ([method, url]) =>
              method === 'GET'
                ? send(url ?? '', { headers: authorized, method })
                : send(url ?? '', {
                    body: JSON.stringify(medusaBody),
                    headers: authorized,
                    method: method ?? 'POST',
                  }),
          ),
        ),
      ),
  );
  for (const answer of answers) {
    expect(answer.status, answer.text).toBe(404);
  }
  // One generic refusal for every one of them, which names none of what was asked.
  expect(new Set(answers.map(({ text }) => text)).size).toBe(1);
  expect(answers[0]?.text).not.toContain('medusa');
  expect(calls.filter((path) => path.includes('/module-api/'))).toStrictEqual([]);
  expect(yield* world.customerInvocations).toBe(before);
});

/** #1415: a Medusa-shaped body or header on a published route is no format of it. */
const takesNoMedusaFormat = Effect.fn(function* takesNoMedusaFormat(
  world: World,
  input: { readonly bearer: string; readonly cookie: string; readonly profile: string },
) {
  const { profile } = input;
  const plain = customerHeaders(input);
  const authorized = { ...plain, ...medusaHeaders };
  const before = yield* world.customerInvocations;
  // A Medusa-shaped body on a published change is refused as an invalid request and records no Action.
  const refused = yield* send(`${world.edgeOrigin}${edgePrefix}/storefront/v1/${profile}/addresses`, {
    body: JSON.stringify({ ...medusaBody, address: { address_1: 'Dlouhá 1', city: 'Praha', country_code: 'cz' } }),
    headers: { ...authorized, 'idempotency-key': 'composed-medusa' },
    method: 'POST',
  });
  yield* expectProblem(world, refused, 400, 'REQUEST_INVALID');
  expect(yield* world.customerInvocations).toBe(before);

  // A Medusa header changes no answer of a published route: the key and token are not credentials here.
  const read = (headers: Readonly<Record<string, string>>) =>
    send(`${world.edgeOrigin}${edgePrefix}/storefront/v1/${profile}`, { headers });
  const withMedusa = yield* read(authorized);
  const without = yield* read(plain);
  expect({ status: withMedusa.status, text: withMedusa.text }).toStrictEqual({
    status: without.status,
    text: without.text,
  });
  expect(withMedusa.status).toBe(200);
});

/** A wrong profile, Tenant, application, session or route answers nothing of the customer and changes nothing. */
const refusesTheCustomerElsewhere = Effect.fn(function* refusesTheCustomerElsewhere(
  world: World,
  session: Effect.Success<ReturnType<typeof servesSignedInCustomer>>,
) {
  const { bearer, cookie, profile } = session;
  const secrets = [world.customer.partyId, world.customer.profileId, world.otherProfile.partyId, 'Dlouhá'];
  const nothingLeaks = (answer: Answer, ...allowed: readonly string[]) => {
    const expected = new Set(allowed);
    for (const secret of secrets.filter((value) => !expected.has(value))) {
      expect(answer.text).not.toContain(secret);
    }
  };

  // Another customer's profile, an id nobody holds and another company's profile answer alike: no existence is told.
  const unreachable = [world.otherProfile.profileId, yield* uuid, world.otherCompanyProfile.profileId];
  const refusedAlike = Effect.fn(function* refusedAlike(
    code: string,
    call: (profileId: string) => ReturnType<World['storefrontCall']>,
  ) {
    const bodies = new Set<string>();
    for (const profileId of unreachable) {
      const answer = yield* call(profileId);
      yield* expectProblem(world, answer, 403, code);
      nothingLeaks(answer);
      bodies.add(answer.text);
    }
    expect([...bodies]).toHaveLength(1);
  });
  for (const suffix of ['', '/addresses']) {
    yield* refusedAlike('PROFILE_ACCESS_DENIED', (profileId) =>
      world.storefrontCall({ bearer, cookie, path: `retail-profiles/${profileId}${suffix}` }),
    );
  }
  yield* refusedAlike('ACTION_PERMISSION_DENIED', (profileId) =>
    world.storefrontCall({
      bearer,
      body: { label: 'Cizí', postalAddress, purposes: ['DELIVERY'] },
      cookie,
      idempotencyKey: `composed-other-profile-${profileId}`,
      path: `retail-profiles/${profileId}/addresses`,
    }),
  );

  // The other Tenant's Current storefront holds the same session: no Principal there, no data, no Guest.
  const foreign = yield* world.storefrontCall({
    bearer: yield* world.accessToken(world.foreignShop),
    cookie,
    path: profile,
  });
  yield* expectProblem(world, foreign, 403, 'PROFILE_ACCESS_DENIED');
  nothingLeaks(foreign);
  const otherApplication = yield* world.storefrontCall({
    bearer: yield* world.accessToken(world.unregistered),
    cookie,
    path: profile,
  });
  yield* expectProblem(world, otherApplication, 403, 'STOREFRONT_NOT_CURRENT');
  nothingLeaks(otherApplication);

  yield* expectProblem(world, yield* world.storefrontCall({ bearer, path: profile }), 401, 'CUSTOMER_SESSION_REQUIRED');
  const forged = yield* world.storefrontCall({
    bearer,
    cookie: 'commerce-portal.session_token=forged',
    path: profile,
  });
  yield* expectProblem(world, forged, 401, 'CUSTOMER_SESSION_INVALID');
  expect(forged.headers.get('www-authenticate')).toBe('OntosCustomerSession');
  const add = { postalAddress, purposes: ['DELIVERY'] };
  yield* expectProblem(
    world,
    yield* world.storefrontCall({ bearer, body: add, cookie, path: `${profile}/addresses` }),
    428,
    'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  );

  // Nothing generic is published: an unknown path or method reaches no owner and records no Action, and the routes
  // the REST shape replaced are gone.
  const before = yield* world.customerInvocations;
  for (const [method, path] of [
    ['POST', `${profile}/actions/add-saved-address`],
    ['POST', 'actions/add-saved-address'],
    ['PUT', `${profile}/addresses/${session.addressId}`],
    ['POST', `${profile}/addresses/${session.addressId}/removal`],
    ['PUT', `${profile}/address-defaults/billing`],
    ['POST', `${profile}/change-resolutions`],
  ] as const) {
    const answer = yield* world.storefrontCall({
      bearer,
      body: add,
      cookie,
      idempotencyKey: 'composed-unknown',
      method,
      path,
    });
    expect(answer.status, answer.text).toBe(404);
  }
  expect(yield* world.customerInvocations).toBe(before);
  yield* takesNoMedusaFormat(world, { bearer, cookie, profile });
});

/** One revoked atomic Permission stops the next request of the unchanged session; the others stay. */
const deniesRevokedPermissions = Effect.fn(function* deniesRevokedPermissions(
  world: World,
  session: Effect.Success<ReturnType<typeof servesSignedInCustomer>>,
) {
  const { change, read } = customerRequests({ ...session, world });
  const revoke = (permissionCode: 'retail.address_book.manage' | 'retail.profile.read') =>
    revokeRetailPermission(world.accessCase, {
      actorPrincipalId: world.customer.principalId,
      bindingId: world.customer.bindingId,
      legalEntityId: world.companyA,
      permissionCode,
      tenantId: world.tenantA,
    });
  const add = { postalAddress, purposes: ['DELIVERY'] };

  yield* revoke('retail.address_book.manage');
  yield* expectProblem(
    world,
    yield* change('addresses', add, 'composed-after-revoke'),
    403,
    'ACTION_PERMISSION_DENIED',
  );
  yield* expectJson(world, yield* read('/addresses'), 200, { addresses: [] });

  expect((yield* read('')).status).toBe(200);
  yield* revoke('retail.profile.read');
  yield* expectProblem(world, yield* read(''), 403, 'PROFILE_ACCESS_DENIED');
  expect((yield* read('/addresses')).status).toBe(200);

  // Sign-out ends the session at its realm: the next request is refused, never answered as a Guest.
  const signedOut = yield* world.portal('sign-out', { body: {}, cookie: session.cookie });
  expect(signedOut.status, signedOut.text).toBe(200);
  yield* expectProblem(world, yield* read('/addresses'), 401, 'CUSTOMER_SESSION_INVALID');
});

/** Neither a hidden Product's identifier nor its undashed spelling is readable in an answer or inside its cursor. */
const expectNoTrace = (text: string, hidden: readonly string[]) => {
  const cursor = /"nextCursor":"(?<sealed>[\w-]+)"/u.exec(text)?.groups?.['sealed'];
  const readable = cursor === undefined ? text : `${text} ${Buffer.from(cursor, 'base64url').toString('latin1')}`;
  for (const productId of hidden) {
    expect(readable).not.toContain(productId);
    expect(readable).not.toContain(productId.replaceAll('-', ''));
  }
};

/** Every page of one traversal: the Products it lists and whether it continues. No hidden identity is readable. */
const walkProducts = Effect.fn(function* walkProducts(
  world: World,
  products: ReturnType<typeof productRequests>,
  options: { readonly hidden: readonly string[]; readonly limit: number },
) {
  const pages: { readonly continues: boolean; readonly productIds: readonly string[] }[] = [];
  let cursor: string | undefined;
  do {
    const position = cursor === undefined ? '' : `&cursor=${cursor}`;
    const page = yield* products.list(`locale=en&limit=${options.limit}${position}`);
    const decoded = yield* expectProducts(world, page);
    expectNoTrace(page.text, options.hidden);
    cursor = decoded.nextCursor;
    pages.push({ continues: cursor !== undefined, productIds: decoded.items.map(({ productId }) => productId) });
  } while (cursor !== undefined && pages.length < 20);
  return pages;
});

/*
 * Before any Product or rule exists: without a visibility baseline nothing is answered, and with one an empty page is
 * still decided for a Market.
 */
const answersAnEmptyCatalog = Effect.fn(function* answersAnEmptyCatalog(
  world: World,
  bind: Effect.Success<ReturnType<typeof assortmentPolicyOf>>,
) {
  const products = productRequests(world, yield* world.accessToken(world.storefront));
  yield* expectProblem(world, yield* products.list(), 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
  yield* expectProblem(world, yield* products.detail(yield* uuid), 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');

  const baseline = yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
  expect(yield* expectProducts(world, yield* products.list())).toStrictEqual({
    channel: 'B2C',
    items: [],
    listing: 'NOT_EXHAUSTIVE',
    visibilityContext: 'PUBLIC',
  });
  yield* expectProblem(
    world,
    yield* products.list(`locale=en&marketId=${yield* uuid}`),
    422,
    'MARKET_UNAVAILABLE_FOR_SELECTION',
  );
  return baseline;
});

/** Without an applicable rule existing Products are not answered either: neither as visible nor as hidden. */
const refusesWithoutBaseline = Effect.fn(function* refusesWithoutBaseline(world: World, productIds: readonly string[]) {
  const products = productRequests(world, yield* world.accessToken(world.storefront));
  for (const answer of [yield* products.list(), yield* products.detail(productIds[0] ?? '')]) {
    yield* expectProblem(world, answer, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
    expect(answer.text).not.toContain('Observed sample');
    expectNoTrace(answer.text, productIds);
  }
});

/**
 * One of the shown Product's two ACTIVE Variants is retired and an unreleased one is added, so only the other one is a
 * Variant a visitor may be told about.
 */
const shopVariants = Effect.fn(function* shopVariants(world: World, productId: string) {
  const active = yield* world.accessCase.admin
    .unsafe<{ readonly variant_id: string }>(
      `select variant_id from catalog.product_variants
       where product_id = '${productId}' and lifecycle_state = 'ACTIVE' order by variant_id`,
    )
    .pipe(Effect.orDie);
  const [retired, remaining] = active.map((row) => row.variant_id);
  if (retired === undefined || remaining === undefined) {
    return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce two ACTIVE Variants' });
  }
  yield* world.sql(
    `update catalog.product_variants
     set lifecycle_state = 'RETIRED', combination_key = null, combination_axis_revision = null
     where variant_id = '${retired}'`,
  );
  yield* world.sql(
    `insert into catalog.product_variants
       (variant_id, tenant_id, product_id, created_by_action_invocation_id, created_by_principal_id)
     values ('${yield* uuid}', '${world.tenantA}', '${productId}', '${yield* uuid}', '${yield* uuid}')`,
  );
  return [remaining];
});

/**
 * The company's own catalogue and rules: two Products an anonymous visitor may see, one hidden by each kind of DENY,
 * and a retired and a draft one that the ALLOW baseline covers but Catalog may not show.
 */
const seedShopWindow = Effect.fn(function* seedShopWindow(world: World) {
  const bind = yield* assortmentPolicyOf(world.accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontApplicationId: world.applicationId,
    tenantId: world.tenantA,
  });
  const emptyCatalogBaseline = yield* answersAnEmptyCatalog(world, bind);
  yield* emptyCatalogBaseline.end().pipe(Effect.orDie);
  const seeded = yield* seedCatalogProducts(world.accessCase, { count: 8, tenantId: world.tenantA });
  // In id order, the order Catalog examines candidates in: hidden ones lie before, between and after the visible two.
  const [deniedProduct, shown, deniedCategory, retired, deniedStorefront, narrowedElsewhere, deniedMarket, draft] =
    seeded;
  if (
    shown === undefined ||
    deniedProduct === undefined ||
    deniedCategory === undefined ||
    deniedMarket === undefined ||
    deniedStorefront === undefined ||
    narrowedElsewhere === undefined ||
    retired === undefined ||
    draft === undefined
  ) {
    return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce the Products' });
  }
  yield* refusesWithoutBaseline(
    world,
    seeded.map(({ productId }) => productId),
  );
  yield* Effect.all(
    [
      bind({ effect: 'ALLOW' }),
      bind({ effect: 'DENY', selector: { productId: deniedProduct.productId } }),
      bind({ effect: 'DENY', selector: { categoryId: deniedCategory.categoryId } }),
      bind({ effect: 'DENY', market: world.marketId, selector: { productId: deniedMarket.productId } }),
      bind({ effect: 'DENY', selector: { productId: deniedStorefront.productId }, storefront: world.applicationId }),
      // A DENY narrowed to another Market and another storefront does not reach this one.
      bind({ effect: 'DENY', market: yield* uuid, selector: { productId: narrowedElsewhere.productId } }),
      bind({ effect: 'DENY', selector: { productId: narrowedElsewhere.productId }, storefront: yield* uuid }),
    ],
    { concurrency: 1 },
  ).pipe(Effect.orDie);
  yield* world.sql(
    `update catalog.products set lifecycle_state = 'RETIRED', retired_effective_at = now(), retired_reason = 'D24 fixture'
     where product_id = '${retired.productId}'`,
  );
  yield* world.sql(`update catalog.products set lifecycle_state = 'DRAFT' where product_id = '${draft.productId}'`);
  const variantIds = yield* shopVariants(world, shown.productId);
  const visible = [shown.productId, narrowedElsewhere.productId];
  const activeHidden = [deniedProduct, deniedCategory, deniedMarket, deniedStorefront].map(
    ({ productId }) => productId,
  );
  const hidden = [...activeHidden, retired.productId, draft.productId];
  return { activeHidden, hidden, shown: shown.productId, variantIds, visible };
});

type ShopWindow = Effect.Success<ReturnType<typeof seedShopWindow>>;

/** Anonymous list and detail (#700, #701): only an ALLOWed, publicly fit Product exists for the visitor. */
const browsesProductsAnonymously = Effect.fn(function* browsesProductsAnonymously(world: World, window: ShopWindow) {
  const { hidden, shown, variantIds, visible } = window;
  const token = yield* world.accessToken(world.storefront);
  const products = productRequests(world, token);

  const answer = yield* products.list();
  const listed = yield* expectProducts(world, answer);
  expect(listed.items).toStrictEqual(
    visible.map((productId) => ({ locale: 'en', name: 'Observed sample', notices: [], productId })),
  );
  expect(listed.nextCursor).toBeUndefined();
  expectNoTrace(answer.text, hidden);
  const withGuestSession = yield* world.storefrontCall({
    bearer: token,
    guestCookie: 'storefront-guest=anonymous-visitor',
    path: 'products?locale=en',
  });
  expect(yield* expectProducts(world, withGuestSession)).toStrictEqual(listed);
  const explicit = yield* expectProducts(world, yield* products.list(`locale=en&marketId=${world.marketId}`));
  expect(explicit).toStrictEqual(listed);

  // One Product per page: every page holds a visible one and none follows the last, whatever lies hidden between.
  expect(yield* walkProducts(world, products, { hidden, limit: 1 })).toStrictEqual(
    visible.map((productId, index) => ({ continues: index < visible.length - 1, productIds: [productId] })),
  );

  const detail = yield* products.detail(shown);
  expect(detail.status, detail.text).toBe(200);
  expect(detail.headers.get('cache-control')).toBe('no-store');
  expect(detail.headers.get('set-cookie')).toBeNull();
  const detailWithGuestSession = yield* world.storefrontCall({
    bearer: token,
    guestCookie: 'storefront-guest=anonymous-visitor',
    path: `products/${shown}?locale=en`,
  });
  expect(detailWithGuestSession.status, detailWithGuestSession.text).toBe(200);
  expect(detailWithGuestSession.headers.get('set-cookie')).toBeNull();
  expect(detailWithGuestSession.text).toBe(detail.text);
  const product = yield* Schema.decodeUnknownEffect(ProductDetailSchema)(detail.text);
  expect(product).toMatchObject({
    channel: 'B2C',
    locale: 'en',
    name: 'Observed sample',
    notices: [],
    productId: shown,
    visibilityContext: 'PUBLIC',
  });
  // Every recorded Variant states the Unit an availability or price question about it is asked in.
  expect(product.variants.map(({ variantId }) => variantId)).toStrictEqual(variantIds);
  expect(product.variants.filter(({ unitId }) => unitId === undefined)).toStrictEqual([]);
  const untranslated = yield* products.detail(shown, 'locale=cs-CZ');
  expect(yield* Schema.decodeUnknownEffect(ProductDetailSchema)(untranslated.text)).toMatchObject({
    notices: [{ code: 'PRODUCT_TRANSLATION_MISSING' }],
    productId: shown,
  });

  // A hidden, retired, draft and never existing Product are one answer.
  const absent = yield* products.detail(yield* uuid);
  yield* expectProblem(world, absent, 404, 'PRODUCT_NOT_FOUND_OR_VISIBLE');
  for (const productId of hidden) {
    const refused = yield* products.detail(productId);
    yield* expectProblem(world, refused, 404, 'PRODUCT_NOT_FOUND_OR_VISIBLE');
    expect(refused.text).toBe(absent.text);
    expect(refused.headers.get('content-type')).toBe(absent.headers.get('content-type'));
  }

  // The same decision facts, as the real owners prove them again, add no Decision Evidence.
  const recorded = world.accessCase.admin
    .unsafe<{ readonly total: number }>(
      `select count(*)::int as total from assortment.assortment_decision_evidence where tenant_id = '${world.tenantA}'`,
    )
    .pipe(
      Effect.map(([row]) => row?.total ?? 0),
      Effect.orDie,
    );
  const beforeRepeats = yield* recorded;
  expect(beforeRepeats).toBeGreaterThan(0);
  expect((yield* products.detail(shown)).status).toBe(200);
  for (const productId of hidden) {
    yield* products.detail(productId);
  }
  expect(yield* recorded).toBe(beforeRepeats);

  const unknownMarket = `locale=en&marketId=${yield* uuid}`;
  yield* expectProblem(world, yield* products.list(unknownMarket), 422, 'MARKET_UNAVAILABLE_FOR_SELECTION');
  yield* expectProblem(world, yield* products.detail(shown, unknownMarket), 422, 'MARKET_UNAVAILABLE_FOR_SELECTION');

  // UUID-shaped text that no owner takes for a UUID is an invalid request, never a retryable owner failure.
  const nonUuid = '11111111-1111-1111-1111-111111111111';
  const nonUuidMarket = `locale=en&marketId=${nonUuid}`;
  for (const invalid of [
    yield* products.detail(nonUuid),
    yield* products.detail(shown, nonUuidMarket),
    yield* products.list(nonUuidMarket),
  ]) {
    yield* expectProblem(world, invalid, 400, 'REQUEST_INVALID');
  }
});

/** The bodies of the first pages and what follows them, each sealed cursor replaced: it differs by its nonce alone. */
const pageBodies = Effect.fn(function* pageBodies(world: World, products: ReturnType<typeof productRequests>) {
  const bodies: string[] = [];
  for (const limit of [1, 2, 50]) {
    const first = yield* products.list(`locale=en&limit=${limit}`);
    const { nextCursor } = yield* expectProducts(world, first);
    if (nextCursor === undefined) {
      bodies.push(first.text);
    } else {
      const next = yield* products.list(`locale=en&limit=${limit}&cursor=${nextCursor}`);
      expect((yield* expectProducts(world, next)).nextCursor).toBeUndefined();
      bodies.push(first.text.replace(nextCursor, 'sealed'), next.text);
    }
  }
  return bodies;
});

const lifecycleOf = (world: World, productIds: readonly string[], state: 'ACTIVE' | 'DRAFT') =>
  world.sql(
    `update catalog.products set lifecycle_state = '${state}'
     where product_id::text = any(string_to_array('${productIds.join(',')}', ','))`,
  );

/** Hidden candidates change no answer: the same pages come from a Catalog that holds only the visible Products. */
const answersAsIfOnlyTheVisibleExisted = Effect.fn(function* answersAsIfOnlyTheVisibleExisted(
  world: World,
  { activeHidden }: ShopWindow,
) {
  const products = productRequests(world, yield* world.accessToken(world.storefront));
  const withHidden = yield* pageBodies(world, products);
  yield* lifecycleOf(world, activeHidden, 'DRAFT');
  const withoutHidden = yield* pageBodies(world, products);
  yield* lifecycleOf(world, activeHidden, 'ACTIVE');
  // Only `limit=1` has a second page of the two visible Products.
  expect(withHidden).toHaveLength(4);
  expect(withHidden).toStrictEqual(withoutHidden);
});

/** More candidates than one request examines: eight Catalog pages of twenty-five. */
const BEYOND_BUDGET = 210;

/**
 * ACTIVE but not Catalog-ready candidates before and after every seeded Product, more than one request's scan budget on
 * each side. A page the budget cannot fill, or prove to be the last, is a declared error for the whole request: no
 * Product, no cursor and no trace of what was left out.
 */
const boundsOneRequestsScan = Effect.fn(function* boundsOneRequestsScan(world: World, { hidden, visible }: ShopWindow) {
  const products = productRequests(world, yield* world.accessToken(world.storefront));
  const fillers = `catalog.products where tenant_id = '${world.tenantA}'
    and (product_id::text like '00000000-0000-4000-8000-%' or product_id::text like 'ffffffff-ffff-4fff-bfff-%')`;
  const before = yield* walkProducts(world, products, { hidden, limit: 1 });
  const cursor = yield* expectProducts(world, yield* products.list('locale=en&limit=1')).pipe(
    Effect.map(({ nextCursor }) => nextCursor ?? ''),
  );
  expect(cursor).not.toBe('');
  for (const prefix of ['00000000-0000-4000-8000-', 'ffffffff-ffff-4fff-bfff-']) {
    yield* world.sql(
      `insert into catalog.products
         (product_id, tenant_id, lifecycle_state, created_by_action_invocation_id, created_by_principal_id)
       select ('${prefix}' || lpad(n::text, 12, '0'))::uuid, '${world.tenantA}', 'ACTIVE',
              gen_random_uuid(), gen_random_uuid()
       from generate_series(1, ${BEYOND_BUDGET}) n`,
    );
  }
  // Before the first visible Product, after the last one, and from a cursor between them: the same declared retryable
  // error, never a short or empty page that continues.
  for (const query of ['locale=en&limit=1', 'locale=en', `locale=en&limit=1&cursor=${cursor}`]) {
    const refused = yield* products.list(query);
    yield* expectProblem(world, refused, 503, 'PRODUCT_DATA_UNAVAILABLE');
    expect(refused.text).not.toMatch(/nextCursor|"items"|listing/u);
    expectNoTrace(refused.text, [...hidden, ...visible]);
  }
  yield* world.sql(
    `update catalog.products set lifecycle_state = 'DRAFT' where product_id in (select product_id from ${fillers})`,
  );
  // With the candidates gone the pages are those of a catalogue that never had them.
  expect(yield* walkProducts(world, products, { hidden, limit: 1 })).toStrictEqual(before);
});

/** Another storefront, Tenant, Channel, credential, session or context gets no Product and no cursor position. */
const refusesOtherProductRequests = Effect.fn(function* refusesOtherProductRequests(
  world: World,
  { shown, visible }: ShopWindow,
) {
  const token = yield* world.accessToken(world.storefront);
  const products = productRequests(world, token);
  const first = yield* expectProducts(world, yield* products.list('locale=en&limit=1'));
  const cursor = first.nextCursor ?? '';
  expect(cursor).not.toBe('');
  const tampered = `${cursor.slice(0, -2)}${cursor.endsWith('AA') ? 'BB' : 'AA'}`;
  for (const query of [
    `locale=en&limit=1&cursor=${tampered}`,
    'locale=en&limit=1&cursor=AAAA',
    `locale=cs-CZ&limit=1&cursor=${cursor}`,
    `locale=en&limit=1&marketId=${world.marketId}&cursor=${cursor}`,
  ]) {
    yield* expectProblem(world, yield* products.list(query), 400, 'REQUEST_INVALID');
  }
  const otherTenant = productRequests(world, yield* world.accessToken(world.foreignShop));
  yield* expectProblem(world, yield* otherTenant.list(`locale=en&limit=1&cursor=${cursor}`), 400, 'REQUEST_INVALID');

  for (const client of [world.unregistered, world.foreignStorefront]) {
    const foreign = productRequests(world, yield* world.accessToken(client));
    yield* expectProblem(world, yield* foreign.list(), 403, 'STOREFRONT_NOT_CURRENT');
    yield* expectProblem(world, yield* foreign.detail(shown), 403, 'STOREFRONT_NOT_CURRENT');
  }
  // A Current storefront of another Tenant has no Market or rules of its own: nothing of Tenant A reaches it.
  for (const answer of [yield* otherTenant.list(), yield* otherTenant.detail(shown)]) {
    yield* expectProblem(world, answer, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
    expectNoTrace(answer.text, visible);
  }

  yield* expectProblem(
    world,
    yield* world.storefrontCall({ bearer: token, channel: 'B2B', path: 'products?locale=en' }),
    403,
    'STOREFRONT_CHANNEL_FORBIDDEN',
  );
  const cookie = yield* signIn(world);
  for (const path of ['products?locale=en', `products/${shown}?locale=en`]) {
    // A signed-in visitor is served as anyone is: the Product routes take no customer session.
    const alone = yield* world.storefrontCall({ bearer: token, path });
    const presented = yield* world.storefrontCall({ bearer: token, cookie, path });
    expect(alone.status, alone.text).toBe(200);
    expect({ status: presented.status, text: presented.text }).toStrictEqual({
      status: alone.status,
      text: alone.text,
    });
    const anonymous = yield* world.storefrontCall({ bearer: world.storefront.secret, path });
    yield* expectProblem(world, anonymous, 401, 'STOREFRONT_AUTHENTICATION_FAILED');
  }
});

/** Without Assortment nothing is decided, so no Product is answered, hidden or not. */
const refusesProductsWithoutAssortment = Effect.fn(function* refusesProductsWithoutAssortment(
  world: World,
  { shown, visible }: ShopWindow,
) {
  const products = productRequests(world, yield* world.accessToken(world.storefront));
  expect((yield* products.list()).status).toBe(200);
  yield* world.processes.get(assortment)?.child.kill().pipe(Effect.orDie) ?? Effect.void;
  const list = yield* products.list();
  yield* expectProblem(world, list, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
  expectNoTrace(list.text, visible);
  expect(list.text).not.toContain('Observed sample');
  const detail = yield* products.detail(shown);
  yield* expectProblem(world, detail, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
  expect(detail.text).not.toContain('Observed sample');
});

/** A revoked credential stops the next request of an unexpired token; an owner outage is never an empty answer. */
const failsClosed = Effect.fn(function* failsClosed(world: World) {
  const token = yield* world.accessToken(world.storefront);
  const enabled = (value: boolean) =>
    world.sql(`update auth.apikey set enabled = ${value} where id = '${world.storefront.providerKeyId}'`);
  yield* enabled(false);
  yield* expectProblem(world, yield* world.context(token), 401, 'STOREFRONT_AUTHENTICATION_FAILED');
  yield* enabled(true);
  expect((yield* world.context(token)).status).toBe(200);

  for (const unit of [marketCatalog, customerContext, registry] as const) {
    yield* world.processes.get(unit)?.child.kill().pipe(Effect.orDie) ?? Effect.void;
    yield* expectProblem(world, yield* world.context(token), 503, 'AUTHORIZATION_UNAVAILABLE');
  }
});

it.layer(Layer.mergeAll(accessAdminTemplateLayer, NodeCrypto.layer, NodeServices.layer), {
  excludeTestServices: true,
  timeout: '240 seconds',
})('the Commerce Storefront API', (suite) => {
  suite.effect(
    'token -> edge -> owners: Market context, anonymous Products, a signed-in customer; refusals fail closed',
    () =>
      withAccessAdminCase((accessCase) =>
        Effect.scoped(
          Effect.gen(function* composedStorefrontContext() {
            const world = yield* makeWorld(accessCase, {
              makeAuthDatabase,
              makeAuthenticationServiceDouble,
              makeCompositionSnapshot,
              makeExternalIdentityProviderDeployment,
              makeGatewayIssuerLayer,
              makeInstalledModuleCatalogLoader,
              makeShellAuthenticationApiRuntime,
            });
            // First of all: it counts owner calls, so no read may have come before it.
            yield* executesNoMedusaRoute(world);
            yield* answersContext(world);
            yield* namesTheCustomersProfiles(world);
            const session = yield* servesSignedInCustomer(world);
            yield* changesTheAddressBook(world, session);
            yield* refusesTheCustomerElsewhere(world, session);
            yield* deniesRevokedPermissions(world, session);
            yield* refusesOtherCredentials(world);
            yield* refusesOtherContexts(world);
            const window = yield* seedShopWindow(world);
            yield* browsesProductsAnonymously(world, window);
            yield* answersAsIfOnlyTheVisibleExisted(world, window);
            yield* boundsOneRequestsScan(world, window);
            yield* refusesOtherProductRequests(world, window);
            // The last two stop owner processes for good.
            yield* refusesProductsWithoutAssortment(world, window);
            yield* failsClosed(world);
          }).pipe(Effect.orDie),
        ),
      ),
    600_000,
  );
});
