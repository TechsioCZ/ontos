import { CommerceEnrollmentOwnerTransactionRunner } from '../../src/enrollment/orchestration/owner-transition-production.ts';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import {
  ActiveApplicationCompositionService,
  ActionRuntime,
  ReadPermissionDenied,
  ReadRuntime,
  makeActiveApplicationCompositionService,
  scopedRoutineInvokerFromTransaction,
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
import { PgDialect } from 'drizzle-orm/pg-core';
import { Clock, ConfigProvider, Effect, Layer, Match, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';

import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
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
import { CommerceSessionCompany, commerceSessionCompanyLive } from '../../api/portal-auth/session/session-company.ts';
import type { SessionCompany } from '../../api/portal-auth/session/session-company.ts';
import {
  StaffImpersonationViewSchema,
  staffImpersonationSessionId,
} from '../../shared/domain/customer-impersonation.ts';
import { StaffImpersonations } from '../../src/portal-auth/impersonation/staff-impersonation-service.ts';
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

const catalogRef = (name: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${name}`,
  tenantId,
});
const pricedItem = {
  catalogSelection: {
    productRef: catalogRef('product', '00000000-0000-4000-8000-000000000016'),
    variantRef: catalogRef('variant', '00000000-0000-4000-8000-000000000017'),
  },
  unitBasis: { quantity: '1', unitRef: catalogRef('product-unit', '00000000-0000-4000-8000-000000000018') },
};
const pricesPage = { channelId: 'B2C', currencyCode: 'CZK', items: [pricedItem], marketId: 'cz' };

interface CompanyWorld {
  /** The applicant's B2B request in Work Tasks, which answers it to whoever asks. */
  readonly b2bRequest?: 'CANCELLED' | 'OPEN';
  /** Staff, an invitation or the bootstrap gave the account the company. */
  readonly held?: boolean;
  /** It signed in while its registration still ran; the registration finished before its next request. */
  readonly justRegistered?: boolean;
}

/**
 * The real company of the session over a scripted owner database, Shell, Pricing and Party. Party holds one company
 * whose ERP e-mail is the verified e-mail of the account, and names it to whoever asks.
 */
const companyWorld = ({ b2bRequest, held = false }: CompanyWorld) => {
  const asked: { readonly body: unknown; readonly path: string }[] = [];
  const { counterpartyRef, name, partyRef, permissions, profileRef } = grantedCompany.company;
  const fetchAt =
    (compositionRevision: string): typeof globalThis.fetch =>
    async (input, init) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith('/gateway-context')) {
        const { audience } = Schema.decodeUnknownSync(Schema.Struct({ audience: Schema.String }))(await request.json());
        return Response.json({
          apiBaseUrl: `/${audience}-api`,
          compositionRevision,
          expiresAt: 4_102_444_800,
          token: 'delegated',
        });
      }
      asked.push({ body: await request.json(), path: pathname });
      if (pathname.includes('/pricing-api/')) {
        return Response.json({
          _tag: 'CATALOG_PAGE_PRICED',
          effectiveAt: '2026-01-01T00:00:00.000Z',
          prices: [{ _tag: 'NO_APPLICABLE_PRICE', ...pricedItem, retryable: false }],
        });
      }
      return Response.json(
        pathname.includes('/party-registry-api/')
          ? { _tag: 'STOREFRONT_COMPANY', companyId: '12345678', counterpartyRef, name, partyRef }
          : { state: b2bRequest },
      );
    };
  const dialect = new PgDialect();
  const rowsOf = (query: string): readonly object[] => {
    if (query.includes('read_profile_dealer_discount')) {
      return [{ dealer_discount_bps: held ? 4500 : 0 }];
    }
    return [
      {
        outcome: 'PRINCIPAL_COUNTERPARTIES_AVAILABLE',
        payload: {
          counterparties: held
            ? [
                {
                  counterpartyId: counterpartyRef.resourceId,
                  permissions,
                  profileId: profileRef.resourceId,
                  state: 'ACTIVE',
                },
              ]
            : [],
        },
      },
    ];
  };
  const statements: string[] = [];
  const live = (compositionRevision: string) =>
    Layer.mergeAll(
      commerceSessionCompanyLive.pipe(Layer.provide(commercePortalAuthPlatformCryptoLive)),
      Layer.mock(CommerceEnrollmentOwnerTransactionRunner, {
        run: (_scope, body) =>
          body(
            scopedRoutineInvokerFromTransaction(
              (statement) => {
                const { sql: query } = dialect.sqlToQuery(statement);
                statements.push(query);
                return Effect.succeed(rowsOf(query));
              },
              { legalEntityId, tenantId },
            ),
          ),
      }),
      Layer.succeed(FetchHttpClient.Fetch, fetchAt(compositionRevision)),
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api' }),
      ),
    );
  return { asked, live, statements };
};

const makeFixture = (
  mode: Mode,
  write?: { readonly body: unknown; readonly origin?: string },
  path = '/customer-address-book',
  world?: ReturnType<typeof companyWorld>,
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
    const companyAsked: CustomerOwnPortalScope[] = [];
    const scriptedCompany = Layer.mergeAll(
      Layer.mock(CommerceSessionCompany, {
        of: (scope) =>
          Effect.sync(() => {
            companyAsked.push(scope);
            return grantedCompany;
          }),
      }),
      Layer.mock(CommerceEnrollmentOwnerTransactionRunner, {}),
    );
    const services = Layer.mergeAll(
      world === undefined ? scriptedCompany : world.live(snapshot.composition.revision),
      Layer.mock(StaffImpersonations, { find: () => Effect.succeed(Option.some(impersonation)) }),
      Layer.succeed(ActionRuntime, actionRuntime),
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
      companyAsked,
      evidenceCalls,
      providerSubjectId,
      reads,
      response,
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

it.effect('a staff session gets the company its customer gets', () =>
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

/** What one signed-in account gets: its sign-in, its account, its address book and the prices of a page. */
const visitShop = Effect.fnUntraced(function* visitShop(facts: CompanyWorld) {
  yield* claimHostedModuleCredentials(['commerce-customer-context']).pipe(
    Effect.flatMap((receiver) =>
      receiver.accept({ credentials: { 'commerce-customer-context': Redacted.make('module-key') }, schemaVersion: 1 }),
    ),
    Effect.catchTag('HostedModuleCredentialsSealedError', () => Effect.void),
  );
  const world = companyWorld(facts);
  const signedIn = yield* makeFixture(
    facts.justRegistered === true ? 'denied' : 'admitted',
    { body: credentials },
    signInPath,
    world,
  );
  const account = yield* makeFixture('admitted', undefined, accountPath, world);
  const addresses = yield* makeFixture('admitted', undefined, undefined, world);
  const prices = yield* makeFixture('admitted', { body: pricesPage }, '/catalog-page-prices', world);
  const visits = [signedIn, account, addresses, prices];
  expect(visits.map(({ response }) => response.status)).toEqual([200, 200, 200, 200]);
  return {
    account: (yield* accountOf(account.response)).account,
    actions: visits.flatMap(({ actions }) => actions.map(({ key }) => key)),
    addressBooks: addresses.reads.map(({ input }) => input),
    asked: world.asked,
    prices: yield* jsonBody(prices.response),
    statements: world.statements,
  };
});

for (const [situation, facts] of [
  ['signs in', {}],
  ['signs in while its B2B request is pending', { b2bRequest: 'OPEN' }],
  ['signs in after its B2B request was rejected', { b2bRequest: 'CANCELLED' }],
  ['just finished its registration', { justRegistered: true }],
] as const satisfies readonly (readonly [string, CompanyWorld])[]) {
  it.effect(`an account with the ERP e-mail of one company stays retail when it ${situation}`, () =>
    Effect.gen(function* matchingEmail() {
      const visit = yield* visitShop(facts);
      expect(visit.account).toEqual({});
      expect(visit.actions).toEqual([]);
      expect(visit.addressBooks).toEqual([{ profile }, { profile }]);
      expect(visit.prices).not.toHaveProperty('dealerDiscountBps');
      // The account read asks for the grants the account holds, never for its registration.
      expect(visit.statements.filter((statement) => statement.includes('enrollment'))).toEqual([]);
      // Pricing alone was asked, for the retail customer: neither Party nor Work Tasks decides anything here.
      expect(visit.asked).toEqual([
        {
          body: expect.objectContaining({
            customer: expect.objectContaining({ authorizationSubject: { kind: 'RETAIL' } }),
          }),
          path: expect.stringContaining('/pricing-api/'),
        },
      ]);
    }).pipe(Effect.scoped),
  );
}

it.effect('an account that was given the company keeps it, with the company price and discount', () =>
  Effect.gen(function* authorizedBuyer() {
    const visit = yield* visitShop({ held: true });
    const { counterpartyRef, name, permissions } = grantedCompany.company;
    expect(visit.account.company).toMatchObject({
      companyId: '12345678',
      counterpartyId: counterpartyRef.resourceId,
      name,
      permissions,
      state: 'ACTIVE',
    });
    expect(visit.actions).toEqual([]);
    expect(visit.prices).toMatchObject({ dealerDiscountBps: 4500 });
    expect(visit.asked.at(-1)?.body).toMatchObject({
      customer: { authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' } },
    });
  }).pipe(Effect.scoped),
);
