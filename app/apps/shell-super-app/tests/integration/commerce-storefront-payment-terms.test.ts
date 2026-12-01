import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontCounterpartyPaymentTermsReadResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-payment-terms.ts';
import { StorefrontRetailPaymentTermsReadResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/retail-payment-terms.ts';
import { CurrentPaymentTermsResponseSchema } from '../../../../packages/payment-term-catalog-contracts/src/apis/current-payment-terms.ts';
import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import { CreatePaymentTermResultSchema } from '../../../../verticals/payment-term-catalog/shared/actions/create-payment-term.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  grantCounterpartyPermission,
  seedCounterpartyProfile,
  seedCounterpartyRepresentative,
} from '../support/commerce-storefront-customer.ts';
import {
  customerContext,
  diagnostics,
  edge,
  expectProblem,
  makeWorld,
  paymentTermCatalog,
  registry,
  seedStorefront,
  send,
  signIn,
  storefrontCorrelationId,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { Answer, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import {
  captureShellLog,
  expectServedReads,
  followedCorrelationId,
  keepsSecretsOutOfLogs,
  logsOf,
  makeLedger,
  recordingWorld,
  remember,
  rememberingEnvironment,
} from '../support/commerce-storefront-evidence.ts';

/*
 * The signed-in customer's current payment terms and preference (#1422, #1423, #1419, #332) through the real processes:
 * Shell, the edge, Customer Context and Payment Term Catalog. Payment terms and the Counterparty's entitlement are made
 * by staff through the owners' own Actions.
 *
 * Retail has no positive path to prove: no owner operation grants a Retail profile a payment term, and the owner does
 * not enable the Retail preference Permission. The relay of a signed-in customer from Customer Context to the catalog is
 * therefore proven with the one Customer Context Action a customer can be permitted that asks the catalog, the
 * Counterparty change, which the edge does not publish.
 */

const B2B_APP = 'shop-b2b';
const { apiPrefix } = shellAuthenticationApiContract;
const namespace = 'ontos.commerce.portal.better-auth.v1';
const activeFrom = '2026-01-01T00:00:00.000Z';

const TokenSchema = Schema.fromJsonString(GatewayContextResponseSchema);
const RelayedSchema = Schema.fromJsonString(Schema.Struct({ token: Schema.String }));
const SessionSchema = Schema.Struct({ session_id: Schema.String, user_id: Schema.String });
const CreatedSchema = Schema.fromJsonString(Schema.toEncoded(CreatePaymentTermResultSchema));
const CatalogSchema = Schema.fromJsonString(Schema.toEncoded(CurrentPaymentTermsResponseSchema));
const ChangedSchema = Schema.fromJsonString(
  Schema.Struct({ changed: Schema.Boolean, state: Schema.Struct({ revision: Schema.Number }) }),
);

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

/** The database clock now: never later than the operation time of the command that states it afterwards. */
const databaseNow = (world: World) =>
  world.accessCase.admin
    .unsafe<{ readonly at: string }>(
      `select to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`,
    )
    .pipe(
      Effect.map(([row]) => row?.at ?? ''),
      Effect.orDie,
    );

/** One Action sent to an owner with an assertion already issued, as any caller of that owner sends it. */
const act = Effect.fn(function* act(world: World, url: string, token: string, body: Schema.JsonObject) {
  return yield* send(url, {
    body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': yield* uuid,
      'x-correlation-id': storefrontCorrelationId,
      'x-ontos-composition-revision': world.compositionRevision,
    },
    method: 'POST',
  });
});

/** One staff command: a gateway context of the production Shell for the staff key, then the owner's Action. */
const staffCommand = Effect.fn(function* staffCommand(
  world: World,
  secret: string,
  audience: string,
  path: string,
  body: Schema.JsonObject,
) {
  const context = yield* send(`${world.shellOrigin}${apiPrefix}/auth/api-key/gateway-context`, {
    body: JSON.stringify({ audience, compositionRevision: world.compositionRevision, legalEntityId: world.companyA }),
    headers: { 'content-type': 'application/json', 'x-api-key': secret },
    method: 'POST',
  });
  const { apiBaseUrl, token } = yield* decoded(world, context, TokenSchema);
  return yield* act(world, `${world.shellOrigin}${apiBaseUrl}${path}`, token, body);
});

const paymentTermRef = (world: World, resourceId: string) => ({
  moduleId: 'payment.term-catalog',
  resourceId,
  resourceType: 'payment.term-catalog.payment-term',
  tenantId: world.tenantA,
});

const counterpartyChange = (
  world: World,
  profile: { readonly counterpartyId: string; readonly profileId: string },
  expectedRevision: number,
  changes: readonly Schema.JsonObject[],
) => ({
  changes,
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: profile.counterpartyId,
    resourceType: 'party.registry.counterparty',
    tenantId: world.tenantA,
  },
  expectedRevision,
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: profile.profileId,
    resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
    tenantId: world.tenantA,
  },
  reason: 'D24 payment terms proof',
});

