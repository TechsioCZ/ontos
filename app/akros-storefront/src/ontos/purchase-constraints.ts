import { firstOrderableQuantity, orderQuantityStep } from "@app/merchandise/domain/order-quantity";
import type { OrderQuantityMode } from "@app/merchandise/domain/merchandise-model";

/** Preserve the owner's legacy rule unless the unit explicitly uses minimum multiples. */
export const purchaseConstraints = (
  minimumQuantity: number,
  packageQuantity?: number,
  orderQuantityMode?: OrderQuantityMode,
) => {
  const unit = { minimumQuantity, orderQuantityMode, packageQuantity };
  return {
    minimumQuantity: firstOrderableQuantity(unit),
    quantityStep: orderQuantityStep(unit) ?? minimumQuantity,
  };
};
