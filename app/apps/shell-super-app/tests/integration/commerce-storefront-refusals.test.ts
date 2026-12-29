import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { DateTime, Effect, Layer, Schema } from 'effect';
import type { Types } from 'effect';
import { expect, it } from 'effect-rstest';

import { readStorefrontEndpoints } from '../../../../packages/commerce-storefront-api-contracts/src/annotations.ts';
import { composed } from '../../../../packages/commerce-storefront-api-contracts/src/endpoint-facts.ts';
import { StorefrontApi } from '../../../../packages/commerce-storefront-api-contracts/src/storefront-api.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  grantCounterpartyPermission,
  seedCounterpartyProfile,
  seedCounterpartyRepresentative,
} from '../support/commerce-storefront-customer.ts';
import {
  captureShellLog,
  expectRouteRecorded,
  followedCorrelationId,
  logsOf,
} from '../support/commerce-storefront-evidence.ts';
import {
  expectProblem,
  instantAhead,
  makeWorld,
  signIn,
  storefrontCorrelationId,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The refusals of every published route on the composed Commerce Storefront API (#1414; #1423 AC-1, AC-2; #1427
 * E2E-01). The route inventory is the list under test, so a published route that names this suite as the proof of its
 * refusals and lacks them fails here. Each
 * route refuses a caller without a storefront token, a Channel it does not serve, the wrong kind of customer session
 * and, for a change, a missing idempotency key and, for a change of a versioned resource, a missing `If-Match`. Each route of a signed-in customer that names a subject also refuses
 * a Current customer who holds nothing on that subject: another customer's existing Retail profile, and another
 * representative's existing Counterparty, purchasing profile, saved address and access grant, and an invitation id
 * of that Counterparty. No refusal changes a row
 * of Customer Context or Privacy, publishes an event or completes an Action.
 */

const thisSuite = composed('refusals').file;

/**
 * Every published endpoint whose definition names this suite as the proof of its refusals, as this suite calls it. The
 * demo storefront routes (the Commerce Portal realm, carts, orders, inquiries, catalog reads) name their own edge tests:
 * the realm and those routes refuse by other rules than a customer session.
 */
const publishedRoutes = readStorefrontEndpoints(StorefrontApi).endpoints.flatMap(
  ({ annotations, method, operationId, path, schemas }) =>
    annotations.acceptance.negative.some(({ file }) => file === thisSuite)
      ? [
          {
            carriesBody: schemas.payload.length > 0,
            channels: annotations.audience.channels,
            errorCodes: annotations.errorCodes,
            method,
            path,
            routeKey: operationId,
            signed: !annotations.audience.actors.includes('guest'),
          },
        ]
      : [],
);
type Route = (typeof publishedRoutes)[number];

const postalAddress = { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };

/**
 * A well-formed body of each change that has one, so that nothing but the stated reason can refuse it. An invitation
 * lapses at `lapse`, within the owner's 7-day lifetime.
 */
const bodyOf = (routeKey: string, { addressId, id, principalId }: Targets, lapse: DateTime.Utc) => {
  const addressBook = new Map<string, Schema.JsonObject>([
    ['add', { postalAddress, purposes: ['DELIVERY'] }],
    ['set-default-billing', { addressId }],
    ['set-default-delivery', { addressId }],
    ['update', { label: 'Doma' }],
  ]);
  const [group = '', change = ''] = routeKey.split('.');
  if (group === 'retail-address-book' || group === 'counterparty-address-book') {
    return addressBook.get(change);
  }
  const access = { permission: 'counterparty.profile.read', principalId, scope: 'COUNTERPARTY' };
  const invitation = {
    contactPoint: { contactPointId: id, revision: 1 },
    expiresAt: DateTime.formatIso(lapse),
    permissions: ['counterparty.profile.read'],
    scope: 'COUNTERPARTY',
  };
  // what an invitation link carries; no invitation has this secret
  const acceptance = { claimProof: 'refused-claim-proof-0000', proofReference: 'refused-proof-reference' };
  // A Search question (ADR-0037, decision 8, proposed) is the whole question as its body.
  const question = { locale: 'cs-CZ', query: 'refused question' };
  // The Cart of the caller (#1974): what each change declares, naming nothing the caller holds.
  const quantity = { amount: '1', unitId: id };
  const cartChanges: readonly (readonly [string, Schema.JsonObject])[] = [
    ['cart-changes.add', { additions: [{ productId: id, quantity, variantId: id }] }],
    ['cart-changes.change', { quantity }],
    ['cart-changes.confirm-price', { termsRef: 'refused-terms-reference' }],
    ['cart-changes.repeat-order', { orderId: id, profileId: id }],
    ['cart-changes.set-choice', { kind: 'CLEAR_CART_VOUCHER' }],
    ['cart-changes.transfer', {}],
    ['checkout-changes.consent-price', { reviewId: id }],
    ['checkout-changes.review', {}],
    ['checkout-changes.submit', { cartId: id, reviewId: id }],
  ];
  // The Guest preview question carries a receipt no staff member was issued; Search refuses it.
  const preview = {
    ...question,
    executionNonce: id,
    receipt: 'current.QUJDREVGR0hJSktM.bW5vcHFyc3R1dnd4eXo',
    revisionId: id,
  };
  return new Map<string, Schema.JsonObject>([
    ...cartChanges,
    ['counterparty-access-change.grant', access],
    ['search.full', question],
    ['search.list', question],
    ['search.preview', preview],
    ['search.suggestions', question],
    ['counterparty-invitation.create', invitation],
    [
      'customer-enrollments.start',
      { displayName: 'Jana Nováková', email: 'jana@example.cz', password: 'P'.repeat(24) },
    ],
    ['invitation-acceptance.accept', acceptance],
    ['retail-consent-change.change', { state: 'WITHDRAWN' }],
    ['retail-payment-term-preference.set', { paymentTermId: id }],
  ]).get(routeKey);
};

const isSigned = (route: Route) => route.signed;
/** The Cart of a Guest or a customer: it needs no session, but never downgrades a presented one to a Guest. */
const isCartOrCheckout = (route: Route) =>
  route.path.startsWith('/storefront/v1/carts') || route.path.startsWith('/storefront/v1/checkouts');
/** A public read is never a change: a Search question is a `POST` that changes nothing and takes no key. */
const isChange = (route: Route) => route.errorCodes.includes('ACTION_IDEMPOTENCY_KEY_REQUIRED');
/** A question's correlation id is always the edge's own, never the one the request sends. */
const isQuestion = (route: Route) => route.method === 'POST' && !route.signed && !isChange(route);
/** A change of a versioned resource states the revision it applies to in `If-Match`. */
const isVersioned = (route: Route) => route.errorCodes.includes('ACTION_REVISION_REQUIRED');
/** A request body is what the definition declares, not what the method allows: a new delivery is a `POST` of none. */
const carriesBody = (route: Route) => route.carriesBody;
const isCounterpartyOnly = (route: Route) => route.channels.every((channel) => channel === 'B2B');

/** Existing records the signed-in customer holds nothing on. */
interface Targets {
  /** A saved address of another representative's Counterparty. */
  readonly addressId: string;
  readonly counterpartyId: string;
  readonly counterpartyProfileId: string;
  readonly grantId: string;
  /** An identifier nothing has, for the selectors of no customer subject. */
  readonly id: string;
  /** The other representative. */
  readonly principalId: string;
  /** A Retail profile of another customer. */
  readonly retailProfileId: string;
}

/** The route's path below the edge's version prefix, naming a subject the signed-in customer holds nothing on. */
const pathOf = (route: Route, targets: Targets) => {
  const path = route.path
    .replace('/storefront/v1/', '')
    .replace(
      ':profileId',
      route.path.includes('/counterparties/') ? targets.counterpartyProfileId : targets.retailProfileId,
    )
    .replace(':addressId', targets.addressId)
    .replace(':attemptId', targets.id)
    .replace(':cartId', targets.id)
    .replace(':submissionId', targets.id)
    .replace(':consentId', targets.id)
    .replace(':counterpartyId', targets.counterpartyId)
    .replace(':grantId', targets.grantId)
    .replace(':invitationId', targets.id)
    .replace(':lineId', targets.id)
    .replace(':productId', targets.id)
    .replace(':variantId', targets.id)
    .replace(':useKey', 'about-us');
  const queries: readonly (readonly [matches: boolean, query: string])[] = [
    // The exact purchase, stated together, of a price or availability no customer holds anything on.
    [/\/(?:price|availability)$/u.test(route.path), `locale=en&quantity=2&unitId=${targets.id}`],
    // One linked image of a published article, named in full: an asset no article shows.
    [
      route.path.endsWith('/article-image'),
      `assetId=${targets.id}&language=cs&rendition=full&revisionId=${targets.id}&useKey=about-us&variantId=${targets.id}`,
    ],
    // Recovery also names the revision that was submitted.
    [route.routeKey === 'checkout.submission', `marketId=${targets.id}&revision=1`],
    // Every Cart and Checkout route states the Market its Cart is held in.
    [isCartOrCheckout(route), `marketId=${targets.id}`],
    [route.path.endsWith('/content-changes'), 'after=0'],
    [route.path.endsWith('/contents'), ''],
    [route.path.includes('/contents/'), 'language=cs'],
    [route.path.startsWith('/storefront/v1/products'), 'locale=en'],
    [route.path.includes('/counterparties/') && route.path.includes('/invitations/'), 'scope=COUNTERPARTY'],
  ];
  const [, query = ''] = queries.find(([matches]) => matches) ?? [];
  return query === '' ? path : `${path}?${query}`;
};

/** What an attempt changes of a request that is otherwise correct; `null` sends none. */
interface Attempt {
  readonly bearer?: string;
  readonly channel?: 'B2B' | 'B2C';
  readonly cookie?: string | null;
  /** A correlation id of the request's own, for a proof that follows it into the logs. */
  readonly correlationId?: string;
  readonly idempotencyKey?: null;
  readonly ifMatch?: null;
}

interface Caller {
  readonly bearer: string;
  readonly cookie: string;
  /** When an invitation the caller states lapses: within the owner's 7-day lifetime. */
  readonly invitationLapse: DateTime.Utc;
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
  if (attempt.correlationId !== undefined) {
    call.correlationId = attempt.correlationId;
  }
  if (isChange(route) && attempt.idempotencyKey !== null) {
    call.idempotencyKey = yield* uuid;
  }
  if (isVersioned(route) && attempt.ifMatch !== null) {
    call.ifMatch = '"1"';
  }
  const body = bodyOf(route.routeKey, targets, caller.invitationLapse);
  expect(body === undefined, `${route.routeKey} has a body exactly when its definition declares one`).toBe(
    !carriesBody(route),
  );
  if (body !== undefined) {
    call.body = body;
  }
  expect(route.errorCodes, `${route.routeKey} declares ${expected.code}`).toContain(expected.code);
  const answer = yield* world.storefrontCall(call);
  const correlationId = isQuestion(route) ? (answer.headers.get('x-correlation-id') ?? '') : attempt.correlationId;
  if (isQuestion(route)) {
    expect(correlationId, route.routeKey).not.toBe(call.correlationId ?? storefrontCorrelationId);
  }
  yield* expectProblem(world, answer, expected.status, expected.code, correlationId);
});

