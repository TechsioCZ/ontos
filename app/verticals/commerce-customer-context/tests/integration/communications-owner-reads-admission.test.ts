import { randomUUID } from 'node:crypto';

import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
  makeDatabaseIdentityEnrollmentLive,
  ReadRuntime,
} from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import type { AccessDecisionService } from '@app/core-runtime/access/enforcement';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  readVerifiedGatewayActor,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { writeTestTenantScopes } from '@app/core-runtime/testing/tenant-access';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { CommerceAuthenticationNamespaceRegistryLive } from '../../api/portal-auth/authentication-namespace-registry.ts';
import { PortalAuthIssuanceRefSchema } from '../../shared/portal-auth-communications.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { CounterpartyInvitationAssessmentRequestSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import { CounterpartyInvitationReleaseRequestSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import { AccessInstantSchema } from '../../shared/domain/access-contract.ts';
import { CounterpartyInvitationMessageFacts } from '../../shared/domain/invitation-release-owner-ports.ts';
import { counterpartyInvitationAssessmentRead } from '../../src/api/counterparty-invitation-assessment.read.ts';
import { counterpartyInvitationReleaseRead } from '../../src/api/counterparty-invitation-release.read.ts';
import {
  counterpartyAccessOwnerRun,
  counterpartyInvitationOwnerRequest,
  withCounterpartyAccessPort,
} from '../support/counterparty-invitation-acceptance.ts';
import type { CounterpartyInvitationRealm } from '../support/counterparty-invitation-acceptance.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../support/counterparty-invitation-proof-capture.ts';
import { CommerceAuthSha256, makeCommerceAuthSha256 } from '../../src/portal-auth/sha256.ts';
import { portalAuthIssuanceSourceRead } from '../../src/api/portal-auth-issuance-source.read.ts';
import { portalAuthProtectedReleaseRead } from '../../src/api/portal-auth-protected-release.read.ts';
import {
  CommercePortalAuthProtectedHandoff,
  protectedHandoffLayer,
} from '../../src/portal-auth/communications/protected-handoff.ts';
import { portalAuthCommunicationRequest } from '../../src/portal-auth/communications/request.ts';
import { CommercePortalAuthTrustedScope } from '../../src/portal-auth/communications/trusted-scope.ts';
import {
  communicationStoreLayers,
  makeCommunicationStoreDouble,
  recordDecided,
} from '../support/portal-auth-communication-store.double.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import {
  ASSESS_KEY,
  asWorkload,
  claimDelivery,
  INVITATION_ASSESS_KEY,
  INVITATION_RELEASE_KEY,
  ORIGIN_KEY,
  PREPARE_WORKER,
  readerContext,
  readerPrincipal,
  readRuntimeOver,
  RECONCILE_WORKER,
  RELEASE_KEY,
  seedReaderPrincipals,
} from '../support/communications-owner-read-caller.spec.ts';
import type { OwnerReadName, ReaderPrincipal } from '../support/communications-owner-read-caller.spec.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { invitationReaderDecisions, registerInvitationReader } from '../support/invitation-reader-access.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * #1632, #1633, #1663: WHO can read Auth's two owner answers about an issuance and the invitation owner's two answers. A Shell-only test would not prove this: a principal
 * that merely holds the receiver's workload key passes Core's gate as itself, so the handler is the barrier.
 *
 * What is REAL: Core's Read runtime, scope resolution, module state, access decision service over the PostgreSQL principal-kind
 * and workload-binding registry (including the live claimed delivery a worker call must name), the owner overlay and both
 * Reads. What is scripted: the grant engine answers "has" and every person is treated as granted (the worst case), the context
 * is sealed here with exactly the workload the Shell would sign (the Shell issuing it is not run), and Auth's issuance store is
 * the labelled in-memory double. Every value is FICTIONAL.
 *
 * The invitation Reads are Legal-Entity-scoped: their invitation is a committed one made by the owner port over the same
 * database, and the original-address, company-name and claim-link owners are labelled doubles (no deployment composes
 * one). The Shell cannot yet issue a company-scoped call for this chain, so these contexts prove admission only.
 */

