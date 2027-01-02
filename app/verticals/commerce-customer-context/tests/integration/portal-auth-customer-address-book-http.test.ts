import { CommerceEnrollmentOwnerTransactionRunner } from '../../src/enrollment/orchestration/owner-transition-production.ts';
import { CUSTOMER_OPERATION_HEADER } from '@app/commerce-customer-context-contracts/portal-session';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import {
  ActiveApplicationCompositionService,
  ActionRuntime,
  ReadPermissionDenied,
  ReadRuntime,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { ActionRuntimeService, ReadRuntimeService } from '@app/core-runtime';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import {
  bindGatewayPrincipalVerifier,
  makeGatewayPrincipalVerifierLayer,
} from '@app/gateway-principal-verifier/server';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { Clock, ConfigProvider, Effect, Layer, Match, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { AccessPortalProjection } from '@app/core-runtime/access/portal';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';

import { PrincipalEligibility } from '../../../../packages/core-runtime/src/index.ts';
import { CounterpartyInvitationProofSealer } from '../../shared/domain/access-port.ts';
import { CommercePortalAuthVerifiedAddressService } from '../../src/portal-auth/persistence/portal-auth-verified-address.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import { CommercePortalAuthConfig } from '../../api/portal-auth/provider/config-service.ts';
import { COMMERCE_PORTAL_AUTH_POLICY } from '../../api/portal-auth/provider/config.ts';
import type { CommercePortalAuthConfigValue } from '../../api/portal-auth/provider/config.ts';
import {
  CommerceCustomerAuthority,
  CustomerAuthorityRejected,
} from '../../api/portal-auth/session/customer-authority.ts';
import type { CustomerAuthorityInput } from '../../api/portal-auth/session/customer-authority.ts';
import { CommercePortalAuthSessionEvidenceRejected } from '../../api/portal-auth/session/errors.ts';
import { portalAuthSessionApiLive } from '../../api/portal-auth/session/http.ts';
import type { CustomerOwnPortalScope } from '../../api/portal-auth/session/own-customer-principal.ts';
import { CommerceSessionCompany } from '../../api/portal-auth/session/session-company.ts';
import type { SessionCompany } from '../../api/portal-auth/session/session-company.ts';
import {
  StaffImpersonationViewSchema,
  staffImpersonationSessionId,
} from '../../shared/domain/customer-impersonation.ts';
import { StaffServingShopLive } from '../../api/portal-auth/session/staff-serving-shop.ts';
import { StaffImpersonations } from '../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import type { StaffShop } from '../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import { StaffStanding } from '../../src/portal-auth/impersonation/staff-standing-service.ts';
import { CommercePortalAuthService } from '../../api/portal-auth/session/auth-service.ts';
import { CommercePortalAuthSessionLifecycle } from '../../api/portal-auth/session/lifecycle.ts';
import type { CommercePortalAuthSessionLifecycleService } from '../../api/portal-auth/session/lifecycle.ts';
import { CommercePortalAuthProviderSubjectIdSchema } from '../../api/portal-auth/session/contracts.ts';
import { CommercePortalAuthRecoveryRateLimitService } from '../../api/portal-auth/rate-limit-service.ts';
import {
  COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  CommerceSessionReferenceSchema,
} from '../../shared/portal-auth-contracts.ts';
import { EnrollmentResourceIdSchema } from '../../shared/enrollment-contracts.ts';
import { CommercePortalAuthSessionApi } from '../../shared/portal-auth/session-api.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { CommercePortalAuthAudit, unauditedCommercePortalAuthRecorder } from '../../src/portal-auth/audit/audit.ts';
import { jsonBody } from '../support/response.ts';

const origin = 'https://address-book.portal.test';
const tenantId = '00000000-0000-4000-8000-000000000001';
const legalEntityId = '00000000-0000-4000-8000-000000000002';
const customerPrincipalId = '00000000-0000-4000-8000-000000000003';
const customerBindingId = '00000000-0000-4000-8000-000000000004';
const profileId = '00000000-0000-4000-8000-000000000005';
const partyId = Schema.decodeUnknownSync(EnrollmentResourceIdSchema)('00000000-0000-4000-8000-000000000006');
const workloadPrincipalId = '00000000-0000-4000-8000-000000000007';
const workloadBindingId = '00000000-0000-4000-8000-000000000008';
const profile = {
  kind: 'RETAIL',
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
} as const;
const addressRef = {
  moduleId: 'commerce.customer-context',
  resourceId: 'own-address',
  resourceType: 'commerce.customer-context.saved-address',
  tenantId,
} as const;
const address = {
  label: 'Doručení',
  lifecycle: 'ACTIVE',
  origin: {
    kind: 'COMMERCE_ONLY',
    postalAddress: {
      addressLine1: 'Ulice 1',
      addressLine2: 'Patro 2',
      city: 'Praha',
      countryCode: 'CZ',
      postalCode: '11000',
      region: 'Praha',
    },
  },
  profile,
  purposes: ['DELIVERY'],
  revision: 1,
  savedAddressRef: addressRef,
};
const defaults = { delivery: addressRef, profile, revision: 1 };
const configuration: CommercePortalAuthConfigValue = {
  baseUrl: origin,
  connectionString: Redacted.make('postgres://unused.invalid/unused'),
  nodeEnvironment: 'test',
  policy: COMMERCE_PORTAL_AUTH_POLICY,
  secret: Redacted.make('s'.repeat(64)),
  secureCookies: true,
  trustedOrigins: [origin],
  trustedProxies: [],
  versionedSecrets: [],
};
const FixtureModeSchema = Schema.Literals([
  'admitted',
  'staff',
  'no-session',
  'unverified',
  'denied',
  'address-book-revoked',
]);
type Mode = typeof FixtureModeSchema.Type;
const epochMillis = Date.parse('2026-01-01T00:00:00Z');
const gatewayClock: Clock.Clock = {
  currentTimeMillis: Effect.succeed(epochMillis),
  currentTimeMillisUnsafe: () => epochMillis,
  currentTimeNanos: Effect.succeed(BigInt(epochMillis) * 1_000_000n),
  currentTimeNanosUnsafe: () => BigInt(epochMillis) * 1_000_000n,
  monotonicTimeNanos: Effect.succeed(BigInt(epochMillis) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(epochMillis) * 1_000_000n,
  sleep: () => Effect.never,
};

const signedFixtureCustomer = Effect.fn('AddressBookFixture.signedCustomer')(function* signedCustomer(
  input: CustomerAuthorityInput,
  compositionRevision: string,
  privateKey: Parameters<SignJWT['sign']>[0],
  issuer: string,
  now: number,
) {
  const token = yield* Effect.promise(() =>
    new SignJWT({
      compositionRevision,
      principal: {
        authBindingId: customerBindingId,
        authContextRef: input.sessionRef,
        authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'session',
        legalEntityId,
        principalId: customerPrincipalId,
        tenantId,
      },
      targetBuildMarker: ultramodernApiMarker.buildMarker,
      ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'address-book-test', typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience('commerce-customer-context')
      .setSubject(customerPrincipalId)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .setJti('00000000-0000-4000-8000-000000000010')
      .sign(privateKey),
  );
  const principal = yield* bindGatewayPrincipalVerifier('commerce-customer-context', ultramodernApiMarker)
    .verifyAndRedeem(Redacted.make(`Bearer ${token}`), { redemption: { consume: () => Effect.void } })
    .pipe(Effect.orDie);
  return {
    authBindingId: customerBindingId,
    partyId,
    principal,
    principalId: customerPrincipalId,
    profileId,
  };
});

const signInPath = '/sign-in/email';
const accountPath = '/customer-account';
/** The correlation the edge sends with the request. */
const requestCorrelation = '00000000-0000-4000-8000-0000000000c0';
const impersonation = Schema.decodeUnknownSync(Schema.toType(StaffImpersonationViewSchema))({
  expiresAt: new Date('2099-01-01T00:00:00Z'),
  impersonationId: '00000000-0000-4000-8000-000000000011',
  staffName: 'Eva Obsluha',
  staffPrincipalId: '00000000-0000-4000-8000-000000000012',
  testOrders: true,
});
const grantedCompany = {
  company: {
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: '00000000-0000-4000-8000-000000000013',
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    name: 'Testovací firma s.r.o.',
    partyRef: {
      moduleId: 'party.registry',
      resourceId: '00000000-0000-4000-8000-000000000014',
      resourceType: 'party.registry.party',
      tenantId,
    },
    permissions: ['counterparty.profile.read'],
    profileRef: {
      moduleId: 'commerce.customer-context',
      resourceId: '00000000-0000-4000-8000-000000000015',
      resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
      tenantId,
    },
  },
  state: 'COMPANY',
} as const satisfies SessionCompany;
const makeFixture = (
  mode: Mode,
  write?: { readonly body: unknown; readonly origin?: string },
  path = '/customer-address-book',
) =>
  Effect.gen(function* addressBookTransportFixture() {
    // The real provider stays entirely in memory and never has an e-mail dispatcher.
    const realm = betterAuth({
      advanced: {
        cookiePrefix: COMMERCE_PORTAL_AUTH_POLICY.cookie.namePrefix,
        database: {
          generateId: ({ model }) =>
            mode === 'staff' && model === 'session' ? staffImpersonationSessionId('opaque') : randomUUID(),
        },
      },
      baseURL: origin,
      database: memoryAdapter({ account: [], session: [], user: [], verification: [] }),
      emailAndPassword: { enabled: true },
      secret: 'offline-only-realm-secret'.repeat(3),
      session: { updateAge: 0 },
      trustedOrigins: [origin],
    });
    const signedUp = yield* Effect.promise(() =>
      realm.api.signUpEmail({
        body: { email: 'owner@example.test', name: 'Address Owner', password: 'offline-password'.repeat(2) },
        headers: new Headers({ origin }),
        returnHeaders: true,
      }),
    );
    const providerSubjectId = yield* Schema.decodeUnknownEffect(CommercePortalAuthProviderSubjectIdSchema)(
      signedUp.response.user.id,
    );
    const cookie = signedUp.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    expect(cookie.length).toBeGreaterThan(0);
    const signedInRef = 'better-auth-session:ontos.commerce.portal.better-auth.v1:signed-in';
    let evidenceCalls = 0;
    const authorityCalls: CustomerAuthorityInput[] = [];
    const reads: {
      readonly input: unknown;
      readonly principal: unknown;
      readonly readKey: string;
      readonly transport: Parameters<ReadRuntimeService['runRead']>[0]['transport'];
    }[] = [];
    const lifecycle: CommercePortalAuthSessionLifecycleService = {
      disableAccount: () => Effect.die('GET must not disable an account'),
      evidenceForSession: (input) => {
        evidenceCalls += 1;
        expect(input.expectedProviderSubjectId).toBe(providerSubjectId);
        if (mode === 'unverified') {
          return Effect.fail(
            new CommercePortalAuthSessionEvidenceRejected({
              reason: 'Commerce portal session is expired or unverified',
            }),
          );
        }
        return Effect.succeed({
          assurance: 'password' as const,
          authenticatedAt: new Date('2026-01-01T00:00:00Z'),
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          createdAt: new Date('2026-01-01T00:00:00Z'),
          expiresAt: new Date('2099-01-01T00:00:00Z'),
          observedAt: new Date('2026-01-01T00:00:01Z'),
          policyVersion: COMMERCE_PORTAL_AUTH_POLICY.policyVersion,
          providerSubjectId,
          sessionRef: Schema.decodeUnknownSync(CommerceSessionReferenceSchema)(input.sessionRef),
          subjectType: 'user' as const,
          updatedAt: new Date('2026-01-01T00:00:00Z'),
        });
      },
      refresh: () => Effect.die('GET must not refresh'),
      revoke: () => Effect.die('GET must not revoke'),
      revokeAll: () => Effect.die('GET must not revoke sessions'),
      revokeUnaudited: () => Effect.die('GET must not revoke sessions'),
      rotateIdentifierForCookie: () => Effect.die('GET must not rotate'),
      signIn: () =>
        path === signInPath
          ? lifecycle
              .evidenceForSession({ expectedProviderSubjectId: providerSubjectId, sessionRef: signedInRef })
              .pipe(
                Effect.map((session) => ({
                  outcome: { outcome: 'SESSION_CREATED' as const, session },
                  setCookieHeaders: signedUp.headers.getSetCookie(),
                })),
                Effect.orDie,
              )
          : Effect.die('GET must not sign in'),
      signOut: () => Effect.die('GET must not sign out'),
    };
    const runtime: ReadRuntimeService = {
      runRead: (input) => {
        reads.push({
          input: input.input,
          principal: input.principal,
          readKey: input.registration.descriptor.readKey,
          transport: input.transport,
        });
        if (mode === 'address-book-revoked') {
          return Effect.fail(
            new ReadPermissionDenied({
              code: 'read_permission_denied',
              reason: 'The owner-local authorization state denies this Read',
            }),
          );
        }
        const result = input.registration.descriptor.readKey.endsWith('saved-address-list')
          ? { addresses: [address] }
          : { defaults };
        return Schema.decodeUnknownEffect(input.registration.descriptor.resultSchema)(result).pipe(Effect.orDie);
      },
    };

    // Real signed gateway verification, with only ephemeral test keys and explicit in-memory configuration.
    const snapshot = yield* makeApplicationCompositionSnapshotFixture(
      [ultramodernApiMarker.appId],
      ultramodernApiMarker.buildMarker,
    ).pipe(Effect.provideService(Clock.Clock, gatewayClock));
    const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
    const publicJwk = {
      ...(yield* Effect.promise(() => exportJWK(publicKey))),
      alg: 'EdDSA',
      kid: 'address-book-test',
      use: 'sig',
    };
    const issuer = 'https://gateway.address-book.test';
    const now = Math.floor(epochMillis / 1000);
    const assertion = yield* Effect.promise(() =>
      new SignJWT({
        compositionRevision: snapshot.composition.revision,
        principal: {
          authBindingId: workloadBindingId,
          authContextRef: 'gateway-api-key:address-book',
          authenticationNamespaceId: 'ontos.staff.gateway-api-key.v1',
          authMethod: 'api_key',
          legalEntityId,
          principalId: workloadPrincipalId,
          tenantId,
          trustedStorefrontId: 'akros-storefront',
        },
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: 'address-book-test', typ: 'JWT' })
        .setIssuer(issuer)
        .setAudience('commerce-customer-context')
        .setSubject(workloadPrincipalId)
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
        .setJti('00000000-0000-4000-8000-000000000009')
        .sign(privateKey),
    );
    const authority: CommerceCustomerAuthority['Service'] = {
      admit: (input) => {
        authorityCalls.push(input);
        return mode === 'denied'
          ? Effect.fail(new CustomerAuthorityRejected())
          : signedFixtureCustomer(input, snapshot.composition.revision, privateKey, issuer, now);
      },
    };
    const actions: {
      readonly key: string;
      readonly payload: unknown;
      readonly principal: unknown;
      readonly transport: unknown;
    }[] = [];
    const actionRuntime: ActionRuntimeService = {
      resolveActionCommit: () => Effect.die('Unexpected Action commit lookup'),
      resolveActionExecution: () => Effect.die('Unexpected Action invocation lookup'),
      runAction: (input) => {
        const key = input.registration.descriptor.actionKey;
        actions.push({ key, payload: input.payload, principal: input.principal, transport: input.transport });
        const result = Match.value(key).pipe(
          Match.when('commerce.customer-context.add-saved-address', () => ({ address, outcome: 'ADDED' })),
          Match.when('commerce.customer-context.update-saved-address', () => ({
            address,
            clearedDefaults: [],
            outcome: 'UPDATED',
          })),
          Match.orElse(() => ({
            address: { ...address, lifecycle: 'REMOVED' },
            clearedDefaults: [],
            outcome: 'REMOVED',
          })),
        );
        return Schema.decodeUnknownEffect(input.registration.descriptor.resultSchema)(result).pipe(Effect.orDie);
      },
    };
    const claimed: CustomerOwnPortalScope[] = [];
    const companyAsked: CustomerOwnPortalScope[] = [];
    const claimedAfterEnrollment: CustomerOwnPortalScope[] = [];
    const staffShops: StaffShop[] = [];
    const staffCorrelations: (string | undefined)[] = [];
    const staffOperations: string[] = [];
    const services = Layer.mergeAll(
      // The claim's own services; the scripted company service never reaches them.
      Layer.mock(AccessPortalProjection, {}),
      Layer.mock(CommercePortalAuthVerifiedAddressService, {}),
      Layer.mock(CounterpartyInvitationProofSealer, {}),
      Layer.mock(PrincipalEligibility, {}),
      Layer.mock(StaffImpersonations, {
        held: (sessionId, shop) =>
          Effect.sync(() => {
            staffShops.push(shop);
            return Option.some({
              basis: {
                ...shop,
                sessionId,
                staffPrincipalId: impersonation.staffPrincipalId,
                staffSessionRef: 'better-auth-session:staff-sign-in',
                startedAt: new Date(epochMillis),
              },
              view: impersonation,
            });
          }),
        recordOperation: ({ coreRequestRef, operation }) =>
          Effect.sync(() => {
            staffCorrelations.push(coreRequestRef);
            staffOperations.push(operation);
          }),
      }),
      Layer.succeed(StaffStanding, { of: () => Effect.succeed('STANDING') }),
      Layer.mock(CommerceSessionCompany, {
        claimAfterEnrollment: (scope) =>
          Effect.sync(() => {
            claimedAfterEnrollment.push(scope);
          }),
        claimAtSignIn: (scope) =>
          Effect.sync(() => {
            claimed.push(scope);
          }),
        of: (scope) =>
          Effect.sync(() => {
            companyAsked.push(scope);
            return grantedCompany;
          }),
      }),
      Layer.succeed(ActionRuntime, actionRuntime),
      Layer.mock(CommerceEnrollmentOwnerTransactionRunner, {
        // The clock an assertion that is only read is judged by.
        runWorker: (operation) => operation(() => Effect.succeed([{ database_seconds: now }])),
      }),
      Layer.succeed(CommercePortalAuthService, { api: realm.api }),
      Layer.succeed(CommercePortalAuthSessionLifecycle, lifecycle),
      Layer.succeed(CommerceCustomerAuthority, authority),
      Layer.succeed(ReadRuntime, runtime),
      Layer.succeed(CommercePortalAuthConfig, configuration),
      Layer.succeed(CommercePortalAuthAudit, unauditedCommercePortalAuthRecorder),
      Layer.succeed(CommercePortalAuthRecoveryRateLimitService, {
        consume: () => (path === signInPath ? Effect.succeed(true) : Effect.die('GET must not spend a budget')),
      }),
      Layer.succeed(
        ActiveApplicationCompositionService,
        makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      ),
      Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
      // The Action runtime is scripted, so the address book's staff search writes never run.
      UnrecordedStaffWritersLive,
      makeGatewayPrincipalVerifierLayer(
        ConfigProvider.fromUnknown({
          ONTOS_GATEWAY_ISSUER: issuer,
          ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
        }),
      ),
      commercePortalAuthPlatformCryptoLive,
      HttpServer.layerServices,
      Layer.succeed(Clock.Clock, gatewayClock),
    );
    const handlerContext = yield* Layer.build(services);
    const api = HttpApi.make('CommerceCustomerContextApi').addHttpApi(CommercePortalAuthSessionApi);
    const layer = HttpApiBuilder.layer(api).pipe(
      Layer.provide(portalAuthSessionApiLive),
      // The shop of a staff session is proven by this very assertion, signed and verified for real.
      Layer.provide(StaffServingShopLive),
      Layer.provide(Layer.succeedContext(handlerContext)),
    );
    const app = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layer, { disableLogger: true })),
      (handler) => Effect.promise(handler.dispose.bind(handler)).pipe(Effect.orDie),
    );
    const headers = new Headers({
      authorization: `Bearer ${assertion}`,
      cookie: mode === 'no-session' || path === signInPath ? '' : cookie,
    });
    headers.set('x-correlation-id', requestCorrelation);
    if (path === accountPath) {
      headers.set(CUSTOMER_OPERATION_HEADER, 'account.read');
    }
    if (write !== undefined) {
      headers.set('content-type', 'application/json');
      headers.set('origin', write.origin ?? origin);
    }
    const request = new Request(`${origin}/api/portal-auth${path}`, {
      body: write === undefined ? null : JSON.stringify(write.body),
      headers,
      method: write === undefined ? 'GET' : 'POST',
    });
    const response = yield* Effect.promise(() => app.handler(request, handlerContext));
    return {
      actions,
      authorityCalls,
      claimed,
      claimedAfterEnrollment,
      companyAsked,
      evidenceCalls,
      providerSubjectId,
      reads,
      response,
      staffCorrelations,
      staffOperations,
      staffShops,
    };
  });

it.effect('composed address-book GET uses the admitted customer principal and exact generated owner reads', () =>
  Effect.scoped(
    Effect.gen(function* composedOwnAddressBook() {
      const f = yield* makeFixture('admitted');
      expect(f.response.status).toBe(200);
      expect(yield* jsonBody(f.response)).toEqual({ addresses: [address], defaults });
      expect(f.response.headers.get('cache-control')).toBe('no-store');
      expect(f.response.headers.getSetCookie()).toEqual([]);
      expect(f.evidenceCalls).toBe(1);
      expect(f.authorityCalls).toHaveLength(1);
      expect(f.authorityCalls[0]).toMatchObject({
        legalEntityId,
        permission: 'retail.profile.read',
        providerSubjectId: f.providerSubjectId,
        tenantId,
      });
      expect(f.reads.map((read) => read.readKey)).toEqual([
        'commerce.customer-context.api.saved-address-list',
        'commerce.customer-context.api.saved-address-defaults',
      ]);
      for (const read of f.reads) {
        expect(read.input).toEqual({ profile });
        expect(read.principal).toMatchObject({
          authBindingId: customerBindingId,
          authContextRef: f.authorityCalls[0]?.sessionRef,
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          legalEntityId,
          principalId: customerPrincipalId,
          tenantId,
        });
        expect(read.principal).not.toMatchObject({ principalId: workloadPrincipalId });
        expect(read.transport).toEqual({ correlationId: expect.stringMatching(/^[a-f\d-]{36}$/u) });
      }
      expect(f.reads[0]?.transport).toEqual(f.reads[1]?.transport);
    }),
  ),
);

for (const [mode, status, code] of [
  ['no-session', 401, 'authentication_failed'],
  ['unverified', 401, 'session_expired'],
  ['denied', 403, 'account_disabled'],
] as const) {
  it.effect(`composed address-book ${mode} refuses before every owner Read`, () =>
    Effect.scoped(
      Effect.gen(function* refusedOwnAddressBook() {
        const f = yield* makeFixture(mode);
        expect(f.response.status).toBe(status);
        expect(yield* jsonBody(f.response)).toMatchObject({ code, status });
        expect(f.reads).toEqual([]);
        expect(f.evidenceCalls).toBe(mode === 'no-session' ? 0 : 1);
        expect(f.authorityCalls).toHaveLength(mode === 'denied' ? 1 : 0);
        expect(f.response.headers.get('cache-control')).toBe('no-store');
        expect(f.response.headers.getSetCookie()).toEqual([]);
      }),
    ),
  );
}

it.effect('refuses an admitted customer whose address-book permission the owner Reads deny', () =>
  Effect.scoped(
    Effect.gen(function* revokedAddressBook() {
      const f = yield* makeFixture('address-book-revoked');
      expect(f.response.status).toBe(403);
      expect(yield* jsonBody(f.response)).toMatchObject({ code: 'account_disabled', status: 403 });
      expect(f.authorityCalls).toHaveLength(1);
      expect(f.reads.length).toBeGreaterThan(0);
    }),
  ),
);

const operationId = '00000000-0000-4000-8000-000000000010';
const fields = { postalAddress: address.origin.postalAddress, purposes: address.purposes };
const target = { addressId: addressRef.resourceId, revision: address.revision };
const add = { operation: 'add', operationId, ...fields };

for (const [operation, body, expected] of [
  ['add', add, { origin: address.origin, purposes: address.purposes }],
  [
    'update',
    { operation: 'update', operationId, ...fields, ...target },
    {
      expectedRevision: target.revision,
      origin: address.origin,
      savedAddressRef: addressRef,
    },
  ],
  [
    'remove',
    { operation: 'remove', operationId, ...target },
    {
      expectedRevision: target.revision,
      savedAddressRef: addressRef,
    },
  ],
] as const) {
  it.effect(`only runs the admitted customer's native ${operation} Address Action`, () =>
    Effect.gen(function* changeOwnAddress() {
      const f = yield* makeFixture('admitted', { body });
      expect(f.response.status).toBe(200);
      expect(yield* jsonBody(f.response)).toEqual({ outcome: 'SAVED' });
      expect(f.response.headers.get('cache-control')).toBe('no-store');
      expect(f.authorityCalls).toEqual([expect.objectContaining({ permission: 'retail.address_book.manage' })]);
      expect(f.actions).toEqual([
        {
          key: `commerce.customer-context.${operation}-saved-address`,
          payload: expect.objectContaining({ ...expected, profile }),
          principal: expect.objectContaining({
            authMethod: 'session',
            legalEntityId,
            principalId: customerPrincipalId,
          }),
          transport: { correlationId: expect.any(String), idempotencyKey: `portal-address:${operationId}` },
        },
      ]);
      expect(f.reads).toEqual([]);
    }).pipe(Effect.scoped),
  );
}

for (const [mode, write, status] of [
  ['no-session', { body: add }, 401],
  ['denied', { body: add }, 403],
  ['admitted', { body: add, origin: 'https://untrusted.example.test' }, 403],
  ['admitted', { body: { ...add, profile: { resourceId: 'other-account' } } }, 400],
  ['admitted', { body: { addressId: addressRef.resourceId, operation: 'remove', operationId } }, 400],
] as const) {
  it.effect(`refuses address POST before any Action for ${mode} (${status})`, () =>
    Effect.gen(function* refusedAddressChange() {
      const f = yield* makeFixture(mode, write);
      expect(f.response.status).toBe(status);
      expect(f.actions).toEqual([]);
    }).pipe(Effect.scoped),
  );
}

const accountOf = (response: Response) =>
  Effect.promise(() => response.json()).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Struct({
          account: Schema.Struct({ company: Schema.optionalKey(Schema.JsonObject) }),
          impersonation: Schema.optionalKey(Schema.JsonObject),
          state: Schema.String,
        }),
      ),
    ),
  );

