import type { CatalogPurchaseProduct, CatalogPurchaseVariant } from "./catalog-types";
import {
  firstOrderableQuantity,
  orderQuantityStep,
} from "@app/merchandise-storefront-contracts/order-quantity";
import type { OrderQuantityMode } from "@app/merchandise-storefront-contracts/merchandise-model";

/** A supplied ERP multiple is independent of the minimum and the physical pack. */
export const purchaseConstraints = (
  minimumQuantity: number,
  packageQuantity?: number,
  orderQuantityMode?: OrderQuantityMode,
  sourceOrderMultiple?: number,
) => {
  const unit = { minimumQuantity, orderQuantityMode, packageQuantity, sourceOrderMultiple };
  return {
    minimumQuantity: firstOrderableQuantity(unit),
    quantityStep: orderQuantityStep(unit) ?? minimumQuantity,
  };
};

/** Cart snapshots keep the projected step, not the already rounded minimum. */
export const cartPurchaseTerms = (
  item: CatalogPurchaseProduct | CatalogPurchaseVariant,
  backorders: boolean,
) => ({
  minimumQuantity: item.minimumQuantity,
  quantityStep: item.quantityStep,
  stockCount: backorders ? (item.belowPackage?.stockOnHand ?? item.stockCount) : item.stockCount,
});
