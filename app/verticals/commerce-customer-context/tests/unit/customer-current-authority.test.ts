import { randomUUID } from 'node:crypto';

import { GatewayAssertionRedemptionService, ReadRuntime, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { preserveSystemPrincipalContextTrust } from '@app/core-runtime/auth/system-principal-context-provenance';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeTestBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import type { AccessDecision } from '@app/core-runtime/access/decision/contract';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import {
  bindGatewayPrincipalVerifier,
  makeGatewayPrincipalVerifierLayer,
} from '@app/gateway-principal-verifier/server';
import { ExternalIdentityForbiddenProblemSchema } from '@app/shared-contracts/external-identity';
import { ExternalIdentityClient } from '@app/shared-contracts/server/external-identity-client';
import type { ExternalIdentityClientPort } from '@app/shared-contracts/server/external-identity-client';
import { Context, Clock, ConfigProvider, Effect, Layer, Redacted, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { CommerceAuthenticationNamespaceRegistryLive } from '../../api/portal-auth/authentication-namespace-registry.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import { CommerceCoreIdentityClientConfig } from '../../api/portal-auth/provider/core-identity-client-config.ts';
import { makeCommerceTenantWorkloadCredentials } from '../../api/tenant-workload-credentials.ts';
import {
  CommerceCustomerAuthority,
  commerceCustomerAuthorityLive,
  CustomerAuthorityRejected,
  CustomerAuthorityUnavailable,
} from '../../api/portal-auth/session/customer-authority.ts';
import type { CustomerAuthorityInput } from '../../api/portal-auth/session/customer-authority.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from '../../src/enrollment/orchestration/owner-transition-production.ts';
import type { EnrollmentAttemptScopedRoutineInvoker } from '../../src/enrollment/attempts/attempt-persistence.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { RETAIL_PORTAL_PERMISSION_CODES } from '../../shared/domain/profile-contracts.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const principalId = '30000000-0000-4000-8000-000000000001';
const authBindingId = '40000000-0000-4000-8000-000000000001';
const partyId = '50000000-0000-4000-8000-000000000001';
const profileId = '60000000-0000-4000-8000-000000000001';
const otherId = '70000000-0000-4000-8000-000000000001';
const bindingId = '80000000-0000-4000-8000-000000000001';
const at = '2026-11-07T10:00:00.000Z';
const issuer = 'https://customer-authority-test.invalid';
const input: CustomerAuthorityInput = {
  legalEntityId,
  permission: 'retail.profile.read',
  providerSubjectId: 'provider-owned-subject',
  sessionCredential: Redacted.make('commerce-portal.session_token=native-session-token'),
  sessionRef: `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:native-session`,
  tenantId,
};
const unused = () => Effect.die('Unexpected mutation or legacy authority lookup');
const retainedAccount = { authBindingId, principalId, tenantId };
const actor = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId,
  authContextRef: input.sessionRef,
  authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  legalEntityId,
  principalId,
  tenantId,
});

interface CustomerAuthorityFixtureState {
  /** The composition of each next load, in order; the last one stays. */
  activeSnapshots: Effect.Success<ReturnType<typeof makeApplicationCompositionSnapshotFixture>>[];
  actor: typeof actor;
  authorizationState: string;
  bindingPrincipal: string;
  bindingProfile: string;
  bindingState: string;
  coreDenied: boolean;
  gate: AccessDecision['outcome'];
  invalidSignature: boolean;
  malformedBinding: boolean;
  permissionRevoked: boolean;
  retained: boolean;
  retainedAccount: typeof retainedAccount;
  revision: string;
}

