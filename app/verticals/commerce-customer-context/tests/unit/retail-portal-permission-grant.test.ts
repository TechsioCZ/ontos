import type { AccessPortalGrantInput, AccessPortalWrites } from '@app/core-runtime/access/portal';
import { Effect, Match, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { GrantRetailPortalPermissionPayloadSchema } from '../../shared/actions/grant-retail-portal-permission.ts';
import type { RetailPortalPermissionMutationPayload } from '../../shared/actions/retail-portal-permission-mutation.ts';
import { RetailAccessDecisionRequestSchema } from '../../shared/apis/retail-access-decision.ts';
import { RetailPortalPermissionStatesRequestSchema } from '../../shared/apis/retail-portal-permission-states.ts';
import { RetailPortalProfileBindingReadRequestSchema } from '../../shared/apis/retail-portal-profile-binding-read.ts';
import {
  RETAIL_PORTAL_PERMISSION_CATALOG,
  RETAIL_PORTAL_PERMISSION_CATALOG_REVISION,
  RETAIL_PORTAL_SELF_SERVICE_BASELINE,
} from '../../shared/domain/profile-contracts.ts';
import type { RetailPortalPermissionCode } from '../../shared/domain/profile-contracts.ts';
import { grantRetailPortalPermissionAction } from '../../src/actions/grant-retail-portal-permission.action.ts';
import { revokeRetailPortalPermissionAction } from '../../src/actions/revoke-retail-portal-permission.action.ts';
import {
  profilePersistenceServicesForTransaction,
  retailEnrollmentBindingIsCurrentForPrincipal,
} from '../../src/persistence/profile-persistence.ts';
import type { ProfileScopedRoutineInvoker } from '../../src/persistence/profile-persistence.ts';
import { RETAIL_CUSTOMER_PORTAL_ROLE } from '../../src/portal-access/portal-roles.ts';
import {
  retailPortalPermissionService,
  retailPortalPermissionStatesService,
} from '../../src/services/retail-portal-permission.service.ts';

/*
 * One Retail Portal Permission Grant authorizes one exact catalog code through one Binding (#325). The binding
 * alone projects nothing: every read and decision answers from the codes the owner currently holds granted.
 */
const tenantId = '20000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000002';
const customer = '20000000-0000-4000-8000-000000000003';
const bindingId = '20000000-0000-4000-8000-000000000004';
const profileId = '20000000-0000-4000-8000-000000000005';
const invocationId = '20000000-0000-4000-8000-000000000006';
const administrator = '20000000-0000-4000-8000-000000000007';
const observedAt = '2026-11-27T10:00:00.000Z';

const scope = { legalEntityId, principalId: customer, tenantId };
const administratorScope = { legalEntityId, principalId: administrator, tenantId };
const profileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: profileId,
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId,
} as const;
const bindingRef = {
  moduleId: 'commerce.customer-context',
  resourceId: bindingId,
  resourceType: 'commerce.customer-context.retail-portal-profile-binding',
  tenantId,
} as const;
const principalRef = {
  moduleId: 'core.identity',
  resourceId: customer,
  resourceType: 'core.identity.principal',
  tenantId,
} as const;

const transactionWith = (answers: Readonly<Record<string, readonly object[]>>) => {
  const calls: { readonly name: string; readonly values: readonly unknown[] }[] = [];
  const transaction: ProfileScopedRoutineInvoker = {
    invoke: (routine, values) =>
      Effect.gen(function* invoke() {
        calls.push({ name: routine.name, values: [...values] });
        return yield* Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(answers[routine.name] ?? []).pipe(
          Effect.orDie,
        );
      }),
  };
  return { calls, transaction };
};

