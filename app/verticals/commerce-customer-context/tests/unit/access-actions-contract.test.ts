import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { bootstrapCounterpartyAccessAdministratorAction } from '../../src/actions/bootstrap-counterparty-access-administrator.action.ts';
import { claimCounterpartyAccessInvitationAction } from '../../src/actions/claim-counterparty-access-invitation.action.ts';
import {
  CreateCounterpartyAccessInvitationPayloadSchema,
  createCounterpartyAccessInvitationAction,
} from '../../src/actions/create-counterparty-access-invitation.action.ts';
import { grantCounterpartyCommerceAccessAction } from '../../src/actions/grant-counterparty-commerce-access.action.ts';
import { resendCounterpartyAccessInvitationAction } from '../../src/actions/resend-counterparty-access-invitation.action.ts';
import { revokeCounterpartyAccessInvitationAction } from '../../src/actions/revoke-counterparty-access-invitation.action.ts';
import { revokeCounterpartyCommerceAccessAction } from '../../src/actions/revoke-counterparty-commerce-access.action.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  accessGrantorOf,
  accessManagementOwnerFacts,
  requireAccessScope,
} from '../../src/actions/access-action-support.ts';
import type { AccessGrantor } from '../../src/actions/access-action-support.ts';
import { validateInvitationIntent } from '../../src/actions/invitation-action-support.ts';
import type { CounterpartyPermissionScope } from '../../shared/domain/access-contract.ts';
import {
  COUNTERPARTY_AUTHORITY_GROUPS,
  COUNTERPARTY_PERMISSION_CATALOG,
} from '../../shared/domain/permission-catalog.ts';
import type { CounterpartyPermissionCode } from '../../shared/domain/permission-catalog.ts';
import { InvitationClaimRejectionSchema } from '../../shared/domain/access-port.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const actions = [
  grantCounterpartyCommerceAccessAction,
  revokeCounterpartyCommerceAccessAction,
  bootstrapCounterpartyAccessAdministratorAction,
  createCounterpartyAccessInvitationAction,
  resendCounterpartyAccessInvitationAction,
  revokeCounterpartyAccessInvitationAction,
  claimCounterpartyAccessInvitationAction,
] as const;

