import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  StorefrontCounterpartyAccessChangeGrantResponseSchema,
  StorefrontCounterpartyAccessChangeRevokeResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-access-change.ts';
import { StorefrontCounterpartyAccessListResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-access.ts';
import {
  StorefrontCounterpartyProfileAddressDefaultsReadResponseSchema,
  StorefrontCounterpartyProfileAddressListResponseSchema,
  StorefrontCounterpartyProfileReadResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-profile.ts';
import { StorefrontMeReadResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/me.ts';
import {
  StorefrontRetailAddressBookAddResponseSchema,
  StorefrontRetailAddressBookUpdateResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/retail-address-book.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  grantCounterpartyPermission,
  openCounterpartyReconciliation,
  seedCounterpartyProfile,
  seedCounterpartyRepresentative,
  seedPortalIdentity,
} from '../support/commerce-storefront-customer.ts';
import {
  customerContext,
  diagnostics,
  edge,
  expectProblem,
  makeWorld,
  registry,
  seedStorefront,
  signIn,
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
 * The B2B routes of the composed Commerce Storefront API (#1418-#1423, #1427 rows ID-08, ACT-01, ACT-03, ACT-04): the
 * Counterparties a signed-in representative may act for, the purchasing profile and shared address book of one, and
 * access granted and revoked through Customer Context's published Actions while the sessions stay valid.
 */

const B2B_APP = 'shop-b2b';
/** Distinct enough to be looked for in every log: none of them may be there. */
const postalAddress = { addressLine1: 'Soukromá-b2b 4417', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };
const newAddress = { label: 'Sklad-b2b-4417', postalAddress, purposes: ['BILLING', 'DELIVERY'] };
const renamedLabel = 'Centrála-b2b-4417';
const personalValues = [postalAddress.addressLine1, newAddress.label, renamedLabel];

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
  expect(answer.headers.get('cache-control')).toBe('no-store');
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(answer.text);
});

interface Request {
  readonly body?: Schema.JsonObject;
  readonly idempotencyKey?: string;
  readonly method?: string;
}

/** The B2B storefront backend's calls for one signed-in person. */
const sessionOf = (world: World, bearer: string, cookie: string) => {
  const call = (path: string, request: Request = {}) =>
    world.storefrontCall({ bearer, channel: 'B2B', cookie, path, ...request });
  const change = Effect.fn(function* change(path: string, body: Schema.JsonObject, method = 'POST') {
    return yield* call(path, { body, idempotencyKey: yield* uuid, method });
  });
  return { call, change };
};

type Session = ReturnType<typeof sessionOf>;

/** The Counterparties of the proof: two the representative holds, and one it holds for another Storefront only. */
const seedCounterparties = Effect.fn(function* seedCounterparties(world: World) {
  const { accessCase, companyA, tenantA } = world;
  const scope = { legalEntityId: companyA, tenantId: tenantA };
  const representative = yield* seedCounterpartyRepresentative(accessCase, scope);
  const colleague = yield* seedPortalIdentity(accessCase, scope);
  const administered = yield* seedCounterpartyProfile(accessCase, scope, representative.principalId);
  const bought = yield* seedCounterpartyProfile(accessCase, scope, representative.principalId);
  const elsewhere = yield* seedCounterpartyProfile(accessCase, scope, representative.principalId);
  const grant = (counterpartyId: string, permissionCode: string, storefrontId?: string) => {
    const wide = {
      actorPrincipalId: representative.principalId,
      counterpartyId,
      permissionCode,
      principalId: representative.principalId,
      ...scope,
    };
    return grantCounterpartyPermission(accessCase, storefrontId === undefined ? wide : { ...wide, storefrontId });
  };
  for (const permission of [
    'counterparty.profile.read',
    'counterparty.address_book.use',
    'counterparty.address_book.manage',
    'counterparty.access.read',
    'counterparty.access.manage',
  ]) {
    yield* grant(administered.counterpartyId, permission);
  }
  yield* grant(bought.counterpartyId, 'counterparty.address_book.use', B2B_APP);
  yield* grant(elsewhere.counterpartyId, 'counterparty.profile.read', 'another-storefront');
  return { administered, bought, colleague, elsewhere, representative, scope };
});

type Counterparties = Effect.Success<ReturnType<typeof seedCounterparties>>;

const profilePath = ({ counterpartyId, profileId }: { counterpartyId: string; profileId: string }) =>
  `counterparties/${counterpartyId}/profiles/${profileId}`;

const subjectsOf = Effect.fn(function* subjectsOf(world: World, session: Session) {
  const subjects = yield* decoded(world, yield* session.call('me'), StorefrontMeReadResponseSchema);
  return 'counterparties' in subjects ? subjects.counterparties : [];
});

/** `GET /me` on B2B answers the representative's own Counterparties of this storefront, with its own permissions. */
const listsOwnCounterparties = Effect.fn(function* listsOwnCounterparties(
  world: World,
  session: Session,
  { administered, bought }: Counterparties,
) {
  const subjects = yield* subjectsOf(world, session);
  expect(new Map(subjects.map((subject) => [subject.counterpartyId, subject]))).toStrictEqual(
    new Map([
      [
        administered.counterpartyId,
        {
          counterpartyId: administered.counterpartyId,
          permissions: [
            'counterparty.access.manage',
            'counterparty.access.read',
            'counterparty.address_book.manage',
            'counterparty.address_book.use',
            'counterparty.profile.read',
          ],
          profileId: administered.profileId,
          state: 'ACTIVE',
        },
      ],
      [
        bought.counterpartyId,
        {
          counterpartyId: bought.counterpartyId,
          permissions: ['counterparty.address_book.use'],
          profileId: bought.profileId,
        },
      ],
    ]),
  );
});

/** Each read needs its exact permission on exactly the Counterparty the path names. */
const readsOnlyWithTheExactPermission = Effect.fn(function* readsOnlyPermitted(
  world: World,
  session: Session,
  { administered, bought, elsewhere }: Counterparties,
) {
  const profile = yield* decoded(
    world,
    yield* session.call(profilePath(administered)),
    StorefrontCounterpartyProfileReadResponseSchema,
  );
  expect(profile).toMatchObject({ ...administered, state: 'ACTIVE' });
  yield* expectProblem(world, yield* session.call(profilePath(bought)), 403, 'PROFILE_ACCESS_DENIED');
  yield* expectProblem(world, yield* session.call(profilePath(elsewhere)), 403, 'PROFILE_ACCESS_DENIED');
  yield* expectStatus(world, yield* session.call(`${profilePath(bought)}/addresses`), 200);
  // A permission on one Counterparty never opens another's profile named beside it.
  const crossed = { counterpartyId: administered.counterpartyId, profileId: bought.profileId };
  yield* expectProblem(world, yield* session.call(profilePath(crossed)), 404, 'CUSTOMER_DATA_NOT_FOUND');
  // The exact refusal today: the owner's address-list read has no handler for a profile of another Counterparty and
  // answers it unavailable, where the profile read above answers 404. Both give no data; the pair is a finding for the
  // owner (a permanent mismatch should not read as a retryable outage).
  yield* expectProblem(
    world,
    yield* session.call(`${profilePath(crossed)}/addresses`),
    503,
    'CUSTOMER_DATA_UNAVAILABLE',
  );
  yield* expectProblem(
    world,
    yield* session.call(`counterparties/${bought.counterpartyId}/access`),
    403,
    'PROFILE_ACCESS_DENIED',
  );
});

interface Change {
  readonly body: Schema.JsonObject;
  /** The same key with another canonical business input. */
  readonly changed: Schema.JsonObject;
  readonly method?: string;
  readonly path: string;
  /** The committed change as the storefront asks about it afterwards, and a person who must learn nothing. */
  readonly resolution?: { readonly change: Schema.JsonObject; readonly other: Session; readonly path: string };
}

/** The owner confirms the representative's committed change, and tells another signed-in person nothing (#1423). */
const resolvesOwnCommit = Effect.fn(function* resolvesOwnCommit(
  world: World,
  session: Session,
  input: {
    readonly change: Schema.JsonObject;
    readonly idempotencyKey: string;
    readonly other?: Session;
    readonly path: string;
  },
) {
  const { change, idempotencyKey, other, path } = input;
  const ask = (asking: Session) => asking.call(path, { body: { change, idempotencyKey }, method: 'POST' });
  const answer = yield* ask(session);
  yield* expectStatus(world, answer, 200);
  expect(answer.text).toContain('"retryCommand":false');
  expect(answer.text).toContain('"state":"COMMITTED"');
  if (other !== undefined) {
    yield* expectProblem(world, yield* ask(other), 404, 'CUSTOMER_DATA_NOT_FOUND');
  }
});

/**
 * ACT-04 for one Counterparty Action: the same key and content answer the committed reply again, other content under
 * the key is the owner's 409, and Core holds one succeeded invocation of the key.
 */
const changesOnce = Effect.fn(function* changesOnce(world: World, session: Session, step: Change) {
  const idempotencyKey = yield* uuid;
  const send = (body: Schema.JsonObject) =>
    session.call(step.path, { body, idempotencyKey, method: step.method ?? 'POST' });
  const first = yield* send(step.body);
  yield* expectStatus(world, first, 200);
  const again = yield* send(step.body);
  expect({ status: again.status, text: again.text }).toStrictEqual({ status: 200, text: first.text });
  yield* expectProblem(world, yield* send(step.changed), 409, 'ACTION_IDEMPOTENCY_CONFLICT');
  const invocations = yield* world.accessCase.admin
    .unsafe<{ readonly status: string }>(
      `select status from core.action_invocations
       where tenant_id = '${world.tenantA}' and idempotency_key = '${idempotencyKey}'`,
    )
    .pipe(Effect.orDie);
  expect(invocations).toStrictEqual([{ status: 'succeeded' }]);
  if (step.resolution !== undefined) {
    yield* resolvesOwnCommit(world, session, { ...step.resolution, idempotencyKey });
  }
  return first;
});

/** ACT-01 and ACT-04 for the shared address book: the seven owner Actions, once per idempotency key. */
const maintainsTheSharedAddressBook = Effect.fn(function* maintainsAddressBook(
  world: World,
  session: Session,
  { administered, bought }: Counterparties,
) {
  const book = profilePath(administered);
  const idempotencyKey = yield* uuid;
  const add = () => session.call(`${book}/addresses`, { body: newAddress, idempotencyKey, method: 'POST' });
  const added = yield* decoded(world, yield* add(), StorefrontRetailAddressBookAddResponseSchema);
  expect(added).toMatchObject({ address: { label: newAddress.label, postalAddress }, outcome: 'ADDED' });
  const repeated = yield* decoded(world, yield* add(), StorefrontRetailAddressBookAddResponseSchema);
  expect(repeated).toStrictEqual(added);
  yield* resolvesOwnCommit(world, session, {
    change: { operation: 'add', request: newAddress },
    idempotencyKey,
    path: `${book}/change-resolutions`,
  });
  yield* expectProblem(
    world,
    yield* session.call(`${book}/addresses`, {
      body: { ...newAddress, label: 'Jiný' },
      idempotencyKey,
      method: 'POST',
    }),
    409,
    'ACTION_IDEMPOTENCY_CONFLICT',
  );
  const { addressId, revision } = added.address;
  const list = yield* decoded(
    world,
    yield* session.call(`${book}/addresses`),
    StorefrontCounterpartyProfileAddressListResponseSchema,
  );
  expect(list.addresses.map((address) => address.addressId)).toStrictEqual([addressId]);
  yield* expectStatus(world, yield* session.call(`${book}/addresses/${addressId}`), 200);

  const defaults = () =>
    session
      .call(`${book}/address-defaults`)
      .pipe(
        Effect.flatMap((answer) =>
          decoded(world, answer, StorefrontCounterpartyProfileAddressDefaultsReadResponseSchema),
        ),
      );
  for (const kind of ['billing', 'delivery']) {
    const before = (yield* defaults()).defaults.revision;
    yield* changesOnce(world, session, {
      body: { addressId, expectedDefaultsRevision: before },
      changed: { addressId, expectedDefaultsRevision: before + 5 },
      method: 'PUT',
      path: `${book}/address-defaults/${kind}`,
    });
  }
  expect((yield* defaults()).defaults).toMatchObject({ billingAddressId: addressId, deliveryAddressId: addressId });
  for (const kind of ['billing', 'delivery']) {
    const before = (yield* defaults()).defaults.revision;
    yield* changesOnce(world, session, {
      body: { expectedDefaultsRevision: before },
      changed: { expectedDefaultsRevision: before + 5 },
      path: `${book}/address-defaults/${kind}/removal`,
    });
  }
  const updated = yield* decoded(
    world,
    yield* changesOnce(world, session, {
      body: { expectedRevision: revision, label: renamedLabel },
      changed: { expectedRevision: revision, label: 'Pobočka' },
      method: 'PUT',
      path: `${book}/addresses/${addressId}`,
    }),
    StorefrontRetailAddressBookUpdateResponseSchema,
  );
  expect(updated.address.label).toBe(renamedLabel);
  yield* changesOnce(world, session, {
    body: { expectedRevision: updated.address.revision },
    changed: { expectedRevision: updated.address.revision + 1 },
    path: `${book}/addresses/${addressId}/removal`,
  });
  // Using a shared address book is not managing it.
  yield* expectProblem(
    world,
    yield* session.change(`${profilePath(bought)}/addresses`, newAddress),
    403,
    'ACTION_PERMISSION_DENIED',
  );
});

/** What would let a shared cache, or the browser's, keep or revalidate an answer. */
const cacheValidators = ['age', 'etag', 'expires', 'last-modified', 'set-cookie'] as const;

/**
 * RD-09: the same URL under the same storefront credential answers each signed-in person differently, so no answer
 * of a published route, success or refusal, may be cacheable: each is `no-store` and carries nothing to revalidate it.
 */
const neverAnswersACacheableDifference = Effect.fn(function* neverAnswersCacheably(
  people: { readonly colleague: Session; readonly representative: Session },
  { administered }: Counterparties,
) {
  const paths = [
    'me',
    `${profilePath(administered)}/addresses`,
    `counterparties/${administered.counterpartyId}/access`,
  ];
  const differing: string[] = [];
  for (const path of paths) {
    const answers = [yield* people.representative.call(path), yield* people.colleague.call(path)];
    for (const answer of answers) {
      expect(answer.headers.get('cache-control'), `${path} ${answer.status}`).toBe('no-store');
      expect(
        cacheValidators.filter((header) => answer.headers.has(header)),
        `${path} ${answer.status}`,
      ).toStrictEqual([]);
    }
    const [representative, colleague] = answers;
    if (representative?.status !== colleague?.status || representative?.text !== colleague?.text) {
      differing.push(path);
    }
  }
  // The same URL answers the two people differently, as a success and as a refusal: that is why none may be shared.
  expect(differing).toStrictEqual([paths[0], paths[2]]);
});

/**
 * ID-08 and ACT-03: the representative grants one colleague one permission and revokes it again. The colleague's
 * session stays valid throughout; only the owner's grant decides what it opens.
 */
const delegatesAndRevokesAccess = Effect.fn(function* delegatesAccess(
  world: World,
  input: { readonly bearer: string; readonly representative: Session },
  seeded: Counterparties,
) {
  const { bearer, representative } = input;
  const { administered, bought, colleague } = seeded;
  const access = `counterparties/${administered.counterpartyId}/access`;
  const colleagueSession = sessionOf(world, bearer, yield* signIn(world, colleague.email));
  const statement = {
    permission: 'counterparty.address_book.use',
    principalId: colleague.principalId,
    scope: 'COUNTERPARTY',
  };
  // Nothing is open to the colleague before the grant.
  yield* expectProblem(world, yield* colleagueSession.call('me'), 403, 'PROFILE_ACCESS_DENIED');

  const otherPermission = { ...statement, permission: 'counterparty.profile.read' };
  const granted = yield* decoded(
    world,
    yield* changesOnce(world, representative, {
      body: statement,
      changed: otherPermission,
      path: access,
      resolution: {
        change: { operation: 'grant', request: statement },
        other: colleagueSession,
        path: `${access}/change-resolutions`,
      },
    }),
    StorefrontCounterpartyAccessChangeGrantResponseSchema,
  );
  expect(granted).toMatchObject({ grant: { ...statement, state: 'ACTIVE' }, outcome: 'APPLIED' });
  const { grantId } = granted.grant;
  expect(yield* subjectsOf(world, colleagueSession)).toStrictEqual([
    {
      counterpartyId: administered.counterpartyId,
      permissions: ['counterparty.address_book.use'],
      profileId: administered.profileId,
    },
  ]);
  yield* expectStatus(world, yield* colleagueSession.call(`${profilePath(administered)}/addresses`), 200);
  yield* expectProblem(world, yield* colleagueSession.call(access), 403, 'PROFILE_ACCESS_DENIED');
  yield* neverAnswersACacheableDifference({ colleague: colleagueSession, representative }, seeded);
  yield* expectProblem(world, yield* colleagueSession.change(access, statement), 403, 'ACTION_PERMISSION_DENIED');

  const listed = yield* decoded(
    world,
    yield* representative.call(access),
    StorefrontCounterpartyAccessListResponseSchema,
  );
  expect(listed.grants).toContainEqual({ ...statement, grantId, state: 'ACTIVE' });
  // A storefront grant elsewhere is no grant of this storefront, and other Counterparties are not listed.
  expect(listed.grants.every((grant) => grant.scope === 'COUNTERPARTY')).toBe(true);

  // Only customer-delegable permissions can be granted, and only within the administrator's own Counterparty.
  yield* expectProblem(
    world,
    yield* representative.change(access, { ...statement, permission: 'counterparty.address_book.manage' }),
    422,
    'ACTION_INVALID_INPUT',
  );
  // The permissions of steps no owner has delivered are refused at the edge, delegable or not (ACT-14).
  for (const undelivered of ['counterparty.purchase.submit', 'counterparty.approval.decide']) {
    yield* expectProblem(
      world,
      yield* representative.change(access, { ...statement, permission: undelivered }),
      400,
      'REQUEST_INVALID',
    );
  }
  yield* expectProblem(
    world,
    yield* representative.change(`counterparties/${bought.counterpartyId}/access`, statement),
    403,
    'ACTION_PERMISSION_DENIED',
  );

  const removal = `${access}/${grantId}/removal`;
  const mismatched = yield* decoded(
    world,
    yield* representative.change(removal, { ...statement, permission: 'counterparty.profile.read' }),
    StorefrontCounterpartyAccessChangeRevokeResponseSchema,
  );
  expect(mismatched).toStrictEqual({ outcome: 'SCOPE_MISMATCH' });
  // A grant id that names no grant of this Counterparty is a final refusal, never an answer to retry.
  yield* expectProblem(
    world,
    yield* representative.change(`${access}/${yield* uuid}/removal`, statement),
    403,
    'ACTION_PERMISSION_DENIED',
  );
  const revoked = yield* decoded(
    world,
    yield* changesOnce(world, representative, { body: statement, changed: otherPermission, path: removal }),
    StorefrontCounterpartyAccessChangeRevokeResponseSchema,
  );
  expect(revoked).toMatchObject({ grant: { grantId, state: 'REVOKED' }, outcome: 'REVOKED' });
  yield* expectProblem(
    world,
    yield* colleagueSession.call(`${profilePath(administered)}/addresses`),
    403,
    'PROFILE_ACCESS_DENIED',
  );
  yield* expectProblem(world, yield* colleagueSession.call('me'), 403, 'PROFILE_ACCESS_DENIED');

  // The only access administrator keeps its access, and a `STOREFRONT` grant names the calling storefront alone.
  const own = listed.grants.find((grant) => grant.permission === 'counterparty.access.manage');
  const kept = yield* decoded(
    world,
    yield* representative.change(`${access}/${own?.grantId ?? ''}/removal`, {
      permission: 'counterparty.access.manage',
      principalId: seeded.representative.principalId,
      scope: 'COUNTERPARTY',
    }),
    StorefrontCounterpartyAccessChangeRevokeResponseSchema,
  );
  expect(kept).toMatchObject({ grant: { state: 'ACTIVE' }, outcome: 'LAST_ADMIN_PROTECTED' });
  const scoped = yield* decoded(
    world,
    yield* representative.change(access, { ...statement, scope: 'STOREFRONT' }),
    StorefrontCounterpartyAccessChangeGrantResponseSchema,
  );
  expect(scoped).toMatchObject({ grant: { scope: 'STOREFRONT' }, outcome: 'APPLIED' });
});

/** The Channel is part of every route, and a Retail request opens no Counterparty. */
const keepsChannelsApart = Effect.fn(function* keepsChannelsApart(
  world: World,
  input: { readonly bearer: string; readonly cookie: string },
  { administered }: Counterparties,
) {
  const retail = (path: string) => world.storefrontCall({ ...input, path });
  yield* expectProblem(world, yield* retail(profilePath(administered)), 403, 'STOREFRONT_CHANNEL_FORBIDDEN');
  yield* expectProblem(world, yield* retail('me'), 403, 'STOREFRONT_CHANNEL_FORBIDDEN');
});

/** #327: while a Counterparty profile of the person awaits reconciliation, no other is offered in its place. */
const withholdsSubjectsUnderReconciliation = Effect.fn(function* withholdsSubjects(
  world: World,
  session: Session,
  { administered, elsewhere, representative, scope }: Counterparties,
) {
  expect(
    yield* openCounterpartyReconciliation(
      world.accessCase,
      scope,
      [administered, elsewhere],
      representative.principalId,
    ),
  ).toBe('RECONCILIATION_OPENED');
  yield* expectProblem(world, yield* session.call('me'), 409, 'PROFILE_RECONCILIATION_REQUIRED');
  yield* expectProblem(world, yield* session.call(profilePath(administered)), 409, 'PROFILE_RECONCILIATION_REQUIRED');
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'Counterparties on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'lists, reads and changes only what the representative’s own Counterparty Commerce Access opens',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* storefrontCounterparties() {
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
              const client = world.additionalStorefronts.at(0);
              expect(client).toBeDefined();
              const bearer = yield* world.accessToken(client ?? world.storefront);
              const seeded = yield* seedCounterparties(world);
              for (const counterparty of [seeded.administered, seeded.bought, seeded.elsewhere]) {
                remember(ledger, 'counterparty id', counterparty.counterpartyId);
                remember(ledger, 'counterparty profile id', counterparty.profileId);
              }
              for (const value of [seeded.representative.email, seeded.colleague.email, ...personalValues]) {
                remember(ledger, 'personal value', value);
              }
              const cookie = yield* signIn(world, seeded.representative.email);
              const representative = sessionOf(world, bearer, cookie);
              yield* listsOwnCounterparties(world, representative, seeded);
              yield* keepsChannelsApart(world, { bearer, cookie }, seeded);
              yield* readsOnlyWithTheExactPermission(world, representative, seeded);
              yield* maintainsTheSharedAddressBook(world, representative, seeded);
              yield* delegatesAndRevokesAccess(world, { bearer, representative }, seeded);
              const correlationId = yield* followedCorrelationId('counterparty');
              const path = profilePath(seeded.administered);
              yield* expectStatus(
                world,
                yield* world.storefrontCall({ bearer, channel: 'B2B', cookie, correlationId, path }),
                200,
              );
              // Last: it leaves the profiles under an open case.
              yield* withholdsSubjectsUnderReconciliation(world, representative, seeded);
              const logs = yield* logsOf(world, shellLog);
              expectServedReads(logs, correlationId, [
                { readKey: 'commerce.storefront-registry.api.current-storefront-application', unit: registry },
                { readKey: 'commerce.customer-context.api.customer-profile-read', unit: customerContext },
              ]);
              keepsSecretsOutOfLogs(ledger, logs, [edge, registry, customerContext, 'shell']);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
