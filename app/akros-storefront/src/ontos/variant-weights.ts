import variantWeights from "@/catalog-import/generated/variant-weights.generated.json";

const weights: Readonly<Record<string, number | undefined>> = variantWeights;
const weightUnits = new Set(["ks", "m"]);

/**
 * Display-only kilograms per piece or metre when Merchandise supplies no measurement. The legacy
 * index records a weight by SKU, not a carrier measurement or a conversion between sales units.
 */
export const sourceUnitWeightKg = (sku: string, unit: string): number | undefined => {
  if (!weightUnits.has(unit.trim().toLowerCase())) {
    return undefined;
  }
  const weight = weights[sku.trim().toLowerCase()];
  return weight !== undefined && Number.isFinite(weight) && weight > 0 ? weight : undefined;
};