/**
 * Two Counterparties of the representative: one it may read and whose payment terms it manages, one it may only use the
 * address book of. A third Counterparty belongs to nobody here.
 */
const seedCounterparties = Effect.fn(function* seedCounterparties(world: World, staffPrincipalId: string) {
  const { accessCase, companyA, tenantA } = world;
  const scope = { legalEntityId: companyA, tenantId: tenantA };
  const representative = yield* seedCounterpartyRepresentative(accessCase, scope);
  const held = yield* seedCounterpartyProfile(accessCase, scope, representative.principalId);
  const withoutRead = yield* seedCounterpartyProfile(accessCase, scope, representative.principalId);
  const foreign = yield* seedCounterpartyProfile(accessCase, scope, representative.principalId);
  const grant = (counterpartyId: string, permissionCode: string, principalId: string) =>
    grantCounterpartyPermission(accessCase, {
      actorPrincipalId: representative.principalId,
      counterpartyId,
      permissionCode,
      principalId,
      ...scope,
    });
  yield* grant(held.counterpartyId, 'counterparty.profile.read', representative.principalId);
  yield* grant(held.counterpartyId, 'counterparty.settings.payment_terms.manage', representative.principalId);
  yield* grant(held.counterpartyId, 'counterparty.settings.payment_terms.manage', staffPrincipalId);
  yield* grant(withoutRead.counterpartyId, 'counterparty.address_book.use', representative.principalId);
  return { foreign, held, representative, withoutRead };
});

type Counterparties = Effect.Success<ReturnType<typeof seedCounterparties>>;

/** Staff create two payment terms and grant them to the Counterparty, preferring the first, by the owners' Actions. */
const publishTerms = Effect.fn(function* publishTerms(world: World, secret: string, profile: Counterparties['held']) {
  const create = Effect.fn(function* create(code: string, name: string, semantics: Schema.JsonObject) {
    const answer = yield* staffCommand(
      world,
      secret,
      paymentTermCatalog,
      '/payment-term-catalog/actions/create-payment-term',
      { activeFrom, code, description: `${name} (D24 proof)`, name, reason: 'D24 payment terms proof', semantics },
    );
    return yield* decoded(world, answer, CreatedSchema);
  });
  const net = yield* create('NET_30', 'Splatnost 30 dnů', {
    calculationRuleVersion: 2,
    calendarRule: 'CALENDAR_DAYS',
    days: 30,
    dueDateAnchor: 'INVOICE_ISSUE_DATE',
    kind: 'NET_DAYS',
  });
  const immediate = yield* create('IMMEDIATE', 'Splatné ihned', {
    calculationRuleVersion: 2,
    calendarRule: 'NOT_APPLICABLE',
    kind: 'IMMEDIATE',
  });
  const effectiveFrom = yield* databaseNow(world);
  const grant = Effect.fn(function* grant(term: typeof net) {
    return {
      _tag: 'GRANT_ENTITLEMENT',
      effectiveFrom,
      entitlementRef: {
        moduleId: 'commerce.customer-context',
        resourceId: yield* uuid,
        resourceType: 'commerce.customer-context.customer-payment-term-entitlement',
        tenantId: world.tenantA,
      },
      paymentTermRef: term.paymentTermRef,
      semanticRevisionId: term.semanticRevisionId,
    };
  });
  const changed = yield* staffCommand(
    world,
    secret,
    customerContext,
    '/commerce-customer-context/actions/change-customer-payment-terms',
    counterpartyChange(world, profile, 1, [
      yield* grant(net),
      yield* grant(immediate),
      { _tag: 'SET_PREFERENCE', effectiveFrom, paymentTermRef: net.paymentTermRef },
    ]),
  );
  expect(yield* decoded(world, changed, ChangedSchema)).toStrictEqual({ changed: true, state: { revision: 2 } });
  return { effectiveFrom, immediateId: immediate.paymentTermRef.resourceId, netId: net.paymentTermRef.resourceId };
});

