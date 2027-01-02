import { ActionPermissionDenied } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { ConfigProvider, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StartCustomerImpersonationPayloadSchema } from '../../shared/actions/start-customer-impersonation.ts';
import { startCustomerImpersonationAction } from '../../src/actions/start-customer-impersonation.action.ts';
import { StaffImpersonations } from '../../src/portal-auth/impersonation/staff-impersonation-service.ts';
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
  authContextRef: 'staff-session',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  correlationId: 'impersonation-test',
  legalEntityId: '20000000-0000-4000-8000-000000000001',
  principalId: staffPrincipalId,
  tenantId: '10000000-0000-4000-8000-000000000001',
} as const;
const verified = (scope: OperationalScope) => trustVerifiedGatewayPrincipalContext(scope, 'c'.repeat(64));
const payload = Schema.decodeUnknownSync(StartCustomerImpersonationPayloadSchema)({
  channel: 'B2C',
  customerPrincipalId,
  handoffDigest: 'a'.repeat(64),
  reason: 'Ověření cen',
  testOrders: true,
});

/** An owner whose rows name no customer account: what it answers for a staff Principal. */
const noCustomerAccount: ScopedTransactionExecutor = Schema.decodeUnknownSync(Schema.Any)({
  invoke: () => Effect.succeed([]),
});
const unused = () => Effect.die('The realm is not asked for a refused start');
const realm = {
  accounts: unused,
  end: unused,
  find: unused,
  list: unused,
  open: unused,
  recordWrite: unused,
  settleExpired: Effect.die('The realm is not asked for a refused start'),
  start: unused,
};

const shop = ConfigProvider.fromUnknown({
  ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: staffSession.legalEntityId,
  ONTOS_STOREFRONT_ORIGIN: 'https://shop.example.test',
});

const refusalFor = (scope: OperationalScope) =>
  startCustomerImpersonationServices(noCustomerAccount, scope).pipe(
    Effect.flatMap(({ start }) => start(payload, '90000000-0000-4000-8000-000000000001')),
    Effect.provideService(StaffImpersonations, realm),
    Effect.provideService(ConfigProvider.ConfigProvider, shop),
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

it('is an admin capability only a person runs, never an agent or a proposal', () => {
  expect(startCustomerImpersonationAction.descriptor.accessDeclaration).toMatchObject({
    key: 'commerce.customer-context.customer-session.impersonate',
    kind: 'admin',
    modes: ['run'],
    risk: 'critical',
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
