import { randomUUID } from 'node:crypto';

import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { Cookies, HttpBody, HttpClient } from 'effect/http';
import type { Statement } from 'effect/sql';

import { BootstrapCounterpartyAccessAdministratorResultSchema } from '../../../verticals/commerce-customer-context/shared/actions/bootstrap-counterparty-access-administrator.ts';
import { CreateCounterpartyPurchasingProfileResultSchema } from '../../../verticals/commerce-customer-context/shared/actions/create-counterparty-purchasing-profile.ts';
import { executeBootstrapCounterpartyAccessAdministratorWithAuthorization } from '../../../verticals/commerce-customer-context/src/api/bootstrap-counterparty-access-administrator-action-client.ts';
import { executeCreateCounterpartyPurchasingProfileWithAuthorization } from '../../../verticals/commerce-customer-context/src/api/create-counterparty-purchasing-profile-action-client.ts';
import {
  counterpartyCreateWithAuthorization,
  counterpartyRoleAddWithAuthorization,
  createPartyWithAuthorization,
} from '@app/party-registry/api/client';
import { partySubjectKeyFromString } from '../../../verticals/party-registry/shared/domain/identity-contracts.ts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

/**
 * Companies (Counterparties) of one seller and the people who act for them, all through the owners' Actions and the
 * storefront: staff create the purchasing profile and name its access administrator, the administrator grants and
 * revokes a buyer's counterparty.profile.read for this storefront on the storefront API, and buyers sign in at the
 * Commerce Portal like any customer.
 */
const customerContext = 'commerce-customer-context';
const partyRegistry = 'party-registry';
const evidenceDocument = 'document:d26-business-buyer';
const reason = 'D26 business buyer discovery';

export interface DiscoveryCompanyAccess {
  readonly compositionRevision: string;
  readonly legalEntityId: string;
  readonly ownerBaseUrl: (appId: typeof customerContext | typeof partyRegistry) => string | URL;
  readonly signBuyer: (
    audience: typeof customerContext | typeof partyRegistry,
    legalEntity: true,
  ) => Effect.Effect<Redacted.Redacted, unknown>;
  readonly tenantId: string;
}
export interface DiscoveryPortalPerson {
  readonly email: string;
  readonly password: Redacted.Redacted;
  readonly principalId: string;
  readonly trustedOrigin: string;
}
/** A storefront client asking the storefront API on the B2B Channel. */
export interface DiscoveryStorefrontClient {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
}

const invocation = Effect.fnUntraced(function* invocation(access: DiscoveryCompanyAccess, action: string) {
  const authorization = yield* access
    .signBuyer(customerContext, true)
    .pipe(Effect.mapError(() => new Error(`Discovery company ${action}: staff authorization unavailable`)));
  return [
    Redacted.value(authorization),
    randomUUID(),
    {
      baseUrl: access.ownerBaseUrl(customerContext),
      compositionRevision: access.compositionRevision,
      idempotencyKey: randomUUID(),
    },
  ] as const;
});

const counterpartyRef = (access: DiscoveryCompanyAccess, counterpartyId: string) =>
  ({
    moduleId: 'party.registry',
    resourceId: counterpartyId,
    resourceType: 'party.registry.counterparty',
    tenantId: access.tenantId,
  }) as const;

const OwnerProblem = Schema.Struct({
  _tag: Schema.String,
  code: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
});
/** The owner's typed answer (problem tag, code, status), never its payload or a credential. */
const ownerAnswer = (cause: unknown) => {
  const problem = Option.getOrUndefined(Schema.decodeUnknownOption(OwnerProblem)(cause));
  return problem === undefined
    ? 'no typed owner answer'
    : [problem._tag, problem.code, problem.status].filter((part) => part !== undefined).join('/');
};
const partyFailure = (step: string) => (cause?: unknown) =>
  new Error(`Discovery company ${step}: Party Registry refused (${ownerAnswer(cause)})`);

