import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontCounterpartyAccessChangeGrantResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-access-change.ts';
import { StorefrontCounterpartyAccessListResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-access.ts';
import {
  StorefrontCounterpartyProfileAddressDefaultsReadResponseSchema,
  StorefrontCounterpartyProfileAddressListResponseSchema,
  StorefrontCounterpartyProfileAddressReadResponseSchema,
  StorefrontCounterpartyProfileReadResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-profile.ts';
import { StorefrontMeReadResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/me.ts';
import {
  StorefrontRetailAddressBookAddResponseSchema,
  StorefrontRetailAddressBookUpdateResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/retail-address-book.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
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
 * access granted and revoked through Customer Context's published Actions while the sessions stay valid. A change is
 * repeated by sending the same request with the same Idempotency-Key (ADR-0037).
 */

/** Where the storefront calls the API; a `Location` names a path under it. */
const apiBase = '/commerce-storefront-api-api/storefront/v1';

const B2B_APP = 'shop-b2b';
/** A second B2B storefront of the same company, which only a Counterparty-wide grant reaches. */
const SECOND_B2B_APP = 'shop-b2b-second';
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
  status = 200,
) {
  yield* expectStatus(world, answer, status);
  expect(answer.headers.get('cache-control')).toBe('no-store');
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(answer.text);
});

interface Request {
  readonly body?: Schema.JsonObject;
  readonly idempotencyKey?: string;
  readonly ifMatch?: string;
  readonly method?: string;
}

/** The B2B storefront backend's calls for one signed-in person. */
const sessionOf = (world: World, bearer: string, cookie: string) => {
  const call = (path: string, request: Request = {}) =>
    world.storefrontCall({ bearer, channel: 'B2B', cookie, path, ...request });
  const change = Effect.fn(function* change(path: string, request: Omit<Request, 'idempotencyKey'> = {}) {
    return yield* call(path, { method: 'POST', ...request, idempotencyKey: yield* uuid });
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
    yield* session.call(`counterparties/${bought.counterpartyId}/access-grants`),
    403,
    'PROFILE_ACCESS_DENIED',
  );
});

/** One change as the storefront sends it, and the same key with another content. */
interface Change {
  readonly changed: Omit<Request, 'idempotencyKey' | 'method'>;
  readonly method: 'DELETE' | 'PATCH' | 'POST' | 'PUT';
  /** Another signed-in person who sends the very same request under the same key, and must neither change nor learn anything. */
  readonly other?: Session;
  readonly path: string;
  readonly request: Omit<Request, 'idempotencyKey' | 'method'>;
  /** `201` for a create, `204` for a removal, `200` otherwise. */
  readonly status: 200 | 201 | 204;
}

/** The entity tag of a revision, as `ETag` answers it and `If-Match` states it. */
const entityTag = (revision: number) => `"${revision}"`;

/**
 * ACT-04 for one Counterparty Action: the same request under the same key answers the committed reply again, marked
 * `Idempotent-Replayed`; other content under the key is `422`; another person's identical request is refused and
 * answered nothing of the first; and Core holds one succeeded invocation of the key.
 */
const changesOnce = Effect.fn(function* changesOnce(world: World, session: Session, step: Change) {
  const idempotencyKey = yield* uuid;
  const send = (request: Change['request'], asking = session) =>
    asking.call(step.path, { ...request, idempotencyKey, method: step.method });
  const first = yield* send(step.request);
  yield* expectStatus(world, first, step.status);
  expect(first.headers.get('idempotent-replayed')).toBeNull();
  const again = yield* send(step.request);
  expect({ status: again.status, text: again.text }).toStrictEqual({ status: step.status, text: first.text });
  expect(again.headers.get('idempotent-replayed')).toBe('true');
  for (const header of ['etag', 'location']) {
    expect(again.headers.get(header), header).toBe(first.headers.get(header));
  }
  yield* expectProblem(world, yield* send(step.changed), 422, 'ACTION_IDEMPOTENCY_CONFLICT');
  if (step.other !== undefined) {
    const foreign = yield* send(step.request, step.other);
    expect(foreign.status, foreign.text).toBeGreaterThanOrEqual(400);
    expect(foreign.headers.get('idempotent-replayed')).toBeNull();
    if (first.text !== '') {
      expect(foreign.text).not.toBe(first.text);
    }
  }
  const invocations = yield* world.accessCase.admin
    .unsafe<{ readonly status: string }>(
      `select status from core.action_invocations
       where tenant_id = '${world.tenantA}' and idempotency_key = '${idempotencyKey}' and status = 'succeeded'`,
    )
    .pipe(Effect.orDie);
  expect(invocations).toStrictEqual([{ status: 'succeeded' }]);
  return first;
});

/** ACT-01 and ACT-04 for the shared address book: the seven owner Actions, once per idempotency key. */
const maintainsTheSharedAddressBook = Effect.fn(function* maintainsAddressBook(
  world: World,
  session: Session,
  { administered, bought }: Counterparties,
) {
  const book = profilePath(administered);
  const added = yield* changesOnce(world, session, {
    changed: { body: { ...newAddress, label: 'Jiný' } },
    method: 'POST',
    path: `${book}/addresses`,
    request: { body: newAddress },
    status: 201,
  });
  const addition = yield* decoded(world, added, StorefrontRetailAddressBookAddResponseSchema, 201);
  expect(addition).toMatchObject({ address: { label: newAddress.label, postalAddress }, outcome: 'ADDED' });
  const { addressId, revision } = addition.address;
  // The created address is read where `Location` names it, at the revision `ETag` names.
  expect(added.headers.get('location')).toBe(`${apiBase}/${book}/addresses/${addressId}`);
  expect(added.headers.get('etag')).toBe(entityTag(revision));
  const list = yield* decoded(
    world,
    yield* session.call(`${book}/addresses`),
    StorefrontCounterpartyProfileAddressListResponseSchema,
  );
  expect(list.addresses.map((address) => address.addressId)).toStrictEqual([addressId]);
  const read = yield* session.call(`${book}/addresses/${addressId}`);
  expect(yield* decoded(world, read, StorefrontCounterpartyProfileAddressReadResponseSchema)).toMatchObject({
    address: { addressId, revision },
  });
  expect(read.headers.get('etag')).toBe(entityTag(revision));

  /** The defaults and their revision, as the storefront reads them before it changes them. */
  const defaults = Effect.fn(function* defaults() {
    const answer = yield* session.call(`${book}/default-addresses`);
    const body = yield* decoded(world, answer, StorefrontCounterpartyProfileAddressDefaultsReadResponseSchema);
    expect(answer.headers.get('etag')).toBe(entityTag(body.defaults.revision));
    return body.defaults;
  });
  for (const kind of ['billing', 'delivery']) {
    const before = (yield* defaults()).revision;
    yield* changesOnce(world, session, {
      changed: { body: { addressId }, ifMatch: entityTag(before + 5) },
      method: 'PUT',
      path: `${book}/default-addresses/${kind}`,
      request: { body: { addressId }, ifMatch: entityTag(before) },
      status: 200,
    });
  }
  expect(yield* defaults()).toMatchObject({ billingAddressId: addressId, deliveryAddressId: addressId });
  for (const kind of ['billing', 'delivery']) {
    const before = (yield* defaults()).revision;
    const cleared = yield* changesOnce(world, session, {
      changed: { ifMatch: entityTag(before + 5) },
      method: 'DELETE',
      path: `${book}/default-addresses/${kind}`,
      request: { ifMatch: entityTag(before) },
      status: 204,
    });
    expect(cleared.text).toBe('');
  }
  const renamed = yield* changesOnce(world, session, {
    changed: { body: { label: 'Pobočka' }, ifMatch: entityTag(revision) },
    method: 'PATCH',
    path: `${book}/addresses/${addressId}`,
    request: { body: { label: renamedLabel }, ifMatch: entityTag(revision) },
    status: 200,
  });
  const updated = yield* decoded(world, renamed, StorefrontRetailAddressBookUpdateResponseSchema);
  expect(updated.address.label).toBe(renamedLabel);
  expect(renamed.headers.get('etag')).toBe(entityTag(updated.address.revision));
  yield* changesOnce(world, session, {
    changed: { ifMatch: entityTag(updated.address.revision + 1) },
    method: 'DELETE',
    path: `${book}/addresses/${addressId}`,
    request: { ifMatch: entityTag(updated.address.revision) },
    status: 204,
  });
  // Using a shared address book is not managing it.
  yield* expectProblem(
    world,
    yield* session.change(`${profilePath(bought)}/addresses`, { body: newAddress }),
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
    `counterparties/${administered.counterpartyId}/access-grants`,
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
  const access = `counterparties/${administered.counterpartyId}/access-grants`;
  const colleagueSession = sessionOf(world, bearer, yield* signIn(world, colleague.email));
  const statement = {
    permission: 'counterparty.address_book.use',
    principalId: colleague.principalId,
    scope: 'COUNTERPARTY',
  };
  // Nothing is open to the colleague before the grant.
  yield* expectProblem(world, yield* colleagueSession.call('me'), 403, 'PROFILE_ACCESS_DENIED');

  const otherPermission = { ...statement, permission: 'counterparty.profile.read' };
  const created = yield* changesOnce(world, representative, {
    changed: { body: otherPermission },
    method: 'POST',
    other: colleagueSession,
    path: access,
    request: { body: statement },
    status: 201,
  });
  const granted = yield* decoded(world, created, StorefrontCounterpartyAccessChangeGrantResponseSchema, 201);
  expect(granted).toMatchObject({ grant: { ...statement, state: 'ACTIVE' }, outcome: 'APPLIED' });
  const { grantId } = granted.grant;
  expect(created.headers.get('location')).toBe(`${apiBase}/${access}/${grantId}`);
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
  yield* expectProblem(
    world,
    yield* colleagueSession.change(access, { body: statement }),
    403,
    'ACTION_PERMISSION_DENIED',
  );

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
    yield* representative.change(access, { body: { ...statement, permission: 'counterparty.address_book.manage' } }),
    422,
    'ACTION_INVALID_INPUT',
  );
  // The permissions of steps no owner has delivered are refused at the edge, delegable or not (ACT-14).
  for (const undelivered of ['counterparty.purchase.submit', 'counterparty.approval.decide']) {
    yield* expectProblem(
      world,
      yield* representative.change(access, { body: { ...statement, permission: undelivered } }),
      400,
      'REQUEST_INVALID',
    );
  }
  yield* expectProblem(
    world,
    yield* representative.change(`counterparties/${bought.counterpartyId}/access-grants`, { body: statement }),
    403,
    'ACTION_PERMISSION_DENIED',
  );

  // A grant id that names no grant of this Counterparty is not found, and nothing is revoked.
  yield* expectProblem(
    world,
    yield* representative.change(`${access}/${yield* uuid}`, { method: 'DELETE' }),
    404,
    'CUSTOMER_DATA_NOT_FOUND',
  );
  // The representative's own profile-read grant is another content under the same key: it stays as it is.
  const own = (permission: string) => listed.grants.find((grant) => grant.permission === permission)?.grantId ?? '';
  const revocation = yield* uuid;
  const revoke = (id: string) =>
    representative.call(`${access}/${id}`, { idempotencyKey: revocation, method: 'DELETE' });
  const revoked = yield* revoke(grantId);
  yield* expectStatus(world, revoked, 204);
  expect(revoked.text).toBe('');
  const repeated = yield* revoke(grantId);
  expect({ status: repeated.status, text: repeated.text }).toStrictEqual({ status: 204, text: '' });
  expect(repeated.headers.get('idempotent-replayed')).toBe('true');
  yield* expectProblem(world, yield* revoke(own('counterparty.profile.read')), 422, 'ACTION_IDEMPOTENCY_CONFLICT');
  const afterwards = yield* decoded(
    world,
    yield* representative.call(access),
    StorefrontCounterpartyAccessListResponseSchema,
  );
  expect(afterwards.grants).toContainEqual({ ...statement, grantId, state: 'REVOKED' });
  expect(afterwards.grants.find((grant) => grant.permission === 'counterparty.profile.read')?.state).toBe('ACTIVE');
  yield* expectProblem(
    world,
    yield* colleagueSession.call(`${profilePath(administered)}/addresses`),
    403,
    'PROFILE_ACCESS_DENIED',
  );
  yield* expectProblem(world, yield* colleagueSession.call('me'), 403, 'PROFILE_ACCESS_DENIED');

  // The only access administrator keeps its access, and a `STOREFRONT` grant names the calling storefront alone.
  yield* expectProblem(
    world,
    yield* representative.change(`${access}/${own('counterparty.access.manage')}`, { method: 'DELETE' }),
    403,
    'ACTION_PERMISSION_DENIED',
  );
  const kept = yield* decoded(
    world,
    yield* representative.call(access),
    StorefrontCounterpartyAccessListResponseSchema,
  );
  expect(kept.grants.find((grant) => grant.permission === 'counterparty.access.manage')?.state).toBe('ACTIVE');
  const scoped = yield* decoded(
    world,
    yield* representative.change(access, { body: { ...statement, scope: 'STOREFRONT' } }),
    StorefrontCounterpartyAccessChangeGrantResponseSchema,
    201,
  );
  expect(scoped).toMatchObject({ grant: { scope: 'STOREFRONT' }, outcome: 'APPLIED' });
});

/**
 * #328 grants are positive only: revoking the narrower `STOREFRONT` grant leaves the `COUNTERPARTY` one standing. The
 * wide grant stops covering another storefront only when it is itself revoked beside a new narrow one. The colleague
 * enters with the `STOREFRONT` grant of the previous step.
 */
const replacesOnlyTheChangedGrantScope = Effect.fn(function* replacesGrantScope(
  world: World,
  input: { readonly bearer: string; readonly otherBearer: string; readonly representative: Session },
  { administered, colleague }: Counterparties,
) {
  const { bearer, otherBearer, representative } = input;
  const access = `counterparties/${administered.counterpartyId}/access-grants`;
  const addresses = `${profilePath(administered)}/addresses`;
  const cookie = yield* signIn(world, colleague.email);
  const here = sessionOf(world, bearer, cookie);
  const elsewhere = sessionOf(world, otherBearer, cookie);
  const permission = 'counterparty.address_book.use';

  const opens = Effect.fn(function* opens(session: Session) {
    yield* expectStatus(world, yield* session.call(addresses), 200);
  });
  const refuses = Effect.fn(function* refuses(session: Session) {
    yield* expectProblem(world, yield* session.call(addresses), 403, 'PROFILE_ACCESS_DENIED');
  });
  const grant = Effect.fn(function* grant(scope: 'COUNTERPARTY' | 'STOREFRONT') {
    const answer = yield* representative.change(access, {
      body: { permission, principalId: colleague.principalId, scope },
    });
    const granted = yield* decoded(world, answer, StorefrontCounterpartyAccessChangeGrantResponseSchema, 201);
    expect(granted).toMatchObject({ grant: { scope, state: 'ACTIVE' }, outcome: 'APPLIED' });
    return granted.grant.grantId;
  });
  const revoke = Effect.fn(function* revoke(grantId: string) {
    yield* expectStatus(world, yield* representative.change(`${access}/${grantId}`, { method: 'DELETE' }), 204);
  });
  const colleagueGrants = Effect.fn(function* colleagueGrants() {
    const listed = yield* decoded(
      world,
      yield* representative.call(access),
      StorefrontCounterpartyAccessListResponseSchema,
    );
    return listed.grants.filter((held) => held.principalId === colleague.principalId && held.permission === permission);
  });

  const narrow = (yield* colleagueGrants()).find((held) => held.state === 'ACTIVE');
  expect(narrow?.scope).toBe('STOREFRONT');
  yield* opens(here);
  yield* refuses(elsewhere);

  const wide = yield* grant('COUNTERPARTY');
  yield* opens(elsewhere);

  yield* revoke(narrow?.grantId ?? '');
  yield* opens(here);
  yield* opens(elsewhere);

  const replacement = yield* grant('STOREFRONT');
  yield* revoke(wide);
  yield* opens(here);
  yield* refuses(elsewhere);
  expect((yield* colleagueGrants()).filter((held) => held.state === 'ACTIVE')).toStrictEqual([
    { grantId: replacement, permission, principalId: colleague.principalId, scope: 'STOREFRONT', state: 'ACTIVE' },
  ]);

  yield* revoke(replacement);
  yield* refuses(here);
  yield* refuses(elsewhere);
});

/** A path of an invitation of the Counterparty that nobody was invited by. */
const unknownInvitation = (counterpartyId: string) =>
  uuid.pipe(
    Effect.map((invitationId) => `counterparties/${counterpartyId}/invitations/${invitationId}?scope=COUNTERPARTY`),
  );

/**
 * Revoking an invitation that does not exist (#326); creating, resending and revoking one is proven with Party Registry
 * running (`commerce-storefront-invitations`). The revoke states its revision and reaches Customer Context, which
 * refuses an invitation the administered Counterparty does not have as one it cannot change, and a Counterparty the
 * representative may not administer as not theirs.
 */
const revokesOnlyAnInvitationItHolds = Effect.fn(function* revokesOnlyAnInvitationItHolds(
  world: World,
  representative: Session,
  { administered, bought }: Counterparties,
) {
  const unknown = yield* unknownInvitation(administered.counterpartyId);
  yield* expectProblem(
    world,
    yield* representative.change(unknown, { method: 'DELETE' }),
    428,
    'ACTION_REVISION_REQUIRED',
  );
  yield* expectProblem(
    world,
    yield* representative.change(unknown, { ifMatch: '"1"', method: 'DELETE' }),
    422,
    'ACTION_INVALID_INPUT',
  );
  yield* expectProblem(
    world,
    yield* representative.change(yield* unknownInvitation(bought.counterpartyId), { ifMatch: '"1"', method: 'DELETE' }),
    403,
    'ACTION_PERMISSION_DENIED',
  );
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

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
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
                  makeCompositionSnapshot,
                  makeExternalIdentityProviderDeployment,
                  makeGatewayIssuerLayer,
                  makeInstalledModuleCatalogLoader,
                  makeShellAuthenticationApiRuntime,
                },
                {
                  additionalStorefronts: [B2B_APP, SECOND_B2B_APP].map((storefrontAppId) => ({
                    sellingLegalEntityIds: accessCase.companies.slice(0, 1),
                    storefrontAppId,
                  })),
                  routeDeadlineMillis: 60_000,
                  unitEnvironment: rememberingEnvironment(ledger),
                },
              );
              const world = recordingWorld(composed, ledger);
              const [client, secondClient] = world.additionalStorefronts;
              for (const [appId, storefront] of [
                [B2B_APP, client],
                [SECOND_B2B_APP, secondClient],
              ] as const) {
                yield* seedStorefront(accessCase, {
                  allowedChannels: '["B2B"]',
                  appId,
                  client: storefront,
                  tenantId: world.tenantA,
                });
              }
              expect([client, secondClient]).not.toContain(undefined);
              const bearer = yield* world.accessToken(client ?? world.storefront);
              const otherBearer = yield* world.accessToken(secondClient ?? world.storefront);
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
              yield* replacesOnlyTheChangedGrantScope(world, { bearer, otherBearer, representative }, seeded);
              yield* revokesOnlyAnInvitationItHolds(world, representative, seeded);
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
