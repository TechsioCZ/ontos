/**
 * What the Cart reads of a Catalog Quantity Preparation (E29 #1947): the public handoff reduced to the preparation the
 * owner ports state. A failure carries nothing else.
 */
import type { CatalogQuantityHandoff } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { CatalogPreparationAnswer } from './cart-owner-ports.ts';

/** The public Catalog handoff, reduced to what the Cart reads of it; a failure carries nothing else. */
export const catalogPreparationOf = (handoff: CatalogQuantityHandoff): CatalogPreparationAnswer => {
  if (handoff.status !== 'READY') {
    return { status: handoff.status };
  }
  const { packageRevision, quantity } = handoff;
  const ready = {
    equivalentSelectionKey: handoff.equivalentSelectionKey,
    ownerRevision: handoff.ownerRevision,
    quantity: {
      changed: quantity.changed,
      notice: quantity.notice,
      requested: quantity.requested,
      resulting: quantity.resulting,
      rounding: quantity.rounding,
      step: quantity.step,
      tenantId: quantity.tenantId,
      unitRuleRevision: quantity.unitRuleRevision,
    },
    selection: handoff.selection,
    status: 'READY',
    unitRef: handoff.unitRef,
  } as const;
  if (packageRevision === undefined) {
    return ready;
  }
  return {
    ...ready,
    packageRevision: { reference: packageRevision.reference, setComposition: packageRevision.setComposition },
  };
};