const INVITEE_ADDRESS = 'invitee@example.test';
const INVITING_COMPANY = 'FICTIONAL Inviting Company';
const CLAIM_LINK = 'https://portal.example.test/claim#';
const ADDRESS = 'holder@example.test';
const SECRET = 'https://portal.example.test/verify?token=fictional-admission-token';
const ISSUANCE = Schema.decodeSync(PortalAuthIssuanceRefSchema)('pa-admission-1');

const assessmentInput = { issuanceRef: ISSUANCE, recipientSubjectId: 'subject-1' };
const releaseInput = {
  binding: { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' },
  flow: 'verify-email',
  issuanceRef: ISSUANCE,
  recipientSubjectId: 'subject-1',
  slot: 'verification_link',
};

/**
 * Core's real decision service, except that every person calling as themselves holds the grant. A delegated call keeps the
 * real decision, so what is refused for an actor stays refused by Core.
 */
const everyPersonGranted = Layer.effect(
  AccessDecisionGate,
  Effect.gen(function* grantedPeople() {
    const real = yield* AccessDecisionGate;
    const gate: AccessDecisionService = {
      decide: (input) =>
        input.scope.authMethod !== 'system' &&
        input.scope.principalId.startsWith('aaaaaaaa') &&
        readVerifiedGatewayActor(input.scope) === undefined
          ? Effect.succeed({ evidence: [], outcome: 'ALLOWED', reasons: [{ code: 'allow.granted' }], selectors: [] })
          : real.decide(input),
      decideMany: real.decideMany,
      list: real.list,
      listMany: real.listMany,
      listResolutions: real.listResolutions,
      selectableLegalEntities: real.selectableLegalEntities,
    };
    return gate;
  }),
);

const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

/** A person's id starts so the scripted grant knows a person from the integration principals. */
const personId = (): ReaderPrincipal['principalId'] => `aaaaaaaa-0000-4000-8000-${randomUUID().slice(24)}`;

/** Seeds one Tenant with its principals, bindings, active module and one claimed delivery per handoff worker. */
const seedTenant = Effect.fn('AdmissionTest.seedTenant')(function* seed(revision: string) {
  const sql = yield* PgClient.PgClient;
  const tenantId = randomUUID();
  /** S_C: the system principal enrolled for the Communications handoff job. */
  const handoffSystem = readerPrincipal([ASSESS_KEY, RELEASE_KEY, INVITATION_ASSESS_KEY, INVITATION_RELEASE_KEY]);
  /** I_C: also give the originating relay the receiver keys so its own API key tests the handler's barrier. */
  const handoffRelay = readerPrincipal(
    [ORIGIN_KEY, ASSESS_KEY, RELEASE_KEY, INVITATION_ASSESS_KEY, INVITATION_RELEASE_KEY],
    randomUUID(),
    randomUUID(),
  );
  const legalEntityId = randomUUID();
  const otherLegalEntityId = randomUUID();
  const otherCompanySystem = readerPrincipal([INVITATION_ASSESS_KEY, INVITATION_RELEASE_KEY]);
  /** I_P: the Portal Auth relay integration principal, which holds the assessment key for the intake chain. */
  const sourceRelay = readerPrincipal([ASSESS_KEY], randomUUID(), randomUUID());
  const person = readerPrincipal([], personId(), randomUUID());
  const personWithKey = readerPrincipal([], personId(), randomUUID());
  const unbound = readerPrincipal([]);
  const principals = [
    { ...handoffSystem, kind: 'system', subjectType: '' },
    { ...otherCompanySystem, kind: 'system', subjectType: '' },
    { ...handoffRelay, kind: 'integration', subjectType: 'api_key' },
    { ...sourceRelay, kind: 'integration', subjectType: 'api_key' },
    { ...person, kind: 'human', subjectType: 'user' },
    { ...personWithKey, kind: 'human', subjectType: 'api_key' },
    { ...unbound, kind: 'system', subjectType: '' },
  ] as const;
  const slug = `owner-reads-${tenantId}`;
  yield* sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
    values (${tenantId}::uuid, ${slug}, 'FICTIONAL admission Tenant', 'active', 'en')`;
  yield* sql`insert into core.tenant_module_states (tenant_id, module_key, state)
    values (${tenantId}::uuid, 'commerce.customer-context', 'active')`;
  yield* sql`insert into core.legal_entities
    (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
    values (${legalEntityId}::uuid, ${tenantId}::uuid, 'FICTIONAL admission company', 'CZ', ${legalEntityId}, 'active'),
      (${otherLegalEntityId}::uuid, ${tenantId}::uuid, 'FICTIONAL other company', 'CZ', ${otherLegalEntityId}, 'active')`;
  yield* seedReaderPrincipals(tenantId, principals);
  yield* registerInvitationReader(tenantId, legalEntityId, handoffSystem);
  yield* registerInvitationReader(tenantId, legalEntityId, handoffRelay);
  yield* registerInvitationReader(tenantId, otherLegalEntityId, otherCompanySystem);
  return {
    handoffRelay,
    handoffSystem,
    legalEntityId,
    otherCompanySystem,
    otherLegalEntityId,
    person,
    personWithKey,
    prepare: yield* claimDelivery(tenantId, PREPARE_WORKER),
    reconcile: yield* claimDelivery(tenantId, RECONCILE_WORKER),
    revision,
    sourceRelay,
    tenantId,
    unbound,
  };
});

type Tenant = Effect.Success<ReturnType<typeof seedTenant>>;

/** The same context selected into a company, when one is named. */
const inCompany = (input: Parameters<typeof readerContext>[0], legalEntityId: string | undefined) =>
  legalEntityId === undefined ? input : { ...input, legalEntityId };

/** A person or integration principal calling as themselves, with a session or their own API key. */
const asThemselves = (
  tenant: Tenant,
  caller: ReaderPrincipal,
  authMethod: 'api_key' | 'session',
  legalEntityId?: string,
) =>
  trustVerifiedGatewayPrincipalContext(
    readerContext(
      inCompany(
        {
          authBindingId: caller.authBindingId,
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          authMethod,
          principalId: caller.principalId,
          tenantId: tenant.tenantId,
        },
        legalEntityId,
      ),
    ),
    tenant.revision,
  );

/** A call made BY the Communications module on behalf of a person: the delegated `act` form. */
const asActFor = (tenant: Tenant, caller: ReaderPrincipal, legalEntityId?: string) =>
  trustVerifiedGatewayPrincipalContext(
    readerContext(
      inCompany(
        {
          authBindingId: caller.authBindingId,
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          principalId: caller.principalId,
          tenantId: tenant.tenantId,
        },
        legalEntityId,
      ),
    ),
    tenant.revision,
    undefined,
    { appId: 'communications', buildMarker: 'fixture-build', principalId: randomUUID() },
  );

const owner = Effect.gen(function* authOwner() {
  const store = makeCommunicationStoreDouble();
  const handoff = yield* Layer.build(
    protectedHandoffLayer(() => Effect.succeed('CURRENT')).pipe(Layer.provide(communicationStoreLayers(store.service))),
  ).pipe(Effect.map(Context.get(CommercePortalAuthProtectedHandoff)));
  const now = yield* DateTime.now;
  const issuance = {
    expiresAt: DateTime.add(now, { minutes: 15 }),
    flow: 'verify-email' as const,
    issuanceRef: ISSUANCE,
    issuedAt: now,
    providerSubjectId: 'subject-1',
  };
  const request = yield* portalAuthCommunicationRequest(issuance, { tenantId: randomUUID() });
  yield* handoff.hold(
    { endpoint: Redacted.make(ADDRESS), issuance, secret: Redacted.make(SECRET) },
    { request, supersede: true, tenantId: randomUUID() },
  );
  // a release is served only for an intent Communications decided PENDING_HANDOFF for this issuance's request (T3-17)
  yield* recordDecided(store.service, ISSUANCE, [releaseInput.binding.intentId]);
  return handoff;
});

/** One committed invitation of the Tenant's company, issued by the owner port over the same database. */
const seedInvitation = Effect.fn('AdmissionTest.seedInvitation')(function* seed(
  tenant: Tenant,
  runtimeConnectionString: string,
  capture: ReturnType<typeof makeCapturingCounterpartyInvitationProofSealer>,
) {
  const sql = yield* PgClient.PgClient;
  const { legalEntityId, tenantId } = tenant;
  const realm: CounterpartyInvitationRealm = {
    counterpartyPurchasingProfileId: randomUUID(),
    counterpartyResourceId: `counterparty-${randomUUID()}`,
    inviterAuthBindingId: randomUUID(),
    inviterPrincipalId: randomUUID(),
    legalEntityId,
    recipientAuthBindingId: randomUUID(),
    recipientPrincipalId: randomUUID(),
    storefrontAuthBindingId: randomUUID(),
    storefrontPrincipalId: randomUUID(),
    tenantId,
  };
  yield* sql.withTransaction(
    Effect.gen(function* counterpartyRows() {
      yield* sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`;
      yield* sql`insert into commerce_customer_context.customer_profiles
        (customer_profile_id, tenant_id, legal_entity_id, profile_kind, lifecycle, revision)
        values (${realm.counterpartyPurchasingProfileId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, 'COUNTERPARTY', 'ACTIVE', 1)`;
      yield* sql`insert into commerce_customer_context.counterparty_purchasing_profiles
        (counterparty_purchasing_profile_id, tenant_id, legal_entity_id, counterparty_resource_id)
        values (${realm.counterpartyPurchasingProfileId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, ${realm.counterpartyResourceId})`;
      yield* sql`insert into commerce_customer_context.counterparty_commerce_access_grants
        (tenant_id, legal_entity_id, counterparty_purchasing_profile_id, lifecycle, permission_code,
         principal_id, revision, action_invocation_id, actor_principal_id)
        values (${tenantId}::uuid, ${legalEntityId}::uuid, ${realm.counterpartyPurchasingProfileId}::uuid, 'ACTIVE',
                'counterparty.access.manage', ${realm.inviterPrincipalId}::uuid, 1, ${randomUUID()}::uuid, ${realm.inviterPrincipalId}::uuid)`;
    }),
  );
  const inviting = yield* counterpartyAccessOwnerRun(realm, runtimeConnectionString);
  const expiresAt = yield* Schema.decodeUnknownEffect(AccessInstantSchema)(yield* inviting.expiryInOneDay);
  yield* inviting.run((transaction) =>
    withCounterpartyAccessPort(realm, transaction, capture.live, (port) =>
      port.createInvitation({
        ...counterpartyInvitationOwnerRequest(realm),
        actionInvocationId: randomUUID(),
        deliveryMethod: 'VERIFIED_CONTACT_POINT',
        deliveryReference: `${randomUUID()}:1`,
        expiresAt,
        intendedPermissions: ['counterparty.purchase.submit'],
        reason: 'FICTIONAL admission invitation',
      }),
    ).pipe(Effect.orDie),
  );
  const sealed = capture.staged.at(-1);
  if (sealed === undefined) {
    return yield* Effect.die('The owner sealed no proof');
  }
  const { binding, secret } = sealed;
  const subject = yield* Schema.decodeUnknownEffect(CounterpartyInvitationAssessmentRequestSchema)({
    contactProofReference: binding.proofReference,
    counterpartyId: binding.counterpartyResourceId,
    invitationId: binding.invitationId,
    issueActionInvocationId: binding.issueActionInvocationId,
    proofReference: binding.proofReference,
  });
  const release = yield* Schema.decodeUnknownEffect(CounterpartyInvitationReleaseRequestSchema)({
    ...subject,
    binding: { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' },
  });
  return { assessment: subject, release, secret };
});

