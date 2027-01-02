import { ActionPermissionDenied } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { ConfigProvider, Context, Effect, Layer, Option, Schema } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { parseCommercePortalAuthConfig } from '../../api/portal-auth/provider/config.ts';
import { encodeCommerceSessionReference } from '../../api/portal-auth/provider/session-reference.ts';
import { CommercePortalAuthSessionReaderService } from '../../api/portal-auth/provider/session-reader-service.ts';
import { CommercePortalAuthSessionEvidenceRejected } from '../../api/portal-auth/session/errors.ts';
import { makeCommercePortalAuthSessionLifecycle } from '../../api/portal-auth/session/lifecycle.ts';
import { openStaffImpersonationSession } from '../../api/portal-auth/session/staff-impersonation.ts';
import { StartCustomerImpersonationPayloadSchema } from '../../shared/actions/start-customer-impersonation.ts';
import { startCustomerImpersonationAction } from '../../src/actions/start-customer-impersonation.action.ts';
import { unauditedCommercePortalAuthRecorder } from '../../src/portal-auth/audit/audit.ts';
import { StaffImpersonations } from '../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import { CommercePortalAuthDatabase } from '../../src/portal-auth/persistence/portal-auth-database-service.ts';
import { CommercePortalAuthSessionReaderLive } from '../../src/portal-auth/persistence/portal-auth-session-reader.ts';
import { staffImpersonationSessionId } from '../../shared/domain/customer-impersonation.ts';
import {
  isStaffBrowserSession,
  startCustomerImpersonationServices,
} from '../../src/services/customer-impersonation.service.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { asStorefrontClientCaller } from '../support/storefront-client-scope.ts';

const staffPrincipalId = '30000000-0000-4000-8000-000000000001';
const customerPrincipalId = '30000000-0000-4000-8000-000000000002';
const staffSession = {
  authBindingId: '30000000-0000-4000-8000-000000000003',
  authContextRef: 'better-auth-session:staff-sign-in',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  correlationId: 'impersonation-test',
  legalEntityId: '20000000-0000-4000-8000-000000000001',
  principalId: staffPrincipalId,
  tenantId: '10000000-0000-4000-8000-000000000001',
} as const;
const verified = (scope: OperationalScope) => trustVerifiedGatewayPrincipalContext(scope, 'c'.repeat(64));
const payload = Schema.decodeUnknownSync(StartCustomerImpersonationPayloadSchema)({
  customerPrincipalId,
  handoffDigest: 'a'.repeat(64),
  reason: 'Ověření cen',
  storefrontAppId: 'shop-a',
  testOrders: true,
});

/** An owner whose rows name no customer account: what it answers for a staff Principal. */
const noCustomerAccount: ScopedTransactionExecutor = Schema.decodeUnknownSync(Schema.Any)({
  invoke: () => Effect.succeed([]),
});
const unused = () => Effect.die('The realm is not asked for a refused start');
const realm = {
  accounts: unused,
  arm: unused,
  end: unused,
  endAll: unused,
  held: unused,
  heldInTenant: unused,
  list: unused,
  open: unused,
  recordOperation: unused,
  redeemable: unused,
  // A refused start and a refused code are on record, and nothing else of the realm is touched.
  refuse: () => Effect.void,
  settleExpired: Effect.die('The realm is not asked for a refused start'),
  start: unused,
};

const shop = {
  ONTOS_AKROS_STOREFRONT_APP_ID: 'shop-a',
  ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: staffSession.legalEntityId,
  ONTOS_STOREFRONT_ORIGIN: 'https://shop.example.test',
};
const switchedOn = ConfigProvider.fromUnknown({ ...shop, ONTOS_STAFF_IMPERSONATION_ENABLED: 'true' });
const switchedOff = [
  ConfigProvider.fromUnknown(shop),
  ConfigProvider.fromUnknown({ ...shop, ONTOS_STAFF_IMPERSONATION_ENABLED: 'false' }),
  ConfigProvider.fromUnknown({ ...shop, ONTOS_STAFF_IMPERSONATION_ENABLED: 'maybe' }),
];

const refusalFor = (scope: OperationalScope, configuration = switchedOn) =>
  startCustomerImpersonationServices(noCustomerAccount, scope).pipe(
    Effect.flatMap(({ start }) => start(payload, '90000000-0000-4000-8000-000000000001')),
    Effect.provideService(StaffImpersonations, realm),
    Effect.provideService(ConfigProvider.ConfigProvider, configuration),
    Effect.flip,
    Effect.map(({ code }) => code),
  );

