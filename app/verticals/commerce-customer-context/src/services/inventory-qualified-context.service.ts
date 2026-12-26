/**
 * The producer of the Inventory-qualified slice of a purchase intent (#1935). It first verifies the purchase-purpose
 * context of that intent from the owner facts; a refusal or an owner that cannot answer is stated as such. The slice
 * then states the Customer Configuration of the Tenant exactly as its owner states it now. Without that statement
 * (missing, stale, of another Tenant or contradicting) the answer is `UNAVAILABLE`: never a positive slice, never a
 * derived or client-supplied Customer Configuration, never a literal that claims verification.
 */
import type {
  InventoryQualifiedContextOutcome,
  InventoryQualifiedContextRequest,
} from '@app/commerce-customer-context-contracts/domain/inventory-qualified-context';
import type { PurchasePurposeContextEvidence } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { Effect, Match, Option } from 'effect';

import { formatStatedAt } from './inventory-customer-configuration.service.ts';
import type {
  CurrentCustomerConfiguration,
  InventoryCustomerConfigurationSource,
} from './inventory-customer-configuration.service.ts';
import type { PurchasePurposeContextAuthority } from './purchase-purpose-context.service.ts';

export interface InventoryQualifiedContextProducer {
  readonly produce: (request: InventoryQualifiedContextRequest) => Effect.Effect<InventoryQualifiedContextOutcome>;
}

const refused = (reason: 'CONTEXT_MISMATCH' | 'CONTEXT_NOT_AUTHORIZED'): InventoryQualifiedContextOutcome => ({
  _tag: 'INVENTORY_QUALIFIED_CONTEXT_REFUSED',
  reason,
});

const unavailable = (
  reason: 'CUSTOMER_CONFIGURATION_OWNER_UNAVAILABLE' | 'PURCHASE_CONTEXT_UNAVAILABLE',
): InventoryQualifiedContextOutcome => ({
  _tag: 'INVENTORY_QUALIFIED_CONTEXT_UNAVAILABLE',
  reason,
  retryable: true,
});

/** The slice in the field names of Inventory's qualified context: the verified scope and the owner's statement. */
const sliceOf = (
  { scope }: PurchasePurposeContextEvidence,
  stated: CurrentCustomerConfiguration,
): InventoryQualifiedContextOutcome => ({
  _tag: 'INVENTORY_QUALIFIED_CONTEXT_CURRENT',
  channel: scope.channelId,
  commerceMarketRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: scope.marketId,
    resourceType: 'commerce.market-catalog.market',
    tenantId: scope.tenantId,
  },
  customerConfigurationId: stated.customerConfigurationId,
  evidenceRef: stated.evidenceRef,
  observedAt: formatStatedAt(stated.observedAt),
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: scope.sellingLegalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId: scope.tenantId,
  },
  storefrontRef: { appId: scope.storefrontId, tenantId: scope.tenantId },
  tenantId: scope.tenantId,
});

const verifiedSlice = (
  source: InventoryCustomerConfigurationSource,
  evidence: PurchasePurposeContextEvidence,
): Effect.Effect<InventoryQualifiedContextOutcome> =>
  source.current(evidence.scope.tenantId).pipe(
    Effect.map(
      Option.match({
        onNone: () => unavailable('CUSTOMER_CONFIGURATION_OWNER_UNAVAILABLE'),
        onSome: (stated) => sliceOf(evidence, stated),
      }),
    ),
  );

export const inventoryQualifiedContextProducer = (
  authority: PurchasePurposeContextAuthority,
  customerConfiguration: InventoryCustomerConfigurationSource,
): InventoryQualifiedContextProducer => ({
  produce: (request) =>
    authority.verify({ contextRef: request.contextRef, request: request.request }).pipe(
      Effect.flatMap((outcome) =>
        Match.value(outcome).pipe(
          Match.tag('PURCHASE_CONTEXT_MISMATCH', () => Effect.succeed(refused('CONTEXT_MISMATCH'))),
          Match.tag('PURCHASE_CONTEXT_NOT_AUTHORIZED', () => Effect.succeed(refused('CONTEXT_NOT_AUTHORIZED'))),
          Match.tag('PURCHASE_CONTEXT_UNAVAILABLE', () => Effect.succeed(unavailable('PURCHASE_CONTEXT_UNAVAILABLE'))),
          Match.tag('PURCHASE_CONTEXT_VERIFIED', ({ evidence }) => verifiedSlice(customerConfiguration, evidence)),
          Match.exhaustive,
        ),
      ),
    ),
});