const harness = Effect.fnUntraced(function* authorityHarness() {
  yield* TestClock.setTime(Date.parse('2026-11-25T10:00:00.000Z'));
  const snapshot = yield* makeApplicationCompositionSnapshotFixture(
    ['commerce-customer-context'],
    ultramodernApiMarker.buildMarker,
  );
  const pair = yield* Effect.promise(() => generateKeyPair('EdDSA'));
  const jwk = yield* Effect.promise(() => exportJWK(pair.publicKey));
  const environment = {
    ONTOS_GATEWAY_ISSUER: issuer,
    ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [{ ...jwk, alg: 'EdDSA', kid: 'customer-test', use: 'sig' }] }),
  };
  const state: CustomerAuthorityFixtureState = {
    activeSnapshots: [snapshot],
    actor,
    authorizationState: 'ACTIVE',
    bindingPrincipal: principalId,
    bindingProfile: profileId,
    bindingState: 'ACTIVE',
    coreDenied: false,
    gate: 'ALLOWED',
    invalidSignature: false,
    malformedBinding: false,
    permissionRevoked: false,
    retained: true,
    retainedAccount,
    revision: snapshot.composition.revision,
  };
  const sign = () =>
    Effect.gen(function* signAssertion() {
      const epoch = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      return yield* Effect.promise(() =>
        new SignJWT({
          compositionRevision: state.revision,
          principal: state.actor,
          targetBuildMarker: ultramodernApiMarker.buildMarker,
          ver: 2,
        })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'customer-test', typ: 'JWT' })
          .setIssuer(issuer)
          .setAudience('commerce-customer-context')
          .setSubject(state.actor.principalId)
          .setIssuedAt(epoch)
          .setExpirationTime(epoch + 300)
          .setJti(randomUUID())
          .sign(pair.privateKey),
      );
    });
  const principal = yield* bindGatewayPrincipalVerifier('commerce-customer-context', ultramodernApiMarker)
    .verifyAndRedeem(Redacted.make(`Bearer ${yield* sign()}`), {
      environment,
      redemption: { consume: () => Effect.void },
    })
    .pipe(
      Effect.provideService(
        ActiveApplicationCompositionService,
        makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      ),
    );
  const ownerSql: string[] = [];
  const observedReads: unknown[][] = [];
  const correlations: string[] = [];
  const gatewayRequests: unknown[] = [];
  const redeemed: string[] = [];
  const gate = makeTestBoundAccessGate({
    get defaultAnswer(): Pick<AccessDecision, 'outcome'> {
      return { outcome: state.gate };
    },
  });
  const runtime = yield* makeReadTestHarness({
    access: 'allowed',
    accessDecision: gate.bound,
    compositionRevision: snapshot.composition.revision,
    databaseIdentities: defineDatabaseIdentityEnrollment([
      {
        moduleKey: 'commerce.customer-context',
        policyPrefix: 'customer_authority_test',
        request: {
          cloudflareHyperdrive: null,
          gatewayScopeAudiences: ['commerce-customer-context'],
          handlesBearerAssertions: true,
          id: 'ccc_authority_test',
          ownerModuleKey: 'commerce.customer-context',
          registersGatewayScopeGrants: false,
          role: 'ccc_authority_test',
          runsActions: false,
          scopeAuthority: 'gateway_grant',
          urlKey: 'CCC_AUTHORITY_TEST_DATABASE_URL',
        },
        schemas: ['commerce_customer_context'],
        worker: {
          cloudflareHyperdrive: null,
          gatewayScopeAudiences: [],
          handlesBearerAssertions: false,
          id: 'ccc_authority_test_worker',
          ownerModuleKey: 'commerce.customer-context',
          registersGatewayScopeGrants: false,
          role: 'ccc_authority_test_worker',
          runsActions: false,
          scopeAuthority: 'session_setting',
          urlKey: 'CCC_AUTHORITY_TEST_WORKER_DATABASE_URL',
        },
      },
    ]),
    executeOwnerQuery: ({ params, sql }) =>
      Effect.gen(function* query() {
        expect(params).toContain(principalId);
        ownerSql.push(sql);
        if (sql.includes('read_retail_access_snapshot')) {
          return [
            {
              outcome: 'RETAIL_PRINCIPAL_BOUND',
              payload: {
                binding: {
                  outcome: 'BINDING_AVAILABLE',
                  payload: state.malformedBinding
                    ? {}
                    : {
                        actionInvocationId: '90000000-0000-4000-8000-000000000001',
                        actorPrincipalId: principalId,
                        authorizationOperation: 'grant',
                        authorizationState: state.authorizationState,
                        bindingId,
                        createdAt: at,
                        enrollmentEvidenceRef: 'enrollment-proof',
                        // The binding holds every Retail Portal code; the Read decides the requested one.
                        grantedPermissions: state.permissionRevoked
                          ? ['retail.history.read']
                          : RETAIL_PORTAL_PERMISSION_CODES,
                        principalId: state.bindingPrincipal,
                        profileId: state.bindingProfile,
                        reason: 'Enrollment',
                        revision: 1,
                        revokedAt: null,
                        state: state.bindingState,
                        updatedAt: at,
                      },
                },
                bindingId,
                observedAt: at,
                profileId,
                revision: 1,
              },
            },
          ];
        }
        return yield* Effect.die(`Unexpected owner SQL: ${sql}`);
      }),
    operationTime: new Date(at),
    ownerAuthorizationDecision: 'allowed',
    ownerRegistration: commerceCustomerContextRegistration,
    scope: preserveSystemPrincipalContextTrust(principal, { ...principal, correlationId: 'customer-authority-native' }),
  }).pipe(Effect.provideContext(yield* Layer.build(commercePortalAuthPlatformCryptoLive)));
  const invoke: EnrollmentAttemptScopedRoutineInvoker['invoke'] = (routine, values) =>
    Effect.gen(function* invokeProgram() {
      expect(routine.name).toBe('read_retail_enrollment_account_party');
      observedReads.push([...values]);
      const exact =
        values.at(0) === input.providerSubjectId &&
        values.at(1) === state.retainedAccount.principalId &&
        values.at(2) === state.retainedAccount.authBindingId &&
        state.retainedAccount.tenantId === tenantId;
      return yield* Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(
        state.retained && exact ? [{ party_id: partyId, profile_id: profileId }] : [],
      ).pipe(Effect.orDie);
    });
  const client: ExternalIdentityClientPort = {
    activatePrincipalBinding: unused,
    changePrincipalBindingStatus: unused,
    issueExternalGatewayContext: (request, options) =>
      Effect.gen(function* issueContext() {
        gatewayRequests.push(request);
        if (options?.requestCorrelation !== undefined) {
          correlations.push(options.requestCorrelation);
        }
        if (state.coreDenied) {
          return yield* Schema.decodeUnknownEffect(ExternalIdentityForbiddenProblemSchema)({
            _tag: 'ExternalIdentityForbiddenProblem',
            detail: 'Current identity refused',
            status: 403,
            title: 'Forbidden',
            type: 'https://ontos.dev/problems/external-identity-forbidden',
          }).pipe(Effect.orDie, Effect.flatMap(Effect.fail));
        }
        return {
          apiBaseUrl: '/commerce-customer-context-api',
          compositionRevision: state.revision,
          expiresAt: 300,
          token: state.invalidSignature ? 'not-a-signed-assertion' : yield* sign(),
        };
      }),
    readPrincipalBinding: unused,
    reservePrincipalBinding: unused,
    // Core's signed context already proves the binding; a second Core call for the same fact is a defect.
    resolveExternalSubject: unused,
  };
  const dependencies = Layer.mergeAll(
    commercePortalAuthPlatformCryptoLive,
    CommerceAuthenticationNamespaceRegistryLive,
    makeGatewayPrincipalVerifierLayer(ConfigProvider.fromUnknown(environment)),
    Layer.succeed(GatewayAssertionRedemptionService, {
      consume: ({ jti }) =>
        Effect.sync(() => {
          redeemed.push(jti);
        }),
    }),
    Layer.succeed(ReadRuntime, runtime.runtime),
    Layer.succeed(ExternalIdentityClient, client),
    Layer.succeed(CommerceCoreIdentityClientConfig, {
      baseUrl: 'https://core.example.test',
      credentials: makeCommerceTenantWorkloadCredentials({
        [tenantId]: {
          coreIdentityApiKey: Redacted.make('test-only-workload-credential'),
          gatewayApiKey: Redacted.make('test-only-gateway-credential'),
        },
      }),
    }),
    Layer.succeed(
      ActiveApplicationCompositionService,
      makeActiveApplicationCompositionService(
        Effect.sync(
          () =>
            (state.activeSnapshots.length > 1 ? state.activeSnapshots.shift() : undefined) ??
            state.activeSnapshots[0] ??
            snapshot,
        ),
      ),
    ),
    Layer.succeed(CommerceEnrollmentOwnerTransactionRunner, {
      run: (scope, operation) => {
        expect(scope).toMatchObject({ legalEntityId, tenantId });
        return operation({ invoke });
      },
      runWorker: unused,
    }),
  );
  const services = yield* Layer.build(commerceCustomerAuthorityLive.pipe(Layer.provideMerge(dependencies)));
  return {
    authority: Context.get(services, CommerceCustomerAuthority),
    correlations,
    gate,
    gatewayRequests,
    observedReads,
    ownerSql,
    redeemed,
    runtime,
    services,
    snapshot,
    state,
  };
});

