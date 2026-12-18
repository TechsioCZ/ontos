import type { RenderProduct, RenderVariantAxis } from '@app/storefront-foundation/render/view';
import { expect, it } from 'effect-rstest';

import type { ChosenValues, VariantOptions } from '../../src/storefront/variant-axes.ts';
import { chosenOf, offeredOf, pick, variantOptionsOf } from '../../src/storefront/variant-axes.ts';

const key = (name: string) => name.padEnd(64, '0');
/** A key as the API states one: opaque, its look tells nothing. */
const opaque = (seed: string) => seed.repeat(32).slice(0, 64);
const RED = key('a1');
const BLUE = key('a2');
const GREEN = key('a3');
const SMALL = key('b1');
const LARGE = key('b2');

const COLOUR: RenderVariantAxis = {
  id: 'axis-colour',
  label: 'Barva',
  values: [
    { items: [{ kind: 'controlled', label: 'Červená', valueId: 'red' }], key: RED },
    { items: [{ kind: 'controlled', valueId: 'blue' }], key: BLUE },
    { items: [{ kind: 'controlled', label: 'Zelená', valueId: 'green' }], key: GREEN },
  ],
};
const SIZE: RenderVariantAxis = {
  id: 'axis-size',
  values: [
    { items: [{ amount: '10', kind: 'measurement', unitId: 'unit-cm', unitLabel: 'cm' }], key: SMALL },
    { items: [{ kind: 'special', state: 'NOT_APPLICABLE' }], key: LARGE },
  ],
};

const variant = (id: string, colour: string, size: string) => ({
  axisValues: [
    { axisId: COLOUR.id, key: colour },
    { axisId: SIZE.id, key: size },
  ],
  id,
  unitId: 'unit',
});

/** Five of the six combinations are listed: green comes only small. */
const product = (overrides: Partial<RenderProduct> = {}): RenderProduct => ({
  name: 'Kladivo',
  purchaseScope: 'PUBLIC:-',
  variantAxes: [COLOUR, SIZE],
  variantParameter: 'variant',
  variants: [
    variant('red-small', RED, SMALL),
    variant('red-large', RED, LARGE),
    variant('blue-small', BLUE, SMALL),
    variant('blue-large', BLUE, LARGE),
    variant('green-small', GREEN, SMALL),
  ],
  ...overrides,
});

const optionsOf = (of: RenderProduct): VariantOptions => {
  const options = variantOptionsOf(of);
  if (options === undefined) {
    throw new Error('the Product offers no options');
  }
  return options;
};

/** Each axis as `key:STATE[>target]`, in the order offered. */
const offered = (options: VariantOptions, chosen: ChosenValues) =>
  offeredOf(options, chosen).map(({ axis, values }) => ({
    axis: axis.id,
    values: values.map((value) =>
      value.state === 'AVAILABLE'
        ? `${value.value.key.slice(0, 2)}>${value.target}`
        : `${value.value.key.slice(0, 2)}:${value.state}`,
    ),
  }));

it('offers every axis and value in the page model order, and with nothing chosen every value a listed Variant has', () => {
  const options = optionsOf(product());
  const nothing = chosenOf(options);
  expect(nothing).toEqual([null, null]);
  expect(offered(options, nothing)).toEqual([
    { axis: 'axis-colour', values: ['a1>red-small', 'a2>blue-small', 'a3>green-small'] },
    { axis: 'axis-size', values: ['b1>red-small', 'b2>red-large'] },
  ]);
});

it('chooses exactly the one listed Variant of every full combination, and no Variant while one axis is open', () => {
  const options = optionsOf(product());
  const expected = [
    [RED, SMALL, 'red-small'],
    [RED, LARGE, 'red-large'],
    [BLUE, SMALL, 'blue-small'],
    [BLUE, LARGE, 'blue-large'],
    [GREEN, SMALL, 'green-small'],
  ] as const;
  for (const [colour, size, variantId] of expected) {
    const first = pick(options, chosenOf(options), 0, colour);
    expect(first).toEqual({ chosen: [colour, null] });
    expect(pick(options, first.chosen, 1, size)).toEqual({ chosen: [colour, size], variantId });
    // The other order of choosing reaches the same Variant.
    const sized = pick(options, chosenOf(options), 1, size);
    expect(pick(options, sized.chosen, 0, colour).variantId).toBe(variantId);
  }
});

it('shows a value no listed Variant has with the other chosen values as unavailable, and does not take it', () => {
  const options = optionsOf(product());
  const green = pick(options, chosenOf(options), 0, GREEN).chosen;
  expect(offered(options, green)[1]).toEqual({ axis: 'axis-size', values: ['b1>green-small', 'b2:UNAVAILABLE'] });
  expect(pick(options, green, 1, LARGE)).toEqual({ chosen: green });
  const large = chosenOf(options, 'blue-large');
  expect(offered(options, large)).toEqual([
    { axis: 'axis-colour', values: ['a1>red-large', 'a2:CHOSEN', 'a3:UNAVAILABLE'] },
    { axis: 'axis-size', values: ['b1>blue-small', 'b2:CHOSEN'] },
  ]);
  expect(pick(options, large, 0, GREEN)).toEqual({ chosen: large, variantId: 'blue-large' });
});

