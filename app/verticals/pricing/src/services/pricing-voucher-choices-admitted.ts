import { Context } from 'effect';

/**
 * Set by exactly one caller: the purchase-purpose whole-candidate Read, and only for a Guest (#1957, #898). A Guest
 * reaches Promotion as the storefront workload, which holds no customer rights, so carrying the Guest's Voucher choice
 * widens no customer authority. Nothing provides it for a signed-in customer (ADR-0035 amendment, #1808).
 */
export class PricingVoucherChoicesAdmitted extends Context.Service<PricingVoucherChoicesAdmitted, true>()(
  '@app/pricing/services/pricing-voucher-choices-admitted/PricingVoucherChoicesAdmitted',
) {}