/** LABELLED DOUBLE of the three owner facts no deployment composes yet; every answer is FICTIONAL. */
const invitationMessageFactsDouble = Context.make(CounterpartyInvitationMessageFacts, {
  approvedCompanyName: () => Effect.succeed(Option.some(INVITING_COMPANY)),
  claimLink: ({ proof }) => Effect.succeed(Redacted.make(`${CLAIM_LINK}${Redacted.value(proof)}`)),
  claimLinkConfigured: () => Effect.succeed(true),
  contactTied: () => Effect.succeed(true),
  originalAddress: () => Effect.succeedSome(Redacted.make(INVITEE_ADDRESS)),
});

const connect = (url: string) =>
  Layer.build(PgClient.layer({ url: Redacted.make(url) }).pipe(Layer.provideMerge(Reactivity.layer)));

const world = Effect.gen(function* admissionWorld() {
  const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, []);
  // an isolated clone of the migrated schema, with its own published Application Composition
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'implementation-1633-owner-read-admission',
  });
  const admin = yield* connect(isolated.connections.admin.connectionString);
  const runtimeExecutor = yield* testCoreDatabase.pipe(
    Effect.provide(yield* connect(isolated.connections.runtime.connectionString)),
  );
  const runtime = yield* Layer.build(
    Layer.mergeAll(
      readRuntimeOver(
        Layer.succeed(CoreDatabase, { executor: runtimeExecutor }),
        Layer.succeed(
          ActiveApplicationCompositionService,
          makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
        ),
        {
          decisions: everyPersonGranted.pipe(
            Layer.provide(
              invitationReaderDecisions({
                enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
                executor: runtimeExecutor,
              }),
            ),
          ),
        },
      ),
      CommerceAuthenticationNamespaceRegistryLive,
      NodeCrypto.layer,
    ).pipe(Layer.provideMerge(makeDatabaseIdentityEnrollmentLive(FIXTURE_DATABASE_IDENTITY_ENROLLMENT))),
  );
  const tenant = yield* seedTenant(snapshot.composition.revision).pipe(Effect.provide(admin));
  const otherTenant = yield* seedTenant(snapshot.composition.revision).pipe(Effect.provide(admin));
  for (const seeded of [tenant, otherTenant]) {
    yield* writeTestTenantScopes(runtimeExecutor, {
      databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
      legalEntityIds: [seeded.legalEntityId, seeded.otherLegalEntityId],
      principalId: seeded.person.principalId,
      tenantId: seeded.tenantId,
    });
  }
  const handoff = yield* owner;
  const capture = makeCapturingCounterpartyInvitationProofSealer();
  // committed once, by the first case that asks the invitation Reads: the Portal Auth cases need none
  const committedInvitation = yield* Effect.cached(
    seedInvitation(tenant, isolated.connections.runtime.connectionString, capture).pipe(Effect.provide(admin)),
  );
  const services = runtime.pipe(
    Context.merge(yield* Layer.build(capture.live)),
    Context.merge(invitationMessageFactsDouble),
    // the release records the digest of the address it releases a proof to
    Context.add(CommerceAuthSha256, makeCommerceAuthSha256(globalThis.crypto)),
    Context.add(CommercePortalAuthProtectedHandoff, handoff),
    // the realm of this deployment operates in ONE Tenant
    Context.add(CommercePortalAuthTrustedScope, { current: Effect.succeed({ tenantId: tenant.tenantId }) }),
  );

  /** The outcome of one Read: its answer, or the closed failure that refused it. */
  const read = (name: OwnerReadName, principalContext: TrustedPrincipalContext) => {
    const transport = {
      correlationId: randomUUID(),
      targetModuleKey: 'commerce.customer-context',
    };
    const executed = Effect.gen(function* runRead() {
      const reads = yield* ReadRuntime;
      if (name === 'invitationAssessment') {
        const { assessment } = yield* committedInvitation;
        return yield* reads.runRead({
          input: assessment,
          principal: principalContext,
          registration: counterpartyInvitationAssessmentRead,
          transport,
        });
      }
      if (name === 'invitationRelease') {
        const { release } = yield* committedInvitation;
        return yield* reads.runRead({
          input: release,
          principal: principalContext,
          registration: counterpartyInvitationReleaseRead,
          transport,
        });
      }
      return name === 'assessment'
        ? yield* reads.runRead({
            input: assessmentInput,
            principal: principalContext,
            registration: portalAuthIssuanceSourceRead,
            transport,
          })
        : yield* reads.runRead({
            input: releaseInput,
            principal: principalContext,
            registration: portalAuthProtectedReleaseRead,
            transport,
          });
    });
    return executed.pipe(
      Effect.match({
        onFailure: (error) => ({ answer: Option.none(), refused: Option.some(error._tag) }),
        onSuccess: (answer) => ({ answer: Option.some(answer), refused: Option.none<string>() }),
      }),
      Effect.provide(services),
    );
  };

  /** Every Core row of the Tenant that could hold what a Read answered, as one JSON text built by PostgreSQL. */
  const coreRows = Effect.gen(function* rows() {
    const sql = yield* PgClient.PgClient;
    const tables = yield* sql<{ readonly name: string }>`
      select table_name as name from information_schema.columns
      where table_schema = 'core' and column_name = 'tenant_id' order by table_name`;
    const found = yield* Effect.forEach(
      tables,
      ({ name }) =>
        sql.unsafe<{ readonly stored: string }>(
          `select coalesce(json_agg(row_to_json(t))::text, '') as stored from core."${name}" t where t.tenant_id = '${tenant.tenantId}'`,
        ),
      { concurrency: 1 },
    );
    return found
      .flat()
      .map(({ stored }) => stored)
      .join('\n');
  }).pipe(Effect.provide(admin));

  return { committedInvitation, coreRows, otherTenant, read, tenant };
});