type Terms = Effect.Success<ReturnType<typeof publishTerms>>;

const counterpartyPath = (counterparty: { readonly counterpartyId: string }, profile: { readonly profileId: string }) =>
  `counterparties/${counterparty.counterpartyId}/profiles/${profile.profileId}/payment-terms`;

/** The representative reads the terms its Counterparty holds, named by the catalog, and nothing else. */
const readsCounterpartyTerms = Effect.fn(function* readsCounterpartyTerms(
  world: World,
  session: { readonly bearer: string; readonly cookie: string },
  { foreign, held, withoutRead }: Counterparties,
  { effectiveFrom, immediateId, netId }: Terms,
) {
  const read = (path: string) => world.storefrontCall({ ...session, channel: 'B2B', path });
  const answer = yield* read(counterpartyPath(held, held));
  const terms = yield* decoded(
    world,
    answer,
    Schema.fromJsonString(StorefrontCounterpartyPaymentTermsReadResponseSchema),
  );
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect({ ...terms, terms: terms.terms.toSorted((left, right) => left.kind.localeCompare(right.kind)) }).toStrictEqual(
    {
      counterpartyId: held.counterpartyId,
      preference: { effectiveFrom, paymentTermId: netId },
      profileId: held.profileId,
      revision: 2,
      terms: [
        { effectiveFrom, kind: 'IMMEDIATE', name: 'Splatné ihned', paymentTermId: immediateId, state: 'ACTIVE' },
        { days: 30, effectiveFrom, kind: 'NET_DAYS', name: 'Splatnost 30 dnů', paymentTermId: netId, state: 'ACTIVE' },
      ],
    },
  );
  // No owner reference, provenance or staff fact is published.
  expect(answer.text).not.toMatch(/D24 proof|entitlement|semantic|ActionInvocation|actorPrincipal/iu);

  // Another Permission on a Counterparty never opens its terms.
  yield* expectProblem(world, yield* read(counterpartyPath(withoutRead, withoutRead)), 403, 'PROFILE_ACCESS_DENIED');
  yield* expectProblem(world, yield* read(counterpartyPath(foreign, foreign)), 403, 'PROFILE_ACCESS_DENIED');
  // Another Counterparty's profile named beside the representative's own Counterparty.
  yield* expectProblem(world, yield* read(counterpartyPath(held, foreign)), 404, 'CUSTOMER_DATA_NOT_FOUND');
  // The Channel of the route is the only one it exists on.
  yield* expectProblem(
    world,
    yield* world.storefrontCall({ ...session, path: counterpartyPath(held, held) }),
    403,
    'STOREFRONT_CHANNEL_FORBIDDEN',
  );
});

/**
 * Retail: the bound profile reads its own terms, which no owner operation can fill yet, and its preference change is
 * refused because the owner does not enable the Permission. Another profile of the company is refused.
 */
const readsAndRefusesRetail = Effect.fn(function* readsAndRefusesRetail(world: World, netId: string) {
  const bearer = yield* world.accessToken(world.storefront);
  const cookie = yield* signIn(world);
  const call = (path: string) => world.storefrontCall({ bearer, cookie, path });
  const own = `retail-profiles/${world.customer.profileId}`;
  expect(
    yield* decoded(
      world,
      yield* call(`${own}/payment-terms`),
      Schema.fromJsonString(StorefrontRetailPaymentTermsReadResponseSchema),
    ),
  ).toStrictEqual({ profileId: world.customer.profileId, revision: 1, terms: [] });
  yield* expectProblem(
    world,
    yield* call(`retail-profiles/${world.otherProfile.profileId}/payment-terms`),
    403,
    'PROFILE_ACCESS_DENIED',
  );
  const now = yield* databaseNow(world);
  const changes = [
    {
      body: { effectiveFrom: now, expectedRevision: 1, paymentTermId: netId },
      method: 'PUT',
      path: `${own}/payment-term-preference`,
    },
    { body: { effectiveAt: now, expectedRevision: 1 }, method: 'POST', path: `${own}/payment-term-preference/removal` },
  ];
  for (const change of changes) {
    const answer = yield* world.storefrontCall({ bearer, cookie, idempotencyKey: yield* uuid, ...change });
    yield* expectProblem(world, answer, 403, 'ACTION_PERMISSION_DENIED');
  }
});

