import { tenantLegalEntityRlsPolicies } from '@app/core-runtime';
import { index, unique, integer, jsonb, pgSchema, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { Configuration } from '../../shared/domain/configuration.ts';
import type { ProviderHealthObservation } from '../../shared/domain/provider.ts';

export const deliverySchema = pgSchema('delivery');
const scope = () => ({ legalEntityId: uuid('legal_entity_id').notNull(), tenantId: uuid('tenant_id').notNull() });
export const configurations = deliverySchema.table.withRLS(
  'configurations',
  {
    ...scope(),
    state: jsonb('state').$type<Configuration>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.legalEntityId] }),
    ...tenantLegalEntityRlsPolicies('configurations', t.tenantId, t.legalEntityId),
  ],
);
export const configurationAudit = deliverySchema.table.withRLS(
  'configuration_audit',
  {
    ...scope(),
    actor: uuid('actor').notNull(),
    at: timestamp('at', { withTimezone: true }).defaultNow().notNull(),
    changes: text('changes').array().notNull(),
    invocation: uuid('invocation').notNull(),
    previous: integer('previous').notNull(),
    revision: integer('revision').notNull(),
    target: text('target').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.legalEntityId, t.invocation] }),
    ...tenantLegalEntityRlsPolicies('configuration_audit', t.tenantId, t.legalEntityId),
  ],
);
export const observations = deliverySchema.table.withRLS(
  'health_observations',
  {
    ...scope(),
    id: uuid('id').defaultRandom().notNull(),
    observation: jsonb('observation').$type<ProviderHealthObservation>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.legalEntityId, t.id] }),
    ...tenantLegalEntityRlsPolicies('health_observations', t.tenantId, t.legalEntityId),
  ],
);

// Audience-bound replay protection runs before Core installs tenant scope.
export const gatewayAssertionRedemptions = deliverySchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique('delivery_gateway_redemptions_identity_uk').on(t.issuer, t.audience, t.jti),
    index('delivery_gateway_redemptions_expiry_idx').on(t.expiresAt),
  ],
);

// An adapter decision is bound to the exact hashed purchase and destination. Health is never eligibility.
export const serviceDecisions = deliverySchema.table.withRLS(
  'service_decisions',
  {
    ...scope(),
    id: uuid('id').defaultRandom().notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    revision: text('revision').notNull(),
    routeRef: text('route_ref').notNull(),
    routeRevision: text('route_revision').notNull(),
    status: text('status').notNull(),
    targetRef: text('target_ref').notNull(),
    validUntil: timestamp('valid_until', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.legalEntityId, t.id] }),
    index('delivery_service_lookup').on(t.tenantId, t.legalEntityId, t.targetRef, t.observedAt),
    ...tenantLegalEntityRlsPolicies('service_decisions', t.tenantId, t.legalEntityId),
  ],
);
