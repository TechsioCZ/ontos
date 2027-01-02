import { ActionRuntime, scopedRoutineInvokerFromTransaction, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { AccessPortalProjection } from '@app/core-runtime/access/portal';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { NodeCrypto } from '@effect/platform-node';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ConfigProvider, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import { PrincipalEligibility } from '../../../../packages/core-runtime/src/index.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import {
  CommerceSessionCompany,
  commerceSessionCompanyLive,
  grantedCompany,
} from '../../api/portal-auth/session/session-company.ts';
import { CounterpartyInvitationProofSealer } from '../../shared/domain/access-port.ts';
import { staffImpersonationSessionId } from '../../shared/domain/customer-impersonation.ts';
import { EnrollmentResourceIdSchema } from '../../shared/enrollment-contracts.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from '../../src/enrollment/orchestration/owner-transition-production.ts';
import { CommercePortalAuthVerifiedAddressService } from '../../src/portal-auth/persistence/portal-auth-verified-address.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const counterpartyId = '22222222-2222-4222-8222-222222222222';
const profileId = '33333333-3333-4333-8333-333333333333';
const customerPrincipalId = '44444444-4444-4444-8444-444444444444';
const otherPrincipalId = '44444444-4444-4444-8444-444444444445';
const authBindingId = '55555555-5555-4555-8555-555555555555';
const revision = 'c'.repeat(64);
const ref = (moduleId: string, name: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${name}`,
  tenantId,
});

const counterparty = {
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: counterpartyId,
    resourceType: 'party.registry.counterparty',
    tenantId,
  },
  permissions: ['counterparty.profile.read'],
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
    tenantId,
  },
  state: 'ACTIVE',
} as const;
const available = { _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE', counterparties: [counterparty] } as const;

it('takes exactly one ACTIVE company with the price permission, and no other for an unclear one', () => {
  expect(grantedCompany(available)).toEqual({ counterparty, state: 'COMPANY' });
  expect(grantedCompany({ ...available, counterparties: [] })).toEqual({ state: 'NONE' });
  expect(
    grantedCompany({
      ...available,
      counterparties: [{ ...counterparty, permissions: ['counterparty.history.read_own'] }],
    }),
  ).toEqual({ state: 'NONE' });
  for (const unusable of [
    { ...available, counterparties: [counterparty, counterparty] },
    { ...available, counterparties: [{ ...counterparty, state: 'SUSPENDED' as const }] },
    { _tag: 'COUNTERPARTY_SUBJECTS_RECONCILIATION_REQUIRED' as const },
  ]) {
    expect(grantedCompany(unusable)).toEqual({ state: 'UNUSABLE' });
  }
});

const sessionRef = (name: string) => `better-auth-session:ontos.commerce.portal.better-auth.v1:${name}`;
const principal = (authMethod: 'api_key' | 'session', authContextRef: string, principalId = customerPrincipalId) =>
  trustVerifiedGatewayPrincipalContext(
    Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId,
      authContextRef,
      authenticationNamespaceId:
        authMethod === 'session' ? 'ontos.commerce.portal.better-auth.v1' : 'ontos.staff.better-auth.v1',
      authMethod,
      legalEntityId,
      principalId,
      tenantId,
    }),
    revision,
    { assertion: Redacted.make('verified-assertion'), audience: 'commerce-customer-context' },
  );
const scopeOf = (session: string, principalId = customerPrincipalId) => ({
  authority: {
    authBindingId,
    partyId: EnrollmentResourceIdSchema.make('66666666-6666-4666-8666-666666666666'),
    principal: principal('session', sessionRef(session), principalId),
    principalId,
    profileId: '77777777-7777-4777-8777-777777777777',
  },
  legalEntityId,
  providerSubjectId: 'portal-user-1',
  sessionRef: sessionRef(session),
  tenantId,
  workloadPrincipal: principal('api_key', 'storefront-key'),
});

const company = {
  _tag: 'STOREFRONT_COMPANY',
  companyId: '12345678',
  counterpartyRef: counterparty.counterpartyRef,
  name: 'Testovací firma s.r.o.',
  partyRef: ref('party.registry', 'party', '88888888-8888-4888-8888-888888888888'),
};
const unmatched = (reason: 'NONE' | 'SEVERAL') => ({ _tag: 'NO_STOREFRONT_COMPANY', reason });

const attemptId = '99999999-9999-4999-8999-999999999999';
const signedInAt = DateTime.makeUnsafe('2027-01-02T10:00:00.000Z');
const finishedBefore = DateTime.makeUnsafe('2027-01-02T09:00:00.000Z');
const finishedSignedIn = DateTime.makeUnsafe('2027-01-02T10:01:00.000Z');
/** The registration as its owner's routine answers it; the state and its time are the world's. */
const enrollmentRow = {
  attempt_outcome: 'READ',
  authentication_namespace_id: 'ontos.commerce.portal.better-auth.v1',
  completed_at: null,
  composition_revision: revision,
  created_at: DateTime.formatIso(finishedBefore),
  created_by_principal_id: customerPrincipalId,
  failure_code: null,
  failure_reason: null,
  intent_digest: 'd'.repeat(64),
  intent_key: 'commerce.retail-enrollment:test',
  invitation_id: null,
  journey: 'RETAIL_SELF_ENROLLMENT',
  last_failure_code: null,
  last_failure_reason: null,
  last_owner_invocation_id: null,
  lease_expires_at: null,
  lease_owner: null,
  lease_token: null,
  operation_actor_principal_id: null,
  operation_id: null,
  operation_lease_expires_at: null,
  operation_lease_owner: null,
  operation_lease_token: null,
  operation_revision: null,
  operation_status: null,
  outcome_code: null,
  owner_invocation_id: null,
  owner_module_key: null,
  portal_enrollment_attempt_id: attemptId,
  provider_subject_id: 'portal-user-1',
  reconciliation_ref: null,
  request_digest: null,
  required: null,
  result_digest: null,
  result_reference: null,
  revision: 3,
  subject_type: 'user',
  target_legal_entity_id: legalEntityId,
  target_resource_id: null,
  tenant_id: tenantId,
  terminated_at: null,
  transition_key: null,
};

const asksByEmail = Schema.is(Schema.Struct({ verifiedEmail: Schema.NonEmptyString }));

interface World {
  readonly byCounterparty?: object;
  /** What Party answers to the verified e-mail. */
  readonly byEmail: object;
  readonly claim?: 'COMPANY_HELD' | 'GRANTED' | 'REVOKED_BEFORE' | 'UNAVAILABLE';
  /** When the registration finished; it still runs while absent. */
  readonly enrolledAt?: DateTime.Utc;
  /** The account acts for the company already. */
  readonly held?: boolean;
  readonly verifiedEmail?: Option.Option<Redacted.Redacted>;
}

/** The live service over a scripted owner database, Party and claim Action; the grants change only by that Action. */
const inWorld = Effect.fnUntraced(function* inWorld(world: World) {
  yield* claimHostedModuleCredentials(['commerce-customer-context']).pipe(
    Effect.flatMap((receiver) =>
      receiver.accept({ credentials: { 'commerce-customer-context': Redacted.make('module-key') }, schemaVersion: 1 }),
    ),
    Effect.catchTag('HostedModuleCredentialsSealedError', () => Effect.void),
  );
  const claims: unknown[] = [];
  const asked: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith('/gateway-context')) {
      return Response.json({
        apiBaseUrl: '/party-registry-api',
        compositionRevision: revision,
        expiresAt: 4_102_444_800,
        token: 'delegated',
      });
    }
    const question: unknown = await request.json();
    asked.push(question);
    return Response.json(asksByEmail(question) ? world.byEmail : (world.byCounterparty ?? company));
  };
  let { enrolledAt, held = false } = world;
  const attemptRow = () => ({
    ...enrollmentRow,
    state: enrolledAt === undefined ? 'IN_PROGRESS' : 'COMPLETE',
    updated_at: DateTime.formatIso(enrolledAt ?? signedInAt),
  });
  /** Only `customerPrincipalId` acts for the company. */
  const grantRow = (params: readonly unknown[]) => ({
    outcome: 'PRINCIPAL_COUNTERPARTIES_AVAILABLE',
    payload: {
      counterparties:
        held && params.includes(customerPrincipalId)
          ? [{ counterpartyId, permissions: counterparty.permissions, profileId, state: 'ACTIVE' }]
          : [],
    },
  });
  const dialect = new PgDialect();
  const rowsOf = ({ params, sql: query }: ReturnType<PgDialect['sqlToQuery']>): readonly object[] => {
    if (query.includes('read_current_retail_enrollment')) {
      return [{ attempt_id: attemptId }];
    }
    if (query.includes('read_portal_enrollment_attempt')) {
      return [attemptRow()];
    }
    return query.includes('read_portal_enrollment_originator')
      ? [{ originator_action_invocation_id: null }]
      : [grantRow(params)];
  };
  const services = yield* Layer.build(
    Layer.mergeAll(
      commerceSessionCompanyLive.pipe(Layer.provide(commercePortalAuthPlatformCryptoLive)),
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
        }),
      ),
      Layer.mock(CommerceEnrollmentOwnerTransactionRunner, {
        run: (_scope, body) =>
          body(
            scopedRoutineInvokerFromTransaction((statement) => Effect.succeed(rowsOf(dialect.sqlToQuery(statement))), {
              legalEntityId,
              tenantId,
            }),
          ),
      }),
      Layer.mock(CommercePortalAuthVerifiedAddressService, {
        ofSession: () => Effect.succeed(world.verifiedEmail ?? Option.some(Redacted.make('Nakup@Firma.test'))),
      }),
      Layer.mock(ActionRuntime, {
        runAction: (input) => {
          claims.push(input.payload);
          const outcome = world.claim ?? 'GRANTED';
          if (outcome === 'UNAVAILABLE') {
            return Effect.die('the claim Action was lost');
          }
          held = outcome === 'GRANTED';
          return Schema.decodeUnknownEffect(input.registration.descriptor.resultSchema)({ outcome }).pipe(Effect.orDie);
        },
      }),
      // The claim Action's own services; the scripted runtime never reaches them.
      Layer.mock(AccessPortalProjection, {}),
      Layer.mock(CounterpartyInvitationProofSealer, {}),
      Layer.mock(PrincipalEligibility, {}),
      Layer.succeed(FetchHttpClient.Fetch, fetch),
      NodeCrypto.layer,
      commercePortalAuthPlatformCryptoLive,
    ),
  );
  const ask = <Answer, Failure, Requirements>(
    question: (companies: typeof CommerceSessionCompany.Service) => Effect.Effect<Answer, Failure, Requirements>,
  ) => CommerceSessionCompany.pipe(Effect.flatMap(question), Effect.provideContext(services));
  return {
    accountRead: (session: string) => ask((companies) => companies.claimAfterEnrollment(scopeOf(session), signedInAt)),
    asked,
    claims,
    companyOf: (session: string, principalId?: string) =>
      ask((companies) => companies.of(scopeOf(session, principalId))),
    finishEnrollment: (at: DateTime.Utc) => {
      enrolledAt = at;
    },
    signIn: (session: string) => ask((companies) => companies.claimAtSignIn(scopeOf(session))),
  };
});

const claimed = {
  company: {
    companyId: '12345678',
    counterpartyRef: counterparty.counterpartyRef,
    name: company.name,
    partyRef: company.partyRef,
    permissions: counterparty.permissions,
    profileRef: counterparty.profileRef,
  },
  state: 'COMPANY',
};

it.live('gives the account of the one company with its verified e-mail that company at the sign-in', () =>
  Effect.gen(function* signedIn() {
    const { asked, claims, companyOf, signIn } = yield* inWorld({ byEmail: company });
    yield* signIn('one');
    expect(yield* companyOf('one')).toEqual(claimed);
    expect(claims).toMatchObject([
      {
        counterpartyRef: counterparty.counterpartyRef,
        session: { customerPrincipalId, providerSubjectId: 'portal-user-1' },
      },
    ]);
    // The e-mail goes to Party alone, never into the Action.
    expect(asked).toEqual([{ verifiedEmail: 'Nakup@Firma.test' }, { counterpartyRef: counterparty.counterpartyRef }]);
    expect(JSON.stringify(claims).toLowerCase()).not.toContain('firma.test');
  }).pipe(Effect.scoped),
);

it.live('never claims from a read: a session signed in before the match stays retail until the next sign-in', () =>
  Effect.gen(function* reads() {
    const { accountRead, asked, claims, companyOf } = yield* inWorld({ byEmail: company, enrolledAt: finishedBefore });
    yield* accountRead('one');
    expect(yield* companyOf('one')).toEqual({ state: 'NONE' });
    expect({ asked, claims }).toEqual({ asked: [], claims: [] });
  }).pipe(Effect.scoped),
);

it.live('keeps the company after its ERP e-mail changed', () =>
  Effect.gen(function* changedMailbox() {
    const { claims, companyOf } = yield* inWorld({ byEmail: unmatched('NONE'), held: true });
    expect(yield* companyOf('one')).toEqual(claimed);
    expect(claims).toEqual([]);
  }).pipe(Effect.scoped),
);

it.live('answers a staff session with the company of its customer, and an ordinary session next to it with none', () =>
  Effect.gen(function* staffSession() {
    const { claims, companyOf } = yield* inWorld({ byEmail: company, held: true });
    const staff = staffImpersonationSessionId('one');
    expect(yield* companyOf(staff)).toEqual(yield* companyOf('own'));
    expect(yield* companyOf(staff)).toEqual(claimed);
    expect(yield* companyOf('other', otherPrincipalId)).toEqual({ state: 'NONE' });
    expect(claims).toEqual([]);
  }).pipe(Effect.scoped),
);

it.live('claims once for a registration that finished while its owner was signed in', () =>
  Effect.gen(function* enrolled() {
    const { accountRead, claims, companyOf, finishEnrollment } = yield* inWorld({ byEmail: company });
    yield* accountRead('one');
    expect(claims).toEqual([]);
    finishEnrollment(finishedSignedIn);
    yield* Effect.all([accountRead('one'), accountRead('one')], { concurrency: 2 });
    yield* accountRead('one');
    expect(claims).toHaveLength(1);
    expect(yield* companyOf('one')).toEqual(claimed);
  }).pipe(Effect.scoped),
);

it.live('keeps a customer retail without one matching company, a verified e-mail or an untouched grant', () =>
  Effect.gen(function* unclaimed() {
    for (const [world, claims] of [
      [{ byEmail: unmatched('NONE') }, 0],
      [{ byEmail: unmatched('SEVERAL') }, 0],
      [{ byEmail: company, verifiedEmail: Option.none() }, 0],
      [{ byEmail: company, claim: 'REVOKED_BEFORE' }, 1],
    ] as const satisfies readonly (readonly [World, number])[]) {
      const tried = yield* inWorld(world);
      yield* tried.signIn('one');
      expect(yield* tried.companyOf('one')).toEqual({ state: 'NONE' });
      expect(tried.claims).toHaveLength(claims);
    }
  }).pipe(Effect.scoped),
);

it.live('never fails the sign-in over a failed claim, and prices nobody as a company Party no longer holds', () =>
  Effect.gen(function* failures() {
    const broken = yield* inWorld({ byEmail: company, claim: 'UNAVAILABLE' });
    yield* broken.signIn('one');
    expect(yield* broken.companyOf('one')).toEqual({ state: 'NONE' });
    const gone = yield* inWorld({ byCounterparty: unmatched('NONE'), byEmail: company, held: true });
    expect(yield* gone.companyOf('one')).toEqual({ state: 'UNUSABLE' });
  }).pipe(Effect.scoped),
);