/** The customer's own first hop for Customer Context, exactly as the storefront edge asks the Shell for it. */
const customerAssertion = Effect.fn(function* customerAssertion(
  world: World,
  input: { readonly authBindingId: string; readonly bearer: string; readonly cookie: string },
) {
  const [row] = yield* world.accessCase.admin
    .unsafe(
      `select s.id as session_id, s.user_id from core.principal_auth_bindings b
       join commerce_auth.session s on s.user_id = b.provider_subject_id
       where b.principal_auth_binding_id = '${input.authBindingId}'
       order by s.created_at desc limit 1`,
    )
    .pipe(Effect.orDie);
  const session = Schema.decodeUnknownSync(SessionSchema)(row);
  const answer = yield* send(`${world.shellOrigin}${apiPrefix}/auth/identity/external/gateway-context`, {
    body: JSON.stringify({
      audience: customerContext,
      authenticationNamespaceId: namespace,
      authenticationRef: `better-auth-session:${namespace}:${session.session_id}`,
      channelClient: input.bearer,
      compositionRevision: world.compositionRevision,
      legalEntityId: world.companyA,
      providerSubjectId: session.user_id,
      sessionCredential: input.cookie,
      subjectType: 'user',
    }),
    headers: {
      'content-type': 'application/json',
      'x-api-key': world.edgeModule.secret,
      'x-correlation-id': storefrontCorrelationId,
    },
    method: 'POST',
  });
  return yield* decoded(world, answer, TokenSchema);
});

/** What the Shell answers when Customer Context asks to relay the customer on to the catalog. */
const relay = Effect.fn(function* relay(world: World, assertion: string) {
  return yield* send(`${world.shellOrigin}${apiPrefix}/auth/delegated/gateway-context`, {
    body: JSON.stringify({
      audience: paymentTermCatalog,
      compositionRevision: world.compositionRevision,
      exchangeId: yield* uuid,
      legalEntityScope: 'subject',
      subject: { _tag: 'Assertion', sourceAssertion: assertion },
    }),
    headers: {
      'content-type': 'application/json',
      'x-api-key': world.customerModule.secret,
      'x-correlation-id': storefrontCorrelationId,
    },
    method: 'POST',
  });
});

const revalidationKey = (world: World, enabled: boolean) =>
  world.sql(`update auth.apikey set enabled = ${String(enabled)} where id = '${world.revalidator.providerKeyId}'`);

/**
 * A signed-in customer's Customer Context Action asks the catalog over the relay, after the Shell rechecks the login;
 * the relayed context reaches the Current catalog read and no catalog Action.
 */
