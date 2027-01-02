import { Context } from 'effect';
import type { Effect, Option, Redacted } from 'effect';

import type { StaffShop } from '../../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import type { StaffImpersonationUnavailable } from '../../../src/portal-auth/impersonation/staff-impersonation-unavailable.ts';

type ShopProof = (
  authorization: Redacted.Redacted<string | undefined>,
) => Effect.Effect<Option.Option<StaffShop>, StaffImpersonationUnavailable>;

/** Which shop a request of a staff member comes from: proven by the shop's own workload, never stated by the request. */
export class StaffServingShop extends Context.Service<
  StaffServingShop,
  {
    /** Spends the shop's assertion: the redemption of a code is the only work of its request. */
    readonly redeem: ShopProof;
    /** Reads the assertion without spending it: the route that follows redeems it itself. */
    readonly verify: ShopProof;
  }
>()('@app/commerce-customer-context/api/portal-auth/session/staff-serving-shop-service/StaffServingShop') {}
