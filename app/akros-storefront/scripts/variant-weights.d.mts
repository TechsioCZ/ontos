interface WeightSource {
  netWeight?: number;
  sku?: string;
  sourceNetWeight?: number;
  unit?: string;
}

/** SKU (trimmed, lower case) → kg per sales unit; see variant-weights.mjs. */
export function buildVariantWeights(
  products: readonly (WeightSource & { detail?: { variants?: readonly WeightSource[] } })[],
): Record<string, number>;