const principalRow = {
  outcome: 'RETAIL_PRINCIPAL_RESOLVED',
  payload: { bindingId, observedAt, principalId: customer, profileId, revision: 1 },
};
const bindingRow = (grantedPermissions: readonly RetailPortalPermissionCode[] | undefined) => {
  const payload = {
    actionInvocationId: invocationId,
    actorPrincipalId: customer,
    authorizationOperation: 'grant',
    authorizationState: 'ACTIVE',
    bindingId,
    createdAt: observedAt,
    enrollmentEvidenceRef: 'enrollment-evidence',
    principalId: customer,
    profileId,
    reason: 'Retail self-enrollment',
    revision: 1,
    revokedAt: null,
    state: 'ACTIVE',
    updatedAt: observedAt,
  };
  return {
    outcome: 'BINDING_AVAILABLE',
    payload: grantedPermissions === undefined ? payload : Object.assign(payload, { grantedPermissions }),
  };
};
const confirmEnrollment = (grantedPermissions: readonly RetailPortalPermissionCode[]) =>
  retailEnrollmentBindingIsCurrentForPrincipal(
    transactionWith({
      read_retail_portal_binding_grants: [bindingRow(grantedPermissions)],
      resolve_retail_principal: [principalRow],
    }).transaction,
    scope,
    { bindingId, enrollmentEvidenceRef: 'enrollment-evidence', profileId },
  );
const readsOf = (grantedPermissions: readonly RetailPortalPermissionCode[] | undefined) =>
  profilePersistenceServicesForTransaction(
    transactionWith({
      read_retail_access_snapshot: [
        { ...principalRow, payload: { ...principalRow.payload, binding: bindingRow(grantedPermissions) } },
      ],
      read_retail_portal_binding_grants: [bindingRow(grantedPermissions)],
    }).transaction,
    scope,
  );
const decide = (
  grantedPermissions: readonly RetailPortalPermissionCode[] | undefined,
  requiredPermission: RetailPortalPermissionCode,
) =>
  readsOf(grantedPermissions)
    .retailAccessDecision.decideAccess(
      Schema.decodeUnknownSync(RetailAccessDecisionRequestSchema)({ profileRef, requiredPermission }),
      customer,
      tenantId,
    )
    .pipe(Effect.map(({ decision }) => decision));

const payloadOf = (
  overrides: Partial<typeof GrantRetailPortalPermissionPayloadSchema.Encoded> = {},
): RetailPortalPermissionMutationPayload =>
  Schema.decodeUnknownSync(GrantRetailPortalPermissionPayloadSchema)({
    bindingRef,
    expectedBindingRevision: 1,
    expectedGrantRevision: null,
    permissionCode: 'retail.history.read',
    reason: 'Support restored order history',
    ...overrides,
  });

const mutationRow = (outcome: 'PERMISSION_GRANTED' | 'PERMISSION_REVOKED') => ({
  outcome,
  payload: {
    bindingRef,
    bindingRevision: 1,
    catalogRevision: RETAIL_PORTAL_PERMISSION_CATALOG_REVISION,
    effectiveAt: observedAt,
    grantRevision: 2,
    outcome,
    permissionCode: 'retail.history.read',
    principalRef,
    profileRef,
  },
});
const context = { actionInvocationId: invocationId };

describe('Retail Portal Permission projection', () => {
  it.effect('decides each code from its own current grant, not from the binding', () =>
    Effect.gen(function* decidesPerCode() {
      const granted = ['retail.profile.read'] as const;
      expect(yield* decide(granted, 'retail.profile.read')).toStrictEqual({ allowed: true, outcome: 'ALLOWED' });
      expect(yield* decide(granted, 'retail.history.read')).toStrictEqual({
        allowed: false,
        outcome: 'PERMISSION_DENIED',
      });
      expect(yield* decide([], 'retail.profile.read')).toStrictEqual({ allowed: false, outcome: 'PERMISSION_DENIED' });
    }),
  );

  it.effect('reads exactly the granted codes of an Active binding', () =>
    Effect.gen(function* readsGrants() {
      const read = yield* readsOf(['retail.claim.create']).retailPortalProfileBindingRead.readBinding(
        yield* Schema.decodeUnknownEffect(RetailPortalProfileBindingReadRequestSchema)({ bindingRef, profileRef }),
        customer,
        tenantId,
      );
      expect(
        Match.value(read).pipe(
          Match.tag('BINDING_AVAILABLE', ({ grantedPermissions }) => grantedPermissions),
          Match.tag('BINDING_RECONCILIATION_REQUIRED', () => null),
          Match.exhaustive,
        ),
      ).toStrictEqual(['retail.claim.create']);
    }),
  );

  it.effect('fails closed when the owner names no grant set at all', () =>
    Effect.gen(function* failsClosed() {
      expect(yield* decide(undefined, 'retail.profile.read')).toStrictEqual({
        allowed: false,
        outcome: 'AUTHORIZATION_UNAVAILABLE',
      });
    }),
  );

  it.effect('confirms an enrollment only while the whole bootstrap grant set is current', () =>
    Effect.gen(function* confirmsEnrollment() {
      expect(yield* confirmEnrollment(RETAIL_PORTAL_SELF_SERVICE_BASELINE)).toBe(true);
      expect(yield* confirmEnrollment(RETAIL_PORTAL_SELF_SERVICE_BASELINE.slice(1))).toBe(false);
    }),
  );
});