describe('Counterparty Commerce Access Actions', () => {
  it('keeps every mutation idempotent, explicitly provisioned, scoped, and sensitive', () => {
    for (const { descriptor } of actions) {
      expect(descriptor.actionKey.startsWith('commerce.customer-context.')).toBe(true);
      expect(descriptor.idempotency).toBe('required');
      expect(descriptor.legalEntityScope).toBe('required');
      expect(descriptor.auditProfile).toBe('sensitive');
      expect(descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
    }
    for (const action of [
      grantCounterpartyCommerceAccessAction,
      revokeCounterpartyCommerceAccessAction,
      createCounterpartyAccessInvitationAction,
      resendCounterpartyAccessInvitationAction,
      revokeCounterpartyAccessInvitationAction,
    ]) {
      expect(action.descriptor.accessOwnerFacts).toBeDefined();
    }
    expect(bootstrapCounterpartyAccessAdministratorAction.descriptor.accessOwnerFacts).toBe(undefined);
    expect(claimCounterpartyAccessInvitationAction.descriptor.accessOwnerFacts).toBe(undefined);
  });

  it('accepts only a verified delivery reference and never a raw invitation secret', () => {
    const payload = {
      counterpartyRef: {
        moduleId: 'party.registry' as const,
        resourceId: 'counterparty-1',
        resourceType: 'party.registry.counterparty' as const,
        tenantId: '10000000-0000-4000-8000-000000000001',
      },
      deliveryMethod: 'VERIFIED_CONTACT_POINT' as const,
      deliveryReference: '7c000000-0000-4000-8000-0000000000c1:1',
      expiresAt: '2026-09-10T10:00:00.000Z',
      intendedPermissions: ['counterparty.purchase.prepare' as const],
      reason: 'Onboard buyer',
      scope: { kind: 'counterparty' as const },
    };
    expect(Schema.decodeUnknownSync(CreateCounterpartyAccessInvitationPayloadSchema)(payload)).toEqual(payload);
    expect(() =>
      Schema.decodeUnknownSync(CreateCounterpartyAccessInvitationPayloadSchema, {
        onExcessProperty: 'error',
      })({ ...payload, invitationSecret: 'must-not-cross-this-contract' }),
    ).toThrow();
  });

  it('keeps committed claim rejections closed and outside the public success schema', () => {
    const rejections = ['ALREADY_CONSUMED', 'EXPIRED', 'INVALID_PROOF', 'RATE_LIMITED'] as const;
    for (const rejection of rejections) {
      expect(Schema.decodeUnknownSync(InvitationClaimRejectionSchema)(rejection)).toBe(rejection);
    }
    expect(() => Schema.decodeUnknownSync(InvitationClaimRejectionSchema)('UNAVAILABLE')).toThrow();
    expect(
      Schema.is(claimCounterpartyAccessInvitationAction.descriptor.resultSchema)({
        invitation: {},
        outcome: 'REJECTED',
        rejection: 'INVALID_PROOF',
      }),
    ).toBe(false);
  });

  it('names the counterparty and its verified Storefront for the owner rule', () => {
    const counterpartyRef = {
      moduleId: 'party.registry' as const,
      resourceId: 'counterparty-1',
      resourceType: 'party.registry.counterparty' as const,
      tenantId: '10000000-0000-4000-8000-000000000001',
    };
    const storefrontScope = { kind: 'storefront' as const, storefrontKey: 'storefront-1' };

    // Both branches name the counterparty; only a Storefront-scoped change carries the Storefront the
    // overlay compares with the trusted scope before it reads the counterparty's grant (O67-Q1, O70).
    expect(accessManagementOwnerFacts({ counterpartyRef, scope: { kind: 'counterparty' } })).toEqual({
      counterpartyId: counterpartyRef.resourceId,
    });
    expect(accessManagementOwnerFacts({ counterpartyRef, scope: storefrontScope })).toEqual({
      counterpartyId: counterpartyRef.resourceId,
      storefrontId: storefrontScope.storefrontKey,
    });
  });
});

const ruleTenantId = '10000000-0000-4000-8000-000000000001';

/** A Counterparty-wide invitation of one delegable permission that lapses at `expiresAt`. */
const intent = (expiresAt: string) =>
  validateInvitationIntent({
    expiresAt,
    intendedPermissions: ['counterparty.profile.read'],
    scope: { kind: 'counterparty' },
  });
const storefrontScope = { kind: 'storefront', storefrontKey: 'b2b-eu' } as const;

const refusal = (input: {
  readonly grantor: AccessGrantor;
  readonly permission: CounterpartyPermissionCode;
  readonly scope: CounterpartyPermissionScope;
}) =>
  requireAccessScope({
    ...input,
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: 'counterparty-1',
      resourceType: 'party.registry.counterparty',
      tenantId: ruleTenantId,
    },
    principalRefs: [],
    reason: 'Delegation rule',
    tenantId: ruleTenantId,
  }).pipe(
    Effect.as('accepted' as const),
    Effect.catchTag('CounterpartyAccessContractViolation', ({ code }) => Effect.succeed(code)),
  );

const internalRefusal = (permission: CounterpartyPermissionCode, scope: CounterpartyPermissionScope) =>
  refusal({ grantor: 'seller_staff', permission, scope });

