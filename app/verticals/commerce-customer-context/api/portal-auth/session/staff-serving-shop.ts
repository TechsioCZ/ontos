import type { TrustedPrincipalContext } from '@app/core-runtime';
import type { OperationPrincipalVerificationError } from '@app/core-runtime/http/principal-authentication';
import { Effect, Layer, Option } from 'effect';

import type { StaffShop } from '../../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import { StaffImpersonationUnavailable } from '../../../src/portal-auth/impersonation/staff-impersonation-unavailable.ts';
import { readStorefrontRealmCaller, redeemStorefrontRealmCaller } from '../../auth/action-principal.ts';
import { StaffServingShop } from './staff-serving-shop-service.ts';

/** The shop a storefront's workload stands for; none for a caller that names no company or no Storefront Application. */
export const servingShopOf = ({
  legalEntityId,
  tenantId,
  trustedStorefrontId,
}: Pick<TrustedPrincipalContext, 'legalEntityId' | 'tenantId' | 'trustedStorefrontId'>): Option.Option<StaffShop> =>
  legalEntityId === undefined || trustedStorefrontId === undefined
    ? Option.none()
    : Option.some({ legalEntityId, storefrontAppId: trustedStorefrontId, tenantId });

const notJudged = (cause: unknown) =>
  Effect.fail(
    Object.defineProperty(new StaffImpersonationUnavailable({ operation: 'serving-shop' }), 'cause', {
      configurable: true,
      value: cause,
    }),
  );
const noShop = () => Effect.succeedNone;

/** An assertion that proves no shop is no shop; one that cannot be judged now is a failure. */
const shopOf = <Requirements>(
  caller: Effect.Effect<TrustedPrincipalContext, OperationPrincipalVerificationError, Requirements>,
): Effect.Effect<Option.Option<StaffShop>, StaffImpersonationUnavailable, Requirements> =>
  caller.pipe(
    Effect.map(servingShopOf),
    Effect.catchTags({
      ActionPrincipalConfigurationError: notJudged,
      ActionPrincipalExpiredError: noShop,
      ActionPrincipalInvalidError: noShop,
      ActionPrincipalMissingError: noShop,
      ActionPrincipalScopeError: noShop,
      ActionPrincipalUnavailableError: notJudged,
    }),
  );

type CallerServices =
  | Effect.Services<ReturnType<typeof redeemStorefrontRealmCaller>>
  | Effect.Services<ReturnType<typeof readStorefrontRealmCaller>>;

export const StaffServingShopLive = Layer.effect(
  StaffServingShop,
  Effect.gen(function* makeStaffServingShop() {
    const services = yield* Effect.context<CallerServices>();
    return StaffServingShop.of({
      redeem: (authorization) =>
        authorization.pipe(redeemStorefrontRealmCaller, shopOf, Effect.provideContext(services)),
      verify: (authorization) => authorization.pipe(readStorefrontRealmCaller, shopOf, Effect.provideContext(services)),
    });
  }),
);
