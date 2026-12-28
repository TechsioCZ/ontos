import type { Dictionary } from "@/i18n";
import { getProductStockStatus, itemStockLabel } from "@/lib/product-stock";

type AvailabilityInput = Parameters<typeof getProductStockStatus>[0] & { unit: string };

/** The ui-kit AvailabilityStatus of one concrete item; OntOS-unknown stock stays „nelze ověřit“. */
export const describeVariantAvailability = (
  cs: Dictionary,
  item: AvailabilityInput,
  channel?: Parameters<typeof itemStockLabel>[2],
) => {
  const stock = getProductStockStatus(item);
  const label = itemStockLabel(cs, item, channel);
  if (stock === "in-stock") {
    return { label, status: "available" } as const;
  }
  return { label, status: stock === "unknown" ? "unknown" : "unavailable" } as const;
};