describe('Retail Portal Permission states read', () => {
  it.effect('tells the administrator what each code means and whether it can be granted now (#332)', () =>
    Effect.gen(function* describesEachCode() {
      const { transaction } = transactionWith({
        read_retail_portal_permission_states: [
          {
            outcome: 'PERMISSION_STATES_AVAILABLE',
            payload: {
              bindingRevision: 1,
              bindingState: 'ACTIVE',
              latest: [{ grantRevision: 2, permissionCode: 'retail.history.read', state: 'REVOKED' }],
            },
          },
        ],
      });
      const { permissions } = yield* retailPortalPermissionStatesService(transaction, scope).readStates({
        bindingRef: (yield* Schema.decodeUnknownEffect(RetailPortalPermissionStatesRequestSchema)({ bindingRef }))
          .bindingRef,
      });

      expect(permissions.map(({ meaning, permissionCode }) => [permissionCode, meaning])).toStrictEqual(
        RETAIL_PORTAL_PERMISSION_CATALOG.map(({ code, meaning }) => [code, meaning]),
      );
      // Optional capabilities nothing has enabled stay listed, so the administrator sees why a Grant is refused.
      expect(permissions.flatMap(({ enabled, permissionCode }) => (enabled ? [] : [permissionCode]))).toStrictEqual([
        'retail.settings.payment_term_preference.manage',
        'retail.notifications.manage',
      ]);
      expect(permissions.find(({ permissionCode }) => permissionCode === 'retail.history.read')).toMatchObject({
        enabled: true,
        state: 'REVOKED',
      });
    }),
  );
});

const unexpectedPortalWrite: AccessPortalWrites = {
  grant: () => Effect.die('Unexpected grant'),
  revoke: () => Effect.die('Unexpected revocation'),
};

