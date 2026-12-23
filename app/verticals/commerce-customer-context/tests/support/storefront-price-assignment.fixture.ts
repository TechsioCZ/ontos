import { randomUUID } from 'node:crypto';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import type { PriceGroupCompatibilityEvidence } from '../../shared/domain/price-group-contracts.ts';
import { RetailPriceGroupProfileTargetSchema } from '../../shared/domain/price-group-contracts.ts';
import { CUSTOMER_PRICE_GROUP_COMPATIBILITY_CONTRACT } from '../../shared/domain/price-group-ports.ts';
import {
  customerPriceGroupAssignmentStoreForTransaction,
  customerPriceGroupProfileValidationForTransaction,
} from '../../src/persistence/price-group-persistence.ts';

export const storefrontAssignmentContract = { contractId: CUSTOMER_PRICE_GROUP_COMPATIBILITY_CONTRACT, version: 1 };
export const assignStorefrontPriceGroup = Effect.fn(function* assignStorefrontPriceGroup(
  scoped: ScopedTransactionExecutor,
  company: OperationalScope & { readonly legalEntityId: string },
  profileId: string,
  compatibility: PriceGroupCompatibilityEvidence,
  reason: string,
) {
  const { principalId, tenantId } = company;
  const { priceGroupRef, trustedOperationAt: effectiveFrom } = compatibility;
  const profile = yield* Schema.decodeUnknownEffect(RetailPriceGroupProfileTargetSchema)({
    kind: 'RETAIL',
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  });
  const current = yield* customerPriceGroupProfileValidationForTransaction(scoped, company).inspect(
    profile,
    effectiveFrom,
  );
  if (!('revision' in current)) {
    return yield* Effect.fail(new Error('Private Retail profile missing'));
  }
  const assigned = yield* customerPriceGroupAssignmentStoreForTransaction(scoped, company).assign({
    actionInvocationId: randomUUID(),
    compatibility,
    effectiveFrom,
    effectiveTo: null,
    expectedProfileRevision: current.revision,
    priceGroupRef,
    principalId,
    profile,
    reason,
    recordedAt: effectiveFrom,
    tenantId,
  });
  if (!('assignment' in assigned) || !assigned.changed) {
    return yield* Effect.fail(new Error('Private Retail assignment not created'));
  }
  return assigned.assignment.assignmentRef.resourceId;
});