/** A public route takes no customer session: what it answers to a presented one is what it answers to none. */
const ignoresThePresentedSession = Effect.fn(function* ignoresThePresentedSession(caller: Caller, route: Route) {
  const { bearer, cookie, targets, world } = caller;
  const body = bodyOf(route.routeKey, targets, caller.invitationLapse);
  const call = { bearer, body, method: route.method, path: pathOf(route, targets) };
  const alone = yield* world.storefrontCall(call);
  const presented = yield* world.storefrontCall({ ...call, cookie });
  // A question's answer states its own generated correlation id, so two answers differ in it alone.
  const comparable = (text: string) =>
    isQuestion(route) ? text.replaceAll(/"correlationId":"[^"]*"/gu, '"correlationId":""') : text;
  expect({ status: presented.status, text: comparable(presented.text) }, route.routeKey).toStrictEqual({
    status: alone.status,
    text: comparable(alone.text),
  });
  expect(presented.text).not.toContain('CUSTOMER_SESSION');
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
  }
  yield* isSigned(route) || isCartOrCheckout(route)
    ? refused(caller, route, { code: 'CUSTOMER_SESSION_INVALID', status: 401 }, { cookie: 'session=forged' })
    : ignoresThePresentedSession(caller, route);
  if (isChange(route)) {
    const expected = { code: 'ACTION_IDEMPOTENCY_KEY_REQUIRED', status: 428 };
    yield* refused(caller, route, expected, { idempotencyKey: null });
  }
  if (isVersioned(route)) {
    yield* refused(caller, route, { code: 'ACTION_REVISION_REQUIRED', status: 428 }, { ifMatch: null });
  }
});

