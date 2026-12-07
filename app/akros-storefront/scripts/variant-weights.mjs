/// <reference lib="es2023.array" />

/**
 * Unit weights from the AKROS source feed (`net_weight`, kg per sales unit), keyed by SKU.
 * OntOS merchandise has no variant weight yet, so the storefront reads this index (server only) to show
 * variant weights and the cart weight. Only positive weights of piece (`ks`) and metre (`m`) goods are kept;
 * zero, missing or other units stay unknown (Kai's approved rule, plans/akros-weight.plan.md).
 */
const weightUnits = new Set(["ks", "m"]);

/**
 * @typedef {object} WeightSource
 * @property {number} [netWeight] Product kilograms per sales unit.
 * @property {string} [sku] Source stock-keeping identifier.
 * @property {number} [sourceNetWeight] Variant kilograms per sales unit.
 * @property {string} [unit] Source sales unit.
 */

/** @param {readonly (WeightSource & { detail?: { variants?: readonly WeightSource[] } })[]} products Source products and their variants. */
export const buildVariantWeights = (products) => {
  /** @type {Map<string, number>} */
  const weights = new Map();
  /** @type {Set<string>} */
  const conflicting = new Set();
  /**
   * @param {{ toString(): string } | null | undefined} sku Source stock-keeping identifier to normalize.
   * @param {{ toString(): string } | null | undefined} unit Source sales unit to normalize.
   * @param {number} [kg] Source kilograms per sales unit.
   */
  const add = (sku, unit, kg = 0) => {
    const key = String(sku ?? "")
      .trim()
      .toLowerCase();
    if (
      !key ||
      !weightUnits.has(
        String(unit ?? "")
          .trim()
          .toLowerCase(),
      )
    ) {
      return;
    }
    if (!Number.isFinite(kg) || kg <= 0) {
      return;
    }
    if (weights.has(key) && weights.get(key) !== kg) {
      conflicting.add(key);
    }
    weights.set(key, kg);
  };
  for (const product of products) {
    const variants = product.detail?.variants ?? [];
    if (variants.length === 0) {
      add(product.sku, product.unit, product.netWeight);
    }
    for (const variant of variants) {
      add(variant.sku, variant.unit, variant.sourceNetWeight);
    }
  }
  // A SKU with two different source weights is ambiguous: unknown, never a guess.
  for (const key of conflicting) {
    weights.delete(key);
  }
  return Object.fromEntries(
    [...weights].toSorted(([a], [b]) => {
      if (a < b) {
        return -1;
      }
      if (a > b) {
        return 1;
      }
      return 0;
    }),
  );
};