it.effect('redeems a real customer assertion and runs the original registered retail access Read', () =>
  Effect.gen(function* exactSubject() {
    const h = yield* harness();

    const { authority, services } = h;
    expect(yield* authority.admit(input).pipe(Effect.provideContext(services))).toMatchObject({
      authBindingId,
      partyId,
      principal: actor,
      principalId,
      profileId,
    });
    expect(h.gatewayRequests).toEqual([
      {
        audience: 'commerce-customer-context',
        authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
        authenticationRef: input.sessionRef,
        compositionRevision: h.snapshot.composition.revision,
        legalEntityId,
        providerSubjectId: input.providerSubjectId,
        sessionCredential: input.sessionCredential,
        subjectType: 'user',
      },
    ]);
    expect(h.observedReads).toEqual([[input.providerSubjectId, principalId, authBindingId]]);
    expect(h.ownerSql).toHaveLength(1);
    expect(h.redeemed).toHaveLength(1);
    expect(h.runtime.snapshot().evidenceWrites).toBeGreaterThan(0);
    yield* authority.admit({ ...input, permission: 'retail.consent.manage' }).pipe(Effect.provideContext(services));
    expect(h.redeemed).toHaveLength(2);
    expect(new Set(h.redeemed).size).toBe(2);
    expect(new Set(h.correlations).size).toBe(2);
  }),
);

