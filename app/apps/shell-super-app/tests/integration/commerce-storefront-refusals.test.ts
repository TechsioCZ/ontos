import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import type { Schema, Types } from 'effect';
import { expect, it } from 'effect-rstest';

import { storefrontRouteInventory } from '../../../../packages/commerce-storefront-api-contracts/src/route-inventory.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { expectProblem, makeWorld, signIn, uuid } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The refusals of every published route on the composed Commerce Storefront API (#1414; #1423 AC-1, AC-2; #1427
 * E2E-01). The route inventory is the list under test, so a published route without its refusals fails here. Each
 * route refuses a caller without a storefront token, a Channel it does not serve, the wrong kind of customer session
 * and, for a change, a missing idempotency key. Each route of a signed-in customer that names a subject also refuses
 * a Current customer who holds nothing on that subject. No refusal changes a business fact.
 */

type Route = (typeof storefrontRouteInventory.routes)[number];

const postalAddress = { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };
const instant = '2026-12-01T00:00:00.000Z';

/** A well-formed body of each change, so that nothing but the stated reason can refuse it. */
const bodyOf = (routeKey: string, id: string) => {
  const addressBook = new Map<string, Schema.JsonObject>([
    ['add', { postalAddress, purposes: ['DELIVERY'] }],
    ['clear-default-billing', { expectedDefaultsRevision: 0 }],
    ['clear-default-delivery', { expectedDefaultsRevision: 0 }],
    ['remove', { expectedRevision: 1 }],
    ['set-default-billing', { addressId: id, expectedDefaultsRevision: 0 }],
    ['set-default-delivery', { addressId: id, expectedDefaultsRevision: 0 }],
    ['update', { expectedRevision: 1, label: 'Doma' }],
  ]);
  const [group = '', change = ''] = routeKey.split('.');
  if (group === 'retail-address-book' || group === 'counterparty-address-book') {
    return addressBook.get(change);
  }
  const access = { permission: 'counterparty.profile.read', principalId: id, scope: 'COUNTERPARTY' };
  return new Map<string, Schema.JsonObject>([
    ['counterparty-access-change.grant', access],
    ['counterparty-access-change.revoke', access],
    ['retail-consent.withdraw', { expectedDecisionId: id, scopeRef: `consent:${id}` }],
    ['retail-payment-term-preference.clear', { effectiveAt: instant, expectedRevision: 1 }],
    ['retail-payment-term-preference.set', { effectiveFrom: instant, expectedRevision: 1, paymentTermId: id }],
  ]).get(routeKey);
};

const isSigned = (route: Route) => route.requestHeaders.some((header) => header === 'ontos-customer-session');
const isChange = (route: Route) => route.method !== 'GET';
const isCounterpartyOnly = (route: Route) => route.channels.every((channel) => channel === 'B2B');

interface Targets {
  /** A Retail profile of another customer. */
  readonly foreignProfileId: string;
  /** Identifiers nobody in this world holds anything on. */
  readonly id: string;
}

/** The route's path below the edge's version prefix, naming a subject the signed-in customer holds nothing on. */
const pathOf = (route: Route, { foreignProfileId, id }: Targets) => {
  const profileId = route.path.includes('/counterparties/') ? id : foreignProfileId;
  const path = route.path
    .replace('/storefront/v1/', '')
    .replace(':profileId', profileId)
    .replaceAll(/:(?:addressId|counterpartyId|grantId|productId)/gu, id);
  return route.path.startsWith('/storefront/v1/products') ? `${path}?locale=en` : path;
};

/** What an attempt changes of a request that is otherwise correct; `null` sends none. */
interface Attempt {
  readonly bearer?: string;
  readonly channel?: 'B2B' | 'B2C';
  readonly cookie?: string | null;
  readonly idempotencyKey?: null;
}

interface Caller {
  readonly bearer: string;
  readonly cookie: string;
  readonly targets: Targets;
  readonly world: World;
}

type StorefrontCall = Types.Mutable<Parameters<World['storefrontCall']>[0]>;

/** One request of the route, correct in everything the attempt does not override, and its declared refusal. */
const refused = Effect.fn(function* refused(
  caller: Caller,
  route: Route,
  expected: { readonly code: string; readonly status: number },
  attempt: Attempt,
) {
  const { bearer, cookie, targets, world } = caller;
  const call: StorefrontCall = {
    bearer: attempt.bearer ?? bearer,
    method: route.method,
    path: pathOf(route, targets),
  };
  if ((attempt.channel ?? (isCounterpartyOnly(route) ? 'B2B' : 'B2C')) === 'B2B') {
    call.channel = 'B2B';
  }
  const usual = isSigned(route) ? cookie : null;
  const session = attempt.cookie === undefined ? usual : attempt.cookie;
  if (session !== null) {
    call.cookie = session;
  }
  if (isChange(route) && attempt.idempotencyKey !== null) {
    call.idempotencyKey = yield* uuid;
  }
  const body = bodyOf(route.routeKey, targets.id);
  expect(body === undefined, `${route.routeKey} has a body exactly when it changes`).toBe(!isChange(route));
  if (body !== undefined) {
    call.body = body;
  }
  expect(route.errorCodes, `${route.routeKey} declares ${expected.code}`).toContain(expected.code);
  yield* expectProblem(world, yield* world.storefrontCall(call), expected.status, expected.code);
});

