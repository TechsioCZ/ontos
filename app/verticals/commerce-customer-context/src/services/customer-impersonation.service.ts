import { isVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { holdsStaffSignIn, loadAssignablePrincipalDirectory } from '@app/core-runtime/auth/assignable-principals';
import { readVerifiedGatewayActor } from '@app/core-runtime/auth/system-principal-context-provenance';
import { CurrentRequestEvidence } from '@app/core-runtime/http/request-evidence';
import { Config, Effect, Option, Schema } from 'effect';

import {
  CustomerImpersonationRejected,
  StartCustomerImpersonationResultSchema,
} from '../../shared/actions/start-customer-impersonation.ts';
import type {
  StartCustomerImpersonationPayload,
  StartCustomerImpersonationResult,
} from '../../shared/actions/start-customer-impersonation.ts';
import { staffSignInIdOf } from '../../shared/domain/customer-impersonation.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { customerPortalAccountOf } from '../persistence/customer-portal-accounts-persistence.ts';
import { StaffImpersonations } from '../portal-auth/impersonation/staff-impersonation-service.ts';
import type { StaffRequestClient } from '../portal-auth/audit/audit-contracts.ts';
import { staffImpersonationEnabled } from '../portal-auth/impersonation/staff-impersonation-switch.ts';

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
  staffSignInIdOf(scope.authContextRef) !== undefined &&
  scope.impersonatedByPrincipalId === undefined &&
  scope.delegatedByPrincipalId === undefined &&
  scope.authenticationNamespaceId !== COMMERCE_AUTHENTICATION_NAMESPACE_ID &&
  isVerifiedGatewayPrincipalContext(scope) &&
  readVerifiedGatewayActor(scope) === undefined;

/** The browser the request came from, as Core's own evidence of it reads the headers; null where nothing is known. */
export const currentStaffClient = CurrentRequestEvidence.pipe(
  Effect.map((evidence): StaffRequestClient => ({
    deviceId: evidence?.deviceId ?? null,
    ip: evidence?.realIp ?? evidence?.forwardedFor.at(-1) ?? evidence?.peerIp ?? null,
    userAgent: evidence?.userAgent ?? null,
  })),
);

/** The deployment's AKROS shop and the one company it sells for; the app host gives all three to every owner process. */
const shopConfiguration = Config.all({
  appId: Config.String('ONTOS_AKROS_STOREFRONT_APP_ID'),
  legalEntityId: Config.String('ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID'),
  origin: Config.schema(Schema.URLFromString, 'ONTOS_STOREFRONT_ORIGIN'),
});

const noShop = (cause?: unknown) =>
  rejected('customer_impersonation_shop_unavailable', 'This company has no shop a customer session opens on', cause);

interface ActingShop {
  readonly origin: string;
  readonly storefrontAppId: string;
}

/** The one shop staff of this company may act in; none for a company the deployment runs no shop for. */
export const actingShopOf = Effect.fn('CustomerImpersonation.shop')(function* actingShopOf(
  scope: Pick<OperationalScope, 'legalEntityId'>,
) {
  const shop = yield* shopConfiguration;
  return shop.legalEntityId === scope.legalEntityId
    ? Option.some<ActingShop>({ origin: shop.origin.origin, storefrontAppId: shop.appId })
    : Option.none<ActingShop>();
});

/** The gate asked for the shop the request names, so only the company's own shop, exactly that one, may go on. */
const shopOriginOf = Effect.fnUntraced(function* shopOriginOf(scope: OperationalScope, storefrontAppId: string) {
  const shop = yield* actingShopOf(scope).pipe(Effect.mapError(noShop));
  return Option.isSome(shop) && shop.value.storefrontAppId === storefrontAppId ? shop.value.origin : yield* noShop();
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
  const begin = Effect.fn('CustomerImpersonation.begin')(function* begin(
    payload: StartCustomerImpersonationPayload,
    actionInvocationId: string,
  ) {
    if (!(yield* staffImpersonationEnabled)) {
      return yield* rejected('customer_impersonation_disabled', 'Acting as a customer is switched off');
    }
    const { authContextRef, legalEntityId, principalId, tenantId } = scope;
    if (!isStaffBrowserSession(scope) || authContextRef === undefined || legalEntityId === undefined) {
      return yield* rejected(
        'customer_impersonation_staff_session_required',
        'Only a signed-in staff member may act as a customer',
      );
    }
    const [shopOrigin, accounts] = yield* Effect.all(
      [
        shopOriginOf(scope, payload.storefrontAppId),
        customerPortalAccountOf(transaction, payload.customerPrincipalId).pipe(Effect.mapError(unavailable)),
      ],
      { concurrency: 1 },
    );
    const [account] = accounts;
    // The owner's rows name only enrolled customers of this company; a person with a staff sign-in is never one of them
    // here, even if they shop as well. Every one of these answers the same.
    if (
      account === undefined ||
      accounts.length !== 1 ||
      payload.customerPrincipalId === principalId ||
      (yield* holdsStaffSignIn(transaction, payload.customerPrincipalId).pipe(Effect.mapError(unavailable)))
    ) {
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
        client: yield* currentStaffClient,
        customerPrincipalId: payload.customerPrincipalId,
        handoffDigest: payload.handoffDigest,
        legalEntityId,
        providerSubjectId: account.provider_subject_id,
        reason: payload.reason,
        staffName: staff.displayName,
        staffPrincipalId: principalId,
        staffSessionRef: authContextRef,
        storefrontAppId: payload.storefrontAppId,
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
  /** A refused start is on record by itself, in the realm: the Action's own transaction rolls back with it. */
  const start = (payload: StartCustomerImpersonationPayload, actionInvocationId: string) =>
    begin(payload, actionInvocationId).pipe(
      Effect.tapError((refusal) =>
        currentStaffClient.pipe(
          Effect.flatMap((client) =>
            impersonations.refuse({
              attempt: {
                customerPrincipalId: payload.customerPrincipalId,
                legalEntityId: scope.legalEntityId,
                reason: payload.reason,
                staffPrincipalId: scope.principalId,
                staffSessionRef: scope.authContextRef,
                storefrontAppId: payload.storefrontAppId,
                tenantId: scope.tenantId,
              },
              client,
              code: refusal.code,
              operation: 'start',
            }),
          ),
          Effect.mapError(unavailable),
        ),
      ),
    );
  return { start } satisfies StartCustomerImpersonationServices;
});