it.effect('joins the reads of one page to the running admission and keeps no finished one', () =>
  Effect.gen(function* joinedAdmission() {
    const h = yield* harness();
    const admit = (over: Partial<CustomerAuthorityInput> = {}) =>
      h.authority.admit({ ...input, ...over }).pipe(Effect.provideContext(h.services));
    const together = (over: Partial<CustomerAuthorityInput>) =>
      Effect.all([admit(), admit(over)], { concurrency: 'unbounded' });

    yield* together({});
    expect(h.redeemed).toHaveLength(1);
    // Another credential never joins, and neither does a change.
    yield* together({ sessionCredential: Redacted.make('commerce-portal.session_token=another-session-token') });
    expect(h.redeemed).toHaveLength(3);
    yield* Effect.all(
      [admit({ permission: 'retail.address_book.manage' }), admit({ permission: 'retail.address_book.manage' })],
      { concurrency: 'unbounded' },
    );
    expect(h.redeemed).toHaveLength(5);
    yield* admit();
    expect(h.redeemed).toHaveLength(6);
  }),
);

type HarnessState = Effect.Success<ReturnType<typeof harness>>['state'];
const negatives = {
  'assertion-binding': (s: HarnessState) => {
    s.actor = Schema.decodeSync(TrustedPrincipalContextSchema)({ ...actor, authBindingId: otherId });
  },
  'assertion-company': (s: HarnessState) => {
    s.actor = Schema.decodeSync(TrustedPrincipalContextSchema)({ ...actor, legalEntityId: otherId });
  },
  'assertion-principal': (s: HarnessState) => {
    s.actor = Schema.decodeSync(TrustedPrincipalContextSchema)({ ...actor, principalId: otherId });
  },
  'assertion-session': (s: HarnessState) => {
    s.actor = Schema.decodeSync(TrustedPrincipalContextSchema)({ ...actor, authContextRef: 'foreign-session' });
  },
  'assertion-tenant': (s: HarnessState) => {
    s.actor = Schema.decodeSync(TrustedPrincipalContextSchema)({ ...actor, tenantId: otherId });
  },
  'binding-revoked': (s: HarnessState) => {
    s.coreDenied = true;
  },
  'foreign-profile': (s: HarnessState) => {
    s.bindingProfile = otherId;
  },
  'gate-denied': (s: HarnessState) => {
    s.gate = 'DENIED';
  },
  'gate-unavailable': (s: HarnessState) => {
    s.gate = 'UNAVAILABLE';
  },
  'identity-binding': (s: HarnessState) => {
    s.retainedAccount = { ...retainedAccount, authBindingId: otherId };
  },
  'identity-principal': (s: HarnessState) => {
    s.retainedAccount = { ...retainedAccount, principalId: otherId };
  },
  'identity-tenant': (s: HarnessState) => {
    s.retainedAccount = { ...retainedAccount, tenantId: otherId };
  },
  'invalid-signature': (s: HarnessState) => {
    s.invalidSignature = true;
  },
  'malformed-binding': (s: HarnessState) => {
    s.malformedBinding = true;
  },
  'owner-authorization-revoked': (s: HarnessState) => {
    s.authorizationState = 'REVOKED';
  },
  'owner-binding-revoked': (s: HarnessState) => {
    s.bindingState = 'REVOKED';
  },
  'permission-revoked': (s: HarnessState) => {
    s.permissionRevoked = true;
  },
  'principal-disabled': (s: HarnessState) => {
    s.coreDenied = true;
  },
  'retained-removed': (s: HarnessState) => {
    s.retained = false;
  },
  'stale-composition': (s: HarnessState) => {
    s.revision = 'b'.repeat(64);
  },
  'unrelated-principal': (s: HarnessState) => {
    s.bindingPrincipal = otherId;
  },
};
for (const [reason, change] of Object.entries(negatives)) {
  it.effect(`fails closed after current admission changes: ${reason}`, () =>
    Effect.gen(function* currentNegative() {
      const h = yield* harness();

      const { authority, services } = h;
      yield* authority.admit(input).pipe(Effect.provideContext(services));
      change(h.state);
      const refused = yield* authority.admit(input).pipe(Effect.provideContext(services), Effect.result);
      expect(Result.isFailure(refused)).toBe(true);
      if (Result.isFailure(refused)) {
        expect(
          Schema.is(
            reason === 'malformed-binding' || reason === 'gate-unavailable'
              ? CustomerAuthorityUnavailable
              : CustomerAuthorityRejected,
          )(refused.failure),
        ).toBe(true);
      }
    }),
  );
}

