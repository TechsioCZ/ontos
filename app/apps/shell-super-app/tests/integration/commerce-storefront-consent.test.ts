import { grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Duration, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontRetailConsentWithdrawResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/retail-consent.ts';
import { StorefrontRetailConsentsListResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/retail-consents.ts';
import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { seedPortalIdentity, seedRetailProfile } from '../support/commerce-storefront-customer.ts';
import {
  customerContext,
  diagnostics,
  edge,
  expectProblem,
  makeWorld,
  partyRegistry,
  privacy,
  registry,
  send,
  signIn,
  storefrontCorrelationId,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { Answer, ShellInterceptor, World } from '../support/commerce-storefront-world.ts';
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
import type { Ledger } from '../support/commerce-storefront-evidence.ts';

/*
 * The signed-in Retail customer's own Consent (#332, #1412, #1422 RD-06, #1423, #1427 ACT-02) through the real
 * processes: Shell, the edge, Privacy, Customer Context and Party Registry. No capability on the Consent path is granted
 * by hand: the owner's binding Action assigns the portal roles and projects them, and every hop on to the profile and
 * Party owners is the Shell's own delegation after it rechecks the customer's login. Production binds a customer through
 * Storefront enrollment, which is not composed here; the customer runs the same binding Action themselves, for which
 * alone the account is given that one entrypoint. Staff record the Parties, the Privacy Subjects, the Purpose, the
 * Notices and the granted decisions through the owners' own Actions. The one fact no production path can record yet, the
 * proof that a Notice was provided, is written to the case database.
 */

const { apiPrefix } = shellAuthenticationApiContract;
const namespace = 'ontos.commerce.portal.better-auth.v1';
const controllerRef = 'controller:d24-consent';
/** The persons' names, distinct enough to be looked for in every log: none of them may be there. */
const personNames = { earlier: 'Earlier-souhlas-4417', first: 'Alena-souhlas-4417', second: 'Boris-souhlas-4417' };
const purposeFrom = '2026-01-01T00:00:00.000Z';
const grantedAt = '2026-06-01T00:00:00.000Z';

const TokenSchema = Schema.fromJsonString(GatewayContextResponseSchema);
const ListSchema = Schema.fromJsonString(StorefrontRetailConsentsListResponseSchema);
const WithdrawnSchema = Schema.fromJsonString(StorefrontRetailConsentWithdrawResponseSchema);
const ResourceIdSchema = Schema.String.pipe(Schema.brand('ResourceId'));
const VersionIdSchema = Schema.String.pipe(Schema.brand('VersionId'));
const PartySchema = Schema.fromJsonString(
  Schema.Struct({ outcome: Schema.String, partyRef: Schema.Struct({ resourceId: ResourceIdSchema }) }),
);
const PurposeSchema = Schema.fromJsonString(
  Schema.Struct({
    purposeRef: Schema.Record(Schema.String, Schema.String),
    versions: Schema.NonEmptyArray(Schema.Struct({ meaning: Schema.String, versionId: VersionIdSchema })),
  }),
);
const NoticeSchema = Schema.fromJsonString(Schema.Struct({ versionId: VersionIdSchema }));
const BoundSchema = Schema.fromJsonString(
  Schema.Struct({
    bindingRef: Schema.Record(Schema.String, Schema.String),
    revision: Schema.Number,
    state: Schema.String,
  }),
);
const BackfillSchema = Schema.fromJsonString(Schema.Struct({ assigned: Schema.Number, examined: Schema.Number }));
const SessionSchema = Schema.Struct({ session_id: Schema.String, user_id: Schema.String });

const staffCapabilities = [
  'commerce.customer-context.consent-portal-roles.assign',
  'commerce.customer-context.retail-portal-permission.revoke',
  'privacy.core.consent-decision.record',
  'privacy.core.notice-version.create',
  'privacy.core.privacy-subject.create',
  'privacy.core.processing-purpose.create',
];

/**
 * Parties are the Tenant's own records, so staff hold their commands in the Tenant, not in one company. Privacy admits a
 * Data Subject only from the Party type's value, which Party detail withholds without the identity field group.
 */
const staffTenantCapabilities = [
  'party.registry.party-identity.read',
  'party.registry.party.create',
  'party.registry.party.read',
];

const expectStatus = Effect.fn(function* expectStatus(world: World, answer: Answer, status: number) {
  const log = answer.status === status ? '' : `${answer.text}\n${yield* diagnostics(world)}`;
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

const post = (url: string, headers: Readonly<Record<string, string>>, body: Schema.JsonObject) =>
  send(url, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-correlation-id': storefrontCorrelationId, ...headers },
    method: 'POST',
  });

/** One staff command: a gateway context of the production Shell for the staff key, then the owner's Action. */
const makeStaff = (world: World, secret: string) =>
  Effect.fn(function* staffCommand(audience: string, action: string, body: Schema.JsonObject) {
    const context = yield* post(
      `${world.shellOrigin}${apiPrefix}/auth/api-key/gateway-context`,
      { 'x-api-key': secret },
      { audience, compositionRevision: world.compositionRevision, legalEntityId: world.companyA },
    );
    const { apiBaseUrl, token } = yield* decoded(world, context, TokenSchema);
    return yield* post(
      `${world.shellOrigin}${apiBaseUrl}/${audience}/actions/${action}`,
      {
        authorization: `Bearer ${token}`,
        'idempotency-key': yield* uuid,
        'x-ontos-composition-revision': world.compositionRevision,
      },
      body,
    );
  });

type Staff = ReturnType<typeof makeStaff>;

const ref = (world: World, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: world.tenantA,
});

const scope = (world: World) => ({ legalEntityId: world.companyA, tenantId: world.tenantA });

/** A person Party made by staff in Party Registry. */
const createPerson = Effect.fn(function* createPerson(world: World, staff: Staff, firstName: string) {
  const subjectKey = yield* uuid;
  const answer = yield* staff(partyRegistry, 'create-party', {
    candidate: {
      evidenceRefs: [],
      firstName,
      officialIdentifiers: [],
      partyType: 'PERSON',
      provenance: { method: 'DIRECT_ENTRY', source: 'd24-consent' },
      subjectEvidence: [
        {
          basis: 'DIRECT_INTERACTION',
          evidenceRef: `d24-consent:${subjectKey}`,
          kind: 'ACTOR_ATTESTATION',
          observedSubject: 'PERSON',
          statement: 'The proof represents this distinct consenting person',
          subjectKey,
        },
      ],
      validFrom: purposeFrom,
    },
  });
  const created = yield* decoded(world, answer, PartySchema);
  expect(created.outcome).toBe('CREATED');
  return created.partyRef.resourceId;
});

const databaseNow = (world: World) =>
  world.accessCase.admin
    .unsafe<{ readonly at: string }>(
      `select to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`,
    )
    .pipe(
      Effect.map(([row]) => row?.at ?? ''),
      Effect.orDie,
    );

/** Capabilities of one portal account in the company, written through the Core access writer. */
const grantAccount = Effect.fn(function* grantAccount(
  world: World,
  principalId: string,
  capabilityKeys: readonly string[],
) {
  yield* grantTestTenantRoleAccess({
    adminConnectionString: Redacted.make(world.accessCase.databases.admin.connectionString),
    assignmentScope: 'companies',
    holders: [{ capabilityKeys, principalId }],
    legalEntityIds: [world.companyA],
    spiceDb: yield* loadSpiceDbConfig().pipe(Effect.orDie),
    tenantId: world.tenantA,
  });
});

/** The newest login of the account, as the realm stored it. */
const storedSession = Effect.fn(function* storedSession(world: World, authBindingId: string) {
  const [row] = yield* world.accessCase.admin
    .unsafe(
      `select s.id as session_id, s.user_id from core.principal_auth_bindings b
       join commerce_auth.session s on s.user_id = b.provider_subject_id
       where b.principal_auth_binding_id = '${authBindingId}'
       order by s.created_at desc limit 1`,
    )
    .pipe(Effect.orDie);
  return Schema.decodeUnknownSync(SessionSchema)(row);
});

/** The Shell's own customer context, asked as the edge asks for it (or, without `channelClient`, as no storefront). */
const customerContextOf = Effect.fn(function* customerContextOf(
  world: World,
  input: {
    readonly apiKey: string;
    readonly audience: string;
    readonly authBindingId: string;
    readonly channelClient?: string;
    readonly cookie: string;
  },
) {
  const stored = yield* storedSession(world, input.authBindingId);
  const body = {
    audience: input.audience,
    authenticationNamespaceId: namespace,
    authenticationRef: `better-auth-session:${namespace}:${stored.session_id}`,
    compositionRevision: world.compositionRevision,
    legalEntityId: world.companyA,
    providerSubjectId: stored.user_id,
    sessionCredential: input.cookie,
    subjectType: 'user',
  };
  const issued = yield* post(
    `${world.shellOrigin}${apiPrefix}/auth/identity/external/gateway-context`,
    { 'x-api-key': input.apiKey },
    input.channelClient === undefined ? body : { ...body, channelClient: input.channelClient },
  );
  return yield* decoded(world, issued, TokenSchema);
});

interface Session {
  readonly bearer: string;
  readonly cookie: string;
}

const sessionOf = Effect.fn(function* sessionOf(world: World, email: string) {
  return { bearer: yield* world.accessToken(world.storefront), cookie: yield* signIn(world, email) };
});

/** One Action the signed-in customer runs at Customer Context, with the context the edge would obtain. */
const customerAction = Effect.fn(function* customerAction(
  world: World,
  account: { readonly authBindingId: string; readonly session: Session },
  action: string,
  body: Schema.JsonObject,
) {
  const { bearer, cookie } = account.session;
  const { apiBaseUrl, token } = yield* customerContextOf(world, {
    apiKey: world.edgeModule.secret,
    audience: customerContext,
    authBindingId: account.authBindingId,
    channelClient: bearer,
    cookie,
  });
  return yield* post(
    `${world.shellOrigin}${apiBaseUrl}/${customerContext}/actions/${action}`,
    {
      authorization: `Bearer ${token}`,
      'idempotency-key': yield* uuid,
      'x-ontos-composition-revision': world.compositionRevision,
    },
    body,
  );
});

const bindingFacts = (world: World, principalId: string, profileId: string) => ({
  principalRef: ref(world, 'core.identity', 'core.identity.principal', principalId),
  profileRef: ref(world, 'commerce.customer-context', 'commerce.customer-context.retail-customer-profile', profileId),
  reason: 'D24 consent proof',
  sellingLegalEntityRef: ref(world, 'core.identity', 'core.identity.legal-entity', world.companyA),
});

/**
 * A portal account bound to the Retail profile of a real person by the owner's binding Action, which alone gives it its
 * portal roles. `ownActions` are the further binding entrypoints this account runs itself in the proof.
 */
const bindCustomer = Effect.fn(function* bindCustomer(
  world: World,
  staff: Staff,
  firstName: string,
  ownActions: readonly string[] = [],
) {
  const account = yield* seedPortalIdentity(world.accessCase, scope(world));
  yield* grantAccount(world, account.principalId, [
    'commerce.customer-context.retail-portal-profile.bind',
    ...ownActions,
  ]);
  const partyId = yield* createPerson(world, staff, firstName);
  const { profileId } = yield* seedRetailProfile(
    world.accessCase,
    scope(world),
    account.principalId,
    undefined,
    partyId,
  );
  // One login per account for the whole proof: the portal limits how often an account may sign in.
  const session = yield* sessionOf(world, account.email);
  const answer = yield* customerAction(world, { ...account, session }, 'bind-retail-portal-profile', {
    ...bindingFacts(world, account.principalId, profileId),
    effectiveAt: yield* databaseNow(world),
    enrollmentEvidenceRef: 'd24-consent-enrollment',
    expectedRevision: null,
    expectedState: null,
  });
  const bound = yield* decoded(world, answer, BoundSchema);
  return { ...account, bindingRef: bound.bindingRef, bindingRevision: bound.revision, partyId, profileId, session };
});

type Customer = Effect.Success<ReturnType<typeof bindCustomer>>;

/** The proof of an interactive acknowledgement, as the notice delivery channel would have recorded it. */
const provideNotice = Effect.fn(function* provideNotice(
  world: World,
  input: {
    readonly noticeVersionRef: string;
    readonly privacySubjectId: string;
    readonly processingPurposeId: string;
    readonly provisionId: string;
    readonly scopeRef: string;
  },
) {
  const { noticeVersionRef, privacySubjectId, processingPurposeId, provisionId, scopeRef } = input;
  const interaction = `interaction:${provisionId}`;
  const common = {
    anonymousContextRef: null,
    businessInteractionRef: interaction,
    channel: 'web',
    controllerRef,
    evidenceRef: `evidence:${provisionId}`,
    noticeVersionRef,
    privacySubjectRef: privacySubjectId,
    processingPurposeRef: processingPurposeId,
    processingScopeRef: scopeRef,
    providedLanguage: 'en',
  };
  const record = {
    ...common,
    actionRef: 'd24-consent-fixture',
    channelProof: {
      ...common,
      authorityRef: 'd24-consent-fixture',
      observedAt: purposeFrom,
      proofKind: 'INTERACTIVE_ACKNOWLEDGEMENT',
    },
    failureReason: null,
    outcome: 'PROVEN_PROVISION',
    provisionedAt: purposeFrom,
    provisionId,
    recordedAt: purposeFrom,
    supersedesProvisionRef: null,
  };
  yield* world.sql(
    `insert into privacy.notice_provisions
       (provision_id, tenant_id, legal_entity_id, action_invocation_id, notice_version_ref, outcome,
        privacy_subject_ref, provision_record)
     values ('${provisionId}', '${world.tenantA}', '${world.companyA}', '${yield* uuid}', '${noticeVersionRef}',
             'PROVEN_PROVISION', '${privacySubjectId}', '${JSON.stringify(record)}'::jsonb)`,
  );
});

/** The Data Subject of a Party, one Purpose and one granted decision per scope, each with its proven Notice. */
const recordConsents = Effect.fn(function* recordConsents(
  world: World,
  staff: Staff,
  input: { readonly governanceOwnerId: string; readonly partyId: string; readonly purposes: readonly string[] },
) {
  const privacySubjectId = yield* uuid;
  const privacySubjectRef = ref(world, 'privacy.core', 'privacy.core.privacy-subject', privacySubjectId);
  yield* expectStatus(
    world,
    yield* staff(privacy, 'create-privacy-subject', {
      subject: {
        kind: 'DATA_SUBJECT',
        partyRef: ref(world, 'party.registry', 'party.registry.party', input.partyId),
      },
      subjectRef: privacySubjectRef,
    }),
    200,
  );
  const consents = [];
  for (const meaning of input.purposes) {
    const unique = yield* uuid;
    const scopeRef = `consent:${unique}`;
    const purpose = yield* decoded(
      world,
      yield* staff(privacy, 'create-processing-purpose', {
        businessCode: `D24_${unique.replaceAll('-', '').toUpperCase()}`,
        effectiveFrom: purposeFrom,
        governanceOwnerId: input.governanceOwnerId,
        meaning,
        requiredConsentDimensions: ['COMMUNICATION_CHANNEL'],
      }),
      PurposeSchema,
    );
    const [version] = purpose.versions;
    const processingPurposeId = purpose.purposeRef['resourceId'] ?? '';
    const notice = yield* decoded(
      world,
      yield* staff(privacy, 'create-notice-version', {
        input: {
          applicableScope: {
            facts: [
              { dimension: 'PRIVACY_SUBJECT', value: privacySubjectId },
              { dimension: 'CONTROLLER_SCOPE', value: controllerRef },
              { dimension: 'PROCESSING_PURPOSE', value: processingPurposeId },
              { dimension: 'PROCESSING_PURPOSE_VERSION', value: version.versionId },
              { dimension: 'CHANNEL', value: 'EMAIL' },
            ],
            operation: 'CONSENT_DECISION',
            processingScopeRef: { scopeId: scopeRef, scopeType: 'privacy.processing-scope' },
          },
          contentIdentity: `d24-notice:${unique}`,
          effectiveFrom: purposeFrom,
          evidenceArtifactRef: null,
          language: 'en',
          wording: `${meaning}: the customer chooses.`,
        },
        noticeId: yield* uuid,
      }),
      NoticeSchema,
    );
    const provisionId = `provision:${unique}`;
    yield* provideNotice(world, {
      noticeVersionRef: notice.versionId,
      privacySubjectId,
      processingPurposeId,
      provisionId,
      scopeRef,
    });
    const decisionId = `decision:${unique}`;
    yield* expectStatus(
      world,
      yield* staff(privacy, 'record-consent-decision', {
        decision: {
          actorEvidence: null,
          decision: 'GRANTED',
          decisionId,
          effectiveAt: grantedAt,
          flowEvidenceRefs: [],
          noticeEvidenceRefs: [provisionId],
          provenanceRefs: [provisionId],
          recordedAt: grantedAt,
          scope: {
            controllerRef,
            materialDimensions: [{ kind: 'COMMUNICATION_CHANNEL', value: 'EMAIL' }],
            privacySubjectRef,
            processingPurposeRef: purpose.purposeRef,
            purposeMeaning: version.meaning,
            purposeVersionRef: version.versionId,
            scopeRef,
          },
        },
      }),
      200,
    );
    consents.push({
      decisionId,
      effectiveAt: grantedAt,
      materialDimensions: [{ kind: 'COMMUNICATION_CHANNEL', value: 'EMAIL' }],
      purposeMeaning: meaning,
      scopeRef,
      state: 'GRANTED' as const,
    });
  }
  return { consents, privacySubjectId };
});

/** Every retained decision of a scope, as stored, in the order it was recorded. */
const history = (world: World, scopeRef: string) =>
  world.accessCase.admin
    .unsafe<{ readonly decision: string; readonly record: string }>(
      `select decision, decision_record::text as record from privacy.consent_decisions
       where scope_ref = '${scopeRef}' order by recorded_at`,
    )
    .pipe(Effect.orDie);

const consentsPath = (profileId: string) => `retail-profiles/${profileId}/consents`;

const list = (world: World, session: Session, profileId: string, scopeRefs: readonly string[] = []) => {
  const query = scopeRefs.map((scopeRef) => `scopeRef=${encodeURIComponent(scopeRef)}`).join('&');
  return world.storefrontCall({
    ...session,
    path: query === '' ? consentsPath(profileId) : `${consentsPath(profileId)}?${query}`,
  });
};

const listed = Effect.fn(function* listed(
  world: World,
  session: Session,
  profileId: string,
  scopeRefs: readonly string[] = [],
) {
  const answer = yield* list(world, session, profileId, scopeRefs);
  const { consents } = yield* decoded(world, answer, ListSchema);
  expect(answer.headers.get('cache-control')).toBe('no-store');
  return consents.toSorted((left, right) => left.scopeRef.localeCompare(right.scopeRef));
});

const byScope = <Consent extends { readonly scopeRef: string }>(consents: readonly Consent[]) =>
  consents.toSorted((left, right) => left.scopeRef.localeCompare(right.scopeRef));

interface Withdrawal {
  readonly expectedDecisionId: string;
  readonly idempotencyKey?: string;
  readonly profileId: string;
  readonly scopeRef: string;
}

const withdraw = Effect.fn(function* withdraw(world: World, session: Session, input: Withdrawal) {
  return yield* world.storefrontCall({
    ...session,
    body: { expectedDecisionId: input.expectedDecisionId, scopeRef: input.scopeRef },
    idempotencyKey: input.idempotencyKey ?? (yield* uuid),
    path: `${consentsPath(input.profileId)}/withdrawal`,
  });
});

interface Proof {
  readonly first: Customer;
  readonly firstConsents: Effect.Success<ReturnType<typeof recordConsents>>;
  readonly second: Customer;
  readonly secondConsents: Effect.Success<ReturnType<typeof recordConsents>>;
}

/** RD-06: only the customer's own Consent, by allowlisted fields, whatever references the request states. */
const readsOnlyOwnConsent = Effect.fn(function* readsOnlyOwnConsent(
  world: World,
  session: Session,
  { first, firstConsents, second, secondConsents }: Proof,
) {
  const [own] = firstConsents.consents;
  const [foreign] = secondConsents.consents;
  const answer = yield* list(world, session, first.profileId);
  expect(byScope((yield* decoded(world, answer, ListSchema)).consents)).toStrictEqual(byScope(firstConsents.consents));
  // No Party, Subject, controller or evidence is published.
  for (const hidden of [
    first.partyId,
    firstConsents.privacySubjectId,
    controllerRef,
    'provision:',
    first.principalId,
  ]) {
    expect(answer.text).not.toContain(hidden);
  }
  const mixed = [own?.scopeRef ?? '', foreign?.scopeRef ?? '', `consent:${yield* uuid}`];
  expect(yield* listed(world, session, first.profileId, mixed)).toStrictEqual([own]);
  expect(yield* listed(world, session, first.profileId, [foreign?.scopeRef ?? ''])).toStrictEqual([]);
  for (const profileId of [second.profileId, yield* uuid]) {
    yield* expectProblem(world, yield* list(world, session, profileId), 403, 'PROFILE_ACCESS_DENIED');
    yield* expectProblem(
      world,
      yield* list(world, session, profileId, [own?.scopeRef ?? '']),
      403,
      'PROFILE_ACCESS_DENIED',
    );
  }
});

/** A signed-in customer who did not come through a storefront is refused by Privacy itself. */
const refusesACustomerWithoutAStorefront = Effect.fn(function* refusesWithoutStorefront(
  world: World,
  session: Session,
  { first, firstConsents }: Proof,
) {
  const direct = Effect.fn(function* direct(path: string, body: Schema.JsonObject) {
    const { token } = yield* customerContextOf(world, {
      apiKey: world.directWorkload.secret,
      audience: privacy,
      authBindingId: first.authBindingId,
      cookie: session.cookie,
    });
    return yield* post(
      `${world.processes.get(privacy)?.origin ?? ''}/privacy-api${path}`,
      {
        authorization: `Bearer ${token}`,
        'idempotency-key': yield* uuid,
        'x-ontos-composition-revision': world.compositionRevision,
      },
      body,
    );
  });
  const [own] = firstConsents.consents;
  const read = yield* direct('/reads/own-consents', { retailProfileId: first.profileId });
  yield* expectStatus(world, read, 403);
  expect(read.text).not.toContain(own?.scopeRef ?? '');
  const change = yield* direct('/privacy/actions/own-consent-withdraw', {
    expectedDecisionId: own?.decisionId ?? '',
    retailProfileId: first.profileId,
    scopeRef: own?.scopeRef ?? '',
  });
  yield* expectStatus(world, change, 403);
  expect(change.text).toContain('privacy_own_consent_denied');
});

/** An owner that cannot be reached is unavailability, never an empty list and never a change of unknown outcome. */
const survivesOwnerOutages = Effect.fn(function* survivesOwnerOutages(
  world: World,
  session: Session,
  { first, firstConsents }: Proof,
) {
  const [own] = firstConsents.consents;
  const input = {
    expectedDecisionId: own?.decisionId ?? '',
    profileId: first.profileId,
    scopeRef: own?.scopeRef ?? '',
  };
  const before = yield* history(world, input.scopeRef);
  for (const read of ['/reads/retail-consent-binding', '/reads/person-party-evidence']) {
    yield* Effect.scoped(
      Effect.gen(function* duringOutage() {
        yield* world.intercept((request, forward) =>
          request.pathname.endsWith(read) ? Effect.succeed(new Response(null, { status: 503 })) : forward,
        );
        yield* expectProblem(world, yield* list(world, session, first.profileId), 503, 'CUSTOMER_DATA_UNAVAILABLE');
        yield* expectProblem(world, yield* withdraw(world, session, input), 503, 'ACTION_SERVICE_UNAVAILABLE');
      }),
    );
  }
  expect(yield* history(world, input.scopeRef)).toStrictEqual(before);
  expect(yield* listed(world, session, first.profileId)).toStrictEqual(byScope(firstConsents.consents));
});

/** A login that ends between the first hop and Privacy's own question is refused at the relay. */
const refusesASignOutBetweenHops = Effect.fn(function* refusesSignOutBetweenHops(
  world: World,
  { first, firstConsents }: Proof,
) {
  const [own] = firstConsents.consents;
  const input = {
    expectedDecisionId: own?.decisionId ?? '',
    profileId: first.profileId,
    scopeRef: own?.scopeRef ?? '',
  };
  const before = yield* history(world, input.scopeRef);
  const operations = [
    { code: 'PROFILE_ACCESS_DENIED', run: (session: Session) => list(world, session, first.profileId) },
    { code: 'ACTION_PERMISSION_DENIED', run: (session: Session) => withdraw(world, session, input) },
  ];
  for (const { code, run } of operations) {
    const session = yield* sessionOf(world, first.email);
    yield* Effect.scoped(
      Effect.gen(function* signsOutBetweenHops() {
        let signedOut = false;
        yield* world.intercept((request, forward) => {
          const privacyRelays =
            request.pathname.endsWith('/auth/delegated/gateway-context') &&
            request.headers.get('x-api-key') === world.privacyModule.secret;
          if (!privacyRelays || signedOut) {
            return forward;
          }
          signedOut = true;
          return world.portal('sign-out', { body: {}, cookie: session.cookie }).pipe(Effect.andThen(forward));
        });
        yield* expectProblem(world, yield* run(session), 403, code);
        expect(signedOut).toBe(true);
      }),
    );
    // The next request of the same cookie has no login at all.
    const after = yield* list(world, session, first.profileId);
    yield* expectStatus(world, after, 401);
    expect(after.text).toMatch(/CUSTOMER_SESSION_(?:INVALID|EXPIRED)/u);
    const change = yield* withdraw(world, session, input);
    yield* expectStatus(world, change, 401);
  }
  expect(yield* history(world, input.scopeRef)).toStrictEqual(before);
});

const PRIVACY_LOOKUP_EVIDENCE = 'privacy.core.api.own-change-commit.evidence.v1';

/** Takes the first context the Shell issues to Privacy for a relay: Privacy never gets it, so it stays unspent. */
const withholdsPrivacyContext =
  (world: World, taken: { issued: string }): ShellInterceptor =>
  (request, forward) => {
    const privacyRelays =
      request.pathname.endsWith('/auth/delegated/gateway-context') &&
      request.headers.get('x-api-key') === world.privacyModule.secret;
    if (!privacyRelays || taken.issued !== '') {
      return forward;
    }
    return forward.pipe(
      Effect.flatMap((response) => Effect.promise(async () => await response.text())),
      Effect.map((text) => {
        taken.issued = text;
        return new Response(null, { status: 503 });
      }),
    );
  };

/**
 * The change lookup is the customer's own (#1423): a module that was handed the customer for another owner call cannot
 * ask it (ADR-0034), while the customer's own context reaches the served Read.
 */
const refusesADelegatedChangeLookup = Effect.fn(function* refusesDelegatedLookup(
  world: World,
  session: Session,
  { first }: Proof,
) {
  const taken = { issued: '' };
  yield* Effect.scoped(
    world.intercept(withholdsPrivacyContext(world, taken)).pipe(Effect.andThen(list(world, session, first.profileId))),
  );
  const delegated = Schema.decodeUnknownSync(TokenSchema)(taken.issued);
  const own = yield* customerContextOf(world, {
    apiKey: world.edgeModule.secret,
    audience: customerContext,
    authBindingId: first.authBindingId,
    channelClient: session.bearer,
    cookie: session.cookie,
  });
  const ask = (context: typeof own) =>
    post(
      `${world.shellOrigin}${context.apiBaseUrl}/reads/customer-change-commit`,
      { authorization: `Bearer ${context.token}`, 'x-ontos-composition-revision': world.compositionRevision },
      {
        change: {
          action: 'clear-default-billing-address',
          payload: {
            expectedDefaultsRevision: 1,
            profile: {
              kind: 'RETAIL',
              profileRef: ref(
                world,
                'commerce.customer-context',
                'commerce.customer-context.retail-customer-profile',
                first.profileId,
              ),
            },
            reason: 'storefront-customer-request',
          },
        },
        idempotencyKey: 'never-sent',
      },
    );
  const served = yield* ask(own);
  yield* expectStatus(world, served, 404);
  expect(served.text).toContain('CustomerChangeCommitNotFoundProblem');
  const refused = yield* ask(delegated);
  yield* expectStatus(world, refused, 403);
  expect(refused.text).toContain('CustomerChangeCommitForbiddenProblem');
  const recorded = yield* world.accessCase.admin
    .unsafe<{ readonly outcome: string }>(
      `select distinct outcome from core.data_access_events
       where tenant_id = '${world.tenantA}' and principal_id = '${first.principalId}'
         and serving_module_key = 'commerce.customer-context'
         and evidence_policy_key = 'commerce.customer-context.api.customer-change-commit.evidence.v1'`,
    )
    .pipe(Effect.orDie);
  expect(recorded).toContainEqual({ outcome: 'denied' });
});

/** A consent the proof recorded, by its position. */
const consentAt = ({ consents }: Proof['firstConsents'], index: number) =>
  Option.getOrThrow(Option.fromUndefinedOr(consents[index]));

/** Every other change is refused alike, and a foreign profile is refused before any Consent is looked at. */
const rejectsEveryOtherChange = Effect.fn(function* rejectsEveryOtherChange(
  world: World,
  session: Session,
  { first, firstConsents, second, secondConsents }: Proof,
) {
  const own = consentAt(firstConsents, 0);
  const kept = consentAt(firstConsents, 1);
  const foreign = consentAt(secondConsents, 0);
  const before = yield* Effect.all([history(world, own.scopeRef), history(world, foreign.scopeRef)], {
    concurrency: 1,
  });
  const rejected = [];
  for (const change of [
    { expectedDecisionId: foreign.decisionId, scopeRef: foreign.scopeRef },
    { expectedDecisionId: own.decisionId, scopeRef: `consent:${yield* uuid}` },
    { expectedDecisionId: `decision:${yield* uuid}`, scopeRef: own.scopeRef },
    { expectedDecisionId: kept.decisionId, scopeRef: own.scopeRef },
  ]) {
    const answer = yield* withdraw(world, session, { profileId: first.profileId, ...change });
    yield* expectProblem(world, answer, 422, 'CONSENT_UPDATE_REJECTED');
    rejected.push(answer.text);
  }
  expect(new Set(rejected).size).toBe(1);
  yield* expectProblem(
    world,
    yield* withdraw(world, session, {
      expectedDecisionId: foreign.decisionId,
      profileId: second.profileId,
      scopeRef: foreign.scopeRef,
    }),
    403,
    'ACTION_PERMISSION_DENIED',
  );
  expect(
    yield* Effect.all([history(world, own.scopeRef), history(world, foreign.scopeRef)], { concurrency: 1 }),
  ).toStrictEqual(before);
});

/**
 * ACT-02: exactly the named scope is withdrawn once, within the route's local deadline, and what staff recorded stays as
 * recorded.
 */
const withdrawsExactlyOne = Effect.fn(function* withdrawsExactlyOne(
  world: World,
  session: Session,
  { first, firstConsents, secondConsents }: Proof,
) {
  const own = consentAt(firstConsents, 0);
  const kept = consentAt(firstConsents, 1);
  const foreign = consentAt(secondConsents, 0);
  const target = { expectedDecisionId: own.decisionId, profileId: first.profileId, scopeRef: own.scopeRef };
  const untouched = Effect.all([history(world, kept.scopeRef), history(world, foreign.scopeRef)], { concurrency: 1 });
  const granted = yield* history(world, own.scopeRef);
  const others = yield* untouched;

  const idempotencyKey = yield* uuid;
  const [elapsed, answer] = yield* Effect.timed(withdraw(world, session, { ...target, idempotencyKey }));
  yield* Effect.logInfo(`D24 consent withdrawal latency through the edge: ${Duration.toMillis(elapsed)} ms`);
  const withdrawn = yield* decoded(world, answer, WithdrawnSchema);
  expect(withdrawn).toMatchObject({
    consent: {
      materialDimensions: own.materialDimensions,
      purposeMeaning: own.purposeMeaning,
      scopeRef: own.scopeRef,
      state: 'WITHDRAWN',
    },
    outcome: 'WITHDRAWN',
  });
  expect(withdrawn.consent.decisionId).not.toBe(own.decisionId);

  // The same key and content answer the same reply and add nothing; other content under the key is a conflict.
  const replayed = yield* withdraw(world, session, { ...target, idempotencyKey });
  expect({ status: replayed.status, text: replayed.text }).toStrictEqual({ status: 200, text: answer.text });
  yield* expectProblem(
    world,
    yield* withdraw(world, session, {
      expectedDecisionId: kept.decisionId,
      idempotencyKey,
      profileId: first.profileId,
      scopeRef: kept.scopeRef,
    }),
    409,
    'ACTION_IDEMPOTENCY_CONFLICT',
  );
  yield* expectProblem(world, yield* withdraw(world, session, target), 422, 'CONSENT_UPDATE_REJECTED');

  // Privacy confirms the stored commit for exactly that withdrawal, and knows no other one under the key (#1423).
  const asked = (expectedDecisionId: string) =>
    world.storefrontCall({
      ...session,
      body: {
        change: { operation: 'withdraw-consent', request: { expectedDecisionId, scopeRef: own.scopeRef } },
        idempotencyKey,
      },
      path: `retail-profiles/${first.profileId}/change-resolutions`,
    });
  const resolution = yield* asked(own.decisionId);
  yield* expectStatus(world, resolution, 200);
  expect(resolution.text).toContain('"retryCommand":false');
  expect(resolution.text).toContain('"state":"COMMITTED"');
  yield* expectProblem(world, yield* asked(kept.decisionId), 404, 'CUSTOMER_DATA_NOT_FOUND');
  const recorded = yield* world.accessCase.admin
    .unsafe<{ readonly outcome: string }>(
      `select distinct outcome from core.data_access_events
       where tenant_id = '${world.tenantA}' and principal_id = '${first.principalId}'
         and serving_module_key = 'privacy.core' and evidence_policy_key = '${PRIVACY_LOOKUP_EVIDENCE}'`,
    )
    .pipe(Effect.orDie);
  expect(recorded).toContainEqual({ outcome: 'allowed' });

  const after = yield* history(world, own.scopeRef);
  expect(after.map(({ decision }) => decision)).toStrictEqual(['GRANTED', 'WITHDRAWN']);
  expect(after[0]).toStrictEqual(granted[0]);
  expect(yield* untouched).toStrictEqual(others);
  const unchanged = firstConsents.consents.filter(({ scopeRef }) => scopeRef !== own.scopeRef);
  expect(yield* listed(world, session, first.profileId)).toStrictEqual(byScope([withdrawn.consent, ...unchanged]));
});

/** The next request after the owner revokes the Consent Permission, or the whole binding, is refused. */
const refusesAfterRevocation = Effect.fn(function* refusesAfterRevocation(
  world: World,
  staff: Staff,
  { first, firstConsents, second, secondConsents }: Proof,
) {
  const [, kept] = firstConsents.consents;
  const [other] = secondConsents.consents;
  expect(yield* listed(world, second.session, second.profileId)).toStrictEqual(secondConsents.consents);

  yield* expectStatus(
    world,
    yield* staff(customerContext, 'revoke-retail-portal-permission', {
      bindingRef: first.bindingRef,
      expectedBindingRevision: first.bindingRevision,
      expectedGrantRevision: 1,
      permissionCode: 'retail.consent.manage',
      reason: 'D24 consent proof',
    }),
    200,
  );
  yield* expectStatus(
    world,
    yield* customerAction(world, second, 'revoke-retail-portal-profile-binding', {
      ...bindingFacts(world, second.principalId, second.profileId),
      effectiveAt: yield* databaseNow(world),
      enrollmentEvidenceRef: 'd24-consent-enrollment',
      expectedRevision: second.bindingRevision,
      expectedState: 'ACTIVE',
    }),
    200,
  );

  const refusals = [
    { consent: kept, profileId: first.profileId, session: first.session },
    { consent: other, profileId: second.profileId, session: second.session },
  ];
  for (const { consent, profileId, session } of refusals) {
    const scopeRef = consent?.scopeRef ?? '';
    const before = yield* history(world, scopeRef);
    yield* expectProblem(world, yield* list(world, session, profileId), 403, 'PROFILE_ACCESS_DENIED');
    yield* expectProblem(
      world,
      yield* withdraw(world, session, { expectedDecisionId: consent?.decisionId ?? '', profileId, scopeRef }),
      403,
      'ACTION_PERMISSION_DENIED',
    );
    expect(yield* history(world, scopeRef)).toStrictEqual(before);
  }
});

/**
 * A binding activated before the Consent Subject role existed, made here by the owner's routine with only the Retail
 * capabilities such a binding already had, has no own Consent route until the operator's backfill assigns the role.
 */
const backfillsEarlierBindings = Effect.fn(function* backfillsEarlierBindings(
  world: World,
  staff: Staff,
  ledger: Ledger,
) {
  const account = yield* seedPortalIdentity(world.accessCase, scope(world));
  remember(ledger, 'customer e-mail', account.email);
  yield* grantAccount(world, account.principalId, ['commerce.customer-context.retail-consent-binding.read']);
  const partyId = yield* createPerson(world, staff, personNames.earlier);
  const { profileId } = yield* seedRetailProfile(world.accessCase, scope(world), account.principalId, account, partyId);
  const session = yield* sessionOf(world, account.email);
  yield* expectProblem(world, yield* list(world, session, profileId), 403, 'PROFILE_ACCESS_DENIED');

  const backfill = Effect.fn(function* backfill() {
    const answer = yield* staff(customerContext, 'assign-consent-portal-roles', { limit: 100 });
    return yield* decoded(world, answer, BackfillSchema);
  });
  const assigned = yield* backfill();
  expect(assigned.assigned).toBeGreaterThanOrEqual(1);
  expect(yield* listed(world, session, profileId)).toStrictEqual([]);
  expect(yield* backfill()).toStrictEqual({ assigned: 0, examined: assigned.examined });
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'own Consent on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'lists and withdraws only the signed-in customer’s own Consent through the real owners',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* storefrontConsent() {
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
                // The local route limits as they are: the withdrawal must complete within its own deadline.
                { consentOwners: true, customerDelegation: true, unitEnvironment: rememberingEnvironment(ledger) },
              );
              const world = recordingWorld(composed, ledger);
              const staffPrincipalId = accessCase.ids.get('member')?.principalId ?? '';
              const { secret } = yield* world.bindKey(staffPrincipalId, world.tenantA);
              remember(ledger, 'staff key', secret);
              remember(ledger, 'revalidation key', world.revalidator.secret);
              remember(ledger, 'direct workload key', world.directWorkload.secret);
              yield* accessCase.assignRole({
                capabilityKeys: staffCapabilities,
                legalEntityId: world.companyA,
                persona: 'member',
              });
              yield* accessCase.assignRole({ capabilityKeys: staffTenantCapabilities, persona: 'member' });
              const staff = makeStaff(world, secret);
              const first = yield* bindCustomer(world, staff, personNames.first);
              const second = yield* bindCustomer(world, staff, personNames.second, [
                'commerce.customer-context.retail-portal-profile-binding.revoke',
              ]);
              const proof: Proof = {
                first,
                firstConsents: yield* recordConsents(world, staff, {
                  governanceOwnerId: staffPrincipalId,
                  partyId: first.partyId,
                  purposes: ['Newsletter', 'Product recommendations'],
                }),
                second,
                secondConsents: yield* recordConsents(world, staff, {
                  governanceOwnerId: staffPrincipalId,
                  partyId: second.partyId,
                  purposes: ['Newsletter'],
                }),
              };
              const { session } = first;
              for (const value of [first.email, second.email, ...Object.values(personNames)]) {
                remember(ledger, 'personal value', value);
              }
              const correlationId = yield* followedCorrelationId('consent');
              const path = consentsPath(first.profileId);
              yield* expectStatus(world, yield* world.storefrontCall({ ...session, correlationId, path }), 200);
              yield* readsOnlyOwnConsent(world, session, proof);
              yield* refusesACustomerWithoutAStorefront(world, session, proof);
              yield* survivesOwnerOutages(world, session, proof);
              yield* refusesASignOutBetweenHops(world, proof);
              yield* rejectsEveryOtherChange(world, session, proof);
              yield* withdrawsExactlyOne(world, session, proof);
              yield* refusesADelegatedChangeLookup(world, session, proof);
              // Last two: they change who may act at all.
              yield* refusesAfterRevocation(world, staff, proof);
              yield* backfillsEarlierBindings(world, staff, ledger);
              const logs = yield* logsOf(world, shellLog);
              expectServedReads(logs, correlationId, [
                { readKey: 'commerce.storefront-registry.api.current-storefront-application', unit: registry },
                { readKey: 'privacy.core.api.own-consents', unit: privacy },
                { readKey: 'commerce.customer-context.api.retail-consent-binding', unit: customerContext },
                { readKey: 'party.registry.api.person-party-evidence', unit: partyRegistry },
              ]);
              keepsSecretsOutOfLogs(ledger, logs, [edge, registry, customerContext, privacy, partyRegistry, 'shell']);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