const relaysTheCustomerToTheCatalog = Effect.fn(function* relaysTheCustomer(
  world: World,
  session: { readonly bearer: string; readonly cookie: string },
  { held, representative }: Counterparties,
  { immediateId, netId }: Terms,
) {
  const first = yield* customerAssertion(world, { authBindingId: representative.authBindingId, ...session });
  const change = counterpartyChange(world, held, 2, [
    {
      _tag: 'SET_PREFERENCE',
      effectiveFrom: yield* databaseNow(world),
      paymentTermRef: paymentTermRef(world, immediateId),
    },
  ]);
  const url = (apiBaseUrl: string) =>
    `${world.shellOrigin}${apiBaseUrl}/commerce-customer-context/actions/change-customer-payment-terms`;

  // The login cannot be rechecked: the Action asks the catalog nothing and changes nothing.
  yield* revalidationKey(world, false);
  const refused = yield* act(world, url(first.apiBaseUrl), first.token, change);
  yield* expectStatus(world, refused, 503);
  yield* revalidationKey(world, true);

  const again = yield* customerAssertion(world, { authBindingId: representative.authBindingId, ...session });
  const accepted = yield* act(world, url(again.apiBaseUrl), again.token, change);
  expect(yield* decoded(world, accepted, ChangedSchema)).toStrictEqual({ changed: true, state: { revision: 3 } });

  const source = yield* customerAssertion(world, { authBindingId: representative.authBindingId, ...session });
  const { token } = yield* decoded(world, yield* relay(world, source.token), RelayedSchema);
  const catalogOrigin = world.processes.get(paymentTermCatalog)?.origin ?? '';
  const catalogCall = (path: string, bearer: string, body: Schema.JsonObject) =>
    act(world, `${catalogOrigin}/payment-term-catalog-api${path}`, bearer, body);
  const current = yield* catalogCall('/reads/current-payment-terms', token, {
    at: yield* databaseNow(world),
    limit: 1,
    references: [{ paymentTermRef: paymentTermRef(world, netId) }],
  });
  const { referenceOutcomes } = yield* decoded(world, current, CatalogSchema);
  expect(referenceOutcomes.map(({ kind }) => kind)).toStrictEqual(['USABLE']);

  const second = yield* customerAssertion(world, { authBindingId: representative.authBindingId, ...session });
  const relayed = yield* decoded(world, yield* relay(world, second.token), RelayedSchema);
  const written = yield* catalogCall('/payment-term-catalog/actions/create-payment-term', relayed.token, {
    activeFrom,
    code: 'CUSTOMER_TERM',
    description: 'A customer cannot author a payment term',
    name: 'Customer term',
    reason: 'D24 payment terms proof',
    semantics: { calculationRuleVersion: 2, calendarRule: 'NOT_APPLICABLE', kind: 'IMMEDIATE' },
  });
  yield* expectStatus(world, written, 403);

  yield* revalidationKey(world, false);
  const third = yield* customerAssertion(world, { authBindingId: representative.authBindingId, ...session });
  yield* expectStatus(world, yield* relay(world, third.token), 403);
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'payment terms on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'reads the signed-in customer’s terms and relays only to the Current catalog read',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* storefrontPaymentTerms() {
              const shellLog: string[] = [];
              yield* captureShellLog(shellLog);
              const ledger = makeLedger();
              const composed = yield* makeWorld(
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
                {
                  additionalStorefronts: [
                    { sellingLegalEntityIds: accessCase.companies.slice(0, 1), storefrontAppId: B2B_APP },
                  ],
                  paymentTerms: true,
                  routeDeadlineMillis: 60_000,
                  unitEnvironment: rememberingEnvironment(ledger),
                },
              );
              const world = recordingWorld(composed, ledger);
              yield* seedStorefront(accessCase, {
                allowedChannels: '["B2B"]',
                appId: B2B_APP,
                tenantId: world.tenantA,
              });
              const staffPrincipalId = accessCase.ids.get('member')?.principalId ?? '';
              const { secret } = yield* world.bindKey(staffPrincipalId, world.tenantA);
              remember(ledger, 'staff key', secret);
              remember(ledger, 'revalidation key', world.revalidator.secret);
              yield* accessCase.assignRole({
                capabilityKeys: [
                  'commerce.customer-context.customer-payment-terms.change',
                  'payment.term-catalog.payment-term.create',
                ],
                legalEntityId: world.companyA,
                persona: 'member',
              });
              const counterparties = yield* seedCounterparties(world, staffPrincipalId);
              const terms = yield* publishTerms(world, secret, counterparties.held);
              const client = world.additionalStorefronts.at(0) ?? world.storefront;
              const session = {
                bearer: yield* world.accessToken(client),
                cookie: yield* signIn(world, counterparties.representative.email),
              };
              remember(ledger, 'customer e-mail', counterparties.representative.email);
              yield* readsCounterpartyTerms(world, session, counterparties, terms);
              yield* readsAndRefusesRetail(world, terms.netId);
              const correlationId = yield* followedCorrelationId('terms');
              const path = counterpartyPath(counterparties.held, counterparties.held);
              yield* expectStatus(
                world,
                yield* world.storefrontCall({ ...session, channel: 'B2B', correlationId, path }),
                200,
              );
              // Last: it changes the preference and leaves the revalidation key disabled.
              yield* relaysTheCustomerToTheCatalog(world, session, counterparties, terms);
              const logs = yield* logsOf(world, shellLog);
              expectServedReads(logs, correlationId, [
                { readKey: 'commerce.storefront-registry.api.current-storefront-application', unit: registry },
                {
                  readKey: 'commerce.customer-context.api.customer-payment-term-entitlement-read',
                  unit: customerContext,
                },
                { readKey: 'payment.term-catalog.api.current-payment-terms', unit: paymentTermCatalog },
              ]);
              keepsSecretsOutOfLogs(ledger, logs, [edge, registry, customerContext, paymentTermCatalog, 'shell']);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