/** What the edge refuses of any route before an owner is asked about the customer or the data. */
const refusesAtTheBoundary = Effect.fn(function* refusesAtTheBoundary(caller: Caller, route: Route) {
  yield* refused(caller, route, { code: 'STOREFRONT_AUTHENTICATION_FAILED', status: 401 }, { bearer: 'not-a-token' });
  const [served, other] = route.channels;
  if (other === undefined) {
    const channel = served === 'B2C' ? 'B2B' : 'B2C';
    yield* refused(caller, route, { code: 'STOREFRONT_CHANNEL_FORBIDDEN', status: 403 }, { channel });
  }
  if (isSigned(route)) {
    const missing = isChange(route) ? 'ACTION_AUTHENTICATION_REQUIRED' : 'CUSTOMER_SESSION_REQUIRED';
    yield* refused(caller, route, { code: missing, status: 401 }, { cookie: null });
    yield* refused(caller, route, { code: 'CUSTOMER_SESSION_INVALID', status: 401 }, { cookie: 'session=forged' });
  } else {
    yield* refused(caller, route, { code: 'CUSTOMER_SESSION_INVALID', status: 401 }, { cookie: caller.cookie });
  }
  if (isChange(route)) {
    const expected = { code: 'ACTION_IDEMPOTENCY_KEY_REQUIRED', status: 428 };
    yield* refused(caller, route, expected, { idempotencyKey: null });
  }
});

/** The owner's refusal of a Current customer who holds nothing on the named subject. */
const refusesTheForeignSubject = (caller: Caller, route: Route) =>
  refused(
    caller,
    route,
    { code: isChange(route) ? 'ACTION_PERMISSION_DENIED' : 'PROFILE_ACCESS_DENIED', status: 403 },
    {},
  );

const businessFacts = Effect.fn(function* businessFacts(world: World) {
  const [facts] = yield* world.accessCase.admin
    .unsafe<{ readonly total: string }>(
      `select (
         (select count(*) from commerce_customer_context.saved_addresses) || '/' ||
         (select count(*) from commerce_customer_context.counterparty_commerce_access_grants) || '/' ||
         (select count(*) from core.domain_events) || '/' ||
         (select count(*) from core.action_invocations where status = 'succeeded')
       ) as total`,
    )
    .pipe(Effect.orDie);
  return facts?.total;
});

/** The next revision of the world's application, which sells on both Channels: revision history is append-only. */
const allowBusinessChannel = Effect.fn(function* allowBusinessChannel(world: World) {
  yield* world.sql(
    `insert into storefront_registry.storefront_application_revisions
       (tenant_id, storefront_application_id, revision_number, allowed_channels, lifecycle, effective_from, reason,
        action_invocation_id, acting_principal_id)
     values ('${world.tenantA}', '${world.applicationId}', 2, '["B2C","B2B"]'::jsonb, 'ACTIVE',
             now() - interval '1 hour', 'D24 fixture', '${yield* uuid}', '${yield* uuid}')`,
  );
  yield* world.sql(
    `update storefront_registry.storefront_applications set current_revision = 2
     where storefront_application_id = '${world.applicationId}'`,
  );
});

const refusesEveryPublishedRoute = Effect.fn(function* refusesEveryPublishedRoute(world: World) {
  yield* allowBusinessChannel(world);
  const caller: Caller = {
    bearer: yield* world.accessToken(world.storefront),
    cookie: yield* signIn(world),
    targets: { foreignProfileId: world.otherProfile.profileId, id: yield* uuid },
    world,
  };
  const before = yield* businessFacts(world);
  for (const route of storefrontRouteInventory.routes) {
    yield* refusesAtTheBoundary(caller, route);
  }
  // `me` names no subject, and Product browsing has none of a customer's.
  const subjectRoutes = storefrontRouteInventory.routes.filter((route) => isSigned(route) && route.path.includes(':'));
  expect(subjectRoutes).toHaveLength(storefrontRouteInventory.routes.length - 4);
  for (const route of subjectRoutes) {
    yield* refusesTheForeignSubject(caller, route);
  }
  expect(yield* businessFacts(world)).toBe(before);
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'refusals of the published Commerce Storefront API',
  (suite) => {
    suite.effect(
      'refuses every published route to a caller without its token, Channel, session, key or subject',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* storefrontRefusals() {
              const world = yield* makeWorld(
                accessCase,
                {
                  makeAuthDatabase,
                  makeAuthenticationServiceDouble,
                  makeCommerceExternalIdentityDeployment,
                  makeCompositionSnapshot,
                  makeGatewayIssuerLayer,
                  makeInstalledModuleCatalogLoader,
                  makeShellAuthenticationApiRuntime,
                },
                { consentOwners: true, customerDelegation: true, paymentTerms: true, routeDeadlineMillis: 60_000 },
              );
              yield* refusesEveryPublishedRoute(world);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