describe('Retail Portal Permission Grant and revoke persistence', () => {
  it.effect('ends only the outgoing profile-read source and gives the customer a new one on regrant', () =>
    Effect.gen(function* profileReadTransitions() {
      const writes: string[] = [];
      const record = (operation: string) => (input: AccessPortalGrantInput) =>
        Effect.sync(() => {
          writes.push(`${operation}:${input.role.key}:${input.principalId}:${input.legalEntityId}:${input.source}`);
          return { assignmentIncarnationId: input.source, changed: true };
        });
      const portal = { grant: record('grant'), revoke: record('revoke') };
      const permissionCode = 'retail.profile.read';
      for (const [operation, outcome, grantRevision] of [
        ['revoke', 'PERMISSION_REVOKED', 2],
        ['grant', 'PERMISSION_GRANTED', 3],
      ] as const) {
        const { transaction } = transactionWith({
          mutate_retail_portal_permission: [
            {
              outcome,
              payload: { ...mutationRow(outcome).payload, grantRevision, permissionCode },
            },
          ],
        });
        yield* retailPortalPermissionService(transaction, administratorScope, portal)[operation](
          payloadOf({ expectedGrantRevision: grantRevision - 1, permissionCode }),
          context,
        );
      }
      const source = `commerce.customer-context.retail-portal-binding:${bindingId}:1:retail.profile.read`;
      const access = `commerce.pricing.customer-alternatives:${customer}:${legalEntityId}:${source}`;
      expect(writes).toEqual([`revoke:${access}:1`, `grant:${access}:3`]);
    }),
  );

  it.effect('records the exact code, expected state, catalog revision and acting administrator', () =>
    Effect.gen(function* grants() {
      const { calls, transaction } = transactionWith({
        mutate_retail_portal_permission: [mutationRow('PERMISSION_GRANTED')],
      });
      const result = yield* retailPortalPermissionService(transaction, administratorScope, unexpectedPortalWrite).grant(
        payloadOf(),
        context,
      );
      expect(result).toMatchObject({ outcome: 'PERMISSION_GRANTED', permissionCode: 'retail.history.read' });
      expect(calls).toStrictEqual([
        {
          name: 'mutate_retail_portal_permission',
          values: [
            bindingId,
            'retail.history.read',
            1,
            null,
            'GRANT',
            RETAIL_PORTAL_PERMISSION_CATALOG_REVISION,
            'Support restored order history',
            invocationId,
            administrator,
          ],
        },
      ]);
    }),
  );

  for (const permissionCode of [
    'retail.settings.payment_term_preference.manage',
    'retail.notifications.manage',
  ] as const) {
    it.effect(`never grants the not-enabled optional capability ${permissionCode}`, () =>
      Effect.gen(function* refusesOptional() {
        const { calls, transaction } = transactionWith({});
        const failure = yield* Effect.flip(
          retailPortalPermissionService(transaction, administratorScope, unexpectedPortalWrite).grant(
            payloadOf({ permissionCode }),
            context,
          ),
        );
        expect(failure).toMatchObject({ code: 'PERMISSION_NOT_ENABLED', retryable: false });
        expect(calls).toStrictEqual([]);
      }),
    );
  }

  it('does not know the deferred Currency and Guest Order Claim codes at all', () => {
    for (const permissionCode of ['retail.settings.currency.manage', 'retail.guest_order.claim']) {
      expect(() =>
        Schema.decodeUnknownSync(GrantRetailPortalPermissionPayloadSchema)({
          bindingRef,
          expectedBindingRevision: 1,
          expectedGrantRevision: null,
          permissionCode,
          reason: 'Deferred',
        }),
      ).toThrow();
    }
  });

  it.effect('never touches a binding of another Tenant', () =>
    Effect.gen(function* refusesForeignTenant() {
      const { calls, transaction } = transactionWith({});
      const failure = yield* Effect.flip(
        retailPortalPermissionService(
          transaction,
          {
            ...administratorScope,
            tenantId: '20000000-0000-4000-8000-000000000099',
          },
          unexpectedPortalWrite,
        ).revoke(payloadOf({ expectedGrantRevision: 1 }), context),
      );
      expect(failure.code).toBe('BINDING_NOT_FOUND');
      expect(calls).toStrictEqual([]);
    }),
  );

  for (const outcome of [
    'BINDING_NOT_FOUND',
    'BINDING_NOT_ACTIVE',
    'PROFILE_NOT_ACTIVE',
    'CURRENT_STATE_CONFLICT',
  ] as const) {
    it.effect(`surfaces the owner rejection ${outcome}`, () =>
      Effect.gen(function* surfacesRejection() {
        const { transaction } = transactionWith({
          mutate_retail_portal_permission: [{ outcome, payload: null }],
        });
        const failure = yield* Effect.flip(
          retailPortalPermissionService(transaction, administratorScope, unexpectedPortalWrite).revoke(
            payloadOf({ expectedGrantRevision: 1 }),
            context,
          ),
        );
        expect(failure).toMatchObject({ code: outcome, retryable: false });
      }),
    );
  }

  it('declares both transitions as critical administration that no portal customer holds', () => {
    for (const action of [grantRetailPortalPermissionAction, revokeRetailPortalPermissionAction]) {
      const declaration = action.descriptor.accessDeclaration;
      expect(declaration).toMatchObject({ kind: 'admin', modes: ['run'], risk: 'critical' });
      expect(RETAIL_CUSTOMER_PORTAL_ROLE.capabilities).not.toContain(declaration?.key);
      expect(action.descriptor.idempotency).toBe('required');
      expect(action.descriptor.legalEntityScope).toBe('required');
    }
    expect(grantRetailPortalPermissionAction.descriptor.accessDeclaration?.key).not.toBe(
      revokeRetailPortalPermissionAction.descriptor.accessDeclaration?.key,
    );
  });
});
