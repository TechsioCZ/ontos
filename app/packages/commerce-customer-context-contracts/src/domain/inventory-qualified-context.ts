/**
 * The Inventory-qualified slice of the purchase-purpose context (E29 #1935, H1094-02=B): what Customer Context states
 * to Inventory about one exact purchase intent, for Inventory's private `InventoryReservationCommerceContextAuthorityPort`
 * (#1286). The field names are those of Inventory's existing qualified context, so the receiving adapter maps them
 * without translation; Inventory's own independent check of them stays Inventory's.
 *
 * The request names the purchase intent through its purchase-purpose context (#1930) and nothing else. It carries no
 * Customer Configuration: that is an OntOS customer/deployment configuration, not a Buyer, Purchasing Subject or
 * client input, and it can only come from its owner: the Tenant's Current backend configuration Inventory's owner
 * publishes. The slice states it only from that statement; missing, stale, foreign or contradicting evidence is
 * `UNAVAILABLE`, no positive slice is ever stated without it, and no literal states "verified".
 */
import { Schema } from 'effect';

import { resourceId, tenantId } from '../counterparty-refs.ts';
import { PurchasePurposeContextRequestSchema } from './purchase-purpose-context.ts';

const customerConfigurationId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed()).pipe(
    Schema.brand('CustomerConfigurationId'),
  ),
);
const evidenceRef = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed()).pipe(
    Schema.brand('InventoryQualifiedEvidenceRef'),
  ),
);
const storefrontAppId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed()).pipe(
    Schema.brand('StorefrontAppId'),
  ),
);
const resourceRef = <const ModuleId extends string, const ResourceType extends string>(
  moduleId: ModuleId,
  resourceType: ResourceType,
) =>
  Schema.Struct({
    moduleId: Schema.Literal(moduleId),
    resourceId,
    resourceType: Schema.Literal(resourceType),
    tenantId,
  });

export const InventoryQualifiedContextRequestSchema = Schema.Struct({
  /** The purchase-purpose context Customer Context issued for exactly this purchase intent. */
  contextRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  /** The claim the context is verified against; every field is a claim, never a proof. */
  request: PurchasePurposeContextRequestSchema,
});
export type InventoryQualifiedContextRequest = typeof InventoryQualifiedContextRequestSchema.Type;

/** The owner-verified, current slice in the field names of Inventory's qualified context. */
export const InventoryQualifiedContextCurrentSchema = Schema.TaggedStruct('INVENTORY_QUALIFIED_CONTEXT_CURRENT', {
  channel: Schema.Literals(['B2C', 'B2B']),
  commerceMarketRef: resourceRef('commerce.market-catalog', 'commerce.market-catalog.market'),
  customerConfigurationId,
  evidenceRef,
  observedAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
  sellingLegalEntityRef: resourceRef('core.identity', 'core.identity.legal-entity'),
  storefrontRef: Schema.Struct({
    appId: storefrontAppId,
    tenantId,
  }),
  tenantId,
});

export const InventoryQualifiedContextRefusedSchema = Schema.TaggedStruct('INVENTORY_QUALIFIED_CONTEXT_REFUSED', {
  reason: Schema.Literals(['CONTEXT_MISMATCH', 'CONTEXT_NOT_AUTHORIZED']),
});

export const InventoryQualifiedContextUnavailableSchema = Schema.TaggedStruct(
  'INVENTORY_QUALIFIED_CONTEXT_UNAVAILABLE',
  {
    reason: Schema.Literals([
      /** Inventory's owner states no Current, matching Customer Configuration for the Tenant (missing, stale, foreign or conflicting). */
      'CUSTOMER_CONFIGURATION_OWNER_UNAVAILABLE',
      'PURCHASE_CONTEXT_UNAVAILABLE',
    ]),
    retryable: Schema.Literal(true),
  },
);

export const InventoryQualifiedContextOutcomeSchema = Schema.Union([
  InventoryQualifiedContextCurrentSchema,
  InventoryQualifiedContextRefusedSchema,
  InventoryQualifiedContextUnavailableSchema,
]);
export type InventoryQualifiedContextOutcome = typeof InventoryQualifiedContextOutcomeSchema.Type;
