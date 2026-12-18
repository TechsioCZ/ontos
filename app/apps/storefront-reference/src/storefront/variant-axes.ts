import type {
  RenderProduct,
  RenderVariant,
  RenderVariantAxis,
  RenderVariantAxisItem,
  RenderVariantAxisValue,
} from '@app/storefront-foundation/render/view';

/** An item of an axis value that has words a shopper can be shown: a text item's words are never sent, so it has none. */
export type TellableItem = Exclude<RenderVariantAxisItem, { readonly kind: 'text' }>;

export interface OptionValue {
  readonly items: readonly TellableItem[];
  readonly key: string;
}

export interface OptionAxis {
  readonly id: string;
  readonly label?: string | undefined;
  readonly values: readonly OptionValue[];
}

interface Combination {
  /** The Variant's value on each axis, by axis position. */
  readonly keys: readonly string[];
  readonly variantId: string;
}

/**
 * The options of a Product that are chosen one at a time: its Variant Axes, and the value each listed Variant has on
 * every one of them, in the order the page model lists the Variants. Every combination is one listed Variant's and no
 * other combination exists.
 */
export interface VariantOptions {
  readonly axes: readonly OptionAxis[];
  readonly combinations: readonly Combination[];
}

/** The value chosen on each axis, by axis position; `null` where none is chosen. */
export type ChosenValues = readonly (string | null)[];

export type OfferedValue =
  /** The value chosen on its axis. */
  | { readonly state: 'CHOSEN'; readonly value: OptionValue }
  /**
   * A value a listed Variant has together with the values chosen on the other axes. `target` is the first such Variant
   * in the listed order, the one a link names so a page that runs no script still reaches it; with a value chosen on
   * every other axis it is the only one.
   */
  | { readonly state: 'AVAILABLE'; readonly target: string; readonly value: OptionValue }
  /** A value no listed Variant has together with the values chosen on the other axes: it cannot be chosen now. */
  | { readonly state: 'UNAVAILABLE'; readonly value: OptionValue };

export interface OfferedAxis {
  readonly axis: OptionAxis;
  readonly values: readonly OfferedValue[];
}

/** The value with only the items that have words, or none when an item has none or the value has no item. */
const tellableValue = ({ items, key }: RenderVariantAxisValue): OptionValue | null => {
  const tellable = items.flatMap((item) => (item.kind === 'text' ? [] : [item]));
  return tellable.length > 0 && tellable.length === items.length ? { items: tellable, key } : null;
};

/** The axis with words for every value, or none when a value has no words to be shown by. */
const tellableAxis = ({ id, label, values }: RenderVariantAxis): OptionAxis | null => {
  const told = values.flatMap((value) => {
    const tellable = tellableValue(value);
    return tellable === null ? [] : [tellable];
  });
  return told.length === values.length ? { id, label, values: told } : null;
};

/** The Variant's value on each axis, or none when it lacks one or has one the axis does not name. */
const combinationOf = (axes: readonly OptionAxis[], { axisValues = [], id }: RenderVariant): Combination | null => {
  const keys = axes.flatMap(({ id: axisId, values }) => {
    const stated = axisValues.find((value) => value.axisId === axisId);
    return stated !== undefined && values.some(({ key }) => key === stated.key) ? [stated.key] : [];
  });
  return keys.length === axes.length && axisValues.length === axes.length ? { keys, variantId: id } : null;
};

const combinationKey = (keys: ChosenValues): string => keys.join(' ');

const distinct = (words: readonly string[]): boolean => new Set(words).size === words.length;

/**
 * The options of a Product, or none when its Variants are chosen whole: it lists no Variant or has no axes; the axes do
 * not tell its listed Variants apart (a Variant without a value on an axis, a value no listed Variant has, two Variants
 * with the same value on every axis); or a value has no words to be shown by (a text value).
 */
export const variantOptionsOf = (product: RenderProduct): VariantOptions | undefined => {
  const { variantAxes = [], variants } = product;
  const axes = variantAxes.flatMap((axis) => {
    const tellable = tellableAxis(axis);
    return tellable === null ? [] : [tellable];
  });
  const combinations = variants.flatMap((variant) => {
    const combination = combinationOf(axes, variant);
    return combination === null ? [] : [combination];
  });
  const carried = (position: number, key: string) => combinations.some(({ keys }) => keys[position] === key);
  const told =
    axes.length > 0 &&
    axes.length === variantAxes.length &&
    combinations.length > 0 &&
    combinations.length === variants.length &&
    distinct(axes.map(({ id }) => id)) &&
    distinct(combinations.map(({ keys }) => combinationKey(keys))) &&
    axes.every(
      ({ values }, position) =>
        distinct(values.map(({ key }) => key)) && values.every(({ key }) => carried(position, key)),
    );
  return told ? { axes, combinations } : undefined;
};

/** The values of this Variant, or none chosen when no Variant, or one that is not among the options, is named. */
export const chosenOf = (options: VariantOptions, variantId?: string): ChosenValues =>
  options.combinations.find((combination) => combination.variantId === variantId)?.keys ?? options.axes.map(() => null);

/** Whether the Variant has `key` on the axis at `position` and every value chosen on the other axes. */
const hasWith = (keys: readonly string[], chosen: ChosenValues, position: number, key: string): boolean =>
  keys.length === chosen.length &&
  keys.every((has, axis) => {
    const wanted = axis === position ? key : chosen[axis];
    return wanted === null || wanted === has;
  });

const firstWith = (options: VariantOptions, chosen: ChosenValues, position: number, key: string) =>
  options.combinations.find(({ keys }) => hasWith(keys, chosen, position, key));

const offeredValue = (
  options: VariantOptions,
  chosen: ChosenValues,
  position: number,
  value: OptionValue,
): OfferedValue => {
  if (chosen[position] === value.key) {
    return { state: 'CHOSEN', value };
  }
  const first = firstWith(options, chosen, position, value.key);
  return first === undefined ? { state: 'UNAVAILABLE', value } : { state: 'AVAILABLE', target: first.variantId, value };
};

/** Each axis with its values, in the page model's order, as they can be chosen now. */
export const offeredOf = (options: VariantOptions, chosen: ChosenValues): readonly OfferedAxis[] =>
  options.axes.map((axis, position) => ({
    axis,
    values: axis.values.map((value) => offeredValue(options, chosen, position, value)),
  }));

export interface Picked {
  readonly chosen: ChosenValues;
  /** The listed Variant the choice is, once a value is chosen on every axis; none while the choice is open. */
  readonly variantId?: string | undefined;
}

const pickedOf = (options: VariantOptions, chosen: ChosenValues): Picked => {
  const variant = chosen.includes(null)
    ? undefined
    : options.combinations.find(({ keys }) => combinationKey(keys) === combinationKey(chosen));
  return variant === undefined ? { chosen } : { chosen, variantId: variant.variantId };
};

/**
 * The shopper picked a value on the axis at `position`. A chosen value picked again is unchosen, so a choice that left a
 * value unavailable can be opened again; a value no listed Variant has together with the other chosen values is not
 * taken and the choice stays as it was.
 */
export const pick = (options: VariantOptions, chosen: ChosenValues, position: number, key: string): Picked => {
  const unchoose = chosen[position] === key;
  if (!unchoose && firstWith(options, chosen, position, key) === undefined) {
    return pickedOf(options, chosen);
  }
  return pickedOf(
    options,
    chosen.map((has, axis) => {
      if (axis !== position) {
        return has;
      }
      return unchoose ? null : key;
    }),
  );
};