const credentials = { email: 'owner@example.test', password: 'offline-password'.repeat(2), rememberMe: false };

it.effect('a sign-in claims the company for the session it created, admitted by that session’s own cookies', () =>
  Effect.gen(function* signInClaims() {
    const f = yield* makeFixture('admitted', { body: credentials }, signInPath);
    expect(f.response.status).toBe(200);
    expect(f.response.headers.getSetCookie().length).toBeGreaterThan(0);
    expect(f.claimed).toMatchObject([
      {
        authority: { partyId, principalId: customerPrincipalId },
        legalEntityId,
        providerSubjectId: f.providerSubjectId,
        sessionRef: f.authorityCalls[0]?.sessionRef,
        tenantId,
        workloadPrincipal: { principalId: workloadPrincipalId },
      },
    ]);
  }).pipe(Effect.scoped),
);

it.effect('a sign-in of a person who is no customer yet succeeds and claims nothing', () =>
  Effect.gen(function* signInBeforeEnrollment() {
    const f = yield* makeFixture('denied', { body: credentials }, signInPath);
    expect(f.response.status).toBe(200);
    expect(f.response.headers.getSetCookie().length).toBeGreaterThan(0);
    expect(f.claimed).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect('an address changed in a staff session reaches Core under the correlation of its recorded request', () =>
  Effect.gen(function* staffAddressChange() {
    const staff = yield* makeFixture('staff', { body: add });
    expect(staff.response.status).toBe(200);
    expect(staff.staffOperations).toEqual(['address-book.change']);
    expect(staff.staffCorrelations).toEqual([requestCorrelation]);
    expect(staff.actions).toMatchObject([{ transport: { correlationId: requestCorrelation } }]);
    // The customer's own change keeps a correlation of its own, as before.
    const own = yield* makeFixture('admitted', { body: add });
    expect(own.actions).not.toMatchObject([{ transport: { correlationId: requestCorrelation } }]);
  }).pipe(Effect.scoped),
);

it.effect('a staff session gets the company its customer gets, and claims none for the customer', () =>
  Effect.gen(function* staffCompany() {
    const own = yield* makeFixture('admitted', undefined, accountPath);
    const staff = yield* makeFixture('staff', undefined, accountPath);
    const { account: ownAccount, ...ownRest } = yield* accountOf(own.response);
    const { account: staffAccount, ...staffRest } = yield* accountOf(staff.response);
    expect(staffAccount.company).toMatchObject({ name: 'Testovací firma s.r.o.', state: 'ACTIVE' });
    expect(staffAccount.company).toEqual(ownAccount.company);
    expect(ownRest).toEqual({ state: 'authenticated' });
    expect(staffRest).toMatchObject({
      impersonation: { staffName: 'Eva Obsluha', testOrders: true },
      state: 'authenticated',
    });
    expect(own.claimedAfterEnrollment).toHaveLength(1);
    expect(staff.claimedAfterEnrollment).toEqual([]);
    // The shop comes from the workload's signed assertion, and the request is on record by its name; a customer's is not.
    expect(staff.staffShops).toEqual([{ legalEntityId, storefrontAppId: 'akros-storefront', tenantId }]);
    expect(staff.staffOperations).toEqual(['account.read']);
    expect(own.staffShops).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect('an anonymous request gets no company, and none is asked for', () =>
  Effect.gen(function* anonymousCompany() {
    const f = yield* makeFixture('no-session', undefined, accountPath);
    expect(f.response.status).toBe(200);
    expect(yield* jsonBody(f.response)).toEqual({ state: 'anonymous' });
    expect(f.companyAsked).toEqual([]);
  }).pipe(Effect.scoped),
);