// The context schema lets no `session` name an impersonator or a delegator, so these are the forms Core can sign.
const oauthGrantRef = `oauth-grant:${otherId}`;
it.effect.each([
  {
    changes: { authMethod: 'support_impersonation', impersonatedByPrincipalId: otherId },
    name: 'support impersonation',
    sessionRef: input.sessionRef,
  },
  {
    changes: {
      authContextRef: oauthGrantRef,
      authMethod: 'oauth_connection',
      connection: {
        clientId: 'agent-client',
        clientName: 'Agent',
        grantId: otherId,
        modules: 'all',
        writePolicy: 'read_only',
      },
      delegatedByPrincipalId: otherId,
    },
    name: 'a delegated connection',
    // The same reference on both sides leaves only the delegation to refuse.
    sessionRef: oauthGrantRef,
  },
])('refuses validly signed $name before any owner read', ({ changes, sessionRef }) =>
  Effect.gen(function* actingForAnother() {
    const h = yield* harness();
    h.state.actor = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({ ...actor, ...changes });
    const refused = yield* h.authority
      .admit({ ...input, sessionRef })
      .pipe(Effect.provideContext(h.services), Effect.flip);
    expect(Schema.is(CustomerAuthorityRejected)(refused)).toBe(true);
    expect(h.redeemed).toHaveLength(1);
    expect(h.observedReads).toEqual([]);
    expect(h.ownerSql).toEqual([]);
  }),
);

it.effect('refuses a context validly signed for another revision than the admission started with', () =>
  Effect.gen(function* changedSignedRevision() {
    const h = yield* harness();
    const next = yield* makeApplicationCompositionSnapshotFixture(
      ['commerce-customer-context', 'pricing'],
      ultramodernApiMarker.buildMarker,
    );
    expect(next.composition.revision).not.toBe(h.snapshot.composition.revision);
    // The release changes while Core signs: the assertion is valid for the new release, not for this admission.
    h.state.activeSnapshots = [h.snapshot, next];
    h.state.revision = next.composition.revision;
    const refused = yield* h.authority.admit(input).pipe(Effect.provideContext(h.services), Effect.flip);
    expect(Schema.is(CustomerAuthorityRejected)(refused)).toBe(true);
    expect(h.redeemed).toHaveLength(1);
    expect(h.observedReads).toEqual([]);
    expect(h.ownerSql).toEqual([]);
  }),
);