describe('Counterparty delegation rules (#328)', () => {
  it.effect('refuses a customer delegation of every non-delegable permission in every scope', () =>
    Effect.gen(function* nonDelegable() {
      for (const permission of [
        'counterparty.approval.request.manage',
        'counterparty.settings.price_group.manage',
        'counterparty.settings.payment_terms.manage',
        'counterparty.address_book.manage',
        'counterparty.purchase_limit.manage',
        'counterparty.approval_hierarchy.manage',
      ] as const) {
        for (const scope of [{ kind: 'counterparty' }, storefrontScope] as const) {
          expect(yield* refusal({ grantor: 'customer', permission, scope })).toBe('permission_not_delegable');
        }
      }
    }),
  );

  it.effect('refuses a scope kind the permission does not allow, even for internal issuance', () =>
    Effect.gen(function* scopeNotAllowed() {
      for (const permission of [
        'counterparty.settings.price_group.manage',
        'counterparty.settings.payment_terms.manage',
        'counterparty.address_book.manage',
      ] as const) {
        expect(yield* internalRefusal(permission, storefrontScope)).toBe('permission_scope_not_allowed');
        expect(yield* internalRefusal(permission, { kind: 'counterparty' })).toBe('accepted');
      }
    }),
  );

  it.effect("lets the seller's staff issue exactly the internally grantable permissions no customer may delegate", () =>
    Effect.gen(function* internalIssuance() {
      for (const permission of [
        'counterparty.settings.price_group.manage',
        'counterparty.settings.payment_terms.manage',
        'counterparty.address_book.manage',
        'counterparty.purchase_limit.manage',
        'counterparty.approval_hierarchy.manage',
      ] as const) {
        expect(yield* internalRefusal(permission, { kind: 'counterparty' })).toBe('accepted');
        expect(yield* refusal({ grantor: 'customer', permission, scope: { kind: 'counterparty' } })).toBe(
          'permission_not_delegable',
        );
      }
      // Approval Request management is neither delegable nor internally grantable: nobody issues it.
      expect(yield* internalRefusal('counterparty.approval.request.manage', storefrontScope)).toBe(
        'permission_not_delegable',
      );
    }),
  );

  it('treats only a staff member acting as itself as the seller, and every carried request as the customer', () => {
    const context = Schema.decodeUnknownSync(TrustedPrincipalContextSchema);
    const staff = {
      authBindingId: '10000000-0000-4000-8000-0000000000b1',
      authContextRef: 'better-auth-session:staff',
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'session',
      legalEntityId: '10000000-0000-4000-8000-0000000000e1',
      principalId: '10000000-0000-4000-8000-0000000000a1',
      tenantId: ruleTenantId,
    };
    const { authenticationNamespaceId: _staffNamespace, ...anonymous } = staff;
    expect(accessGrantorOf(context(staff))).toBe('seller_staff');
    expect(accessGrantorOf(context({ ...staff, authMethod: 'api_key' }))).toBe('seller_staff');
    for (const carried of [
      { ...staff, authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID },
      anonymous,
      { ...staff, trustedStorefrontId: 'b2b-eu' },
      {
        ...staff,
        authMethod: 'support_impersonation',
        impersonatedByPrincipalId: '10000000-0000-4000-8000-0000000000a2',
      },
    ]) {
      expect(accessGrantorOf(context(carried))).toBe('customer');
    }
  });

  it.effect('refuses an invitation that intends a permission the inviter cannot delegate', () =>
    Effect.gen(function* invitationRefused() {
      const failure = yield* Effect.flip(
        validateInvitationIntent({
          expiresAt: '2099-01-01T00:00:00.000Z',
          intendedPermissions: ['counterparty.purchase.prepare', 'counterparty.approval.request.manage'],
          scope: storefrontScope,
        }),
      );
      expect(failure.code).toBe('permission_not_delegable');
    }),
  );

  it.effect('refuses an invitation that expires no later than now as invalid, never as unavailable', () =>
    Effect.gen(function* expiryRefused() {
      yield* TestClock.setTime(Date.parse('2026-12-08T10:00:00.000Z'));
      for (const expiresAt of ['2026-12-08T09:59:59.999Z', '2026-12-08T10:00:00.000Z', '2020-01-01T00:00:00.000Z']) {
        const failure = yield* Effect.flip(intent(expiresAt));
        expect(failure).toMatchObject({
          code: 'invitation_invalid',
          reason: expect.any(String),
        });
      }
      yield* intent('2026-12-08T10:00:00.001Z');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps an invitation at most 7 days: exactly 7 days is accepted, a millisecond more is refused', () =>
    Effect.gen(function* lifetimeBounded() {
      yield* TestClock.setTime(Date.parse('2026-12-08T10:00:00.000Z'));
      yield* intent('2026-12-15T10:00:00.000Z');
      for (const expiresAt of ['2026-12-15T10:00:00.001Z', '2026-12-16T10:00:00.000Z', '2099-01-01T00:00:00.000Z']) {
        const failure = yield* Effect.flip(intent(expiresAt));
        expect(failure).toMatchObject({
          code: 'invitation_invalid',
          reason: expect.any(String),
        });
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('asks no clock for an invitation without a chosen end: the owner database gives its lifetime', () =>
    validateInvitationIntent({ intendedPermissions: ['counterparty.profile.read'], scope: { kind: 'counterparty' } }),
  );

  it('keeps Approval Request management a Storefront permission no group, administrator or support grants', () => {
    expect(COUNTERPARTY_PERMISSION_CATALOG['counterparty.approval.request.manage']).toStrictEqual({
      allowedScopes: ['storefront'],
      authorityGroups: [],
      customerDelegable: false,
      evidenceSensitivity: 'sensitive',
      internalGrantable: false,
      meaning: 'Manage the lifecycle and owner handoff of a submitted Approval Request.',
      owningCapability: 'commerce.customer-context.purchasing-approval',
      permission: 'counterparty.approval.request.manage',
      protectedEntrypoints: [
        'commerce.customer-context.consume-purchase-approval',
        'commerce.customer-context.reroute-purchase-approval-request',
        'commerce.customer-context.revalidate-purchase-approval',
      ],
      reasonRequired: true,
    });
    expect(Object.values(COUNTERPARTY_AUTHORITY_GROUPS).flat()).not.toContain('counterparty.approval.request.manage');
  });
});