const REFUSAL = /^(?:ReadPermissionDenied|OperationAccessDenied|OperationContextDenied)$/u;

/** Refused by authorization: Core's gate or the handler, never an unreadable context or an unavailable owner. */
const expectRefused = (
  outcome: { readonly answer: Option.Option<unknown>; readonly refused: Option.Option<string> },
  why: string,
) => {
  expect(Option.isNone(outcome.answer), why).toBe(true);
  expect(
    Option.getOrElse(outcome.refused, () => 'ANSWERED'),
    why,
  ).toMatch(REFUSAL);
};

it.layer(Layer.merge(platform, standInDatabaseClock), { excludeTestServices: true })(
  "Who can read Portal Auth's owner answers (#1632, #1633)",
  (suite) => {
    suite.effect(
      'admits the Communications workload: the assessment at the handoff and at intake, the release only at the handoff',
      () =>
        Effect.gen(function* admitted() {
          const { coreRows, read, tenant } = yield* world;
          const handoffAssessment = yield* read('assessment', asWorkload(tenant, { read: 'assessment' }));
          expect(Option.getOrThrow(handoffAssessment.answer)).toMatchObject({
            kind: 'FACTS',
            verdict: { kind: 'CURRENT' },
          });
          expect(JSON.stringify(Option.getOrThrow(handoffAssessment.answer))).not.toContain(ADDRESS);
          const intake = yield* read('assessment', asWorkload(tenant, { mode: 'admission', read: 'assessment' }));
          expect(Option.getOrThrow(intake.answer)).toMatchObject({ kind: 'FACTS' });

          const released = yield* read('release', asWorkload(tenant, { read: 'release' }));
          expect(Option.getOrThrow(released.answer)).toMatchObject({ kind: 'RELEASED', slot: 'verification_link' });
          // a Read result is never stored: no Core row of the Tenant holds the address or the link
          const stored = yield* coreRows;
          expect(stored).toContain('portal-auth-protected-release');
          expect(stored).not.toContain(ADDRESS);
          expect(stored).not.toContain('fictional-admission-token');
        }),
    );

    suite.effect(
      'refuses a person, any own API key, another app, key or principal, another Tenant and every act call',
      () =>
        Effect.gen(function* refused() {
          const { otherTenant, read, tenant } = yield* world;
          for (const name of ['assessment', 'release'] as const) {
            const cases: readonly (readonly [string, TrustedPrincipalContext])[] = [
              ['a person holding the grant', asThemselves(tenant, tenant.person, 'session')],
              ["a person's API key", asThemselves(tenant, tenant.personWithKey, 'api_key')],
              [
                "the handoff relay's own API key, which holds the receiver key",
                asThemselves(tenant, tenant.handoffRelay, 'api_key'),
              ],
              ["the source relay's own API key", asThemselves(tenant, tenant.sourceRelay, 'api_key')],
              ['another calling app', asWorkload(tenant, { overrides: { sourceAppId: 'privacy' }, read: name })],
              ['another workload key', asWorkload(tenant, { overrides: { workloadKey: ORIGIN_KEY }, read: name })],
              ['a principal without the binding', asWorkload(tenant, { read: name, subject: tenant.unbound })],
              ['the same workload in another Tenant', asWorkload(otherTenant, { read: name })],
              ['a call made on behalf of a person', asActFor(tenant, tenant.person)],
            ];
            for (const [why, principalContext] of cases) {
              const label = [name, why].join(': ');
              expectRefused(yield* read(name, principalContext), label);
            }
          }
        }),
    );

    suite.effect('releases nothing to an intake decision or to the reconcile worker', () =>
      Effect.gen(function* releaseOnlyAtHandoff() {
        const { read, tenant } = yield* world;
        expectRefused(
          yield* read('release', asWorkload(tenant, { mode: 'admission', read: 'release' })),
          'an intake-time context',
        );
        expectRefused(
          yield* read('release', asWorkload(tenant, { delivery: tenant.reconcile, read: 'release' })),
          'the reconcile worker',
        );
      }),
    );
  },
);