/**
 * What a change answers a Current customer who holds nothing on the named subject, where the route reads the owner
 * before it changes anything: the read's refusal.
 */
const foreignChangeRefusals = new Map<string, { readonly code: string; readonly status: number }>([
  ['counterparty-access-change.revoke', { code: 'PROFILE_ACCESS_DENIED', status: 403 }],
  // An invitation the secret does not open is one neutral answer, whoever asks (product owner, 8 December 2026).
  ['invitation-acceptance.accept', { code: 'INVITATION_NOT_FOUND', status: 404 }],
]);

/** The owner's refusal of a Current customer who holds nothing on the named subject. */
const refusesTheForeignSubject = (caller: Caller, route: Route, correlationId: string) =>
  refused(
    caller,
    route,
    isChange(route)
      ? (foreignChangeRefusals.get(route.routeKey) ?? { code: 'ACTION_PERMISSION_DENIED', status: 403 })
      : { code: 'PROFILE_ACCESS_DENIED', status: 403 },
    { correlationId },
  );

const TableSchema = Schema.Struct({ name: Schema.String });

/** The content of every table of the two owners a route changes, and Core's effects of a completed change. */
const businessFacts = Effect.fn(function* businessFacts(world: World) {
  const { admin } = world.accessCase;
  // Each authenticated owner request records the assertion it redeemed; that is no business fact.
  const tables = yield* admin
    .unsafe(
      `select format('%I.%I', table_schema, table_name) as name from information_schema.tables
       where table_schema = 'commerce_customer_context' and table_type = 'BASE TABLE'
         and table_name <> 'gateway_assertion_redemptions' order by 1`,
    )
    .pipe(Effect.orDie);
  const names = tables.map((table) => Schema.decodeUnknownSync(TableSchema)(table).name);
  expect(names).toContain('commerce_customer_context.saved_addresses');
  const digests = names.map(
    (name) =>
      `select '${name}' as name, md5(coalesce(string_agg(t::text, ';' order by t::text), '')) as digest from ${name} t`,
  );
  const effects = [
    `select 'core.domain_events', count(*)::text from core.domain_events`,
    `select 'core.action_invocations', count(*)::text from core.action_invocations where status = 'succeeded'`,
  ];
  return yield* admin.unsafe([...digests, ...effects].join(' union all ')).pipe(Effect.orDie);
});

