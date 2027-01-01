import { Array as Arr, Schema } from 'effect';

/** The variant fields the ranges read. */
export interface RangeVariant {
  readonly id: string;
  readonly label: string;
  readonly parameters: readonly { readonly label: string; readonly unit: string; readonly value: string }[];
}

export type NumericRange = [number, number];
/** Dimension families the storefront labels in the market language (`variants.dimensions`). */
const VariantDimensionSchema = Schema.Literals([
  'diameter',
  'outerDiameter',
  'length',
  'thickness',
  'wallThickness',
  'width',
  'height',
]);
type VariantDimension = typeof VariantDimensionSchema.Type;
export const variantDimensionNames = {
  diameter: 'Průměr',
  height: 'Výška',
  length: 'Délka',
  outerDiameter: 'Vnější průměr',
  thickness: 'Tloušťka',
  wallThickness: 'Tloušťka stěny',
  width: 'Šířka',
} satisfies Readonly<Record<VariantDimension, string>>;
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
    .normalize('NFD')
    .replaceAll(/[\u0300-\u036F]/gu, '')
    .toLowerCase()
    .trim();
const numberFromText = (text: string) =>
  /^\d+(?:[.,]\d+)?$/u.test(text.trim()) ? Number(text.trim().replace(',', '.')) : null;
const materialThickness = 'sila materialu';
const parameterLabels = new Set([
  'prumer',
  'vnitrni prumer',
  'vnejsi prumer',
  'delka',
  'sirka',
  'vyska',
  'tloustka',
  materialThickness,
]);

const makeFilter = (
  id: string,
  label: string,
  variants: readonly RangeVariant[],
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
  const precision = Math.max(...numbers.map((value) => (String(value).split('.')[1] ?? '').length));
  return {
    bounds: [minimum, maximum],
    id,
    label,
    step: 10 ** -precision,
    values: new Map(Arr.zip(variants, numbers).map(([variant, value]) => [variant.id, value])),
  };
};

/** Label dimensions are interpreted only for these known catalog families. */
export const getVariantRangeFilters = (
  product: { readonly name: string },
  variants: readonly RangeVariant[],
): VariantRangeFilter[] => {
  const [firstVariant] = variants;
  if (firstVariant === undefined || variants.length < 2) {
    return [];
  }
  const name = normalize(product.name);
  let dimensions: { aliases: string[]; dimension: VariantDimension; id: string }[] = [];
  if (/^(?:srouby|vruty|nyty|cepy|zavitove tyce)\b/u.test(name)) {
    dimensions = [
      {
        aliases: ['prumer', 'dimension_a'],
        dimension: 'diameter',
        id: 'diameter',
      },
      { aliases: ['delka', 'dimension_b'], dimension: 'length', id: 'length' },
    ];
  } else if (/^plechy\b/u.test(name)) {
    dimensions = [
      {
        aliases: ['tloustka', materialThickness],
        dimension: 'thickness',
        id: 'thickness',
      },
      { aliases: ['sirka'], dimension: 'width', id: 'width' },
      { aliases: ['delka'], dimension: 'length', id: 'length' },
    ];
  } else if (/^trubky\b/u.test(name)) {
    dimensions = /ctvercov|obdelnikov/u.test(name)
      ? [
          { aliases: ['sirka'], dimension: 'width', id: 'width' },
          { aliases: ['vyska'], dimension: 'height', id: 'height' },
          {
            aliases: ['tloustka', materialThickness],
            dimension: 'wallThickness',
            id: 'thickness',
          },
        ]
      : [
          {
            aliases: ['vnejsi prumer'],
            dimension: 'outerDiameter',
            id: 'diameter',
          },
          {
            aliases: ['tloustka', materialThickness],
            dimension: 'wallThickness',
            id: 'thickness',
          },
        ];
  }
  const parsed = variants.map((variant) => {
    const match = /(?<!\d)\d+(?:[.,]\d+)?(?:\s*[xX×]\s*\d+(?:[.,]\d+)?)+/u.exec(variant.label);
    return match === null ? [] : match[0].split(/[xX×]/u).map(numberFromText);
  });
  if (dimensions.length > 0 && parsed.every((values) => values.length === dimensions.length)) {
    return dimensions.flatMap((dimension, index) => {
      const values = variants.map((variant, variantIndex) => {
        const parsedValue = parsed[variantIndex]?.[index] ?? null;
        const explicit = variant.parameters.find((parameter) => dimension.aliases.includes(normalize(parameter.label)));
        // The parameter staff edit in OntOS wins over the label; another unit must not silently become a filter.
        if (explicit !== undefined) {
          if (explicit.unit !== '' && normalize(explicit.unit) !== 'mm') {
            return null;
          }
          return numberFromText(explicit.value);
        }
        return parsedValue;
      });
      const filter = makeFilter(dimension.id, `${variantDimensionNames[dimension.dimension]} (mm)`, variants, values);
      return filter === null ? [] : [{ ...filter, dimension: dimension.dimension, unit: 'mm' }];
    });
  }
  // Outside known families, use only explicit, fully populated, human-readable dimensions.
  return firstVariant.parameters.flatMap((parameter) => {
    const key = normalize(parameter.label);
    if (!parameterLabels.has(key)) {
      return [];
    }
    const values = variants.map((variant) => {
      const source = variant.parameters.find((item) => normalize(item.label) === key && item.unit === parameter.unit);
      return source === undefined ? null : numberFromText(source.value);
    });
    const unitSuffix = parameter.unit === '' ? '' : ` (${parameter.unit})`;
    const filter = makeFilter(`parameter-${key}`, `${parameter.label}${unitSuffix}`, variants, values);
    return filter === null ? [] : [filter];
  });
};
