import { randomUUID } from 'node:crypto';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect } from 'effect';
import type { PriceGroupCompatibilityContract } from '../../shared/domain/price-group.ts';
import { priceGroupCatalogPersistenceForScope } from '../../src/persistence/price-group-catalog-persistence.ts';

export const seedStorefrontPriceGroup = Effect.fn(function* seedStorefrontPriceGroup(
  scoped: ScopedTransactionExecutor,
  scope: OperationalScope,
  requiredContract: PriceGroupCompatibilityContract,
  at: Date,
  reason: string,
) {
  const { principalId } = scope;
  const catalog = yield* priceGroupCatalogPersistenceForScope(scoped, scope);
  const {
    businessResult: { identity, initialDefinition: definition },
  } = yield* catalog.createPriceGroup({
    actingPrincipalId: principalId,
    actionInvocationId: randomUUID(),
    businessCode: 'DISCOVERY_PRIVATE',
    classificationPurpose: reason,
    compatibilityContracts: [requiredContract],
    description: reason,
    displayName: reason,
    effectiveFrom: at,
    expectedCatalogRevision: 0,
    reason,
    trustedEffectiveAt: at,
  });
  if (
    identity.lifecycle.state !== 'ACTIVE' ||
    identity.lifecycle.retiredAt !== null ||
    identity.createdAtCatalogRevision !== 1
  ) {
    return yield* Effect.fail(new Error('Expected the first active private group in the isolated catalog'));
  }
  return yield* catalog.validateCompatibility(definition.priceGroupRef, requiredContract, at, {
    catalogRevision: definition.acceptedCatalogRevision,
    definitionRevisionId: definition.definitionRevisionId,
    definitionRevisionNumber: definition.revisionNumber,
    meaningFingerprint: definition.meaningFingerprint,
    priceGroupRef: definition.priceGroupRef,
  });
});