it('switches to the one Variant that differs on one axis, and opens a chosen value again when it is picked again', () => {
  const options = optionsOf(product());
  const chosen = chosenOf(options, 'blue-large');
  expect(pick(options, chosen, 0, RED)).toEqual({ chosen: [RED, LARGE], variantId: 'red-large' });
  const opened = pick(options, chosen, 1, LARGE);
  expect(opened).toEqual({ chosen: [BLUE, null] });
  // With the size open again, green can be chosen, and then only its one size.
  const green = pick(options, opened.chosen, 0, GREEN);
  expect(green).toEqual({ chosen: [GREEN, null] });
  expect(pick(options, green.chosen, 1, SMALL).variantId).toBe('green-small');
});

it('starts on the values of the Variant the page arrived with, and on none for a Variant it does not list', () => {
  const options = optionsOf(product());
  expect(chosenOf(options, 'green-small')).toEqual([GREEN, SMALL]);
  expect(chosenOf(options, 'not-listed')).toEqual([null, null]);
});

it('offers a Product with one axis each value as its one Variant, and opens the choice when the chosen value is picked', () => {
  const options = optionsOf(
    product({
      variantAxes: [COLOUR],
      variants: [RED, BLUE, GREEN].map((colour, index) => ({
        axisValues: [{ axisId: COLOUR.id, key: colour }],
        id: `v${String(index)}`,
      })),
    }),
  );
  const chosen = chosenOf(options, 'v1');
  expect(offered(options, chosen)).toEqual([{ axis: 'axis-colour', values: ['a1>v0', 'a2:CHOSEN', 'a3>v2'] }]);
  expect(pick(options, chosen, 0, GREEN)).toEqual({ chosen: [GREEN], variantId: 'v2' });
  expect(pick(options, chosen, 0, BLUE)).toEqual({ chosen: [null] });
});

it('chooses the Variants of a Product with no axes whole', () => {
  const { variantAxes: _none, ...plain } = product();
  expect(variantOptionsOf({ ...plain, variants: plain.variants.map(({ id }) => ({ id })) })).toBeUndefined();
  expect(variantOptionsOf(product({ variantAxes: [] }))).toBeUndefined();
  expect(variantOptionsOf(product({ variants: [] }))).toBeUndefined();
});

it('chooses the Variants whole when the axes do not tell the listed ones apart', () => {
  const listed = product().variants;
  // Two listed Variants with the same value on every axis.
  expect(variantOptionsOf(product({ variants: [...listed, variant('red-small-2', RED, SMALL)] }))).toBeUndefined();
  // A Variant without a value on an axis, or with one the axis does not name.
  expect(
    variantOptionsOf(product({ variants: [...listed, { axisValues: [{ axisId: COLOUR.id, key: RED }], id: 'red' }] })),
  ).toBeUndefined();
  expect(variantOptionsOf(product({ variants: [...listed, variant('odd', RED, key('ff'))] }))).toBeUndefined();
  // A value no listed Variant has would tell of a Variant the page does not list.
  expect(variantOptionsOf(product({ variants: listed.filter(({ id }) => id !== 'green-small') }))).toBeUndefined();
});

it('chooses the Variants of a Product whole when the page model states no axes for them', () => {
  // One listed Variant: no axis distinguishes anything, so the page model states none.
  const { variantAxes: _stated, ...single } = product({ variants: [{ id: 'only', unitId: 'unit' }] });
  expect(variantOptionsOf(single)).toBeUndefined();
  // Variants told apart only by a text, or by values Catalog does not disclose: the page model states no axis.
  const { variantAxes: _none, ...plain } = product();
  expect(
    variantOptionsOf({ ...plain, variants: plain.variants.map(({ id, unitId }) => ({ id, unitId })) }),
  ).toBeUndefined();
});

it('treats a value key as opaque: only equal keys are the same value, whatever they look like', () => {
  const [first, second] = [opaque('9f'), opaque('3b')];
  const length: RenderVariantAxis = {
    id: 'axis-length',
    values: [
      { items: [{ amount: '10', kind: 'measurement', unitId: 'unit-cm' }], key: first },
      { items: [{ amount: '20', kind: 'measurement', unitId: 'unit-cm' }], key: second },
    ],
  };
  const options = optionsOf(
    product({
      variantAxes: [length],
      variants: [
        { axisValues: [{ axisId: length.id, key: second }], id: 'long' },
        { axisValues: [{ axisId: length.id, key: first }], id: 'short' },
      ],
    }),
  );
  // The values keep the page model's order, not the order of the Variants that carry them.
  expect(offered(options, chosenOf(options))).toEqual([{ axis: 'axis-length', values: ['9f>short', '3b>long'] }]);
  expect(pick(options, chosenOf(options), 0, second)).toEqual({ chosen: [second], variantId: 'long' });
});