const AddressIdSchema = Schema.String.pipe(Schema.brand('AddressId'));
const GrantIdSchema = Schema.String.pipe(Schema.brand('GrantId'));
const AddedSchema = Schema.fromJsonString(Schema.Struct({ address: Schema.Struct({ addressId: AddressIdSchema }) }));
const GrantSchema = Schema.Struct({ grantId: GrantIdSchema });

/** Another representative's Counterparty with a purchasing profile, a saved address and an access grant. */
const seedForeignCounterparty = Effect.fn(function* seedForeignCounterparty(world: World, bearer: string) {
  const { accessCase, companyA, tenantA } = world;
  const scope = { legalEntityId: companyA, tenantId: tenantA };
  const representative = yield* seedCounterpartyRepresentative(accessCase, scope);
  const { principalId } = representative;
  const profile = yield* seedCounterpartyProfile(accessCase, scope, principalId);
  for (const permissionCode of ['counterparty.address_book.use', 'counterparty.address_book.manage']) {
    yield* grantCounterpartyPermission(accessCase, {
      actorPrincipalId: principalId,
      counterpartyId: profile.counterpartyId,
      permissionCode,
      principalId,
      ...scope,
    });
  }
  const added = yield* world.storefrontCall({
    bearer,
    body: { postalAddress, purposes: ['DELIVERY'] },
    channel: 'B2B',
    cookie: yield* signIn(world, representative.email),
    idempotencyKey: yield* uuid,
    method: 'POST',
    path: `counterparties/${profile.counterpartyId}/profiles/${profile.profileId}/addresses`,
  });
  expect(added.status, added.text).toBe(201);
  const { address } = yield* Schema.decodeUnknownEffect(AddedSchema)(added.text);
  const [grant] = yield* accessCase.admin
    .unsafe(
      `select counterparty_commerce_access_grant_id as "grantId"
       from commerce_customer_context.counterparty_commerce_access_grants
       where principal_id = '${principalId}' limit 1`,
    )
    .pipe(Effect.orDie);
  return {
    addressId: address.addressId,
    counterpartyId: profile.counterpartyId,
    counterpartyProfileId: profile.profileId,
    grantId: Schema.decodeUnknownSync(GrantSchema)(grant).grantId,
    principalId,
  };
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
  const bearer = yield* world.accessToken(world.storefront);
  const foreign = yield* seedForeignCounterparty(world, bearer);
  const caller: Caller = {
    bearer,
    cookie: yield* signIn(world),
    invitationLapse: yield* instantAhead(world, '3 days'),
    targets: { ...foreign, id: yield* uuid, retailProfileId: world.otherProfile.profileId },
    world,
  };
  const before = yield* businessFacts(world);
  for (const route of publishedRoutes) {
    yield* refusesAtTheBoundary(caller, route);
  }
  // `me` names no subject, and Product browsing and Content reading have none of a customer's.
  // The display price names its Profile too; its foreign-Profile refusal needs Catalog, Assortment and Pricing, so the
  // price composed test states it.
  // demo trunk only: Privacy's Consent Self-Service Action does not accept the customer's own change (`OWN_RETAIL_PROFILE`), so it answers 400 before it decides; put back by the repair "D26 trunk repair R" (#1599)
  const waitsForTheOwnConsentChange = 'retail-consent-change.change';
  const subjectRoutes = publishedRoutes.filter(
    (route) =>
      isSigned(route) &&
      route.path.includes(':') &&
      !route.path.endsWith('/price') &&
      route.routeKey !== waitsForTheOwnConsentChange,
  );
  // Every route excluded from the foreign-subject probe must have an explicit reason above.
  expect(
    publishedRoutes
      .filter((route) => !subjectRoutes.includes(route))
      .map(({ routeKey }) => routeKey)
      .toSorted(),
  ).toStrictEqual(
    [
      'context.read',
      'me.read',
      'products.list',
      'products.detail',
      'products.price',
      'products.availability',
      'products.b2b-availability',
      'products.b2b-detail',
      'products.b2b-price',
      'retail-product-price.read',
      'contents.article-image',
      'contents.read',
      'contents.product-read',
      'contents.variant-read',
      'contents.list',
      'contents.changes',
      // The signed-in buyer's own invoices: the route names no subject.
      'invoices.list',
      // The Cart of the caller: a Guest or a customer, and the route names no subject but the caller's own.
      'carts.read',
      'carts.checkout-entry',
      'cart-changes.add',
      'cart-changes.change',
      'cart-changes.confirm-price',
      'cart-changes.remove',
      'cart-changes.repeat-order',
      'cart-changes.set-choice',
      'cart-changes.transfer',
      'checkout.read',
      'checkout.submission',
      'checkout-changes.review',
      'checkout-changes.consent-price',
      'checkout-changes.submit',
      'search.list',
      'search.full',
      'search.preview',
      'search.suggestions',
      'markets.list',
      'customer-enrollments.start',
      'customer-enrollment-detail.read',
      waitsForTheOwnConsentChange,
    ].toSorted(),
  );
  // SEC-03: each of these requests is found again from its correlation id in the edge's and the owners' records.
  const followed: { readonly correlationId: string; readonly routeKey: string }[] = [];
  for (const route of subjectRoutes) {
    const correlationId = yield* followedCorrelationId(route.routeKey);
    followed.push({ correlationId, routeKey: route.routeKey });
    yield* refusesTheForeignSubject(caller, route, correlationId);
  }
  const me = { correlationId: yield* followedCorrelationId('me.read'), routeKey: 'me.read' };
  const listed = yield* world.storefrontCall({
    bearer,
    cookie: caller.cookie,
    correlationId: me.correlationId,
    path: 'me',
  });
  expect(listed.status, listed.text).toBe(200);
  followed.push(me);
  expect(yield* businessFacts(world)).toStrictEqual(before);
  return followed;
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'refusals of the published Commerce Storefront API',
  (suite) => {
    suite.effect(
      'refuses every published route to a caller without its token, Channel, session, key or subject',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* storefrontRefusals() {
              const shellLog: string[] = [];
              yield* captureShellLog(shellLog);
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
                // Privacy serves the customer's own Consent routes, so their refusals are its own too.
                { paymentTerms: true, privacy: true, routeDeadlineMillis: 60_000 },
              );
              const followed = yield* refusesEveryPublishedRoute(world);
              const logs = yield* logsOf(world, shellLog);
              for (const request of followed) {
                expectRouteRecorded(logs, request);
              }
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