/** Party Registry's real Actions: an organization Party, then that Party as a Counterparty of the selected seller. */
const registerCounterparty = Effect.fnUntraced(function* registerCounterparty(access: DiscoveryCompanyAccess) {
  const options = Effect.gen(function* options() {
    const authorization = yield* access
      .signBuyer(partyRegistry, true)
      .pipe(Effect.mapError(() => new Error('Discovery company: Party Registry authorization unavailable')));
    return [
      Redacted.value(authorization),
      {
        baseUrl: access.ownerBaseUrl(partyRegistry),
        compositionRevision: access.compositionRevision,
        correlationId: randomUUID(),
        idempotencyKey: randomUUID(),
      },
    ] as const;
  });
  const party = yield* createPartyWithAuthorization(
    {
      candidate: {
        businessName: `Ratanová dílna ${randomUUID()}`,
        evidenceRefs: [evidenceDocument],
        officialIdentifiers: [],
        partyType: 'ORGANIZATION',
        provenance: { method: 'DOCUMENT', source: 'operator' },
        // Party Registry admits a Party only for evidence of one concrete subject of the stated type.
        subjectEvidence: [
          {
            basis: 'REVIEWED_DOCUMENT',
            evidenceRef: evidenceDocument,
            kind: 'ACTOR_ATTESTATION',
            observedSubject: 'ORGANIZATION',
            statement: 'Staff reviewed the registration document of this organization',
            subjectKey: partySubjectKeyFromString(randomUUID()),
          },
        ],
        validFrom: yield* DateTime.now,
      },
    },
    ...(yield* options),
  ).pipe(Effect.mapError(partyFailure('create-party')));
  if (party.outcome !== 'CREATED') {
    return yield* Effect.fail(partyFailure(`create-party ${party.outcome}`)());
  }
  const counterparty = yield* counterpartyCreateWithAuthorization(
    {
      partyRef: party.partyRef,
      provenance: {
        evidenceReference: evidenceDocument,
        method: 'SIGNED_CONTRACT',
        reason,
        source: 'operator',
      },
    },
    ...(yield* options),
  ).pipe(Effect.mapError(partyFailure('counterparty-create')));
  if (counterparty.legalEntityRef.resourceId !== access.legalEntityId) {
    return yield* Effect.fail(partyFailure('counterparty-create of another seller')());
  }
  // Customer Context onboards a purchasing profile only for a current, Party-owned CUSTOMER role period.
  const role = yield* counterpartyRoleAddWithAuthorization(
    {
      counterpartyRef: counterparty.counterpartyRef,
      provenance: { evidenceReference: evidenceDocument, method: 'SIGNED_CONTRACT', reason, source: 'operator' },
      roleType: 'CUSTOMER',
      validFrom: DateTime.formatIso(yield* DateTime.now),
    },
    ...(yield* options),
  ).pipe(Effect.mapError(partyFailure('counterparty-role-add')));
  if (role.roleType !== 'CUSTOMER') {
    return yield* Effect.fail(partyFailure('counterparty-role-add of another role')());
  }
  return counterparty.counterpartyRef.resourceId;
});

