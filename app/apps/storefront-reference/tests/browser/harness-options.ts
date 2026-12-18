import type { PageView, RenderVariantAxis } from '@app/storefront-foundation/render/view';

import { pageFor } from './harness-world.ts';

/** The address of the harness's Product whose Variants are chosen an option at a time. */
export const OPTIONS_PATH = '/options';

const key = (name: string) => name.padEnd(64, '0');
const RED = key('a1');
const BLUE = key('a2');
const SMALL = key('b1');
const LARGE = key('b2');
const COLOUR = 'axis-colour';
const LENGTH = 'axis-length';

const AXES: readonly RenderVariantAxis[] = [
  {
    id: COLOUR,
    label: 'Barva',
    values: [
      { items: [{ kind: 'controlled', label: 'Červená', valueId: 'red' }], key: RED },
      { items: [{ kind: 'controlled', label: 'Modrá', valueId: 'blue' }], key: BLUE },
    ],
  },
  {
    id: LENGTH,
    label: 'Délka',
    values: [
      { items: [{ amount: '10', kind: 'measurement', unitId: 'unit-cm', unitLabel: 'cm' }], key: SMALL },
      { items: [{ amount: '20', kind: 'measurement', unitId: 'unit-cm', unitLabel: 'cm' }], key: LARGE },
    ],
  },
];

/** The value of each listed Variant on the colour and the length: red comes in both lengths, blue only in 20 cm. */
const VALUES = new Map<string, readonly [string, string]>([
  ['variant-1', [RED, SMALL]],
  ['variant-2', [RED, LARGE]],
  ['variant-3', [BLUE, LARGE]],
]);

/**
 * The harness's Product page with Variant Axes, for an address naming this Variant: the Variants and their facts are the
 * harness's own (Variant 1's answer is the slow one, Variant 3's the one that fails), without the Variant that has no unit.
 */
export const optionsPageFor = (variantId: string | null): PageView => {
  const view = pageFor(variantId);
  const { product } = view;
  if (product === undefined) {
    return view;
  }
  return {
    ...view,
    product: {
      ...product,
      variantAxes: AXES,
      variants: product.variants.flatMap((variant) => {
        const values = VALUES.get(variant.id);
        if (values === undefined) {
          return [];
        }
        const [colour, length] = values;
        const axisValues = [
          { axisId: COLOUR, key: colour },
          { axisId: LENGTH, key: length },
        ];
        return [{ ...variant, axisValues }];
      }),
    },
  };
};
