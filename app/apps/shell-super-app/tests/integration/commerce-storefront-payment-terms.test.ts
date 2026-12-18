import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontCounterpartyPaymentTermsReadResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-payment-terms.ts';
import { StorefrontRetailPaymentTermPreferenceSetResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/retail-payment-term-preference.ts';
import { StorefrontRetailPaymentTermsReadResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/retail-payment-terms.ts';
import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import { CreatePaymentTermResultSchema } from '../../../../verticals/payment-term-catalog/shared/actions/create-payment-term.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  grantCounterpartyPermission,
  grantRetailPermission,
  seedCounterpartyProfile,
  seedCounterpartyRepresentative,
  seedRetailPaymentTerm,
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
 * No owner operation grants a Retail profile a payment term, so the Retail profile's term is written by the owner's own
 * persistence routine. The edge asks the catalog as the storefront workload; setting the Retail preference makes
 * Customer Context ask it as the signed-in customer, over the Shell's reviewed pair (ADR-0035, 8 December 2026).
 */

const B2B_APP = 'shop-b2b';
const { apiPrefix } = shellAuthenticationApiContract;
const activeFrom = '2026-01-01T00:00:00.000Z';

const TokenSchema = Schema.fromJsonString(GatewayContextResponseSchema);
const CreatedSchema = Schema.fromJsonString(Schema.toEncoded(CreatePaymentTermResultSchema));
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
  return {
    effectiveFrom,
    immediate,
    immediateId: immediate.paymentTermRef.resourceId,
    net,
    netId: net.paymentTermRef.resourceId,
  };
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
  expect(answer.headers.get('etag')).toBe('"2"');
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
 * Clearing the Retail preference: Customer Context is read first as the customer, so a profile without a preference is
 * already cleared and answers `204` without any change. The clear states the revision it applies to, and another
 * profile of the company is refused by the owner's read.
 */
const clearsNoRetailPreference = Effect.fn(function* clearsNoRetailPreference(
  world: World,
  session: { readonly bearer: string; readonly cookie: string },
) {
  const clear = Effect.fn(function* clear(profileId: string, ifMatch?: string) {
    const path = `retail-profiles/${profileId}/payment-term-preference`;
    const idempotencyKey = yield* uuid;
    const revision = ifMatch === undefined ? {} : { ifMatch };
    return yield* world.storefrontCall({ ...session, ...revision, idempotencyKey, method: 'DELETE', path });
  });
  yield* expectProblem(world, yield* clear(world.customer.profileId), 428, 'ACTION_REVISION_REQUIRED');
  const cleared = yield* clear(world.customer.profileId, '"1"');
  expect(cleared.status, cleared.text).toBe(204);
  expect(cleared.text).toBe('');
  expect(cleared.headers.get('idempotent-replayed')).toBeNull();
  yield* expectProblem(world, yield* clear(world.otherProfile.profileId, '"1"'), 403, 'ACTION_PERMISSION_DENIED');
  const after = yield* world.storefrontCall({
    ...session,
    path: `retail-profiles/${world.customer.profileId}/payment-terms`,
  });
  expect(
    yield* decoded(world, after, Schema.fromJsonString(StorefrontRetailPaymentTermsReadResponseSchema)),
  ).toStrictEqual({ profileId: world.customer.profileId, revision: 1, terms: [] });
  expect(after.headers.get('etag')).toBe('"1"');
});

const RetailTermsSchema = Schema.fromJsonString(StorefrontRetailPaymentTermsReadResponseSchema);
const PreferenceSetSchema = Schema.fromJsonString(StorefrontRetailPaymentTermPreferenceSetResponseSchema);

/**
 * Setting the Retail preference, end to end: the customer holds one term, prefers it against the revision it read, and
 * Customer Context asks the catalog for it as that customer over the Shell's relay. A repeat with the same key is the
 * owner's saved reply, marked replayed. The preference reads back, the same term as a new intent changes nothing, and a
 * clear then really clears it through the owner Action. A term the profile does not hold, a stale revision and another profile change nothing.
 */
const setsRetailPreference = Effect.fn(function* setsRetailPreference(
  world: World,
  session: { readonly bearer: string; readonly cookie: string },
  terms: Terms,
) {
  const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
  const { bindingId, principalId, profileId } = world.customer;
  expect(
    yield* grantRetailPermission(world.accessCase, {
      actorPrincipalId: principalId,
      bindingId,
      permissionCode: 'retail.settings.payment_term_preference.manage',
      ...scope,
    }),
  ).toBe('PERMISSION_GRANTED');
  const heldFrom = yield* databaseNow(world);
  expect(
    yield* seedRetailPaymentTerm(world.accessCase, scope, {
      actorPrincipalId: principalId,
      effectiveFrom: heldFrom,
      paymentTermRef: terms.net.paymentTermRef,
      profileId,
      semanticRevisionId: terms.net.semanticRevisionId,
    }),
  ).toBe('APPLIED');
  const preferencePath = `retail-profiles/${profileId}/payment-term-preference`;
  /** The terms and their revision as `ETag`, which a change quotes as `If-Match`. */
  const read = Effect.fn(function* read() {
    const answer = yield* world.storefrontCall({ ...session, path: `retail-profiles/${profileId}/payment-terms` });
    return { etag: answer.headers.get('etag') ?? undefined, terms: yield* decoded(world, answer, RetailTermsSchema) };
  });
  const put = (paymentTermId: string, idempotencyKey: string, ifMatch?: string) =>
    world.storefrontCall({
      ...session,
      body: { paymentTermId },
      idempotencyKey,
      ifMatch,
      method: 'PUT',
      path: preferencePath,
    });

  const before = yield* read();
  expect(before.etag).toBe('"2"');
  expect(before.terms).toMatchObject({ profileId, revision: 2 });
  expect(before.terms.terms.map(({ paymentTermId }) => paymentTermId)).toStrictEqual([terms.netId]);
  expect(before.terms.preference).toBeUndefined();

  yield* expectProblem(world, yield* put(terms.netId, yield* uuid), 428, 'ACTION_REVISION_REQUIRED');
  yield* expectProblem(world, yield* put(terms.immediateId, yield* uuid, before.etag), 422, 'ACTION_INVALID_INPUT');
  yield* expectProblem(world, yield* put(terms.netId, yield* uuid, '"1"'), 412, 'ACTION_REVISION_CONFLICT');

  const key = yield* uuid;
  const first = yield* put(terms.netId, key, before.etag);
  const set = yield* decoded(world, first, PreferenceSetSchema);
  expect(set).toMatchObject({ outcome: 'SET', preference: { paymentTermId: terms.netId } });
  expect(first.headers.get('etag')).toBe('"3"');
  expect(first.headers.get('idempotent-replayed')).toBeNull();

  // The same request again, as a storefront that got no answer sends it: the owner's saved reply, marked replayed.
  const again = yield* put(terms.netId, key, before.etag);
  expect(yield* decoded(world, again, PreferenceSetSchema)).toStrictEqual(set);
  expect(again.headers.get('etag')).toBe('"3"');
  expect(again.headers.get('idempotent-replayed')).toBe('true');

  const after = yield* read();
  expect(after.etag).toBe('"3"');
  expect(after.terms).toMatchObject({ preference: set.preference, profileId, revision: 3 });

  // The same term again as a new intent: the owner keeps the open preference and changes nothing.
  const reselected = yield* put(terms.netId, yield* uuid, after.etag);
  expect(yield* decoded(world, reselected, PreferenceSetSchema)).toStrictEqual({ ...set, outcome: 'UNCHANGED' });
  expect(reselected.headers.get('etag')).toBe('"3"');
  expect(reselected.headers.get('idempotent-replayed')).toBeNull();

  // Another profile of the company is refused by the owner's read, before any change.
  yield* expectProblem(
    world,
    yield* world.storefrontCall({
      ...session,
      body: { paymentTermId: terms.netId },
      idempotencyKey: yield* uuid,
      ifMatch: '"1"',
      method: 'PUT',
      path: `retail-profiles/${world.otherProfile.profileId}/payment-term-preference`,
    }),
    403,
    'ACTION_PERMISSION_DENIED',
  );

  // The clear now has a preference to clear: the owner Action clears it.
  const cleared = yield* world.storefrontCall({
    ...session,
    idempotencyKey: yield* uuid,
    ifMatch: after.etag,
    method: 'DELETE',
    path: preferencePath,
  });
  expect(cleared.status, cleared.text).toBe(204);
  const gone = yield* read();
  expect(gone.etag).toBe('"4"');
  expect(gone.terms).toMatchObject({ profileId, revision: 4 });
  expect(gone.terms.preference).toBeUndefined();
});

/**
 * Retail: the bound profile reads its own terms, clears the preference it does not hold, then holds a term and sets,
 * repeats and clears its preference. Another profile of the company is refused.
 */
const readsRetailTerms = Effect.fn(function* readsRetailTerms(world: World, terms: Terms) {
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
  yield* clearsNoRetailPreference(world, { bearer, cookie });
  yield* setsRetailPreference(world, { bearer, cookie }, terms);
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'payment terms on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'reads the signed-in customer’s terms and sets, repeats and clears the Retail preference',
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
                  makeCompositionSnapshot,
                  makeExternalIdentityProviderDeployment,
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
                client: world.additionalStorefronts.at(0),
                tenantId: world.tenantA,
              });
              const staffPrincipalId = accessCase.ids.get('member')?.principalId ?? '';
              const { secret } = yield* world.bindKey(staffPrincipalId, world.tenantA);
              remember(ledger, 'staff key', secret);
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
              yield* readsRetailTerms(world, terms);
              const correlationId = yield* followedCorrelationId('terms');
              const path = counterpartyPath(counterparties.held, counterparties.held);
              yield* expectStatus(
                world,
                yield* world.storefrontCall({ ...session, channel: 'B2B', correlationId, path }),
                200,
              );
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

              // The catalog is gone: terms it named just before are not served from anywhere else.
              yield* world.processes.get(paymentTermCatalog)?.child.kill().pipe(Effect.orDie) ?? Effect.void;
              const gone = yield* world.storefrontCall({ ...session, channel: 'B2B', path });
              yield* expectProblem(world, gone, 503, 'CUSTOMER_DATA_UNAVAILABLE');
              expect(gone.text).not.toContain(terms.netId);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
