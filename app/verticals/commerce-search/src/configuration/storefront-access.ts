/**
 * The record target of a per-shop Search grant: one Storefront is the record that record-scoped Search
 * capabilities name (O9, #1771).
 */
export const storefrontAccessTarget = (storefrontAppId: string) => ({
  moduleKey: 'commerce.search',
  recordKey: storefrontAppId,
});