it.layer(Layer.merge(platform, standInDatabaseClock), { excludeTestServices: true })(
  "Who can read the invitation owner's answers (#1663)",
  (suite) => {
    suite.effect(
      'admits the Communications workload in the company: the assessment at the handoff and at intake, the release only at the handoff',
      () =>
        Effect.gen(function* admitted() {
          const { committedInvitation, coreRows, read, tenant } = yield* world;
          const invitation = yield* committedInvitation;
          const assessed = yield* read('invitationAssessment', asWorkload(tenant, { read: 'invitationAssessment' }));
          expect(assessed.refused).toEqual(Option.none());
          expect(Option.getOrThrow(assessed.answer)).toMatchObject({
            endpointMask: 'i***@example.test',
            invitingCompanyName: { kind: 'APPROVED', name: INVITING_COMPANY },
            kind: 'CURRENT',
          });
          const safe = JSON.stringify(Option.getOrThrow(assessed.answer));
          for (const secret of [INVITEE_ADDRESS, invitation.secret, CLAIM_LINK, 'counterparty.']) {
            expect(safe).not.toContain(secret);
          }
          const intake = yield* read(
            'invitationAssessment',
            asWorkload(tenant, { mode: 'admission', read: 'invitationAssessment' }),
          );
          expect(intake.refused).toEqual(Option.none());
          expect(Option.getOrThrow(intake.answer)).toMatchObject({ kind: 'CURRENT' });

          const released = yield* read('invitationRelease', asWorkload(tenant, { read: 'invitationRelease' }));
          expect(released.refused).toEqual(Option.none());
          expect(Option.getOrThrow(released.answer)).toMatchObject({
            binding: invitation.release.binding,
            invitationId: invitation.release.invitationId,
            kind: 'RELEASED',
            proofReference: invitation.release.proofReference,
          });
          // a Read result is never stored: no Core row of the Tenant holds the address, the proof or the link
          const stored = yield* coreRows;
          expect(stored).toContain('counterparty-invitation-release');
          for (const secret of [INVITEE_ADDRESS, invitation.secret, CLAIM_LINK]) {
            expect(stored).not.toContain(secret);
          }
        }),
      120_000,
    );

    suite.effect(
      'refuses a person, any own API key, another app, key or principal and every act call',
      () =>
        Effect.gen(function* refused() {
          const { otherTenant, read, tenant } = yield* world;
          const company = tenant.legalEntityId;
          for (const name of ['invitationAssessment', 'invitationRelease'] as const) {
            const cases: readonly (readonly [string, TrustedPrincipalContext])[] = [
              ['a person holding the grant', asThemselves(tenant, tenant.person, 'session', company)],
              ["a person's API key", asThemselves(tenant, tenant.personWithKey, 'api_key', company)],
              [
                "the handoff relay's own API key, which holds the receiver key",
                asThemselves(tenant, tenant.handoffRelay, 'api_key', company),
              ],
              ['another calling app', asWorkload(tenant, { overrides: { sourceAppId: 'privacy' }, read: name })],
              ['another workload key', asWorkload(tenant, { overrides: { workloadKey: ORIGIN_KEY }, read: name })],
              ['a stale delivery claim', asWorkload(tenant, { overrides: { claimId: randomUUID() }, read: name })],
              [
                'a stale original admission',
                asWorkload(tenant, { overrides: { originalWorkloadBindingIncarnation: randomUUID() }, read: name }),
              ],
              [
                'another receiver incarnation',
                asWorkload(tenant, { overrides: { originalOwnerBindingIncarnation: randomUUID() }, read: name }),
              ],
              ['a principal without the binding', asWorkload(tenant, { read: name, subject: tenant.unbound })],
              ['a call made on behalf of a person', asActFor(tenant, tenant.person, company)],
              [
                "this Tenant's principal in another Tenant",
                asWorkload(otherTenant, { read: name, subject: tenant.handoffSystem }),
              ],
            ];
            for (const [why, principalContext] of cases) {
              const label = [name, why].join(': ');
              expectRefused(yield* read(name, principalContext), label);
            }
          }
          // The owner serves every Tenant: another Tenant's admitted workload is answered about its own company only, where no
          // such invitation was ever committed, and learns nothing of this one
          for (const name of ['invitationAssessment', 'invitationRelease'] as const) {
            const foreign = yield* read(name, asWorkload(otherTenant, { read: name }));
            expect(Option.getOrThrow(foreign.answer)).toEqual({ kind: 'UNCONFIRMED' });
            // Changing the company on the original binding must fail at the gate. Only a reader registered
            // in the other company reaches the owner and learns nothing about this company's invitation.
            const overrides = { legalEntityId: tenant.otherLegalEntityId };
            expectRefused(yield* read(name, asWorkload(tenant, { overrides, read: name })), 'unregistered company');
            const otherCompany = yield* read(
              name,
              asWorkload(tenant, { overrides, read: name, subject: tenant.otherCompanySystem }),
            );
            expect(Option.getOrThrow(otherCompany.answer)).toEqual({ kind: 'UNCONFIRMED' });
          }
          expectRefused(
            yield* read('invitationRelease', asWorkload(tenant, { mode: 'admission', read: 'invitationRelease' })),
            'an intake-time context',
          );
          expectRefused(
            yield* read(
              'invitationRelease',
              asWorkload(tenant, { delivery: tenant.reconcile, read: 'invitationRelease' }),
            ),
            'the reconcile worker',
          );
        }),
      120_000,
    );
  },
);
