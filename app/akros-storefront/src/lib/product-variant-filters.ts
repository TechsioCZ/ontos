import type { CatalogProduct, CatalogProductVariant } from "@/ontos/catalog-types";

/** The variant fields the filters read (full and purchase variants both have them). */
type FilterVariant = Pick<CatalogProductVariant, "id" | "label" | "parameters">;

export type NumericRange = [number, number];
/** Dimension families the storefront labels in the market language (`variants.dimensions`). */
type VariantDimension =
  | "diameter"
  | "outerDiameter"
  | "length"
  | "thickness"
  | "wallThickness"
  | "width"
  | "height";
export interface VariantRangeFilter {
  bounds: NumericRange;
  dimension?: VariantDimension;
  id: string;
  /** Czech label (with unit); a known `dimension` is relabelled by the market dictionary. */
  label: string;
  step: number;
  /** Unit of a known dimension (`mm`). */
  unit?: string;
  values: ReadonlyMap<string, number>;
}

const normalize = (text: string) =>
  text
    .normalize("NFD")
    .replaceAll(/[\u0300-\u036F]/gu, "")
    .toLowerCase()
    .trim();
const numberFromText = (text: string) =>
  /^\d+(?:[.,]\d+)?$/u.test(text.trim()) ? Number(text.trim().replace(",", ".")) : null;
const materialThickness = "sila materialu";
const parameterLabels = new Set([
  "prumer",
  "vnitrni prumer",
  "vnejsi prumer",
  "delka",
  "sirka",
  "vyska",
  "tloustka",
  materialThickness,
]);

const makeFilter = (
  id: string,
  label: string,
  variants: readonly FilterVariant[],
  values: (number | null)[],
): VariantRangeFilter | null => {
  if (values.some((value) => value === null || !Number.isFinite(value) || value <= 0)) {
    return null;
  }
  const numbers = values.filter((value): value is number => value !== null);
  const minimum = Math.min(...numbers);
  const maximum = Math.max(...numbers);
  if (minimum >= maximum) {
    return null;
  }
  const precision = Math.max(...numbers.map((value) => (String(value).split(".")[1] ?? "").length));
  return {
    bounds: [minimum, maximum],
    id,
    label,
    step: 10 ** -precision,
    values: new Map(variants.map((variant, index) => [variant.id, numbers[index]])),
  };
};

/** Label dimensions are interpreted only for these known catalog families. */
export const getVariantRangeFilters = (
  product: Pick<CatalogProduct, "name">,
  variants: readonly FilterVariant[],
): VariantRangeFilter[] => {
  if (variants.length < 2) {
    return [];
  }
  const name = normalize(product.name);
  let dimensions: { aliases: string[]; dimension: VariantDimension; id: string; label: string }[] =
    [];
  if (/^(?:srouby|vruty|nyty|cepy|zavitove tyce)\b/u.test(name)) {
    dimensions = [
      {
        aliases: ["prumer", "dimension_a"],
        dimension: "diameter",
        id: "diameter",
        label: "Průměr",
      },
      { aliases: ["delka", "dimension_b"], dimension: "length", id: "length", label: "Délka" },
    ];
  } else if (/^plechy\b/u.test(name)) {
    dimensions = [
      {
        aliases: ["tloustka", materialThickness],
        dimension: "thickness",
        id: "thickness",
        label: "Tloušťka",
      },
      { aliases: ["sirka"], dimension: "width", id: "width", label: "Šířka" },
      { aliases: ["delka"], dimension: "length", id: "length", label: "Délka" },
    ];
  } else if (/^trubky\b/u.test(name)) {
    dimensions = /ctvercov|obdelnikov/u.test(name)
      ? [
          { aliases: ["sirka"], dimension: "width", id: "width", label: "Šířka" },
          { aliases: ["vyska"], dimension: "height", id: "height", label: "Výška" },
          {
            aliases: ["tloustka", materialThickness],
            dimension: "wallThickness",
            id: "thickness",
            label: "Tloušťka stěny",
          },
        ]
      : [
          {
            aliases: ["vnejsi prumer"],
            dimension: "outerDiameter",
            id: "diameter",
            label: "Vnější průměr",
          },
          {
            aliases: ["tloustka", materialThickness],
            dimension: "wallThickness",
            id: "thickness",
            label: "Tloušťka stěny",
          },
        ];
  }
  const parsed = variants.map((variant) => {
    const match = /(?<!\d)\d+(?:[.,]\d+)?(?:\s*[xX×]\s*\d+(?:[.,]\d+)?)+/u.exec(variant.label);
    return match ? match[0].split(/[xX×]/u).map(numberFromText) : [];
  });
  if (dimensions.length && parsed.every((values) => values.length === dimensions.length)) {
    return dimensions.flatMap((dimension, index) => {
      const values = variants.map((variant, variantIndex) => {
        const parsedValue = parsed[variantIndex][index];
        const explicit = variant.parameters.find((parameter) =>
          dimension.aliases.includes(normalize(parameter.label)),
        );
        // The parameter staff edit in OntOS wins over the label; another unit must not silently become a filter.
        if (explicit) {
          if (explicit.unit && normalize(explicit.unit) !== "mm") {
            return null;
          }
          return numberFromText(explicit.value);
        }
        return parsedValue;
      });
      const filter = makeFilter(dimension.id, `${dimension.label} (mm)`, variants, values);
      return filter ? [{ ...filter, dimension: dimension.dimension, unit: "mm" }] : [];
    });
  }
  // Outside known families, use only explicit, fully populated, human-readable dimensions.
  return variants[0].parameters.flatMap((parameter) => {
    const key = normalize(parameter.label);
    if (!parameterLabels.has(key)) {
      return [];
    }
    const values = variants.map((variant) => {
      const source = variant.parameters.find(
        (item) => normalize(item.label) === key && item.unit === parameter.unit,
      );
      return source ? numberFromText(source.value) : null;
    });
    const unitSuffix = parameter.unit ? ` (${parameter.unit})` : "";
    const filter = makeFilter(
      `parameter-${key}`,
      `${parameter.label}${unitSuffix}`,
      variants,
      values,
    );
    return filter ? [filter] : [];
  });
};
