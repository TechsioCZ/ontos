import { defineScopedRoutine } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { PrincipalIdSchema } from '@app/core-runtime/access/ids';
import { accessPortalWritesForTransaction } from '@app/core-runtime/access/portal';
import type { AccessPortalTransaction, AccessPortalWrites } from '@app/core-runtime/access/portal';
import { Effect, Option, Redacted, Schema } from 'effect';

import { ConsentPortalRoleBackfillRejected } from '../../shared/domain/consent-portal-role-backfill-rejected.ts';
import { ConsentPortalRoleBindingIdSchema } from '../../shared/domain/consent-portal-role-backfill.ts';
import type {
  AssignConsentPortalRolesPayload,
  AssignConsentPortalRolesResult,
} from '../../shared/domain/consent-portal-role-backfill.ts';
import { grantConsentSubjectRole, grantPricingCustomerRole } from '../portal-access/retail-binding-portal-access.ts';
import type { ProfileScopedRoutineInvoker } from './profile-persistence.ts';

const listActiveBindingsRoutine = defineScopedRoutine({
  name: 'list_active_retail_portal_bindings',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({
    payload: Schema.Struct({
      bindings: Schema.Array(
        Schema.Struct({
          bindingId: ConsentPortalRoleBindingIdSchema,
          principalId: PrincipalIdSchema,
          revision: Schema.Int,
        }),
      ),
    }),
  }),
  routineKey: 'portal-access.list-active-retail-bindings',
  schema: 'commerce_customer_context',
});

const rejected = (
  code: ConsentPortalRoleBackfillRejected['code'],
  reason: string,
  cause?: unknown,
): ConsentPortalRoleBackfillRejected => {
  const failure = new ConsentPortalRoleBackfillRejected({
    code,
    reason,
    retryable: code === 'PERSISTENCE_UNAVAILABLE',
  });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { value: Redacted.make(cause) });
};

export interface ActiveRetailBinding {
  readonly bindingId: string;
  readonly principalId: string;
  readonly revision: number;
}

/**
 * Assigns the role for one listed page, one write at a time: every portal write takes the person's row lock. A binding
 * of the same page also gets Pricing's customer role where a release carries it (ADR-0035); the answer counts the
 * Consent Subject role alone.
 */
export const assignConsentSubjectRolePage = Effect.fn('ConsentPortalRoleBackfill.assignPage')(function* assignPage(
  portal: AccessPortalWrites,
  scope: { readonly legalEntityId: string },
  payload: AssignConsentPortalRolesPayload,
  bindings: readonly ActiveRetailBinding[],
) {
  const outcomes = yield* Effect.forEach(
    bindings,
    ({ bindingId, principalId, revision }) =>
      grantConsentSubjectRole(portal, {
        activationRevision: revision,
        bindingId,
        legalEntityId: scope.legalEntityId,
        principalId,
      }).pipe(
        Effect.tap(() =>
          grantPricingCustomerRole(portal, {
            activationRevision: revision,
            bindingId,
            legalEntityId: scope.legalEntityId,
            principalId,
          }),
        ),
        Effect.mapError((failure) =>
          failure.code === 'access_portal_unavailable'
            ? rejected('PERSISTENCE_UNAVAILABLE', 'Core could not write the portal access', failure)
            : rejected('PORTAL_ACCESS_REFUSED', `Core refused the portal access (${failure.code})`, failure),
        ),
      ),
    { concurrency: 1 },
  );
  if (outcomes.includes('UNRELEASED')) {
    return yield* rejected(
      'CONSENT_ROLE_UNRELEASED',
      'No published release carries the capabilities of the Consent Subject role',
    );
  }
  const assigned = outcomes.filter((outcome) => outcome === 'ASSIGNED').length;
  const result: AssignConsentPortalRolesResult = { assigned, examined: bindings.length };
  const last = bindings.at(-1);
  return last === undefined || bindings.length < payload.limit
    ? result
    : { ...result, nextAfterBindingId: ConsentPortalRoleBindingIdSchema.make(last.bindingId) };
});

const unreadable = (cause?: unknown) =>
  rejected('PERSISTENCE_UNAVAILABLE', 'The active Retail Portal bindings cannot be read', cause);

export interface ConsentPortalRoleBackfillServices {
  readonly assign: (
    payload: AssignConsentPortalRolesPayload,
  ) => Effect.Effect<AssignConsentPortalRolesResult, ConsentPortalRoleBackfillRejected>;
}

/** One page of the company's ACTIVE bindings and their Consent Subject role, in the Action's one transaction. */
export const consentPortalRoleBackfillForTransaction = (
  transaction: ProfileScopedRoutineInvoker & AccessPortalTransaction,
  scope: OperationalScope & { readonly legalEntityId: string },
): ConsentPortalRoleBackfillServices => {
  const portal = accessPortalWritesForTransaction(transaction, scope);
  return {
    assign: Effect.fn('ConsentPortalRoleBackfill.assign')(function* assign(payload) {
      // The routine holds the listed bindings until commit, so none of them can be revoked underneath the page.
      const [row] = yield* transaction
        .invoke(listActiveBindingsRoutine, [
          Option.getOrNull(Option.fromUndefinedOr(payload.afterBindingId)),
          payload.limit,
        ])
        .pipe(Effect.mapError(unreadable));
      return row === undefined
        ? yield* unreadable()
        : yield* assignConsentSubjectRolePage(portal, scope, payload, row.payload.bindings);
    }),
  };
};
