import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';

import { StorefrontProductsDetailResponseSchema } from '@app/commerce-storefront-api-contracts/products';
import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { client, decodeJson, json, makeWire, unroutedStorefront } from './storefront-wire-edge.ts';
import type { Owners, Sent } from './storefront-wire-edge.ts';

const productId = '33333333-3333-4333-8333-333333333333';
const colourAxis = '5a1eaf07-ec5d-4fa8-a0cd-8e1e5e8bef66';
const red = '6b2fb018-fd6e-4ab9-b1de-9f2f6f9cc077';
const blue = '6b2fb018-fd6e-4ab9-b1de-9f2f6f9cc078';
const green = '6b2fb018-fd6e-4ab9-b1de-9f2f6f9cc079';
const variants = {
  blue: '0c000000-0000-4000-8000-000000000002',
  green: '0c000000-0000-4000-8000-000000000003',
  red: '0c000000-0000-4000-8000-000000000001',
} as const;
/** Catalog's own keys of the three colours; none may reach a storefront. */
const catalogKeys = { blue: 'b'.repeat(64), green: 'c'.repeat(64), red: 'a'.repeat(64) } as const;
type Colour = keyof typeof variants;
const valueIds = { blue, green, red } as const satisfies Readonly<Record<Colour, string>>;

/** Catalog's detail listing these Variants, told apart by their colour. */
const catalogDetail = (listed: readonly Colour[]) => ({
  locale: 'cs-CZ',
  name: 'Židle',
  productId,
  translationStatus: 'PRESENT',
  variantAxes: [
    {
      axisId: colourAxis,
      label: 'Barva',
      values: listed.map((colour) => ({
        items: [{ kind: 'CONTROLLED', valueId: valueIds[colour] }],
        key: catalogKeys[colour],
      })),
    },
  ],
  variants: listed.map((colour) => ({
    axisValues: [{ axisId: colourAxis, key: catalogKeys[colour] }],
    variantId: variants[colour],
  })),
});

const decodeDetail = (text: string) =>
  Schema.decodeUnknownSync(StorefrontProductsDetailResponseSchema)(decodeJson(text));
const decodeCode = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }));

/** The same detail read as a Guest, as a signed-in Retail shopper and as the signed-in buyer of a company. */
const audiences: readonly (readonly [string, Pick<Sent, 'headers'>])[] = [
  ['Guest', { headers: { 'ontos-customer-session': null } }],
  ['Retail shopper', {}],
  ['business buyer', { headers: { 'ontos-customer-session': 'commerce-portal.session_token=company-buyer-secret' } }],
];

describe('Product detail Variant Axes on the wire (#1303)', () => {
  it.live('states the same axes to every audience for the same listed Variants, and nothing of a retired one', () =>
    Effect.gen(function* sameForEveryone() {
      let listed: readonly Colour[] = ['red', 'blue', 'green'];
      const owners: Owners = (request) => {
        if (request.pathname.endsWith('/reads/storefront-application-hosts')) {
          return unroutedStorefront();
        }
        if (request.pathname.endsWith('/reads/storefront-product-visibility')) {
          return json(200, { channel: 'B2C', marketId: client.tenantId, outcome: 'DISCLOSABLE' });
        }
        return request.pathname.endsWith('/reads/customer-product-detail')
          ? json(200, catalogDetail(listed))
          : undefined;
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const asked = (suffix: string) => wire.calls.filter(({ pathname }) => pathname.endsWith(suffix)).length;
      const read = (audience: Pick<Sent, 'headers'>) =>
        wire.send({ ...audience, channel: 'B2C', method: 'GET', path: `/products/${productId}?locale=cs-CZ` });

      const answers = yield* Effect.forEach(audiences, ([, audience]) => read(audience), { concurrency: 1 });
      expect(answers.map(({ status }) => status)).toStrictEqual([200, 200, 200]);
      const [first] = answers;
      expect(first).toBeDefined();
      // Byte for byte the same answer, and the same owner questions for each.
      expect(new Set(answers.map(({ text }) => text)).size).toBe(1);
      expect(asked('/reads/customer-product-detail')).toBe(audiences.length);
      const detail = decodeDetail(first?.text ?? '');
      expect(detail.variantAxes?.map(({ axisId, label }) => ({ axisId, label }))).toStrictEqual([
        { axisId: colourAxis, label: 'Barva' },
      ]);
      const keyOf = (variantId: string) =>
        detail.variants.find((variant) => variant.variantId === variantId)?.axisValues?.[0]?.key;
      const publicKeys = Object.values(variants).map(keyOf);
      expect(new Set(publicKeys).size).toBe(3);
      expect(detail.variantAxes?.[0]?.values.map(({ key }) => key)).toStrictEqual(
        [variants.red, variants.blue, variants.green].map(keyOf),
      );
      for (const catalogKey of Object.values(catalogKeys)) {
        expect(first?.text).not.toContain(catalogKey);
      }

      // The green Variant retired: Catalog lists two, and no value, key, count or gap tells of the third.
      listed = ['red', 'blue'];
      const afterRetirement = yield* Effect.forEach(audiences, ([, audience]) => read(audience), { concurrency: 1 });
      expect(new Set(afterRetirement.map(({ text }) => text)).size).toBe(1);
      const remaining = decodeDetail(afterRetirement[0]?.text ?? '');
      expect(remaining.variantAxes?.[0]?.values.map(({ key }) => key)).toStrictEqual(
        [variants.red, variants.blue].map(keyOf),
      );
      expect(afterRetirement[0]?.text).not.toContain(variants.green);
      expect(afterRetirement[0]?.text).not.toContain(green);
      expect(afterRetirement[0]?.text).not.toContain(keyOf(variants.green) ?? 'no key');

      // A business buyer on the B2B Channel is refused before any owner is asked: this route is B2C only.
      const before = wire.calls.length;
      const business = yield* wire.send({ channel: 'B2B', method: 'GET', path: `/products/${productId}?locale=cs-CZ` });
      expect(business.status).toBeGreaterThanOrEqual(400);
      expect(decodeCode(decodeJson(business.text)).code).not.toBe('');
      expect(wire.calls.length).toBe(before);
    }),
  );
});
