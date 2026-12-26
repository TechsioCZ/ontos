import { Config } from 'effect';

/**
 * The operator's switch for a signed-in customer's Voucher choice (E29, #1957, ADR-0041), off unless set. It stays off until
 * the owner and security review of the three Promotion admissions is recorded: with it off, a signed-in customer's typed
 * Voucher Code and any Voucher choice a signed-in candidate holds are refused before any owner is asked, exactly as before
 * the admissions existed. The value is validated as a boolean; an unusable value is a configuration failure, never "on".
 */
export const SIGNED_IN_VOUCHERS_VARIABLE = 'ONTOS_STOREFRONT_SIGNED_IN_VOUCHERS';

export const signedInVoucherChoicesEnabled = Config.Boolean(SIGNED_IN_VOUCHERS_VARIABLE).pipe(
  Config.withDefault(false),
);