/** Staff register one company as a Counterparty of the seller, onboard its purchasing profile and name its administrator. */
export const onboardDiscoveryCompany = Effect.fn('Discovery.onboardCompany')(function* onboardCompany(
  access: DiscoveryCompanyAccess,
  administratorPrincipalId: string,
) {
  const counterpartyId = yield* registerCounterparty(access);
  const create = 'create-counterparty-purchasing-profile';
  const profile = yield* runDiscoveryOwnerAction(
    create,
    CreateCounterpartyPurchasingProfileResultSchema,
    executeCreateCounterpartyPurchasingProfileWithAuthorization(
      {
        effectiveAt: DateTime.formatIso(yield* DateTime.now),
        subject: {
          counterpartyRef: counterpartyRef(access, counterpartyId),
          kind: 'COUNTERPARTY',
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: access.legalEntityId,
            resourceType: 'core.identity.legal-entity',
            tenantId: access.tenantId,
          },
        },
        trigger: 'AUTHORIZED_ONBOARDING',
      },
      ...(yield* invocation(access, create)),
    ),
  );
  if (profile.outcome !== 'PROFILE_CREATED' || profile.state !== 'ACTIVE') {
    return yield* Effect.fail(new Error(`Discovery company ${create}: ${profile.outcome}`));
  }
  const bootstrap = 'bootstrap-counterparty-access-administrator';
  const administrator = yield* runDiscoveryOwnerAction(
    bootstrap,
    BootstrapCounterpartyAccessAdministratorResultSchema,
    executeBootstrapCounterpartyAccessAdministratorWithAuthorization(
      {
        counterpartyRef: counterpartyRef(access, counterpartyId),
        reason,
        recipient: { principalId: administratorPrincipalId, tenantId: access.tenantId },
      },
      ...(yield* invocation(access, bootstrap)),
    ),
  );
  if (administrator.outcome !== 'APPLIED') {
    return yield* Effect.fail(new Error(`Discovery company ${bootstrap}: ${administrator.outcome}`));
  }
  return { counterpartyId, profileId: profile.profileRef.resourceId };
});

/** One Commerce Portal sign-in. The answer's session cookie is what the storefront relays as Ontos-Customer-Session. */
export const signInDiscoveryPerson = Effect.fn('Discovery.signInPerson')(function* signInPerson(
  cccBaseUrl: string,
  person: DiscoveryPortalPerson,
) {
  const failure = new Error('Discovery company: the Portal did not issue one customer session');
  const body = yield* HttpBody.json({ email: person.email, password: Redacted.value(person.password) });
  const response = yield* HttpClient.post(`${cccBaseUrl}/api/portal-auth/sign-in/email`, {
    body,
    headers: { origin: person.trustedOrigin },
  }).pipe(
    Effect.withTracerEnabled(false),
    Effect.mapError(() => failure),
  );
  const [cookie, duplicate] = Object.values(response.cookies.cookies).filter(({ name }) =>
    /^(?:__Secure-)?commerce-portal\.session_token$/u.test(name),
  );
  if (response.status !== 200 || cookie === undefined || cookie.valueEncoded === '' || duplicate !== undefined) {
    return yield* Effect.fail(failure);
  }
  return Redacted.make(Cookies.toCookieHeader(Cookies.fromIterable([cookie])));
});

export interface DiscoveryAnswer {
  readonly status: number;
  readonly text: string;
}

/** One storefront API request on the B2B Channel under a signed-in person's session. */
export const callDiscoveryAsPerson = Effect.fnUntraced(function* callDiscoveryAsPerson(
  client: DiscoveryStorefrontClient,
  session: Redacted.Redacted,
  request: {
    readonly body?: unknown;
    readonly change?: boolean;
    readonly method: 'POST' | 'DELETE';
    readonly path: string;
  },
) {
  const base = {
    authorization: `Bearer ${Redacted.value(client.bearer)}`,
    'ontos-channel': 'B2B',
    'ontos-customer-session': Redacted.value(session),
    'x-correlation-id': randomUUID(),
  };
  // A change carries an Idempotency-Key; a question must not.
  const headers = request.change === true ? { ...base, 'idempotency-key': randomUUID() } : base;
  const url = `${client.d24BaseUrl}/storefront/v1/${request.path}`;
  const response = yield* (
    request.method === 'DELETE'
      ? HttpClient.del(url, { headers })
      : HttpBody.json(request.body ?? {}).pipe(Effect.flatMap((body) => HttpClient.post(url, { body, headers })))
  ).pipe(
    Effect.withTracerEnabled(false),
    Effect.mapError(() => new Error(`Discovery company ${request.method} ${request.path}: transport failure`)),
  );
  const text = yield* response.text.pipe(
    Effect.mapError(() => new Error(`Discovery company ${request.path}: unreadable answer`)),
  );
  if (response.headers['cache-control'] !== 'no-store') {
    return yield* Effect.fail(new Error(`Discovery company ${request.path}: a person's answer may be cached`));
  }
  return { status: response.status, text } satisfies DiscoveryAnswer;
});

