import { defineRelations } from 'drizzle-orm';
import { index, pgSchema, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

export const AVAILABILITY_SCHEMA_NAME = 'availability';

/** Availability stores no business facts: it decides from other owners' Current evidence. */
export const availabilitySchema = pgSchema(AVAILABILITY_SCHEMA_NAME);

/** Global pre-authentication replay identities, independent of Tenant/SLE business rows. */
export const gatewayAssertionRedemptions = availabilitySchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('availability_gateway_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('availability_gateway_redemptions_expiry_idx').on(table.expiresAt),
  ],
);

export const AVAILABILITY_TABLES = [gatewayAssertionRedemptions] as const;

export const availabilityRelations = defineRelations({ gatewayAssertionRedemptions });
