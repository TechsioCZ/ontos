import { isVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { loadAssignablePrincipalDirectory } from '@app/core-runtime/auth/assignable-principals';
import { readVerifiedGatewayActor } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Config, Effect, Option, Schema } from 'effect';

import {
  CustomerImpersonationRejected,
  StartCustomerImpersonationResultSchema,
} from '../../shared/actions/start-customer-impersonation.ts';
import type {
  StartCustomerImpersonationPayload,
  StartCustomerImpersonationResult,
} from '../../shared/actions/start-customer-impersonation.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { customerPortalAccountOf } from '../persistence/customer-portal-accounts-persistence.ts';
import { StaffImpersonations } from '../portal-auth/impersonation/staff-impersonation-service.ts';

const rejected = (code: CustomerImpersonationRejected['code'], reason: string, cause?: unknown) =>
  Object.defineProperty(new CustomerImpersonationRejected({ code, reason }), 'cause', {
    configurable: true,
    value: cause,
  });
const unavailable = (cause?: unknown) =>
  rejected('customer_impersonation_unavailable', 'The customer session could not be started', cause);

/**
 * Only a person signed in to the administration starts it: never an API key, an agent's connection, a module call, a
 * support impersonation or a customer's own portal session.
 */
export const isStaffBrowserSession = (scope: OperationalScope): boolean =>
  scope.authMethod === 'session' &&
  scope.impersonatedByPrincipalId === undefined &&
  scope.delegatedByPrincipalId === undefined &&
  scope.authenticationNamespaceId !== COMMERCE_AUTHENTICATION_NAMESPACE_ID &&
  isVerifiedGatewayPrincipalContext(scope) &&
  readVerifiedGatewayActor(scope) === undefined;

/** The deployment's AKROS shop and the one company it sells for; the app host gives both to every owner process. */
const shopConfiguration = Config.all({
  b2bOrigin: Config.schema(Schema.URLFromString, 'AKROS_B2B_ORIGIN').pipe(Config.option),
  legalEntityId: Config.String('ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID'),
  origin: Config.schema(Schema.URLFromString, 'ONTOS_STOREFRONT_ORIGIN'),
});

const noShop = (cause?: unknown) =>
  rejected('customer_impersonation_shop_unavailable', 'This company has no shop a customer session opens on', cause);

const shopOriginOf = Effect.fnUntraced(function* shopOriginOf(
  scope: OperationalScope,
  channel: StartCustomerImpersonationPayload['channel'],
) {
  const shop = yield* shopConfiguration.pipe(Effect.mapError(noShop));
  if (shop.legalEntityId !== scope.legalEntityId) {
    return yield* noShop();
  }
  return channel === 'B2C'
    ? shop.origin.origin
    : yield* Option.match(shop.b2bOrigin, {
        onNone: () => Effect.fail(noShop()),
        onSome: ({ origin }) => Effect.succeed(origin),
      });
});

const ineligible = () =>
  rejected(
    'customer_impersonation_account_ineligible',
    'The account is not a customer account that can sign in to the shop',
  );

export interface StartCustomerImpersonationServices {
  readonly start: (
    payload: StartCustomerImpersonationPayload,
    actionInvocationId: string,
  ) => Effect.Effect<StartCustomerImpersonationResult, CustomerImpersonationRejected>;
}

export const startCustomerImpersonationServices = Effect.fn('CustomerImpersonation.services')(function* services(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) {
  const impersonations = yield* StaffImpersonations;
  const start = Effect.fn('CustomerImpersonation.start')(function* start(
    payload: StartCustomerImpersonationPayload,
    actionInvocationId: string,
  ) {
    const { legalEntityId, principalId, tenantId } = scope;
    if (!isStaffBrowserSession(scope) || legalEntityId === undefined) {
      return yield* rejected(
        'customer_impersonation_staff_session_required',
        'Only a signed-in staff member may act as a customer',
      );
    }
    const [shopOrigin, accounts] = yield* Effect.all(
      [
        shopOriginOf(scope, payload.channel),
        customerPortalAccountOf(transaction, payload.customerPrincipalId).pipe(Effect.mapError(unavailable)),
      ],
      { concurrency: 1 },
    );
    const [account] = accounts;
    // A staff account has no customer enrollment, so the owner's rows never name it.
    if (account === undefined || accounts.length !== 1 || payload.customerPrincipalId === principalId) {
      return yield* ineligible();
    }
    const directory = yield* loadAssignablePrincipalDirectory(transaction, scope).pipe(Effect.mapError(unavailable));
    const staff = directory.members.find(({ principalRef }) => principalRef.principalId === principalId);
    if (staff === undefined) {
      return yield* rejected(
        'customer_impersonation_staff_session_required',
        'Only a member of the company may act as its customer',
      );
    }
    yield* impersonations.settleExpired.pipe(Effect.mapError(unavailable));
    const started = yield* impersonations
      .start({
        actionInvocationId,
        customerPrincipalId: payload.customerPrincipalId,
        handoffDigest: payload.handoffDigest,
        legalEntityId,
        providerSubjectId: account.provider_subject_id,
        reason: payload.reason,
        staffName: staff.displayName,
        staffPrincipalId: principalId,
        tenantId,
        testOrders: payload.testOrders,
      })
      .pipe(Effect.mapError(unavailable));
    if (Option.isNone(started)) {
      return yield* ineligible();
    }
    return {
      ...started.value,
      impersonationId: StartCustomerImpersonationResultSchema.fields.impersonationId.make(
        started.value.impersonationId,
      ),
      shopOrigin,
    };
  });
  return { start } satisfies StartCustomerImpersonationServices;
});