const GrantAnswer = Schema.fromJsonString(
  Schema.Struct({
    grant: Schema.Struct({
      grantId: Schema.String.pipe(Schema.brand('CounterpartyAccessGrantId')),
      state: Schema.String,
    }),
    outcome: Schema.String,
  }),
);

/** The administrator grants a buyer counterparty.profile.read for this storefront, through the storefront API. */
export const grantDiscoveryBuyer = Effect.fn('Discovery.grantBuyer')(function* grantBuyer(
  client: DiscoveryStorefrontClient,
  administratorSession: Redacted.Redacted,
  counterpartyId: string,
  buyerPrincipalId: string,
) {
  const answer = yield* callDiscoveryAsPerson(client, administratorSession, {
    body: { permission: 'counterparty.profile.read', principalId: buyerPrincipalId, scope: 'STOREFRONT' },
    change: true,
    method: 'POST',
    path: `counterparties/${counterpartyId}/access-grants`,
  });
  const granted = Option.getOrUndefined(Schema.decodeUnknownOption(GrantAnswer)(answer.text));
  if (answer.status !== 201 || granted?.outcome !== 'APPLIED' || granted.grant.state !== 'ACTIVE') {
    return yield* Effect.fail(new Error(`Discovery company: the grant answered HTTP ${answer.status}`));
  }
  return granted.grant.grantId;
});

/** The administrator revokes that grant again, through the storefront API. */
export const revokeDiscoveryBuyer = Effect.fn('Discovery.revokeBuyer')(function* revokeBuyer(
  client: DiscoveryStorefrontClient,
  administratorSession: Redacted.Redacted,
  counterpartyId: string,
  grantId: string,
) {
  const answer = yield* callDiscoveryAsPerson(client, administratorSession, {
    change: true,
    method: 'DELETE',
    path: `counterparties/${counterpartyId}/access-grants/${grantId}`,
  });
  if (answer.status !== 204 && answer.status !== 200) {
    return yield* Effect.fail(new Error(`Discovery company: the revocation answered HTTP ${answer.status}`));
  }
  return yield* Effect.void;
});

/** Each company's serving Search index (lane) on one storefront tuple and the Catalog source epoch it was built on. */
export const observeDiscoveryCompanyLanes = (
  admin: Statement.Constructor,
  tuple: {
    readonly languageTag: string;
    readonly marketId: string;
    readonly storefrontAppId: string;
    readonly tenantId: string;
  },
) =>
  admin<{ readonly counterparty_id: string; readonly revision: string; readonly source_epoch: string | null }>`
    select s.counterparty_id::text as counterparty_id, l.catalog_basis->>'sourceEpoch' as source_epoch,
      l.lane_id::text || ':' || l.seal_revision::text || ':' || l.core_active_revision::text || ':' ||
        l.core_invalidation_revision::text as revision
    from commerce_search.discovery_slices s
    join commerce_search.slice_lanes l
      on l.tenant_id = s.tenant_id and l.slice_id = s.slice_id and l.lane_id = s.serving_lane_id
    where s.tenant_id = ${tuple.tenantId} and s.storefront_app_id = ${tuple.storefrontAppId}
      and s.market_id = ${tuple.marketId} and s.language_tag = ${tuple.languageTag}
      and s.channel = 'B2B' and s.subject_class = 'COUNTERPARTY' and s.counterparty_id is not null
      and s.state = 'ACTIVE' and l.state = 'SERVING'
      and clock_timestamp() >= l.valid_from and clock_timestamp() < l.valid_until
  `.pipe(
    Effect.map(
      (rows) =>
        new Map(rows.map((row) => [row.counterparty_id, { revision: row.revision, sourceEpoch: row.source_epoch }])),
    ),
    Effect.mapError(() => new Error('Discovery company: the company indexes are unreadable')),
  );