it.effect('is refused without the capability, before its handler runs', () =>
  Effect.gen(function* withoutRight() {
    let started = false;
    const harness = yield* makeActionTestHarness({
      access: 'denied',
      ownerRegistration: commerceCustomerContextRegistration,
      services: [
        bindActionTestServices(startCustomerImpersonationAction, {
          start: () => {
            started = true;
            return Effect.die('unreachable');
          },
        }),
      ],
    });
    const refusal = yield* harness.runtime
      .runAction({
        payload,
        principal: {
          authBindingId: staffSession.authBindingId,
          authContextRef: staffSession.authContextRef,
          authMethod: 'session',
          legalEntityId: staffSession.legalEntityId,
          principalId: staffPrincipalId,
          tenantId: staffSession.tenantId,
        },
        registration: startCustomerImpersonationAction,
        transport: { correlationId: 'impersonation-denied', idempotencyKey: 'impersonation-denied' },
      })
      .pipe(Effect.provideService(StaffImpersonations, realm), Effect.flip);
    expect(Schema.is(ActionPermissionDenied)(refusal)).toBe(true);
    expect(started).toBe(false);
  }),
);

it('is a right of its own, asked per shop, that no owner, administrator, release or agent has by itself', () => {
  expect(startCustomerImpersonationAction.descriptor.accessDeclaration).toMatchObject({
    ephemeral: true,
    explicitGrantOnly: true,
    key: 'commerce.customer-context.customer-session.act-as-customer',
    kind: 'action',
    modes: ['run'],
    risk: 'critical',
  });
  expect(startCustomerImpersonationAction.descriptor.accessTarget?.(payload, staffSession)).toEqual({
    moduleKey: 'commerce.customer-context',
    recordKey: 'shop-a',
  });
  expect(startCustomerImpersonationAction.descriptor.accessWorkload).toBeUndefined();
});

it('accepts only a staff browser session', () => {
  expect(isStaffBrowserSession(verified(staffSession))).toBe(true);
  // Unverified, an API key, and a relaying module.
  expect(isStaffBrowserSession(staffSession)).toBe(false);
  expect(isStaffBrowserSession(verified({ ...staffSession, authMethod: 'api_key' }))).toBe(false);
  expect(isStaffBrowserSession(asStorefrontClientCaller(staffSession))).toBe(false);
  expect(
    isStaffBrowserSession(
      verified({ ...staffSession, authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1' }),
    ),
  ).toBe(false);
});

it.effect('refuses an API key and a staff account as the customer', () =>
  Effect.gen(function* refusals() {
    expect(yield* refusalFor(verified({ ...staffSession, authMethod: 'api_key' }))).toBe(
      'customer_impersonation_staff_session_required',
    );
    expect(yield* refusalFor(verified(staffSession))).toBe('customer_impersonation_account_ineligible');
  }),
);

const redemption = HttpServerRequest.fromWeb(new Request('http://localhost:3020/redeem', { method: 'POST' }));

/** Every store behind the switch is empty: a call past it would fail as a defect. */
const untouched = Schema.decodeUnknownSync(Schema.Any)({});

it.effect('with the switch off, starts nothing, redeems no code and honours no staff session', () =>
  Effect.gen(function* dormant() {
    const portal = yield* parseCommercePortalAuthConfig({
      COMMERCE_PORTAL_AUTH_DATABASE_URL: 'postgresql://portal@localhost:5432/portal',
      COMMERCE_PORTAL_AUTH_SECRET: 's'.repeat(64),
      COMMERCE_PORTAL_AUTH_URL: 'http://localhost:3020',
    });
    const sessionId = staffImpersonationSessionId('existing');
    const sessionRef = yield* encodeCommerceSessionReference(sessionId);
    const lifecycle = makeCommercePortalAuthSessionLifecycle(untouched, untouched, unauditedCommercePortalAuthRecorder);
    const reader = yield* Layer.build(
      CommercePortalAuthSessionReaderLive.pipe(Layer.provide(Layer.succeed(CommercePortalAuthDatabase, untouched))),
    );
    const sessions = Context.get(reader, CommercePortalAuthSessionReaderService);
    for (const configuration of switchedOff) {
      // The scope is a verified staff browser session; the harness of the Action has already let it through.
      expect(yield* refusalFor(verified(staffSession), configuration)).toBe('customer_impersonation_disabled');
      const refused = yield* Effect.all(
        {
          code: openStaffImpersonationSession('a-code', portal, redemption),
          evidence: lifecycle.evidenceForSession({ sessionRef }).pipe(Effect.flip),
          read: sessions.findBySessionId(sessionId),
        },
        { concurrency: 1 },
      ).pipe(
        Effect.provideService(StaffImpersonations, realm),
        Effect.provideService(ConfigProvider.ConfigProvider, configuration),
      );
      expect(Option.isNone(refused.code)).toBe(true);
      expect(Schema.is(CommercePortalAuthSessionEvidenceRejected)(refused.evidence)).toBe(true);
      expect(Option.isNone(refused.read)).toBe(true);
    }
  }),
);
