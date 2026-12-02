import { index, pgSchema, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

export const commerceSearchSchema = pgSchema('commerce_search');

/** Technical replay evidence consumed before a Tenant is admitted. No customer data is stored. */
export const gatewayAssertionRedemptions = commerceSearchSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
  },
  (table) => [
    unique('commerce_search_gateway_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('commerce_search_gateway_redemptions_expiry_idx').on(table.expiresAt),
  ],
);
