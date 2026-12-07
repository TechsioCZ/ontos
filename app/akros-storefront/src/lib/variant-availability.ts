import type { Dictionary } from "@/i18n";
import { getProductStockStatus, stockStatusLabel } from "@/lib/product-stock";

type AvailabilityInput = Parameters<typeof getProductStockStatus>[0] & { unit: string };

/** The ui-kit AvailabilityStatus of one concrete item; OntOS-unknown stock stays „nelze ověřit“. */
export const describeVariantAvailability = (cs: Dictionary, item: AvailabilityInput) => {
  const stock = getProductStockStatus(item);
  const label = stockStatusLabel(cs, stock, item.belowPackage, item.unit);
  if (stock === "in-stock") {
    return { label, status: "available" } as const;
  }
  return { label, status: stock === "unknown" ? "unknown" : "unavailable" } as const;
};
