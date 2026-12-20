/**
 * Everything the suite reads from the environment, in one place. Credentials only ever come from here, never from code.
 *
 *   AKROS_URL            AKROS storefront under test (default: STABLE)
 *   AKROS_STAFF_URL      OntOS back office of the same environment (default: STABLE)
 *   AKROS_N1_URL         N1 storefront of the same environment (default: STABLE)
 *   AKROS_STAFF_EMAIL    back-office login that may edit AKROS articles (default: the AKROS e-shop manager)
 *   AKROS_STAFF_PASSWORD back-office password (required by the article check)
 *   AKROS_CUSTOMER_EMAIL / AKROS_CUSTOMER_PASSWORD  an already e-mail-verified customer for the sign-in tests
 */
export const STABLE_SHOP_URL = 'https://ontos-stage-akros.web-revolution.cz';
export const STABLE_STAFF_URL = 'https://ontos-stage.web-revolution.cz';
export const STABLE_N1_URL = 'https://ontos-stage-n1.web-revolution.cz';

export const shopUrl = (): string => process.env.AKROS_URL ?? STABLE_SHOP_URL;
export const b2bUrl = (): string => required('AKROS_B2B_URL');
export const staffUrl = (): string => process.env.AKROS_STAFF_URL ?? STABLE_STAFF_URL;
export const n1Url = (): string => process.env.AKROS_N1_URL ?? STABLE_N1_URL;
export const staffEmail = (): string => process.env.AKROS_STAFF_EMAIL ?? 'eshop@akros.demo';

/** A required variable; the test fails with the name of the variable, never with its value. */
export function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '')
    throw new Error(`${name} is not set; see README.md for the environment variables`);
  return value;
}
