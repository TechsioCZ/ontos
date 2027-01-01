import { FAIR_TURN_MS } from '@app/core-runtime/runtime/fair-turn';
import { SymmyProductRowsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { symmyAdmissionUnits, symmyProductPlanItems } from '@app/symmy-integration/symmy-admission-units';
import { Effect, Option, Result, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';

import {
  SymmyProductsBatchPayloadSchema,
  SymmyProductsBatchRequestSchema,
} from '../../api/symmy/products-batch-request-contract.ts';
import { mapSymmyProductsBatchRequest } from '../../api/symmy/products-batch-public-contract.ts';
import { SymmyClientIdempotencyKeySchema } from '../../api/symmy/contract.ts';
import { encodeSymmyProductRows, symmyIntentDigests } from '../../api/symmy/transport.ts';
import { symmyDigestOf } from '../../api/symmy/unit-rows.ts';
import { besideNeighbour } from '../../../../packages/core-runtime/tests/support/neighbour-turns.ts';
import { priceGroupRef, productRef, unitRef, variantRef } from './symmy-price-requests.fixtures.ts';
import type { Json } from './symmy-price-requests.fixtures.ts';

// The HTTP layer decodes with excess properties rejected; the schema must hold under the same options.
const accepts = (body: Json) =>
  Result.isSuccess(Schema.decodeUnknownResult(SymmyProductsBatchRequestSchema, { onExcessProperty: 'error' })(body));
const tenantId = '11111111-1111-4111-8111-111111111111';
const catalogRef = (type: string, suffix: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: `66666666-6666-4666-8666-${suffix.padStart(12, '0')}`,
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
const variant = { identifier: { type: 'sku', value: 'SKU-1-A' } };
const product = { identifier: { type: 'erpId', value: 'erp-1' }, name: 'Product', variants: [variant] };
/** Products of one request name distinct identifiers, so a fixture of many derives each from its position. */
const products = (count: number, template: Readonly<Record<string, Json>> = product) =>
  Array.from({ length: count }, (_, index) => ({ ...template, identifier: { type: 'erpId', value: `erp-${index}` } }));
const withProduct = (extra: Readonly<Record<string, Json>>) => ({ products: [{ ...product, ...extra }] });
const withVariant = (extra: Readonly<Record<string, Json>>) => withProduct({ variants: [{ ...variant, ...extra }] });
const price = { amount: '10.5', currencyCode: 'CZK' };
const tier = (amount: string, minimumQuantity: string, extra: Readonly<Record<string, Json>> = {}) => ({
  ...price,
  ...extra,
  amount,
  minimumQuantity,
});
const texts = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ locale: `en-x-fixture-${index}`, name: 'N' }));
const channel = (resourceId: string) =>
  withVariant({ prices: [{ ...price, commercialScope: { channelRef: { ...productRef, resourceId } } }] });

describe('Symmy products batch request: products', () => {
  it('accepts the minimal product and a full product', () => {
    expect(accepts({ products: [product] })).toBe(true);
    expect(
      accepts(
        withProduct({
          categories: [catalogRef('product-category', '1')],
          description: 'Long text',
          gtin: { code: '8590000000011', effectiveAt: '2026-01-01T00:00:00Z' },
          identifier: { type: 'erpId', value: 'erp-1' },
          lifecycle: 'ACTIVE',
          localized: [{ description: 'Popis', locale: 'cs-CZ', name: 'Produkt' }],
          productType: catalogRef('product-type', '2'),
          sku: 'SKU-1',
        }),
      ),
    ).toBe(true);
  });

  // No route limits its rows any more: OntOS cuts a large request into jobs itself (symmyAdmissionUnits).
  it('accepts any number of products from one up', () => {
    expect(accepts({ products: products(500) })).toBe(true);
    expect(accepts({ products: [...products(500), ...products(1)] })).toBe(false);
    expect(accepts({ products: [] })).toBe(false);
    expect(accepts({})).toBe(false);
  });

  it('requires a name and at least one variant', () => {
    expect(accepts({ products: [{ identifier: product.identifier, variants: [variant] }] })).toBe(false);
    expect(accepts({ products: [{ identifier: product.identifier, name: 'P' }] })).toBe(false);
    expect(accepts({ products: [{ identifier: product.identifier, name: 'P', variants: [] }] })).toBe(false);
    expect(accepts(withProduct({ name: '' }))).toBe(false);
    expect(accepts(withProduct({ name: 'n'.repeat(241) }))).toBe(false);
    expect(accepts(withProduct({ name: 'n'.repeat(240) }))).toBe(true);
    expect(accepts(withProduct({ description: 'd'.repeat(4001) }))).toBe(false);
    expect(accepts(withProduct({ description: 'd'.repeat(4000) }))).toBe(true);
  });

  it('refuses what the owner cannot store, so no admitted request fails to plan', () => {
    expect(accepts(withProduct({ name: '   ' }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: ' cs', name: 'x' }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: 'cs', name: '   ' }] }))).toBe(false);
    expect(accepts(withVariant({ localized: [{ description: '', locale: 'cs' }] }))).toBe(false);
  });

  it('refuses no product and no request for the plan items or owner effects it needs', () => {
    expect(accepts(withVariant({ localized: texts(200) }))).toBe(true);
    const priced = { name: 'P', variants: [{ ...variant, prices: [price] }] };
    expect(accepts({ products: products(500, priced) })).toBe(true);
  });

  it('requires an identifier on every product and variant, each named once', () => {
    const { identifier: _product, ...unnamedProduct } = product;
    expect(accepts({ products: [unnamedProduct] })).toBe(false);
    expect(accepts(withProduct({ variants: [{ sku: 'SKU-1-A' }] }))).toBe(false);
    expect(accepts(withProduct({ variants: [variant, { identifier: { type: 'sku', value: 'SKU-1-B' } }] }))).toBe(true);
    expect(accepts(withProduct({ variants: [variant, variant] }))).toBe(false);
    expect(accepts({ products: [product, product] })).toBe(false);
    expect(accepts({ products: [product, { ...product, identifier: { type: 'sku', value: 'erp-1' } }] })).toBe(true);
  });

  it('checks the identifier, lifecycle and localized texts', () => {
    expect(accepts(withProduct({ identifier: { type: 'upc', value: 'x' } }))).toBe(false);
    expect(accepts(withProduct({ identifier: { type: 'sku' } }))).toBe(false);
    expect(accepts(withProduct({ lifecycle: 'WORK_IN_PROGRESS' }))).toBe(false);
    expect(accepts(withProduct({ lifecycle: 'active' }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ name: 'x' }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: '' }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: 'l'.repeat(101) }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: 'cs', name: 'n'.repeat(241) }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ description: 'd'.repeat(4001), locale: 'cs' }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: 'cs' }] }))).toBe(true);
  });

  it('checks the GTIN and the references', () => {
    expect(accepts(withProduct({ gtin: { code: '8590000000011' } }))).toBe(false);
    expect(accepts(withProduct({ gtin: { effectiveAt: '2026-01-01T00:00:00Z' } }))).toBe(false);
    expect(accepts(withProduct({ gtin: { code: '8590000000011', effectiveAt: 'soon' } }))).toBe(false);
    expect(accepts(withProduct({ productType: catalogRef('product-category', '2') }))).toBe(false);
    expect(accepts(withProduct({ productType: 'type-1' }))).toBe(false);
    expect(accepts(withProduct({ categories: [catalogRef('product-type', '1')] }))).toBe(false);
    expect(accepts(withProduct({ categories: [] }))).toBe(true);
  });

  it('rejects product-level prices, the contract version, a fixture id and unknown properties', () => {
    for (const extra of [
      { prices: [price] },
      { contractVersion: 'INTERNAL_C14' },
      { fixtureId: 'x' },
      { unknown: 1 },
      { metadata: {} },
    ]) {
      expect(accepts(withProduct(extra)), JSON.stringify(extra)).toBe(false);
    }
    expect(accepts({ contractVersion: 'INTERNAL_C14', products: [product] })).toBe(false);
    expect(accepts({ plan: {}, products: [product] })).toBe(false);
  });
});

describe('Symmy products batch request: brand, manufacturer, relationships, media, sizes', () => {
  it('requires the brand reference only for kind brand', () => {
    expect(accepts(withProduct({ brand: { brandRef: catalogRef('brand', '3'), kind: 'brand' } }))).toBe(true);
    expect(accepts(withProduct({ brand: { kind: 'unknown' } }))).toBe(true);
    expect(accepts(withProduct({ brand: { kind: 'confirmed_unbranded' } }))).toBe(true);
    expect(accepts(withProduct({ brand: { kind: 'brand' } }))).toBe(false);
    expect(accepts(withProduct({ brand: { kind: 'other' } }))).toBe(false);
    expect(accepts(withProduct({ brand: { brandRef: catalogRef('brand', '3'), kind: 'unknown' } }))).toBe(false);
    expect(accepts(withProduct({ brand: { brandRef: catalogRef('product-type', '3'), kind: 'brand' } }))).toBe(false);
  });

  it('requires the manufacturer target reference that matches its kind', () => {
    const partyRef = {
      moduleId: 'party.registry',
      resourceId: '77777777-7777-4777-8777-777777777777',
      resourceType: 'party.registry.party',
      tenantId,
    };
    expect(accepts(withProduct({ manufacturer: { target: { kind: 'PARTY', partyRef } } }))).toBe(true);
    expect(accepts(withProduct({ manufacturer: { target: { kind: 'PARTY' } } }))).toBe(false);
    expect(accepts(withProduct({ manufacturer: { target: { kind: 'LEGAL_ENTITY', partyRef } } }))).toBe(false);
    expect(accepts(withProduct({ manufacturer: { target: { kind: 'COMPANY', partyRef } } }))).toBe(false);
    expect(accepts(withProduct({ manufacturer: {} }))).toBe(false);
    expect(
      accepts(
        withProduct({
          manufacturer: {
            effectivePeriod: { effectiveFrom: '2026-01-01T00:00:00Z', effectiveTo: '2027-01-01T00:00:00Z' },
            target: { kind: 'PARTY', partyRef },
          },
        }),
      ),
    ).toBe(true);
  });

  it('checks relationships', () => {
    expect(accepts(withProduct({ relationships: [{ target: productRef, type: 'ACCESSORY_FOR' }] }))).toBe(true);
    expect(accepts(withProduct({ relationships: [{ target: variantRef, type: 'SUCCESSOR' }] }))).toBe(true);
    expect(accepts(withProduct({ relationships: [{ target: productRef, type: 'RELATED_PRODUCT' }] }))).toBe(true);
    expect(accepts(withProduct({ relationships: [{ target: productRef, type: 'PARENT' }] }))).toBe(false);
    expect(accepts(withProduct({ relationships: [{ type: 'SUCCESSOR' }] }))).toBe(false);
    expect(accepts(withProduct({ relationships: [{ target: unitRef, type: 'SUCCESSOR' }] }))).toBe(false);
    expect(accepts(withProduct({ relationships: [{ target: productRef }] }))).toBe(false);
  });

  it('requires every media field', () => {
    const media = { order: 1, purpose: 'GALLERY', resourceKind: 'MEDIA', resourceRef: productRef };
    expect(accepts(withProduct({ media: [media] }))).toBe(true);
    for (const key of Object.keys(media)) {
      const rest = Object.fromEntries(Object.entries(media).filter(([name]) => name !== key));
      expect(accepts(withProduct({ media: [rest] })), key).toBe(false);
    }
    expect(accepts(withProduct({ media: [{ ...media, resourceKind: 'VIDEO' }] }))).toBe(false);
    expect(accepts(withProduct({ media: [{ ...media, order: '1' }] }))).toBe(false);
  });

  it('accepts sizes as owner references', () => {
    expect(accepts(withProduct({ sizes: [productRef, variantRef] }))).toBe(true);
    expect(accepts(withProduct({ sizes: ['S', 'M'] }))).toBe(false);
  });
});

describe('Symmy products batch request: attributes', () => {
  const definition = catalogRef('attribute-definition', '4');
  const withAttribute = (values: Json) => withProduct({ attributes: [{ attributeDefinitionRef: definition, values }] });

  it('accepts text, controlled, measurement and special values', () => {
    expect(accepts(withAttribute([{ kind: 'TEXT', text: 'red' }]))).toBe(true);
    expect(
      accepts(withAttribute([{ kind: 'CONTROLLED', valueRef: catalogRef('controlled-attribute-value', '5') }])),
    ).toBe(true);
    expect(accepts(withAttribute([{ amount: 2.5, kind: 'MEASUREMENT', unit: 'kg' }]))).toBe(true);
    for (const state of ['UNKNOWN', 'NONE', 'NOT_APPLICABLE']) {
      expect(accepts(withAttribute([{ kind: 'SPECIAL', state }])), state).toBe(true);
    }
  });

  it('rejects an incomplete or mixed value and a missing definition', () => {
    for (const value of [
      { kind: 'TEXT' },
      { kind: 'TEXT', text: 1 },
      { kind: 'CONTROLLED' },
      { kind: 'CONTROLLED', valueRef: definition },
      { amount: '2.5', kind: 'MEASUREMENT', unit: 'kg' },
      { amount: 2.5, kind: 'MEASUREMENT' },
      { kind: 'SPECIAL', state: 'MAYBE' },
      { kind: 'SPECIAL' },
      { kind: 'RANGE' },
      { kind: 'TEXT', state: 'NONE', text: 'x' },
    ]) {
      expect(accepts(withAttribute([value])), JSON.stringify(value)).toBe(false);
    }
    expect(accepts(withProduct({ attributes: [{ values: [{ kind: 'TEXT', text: 'x' }] }] }))).toBe(false);
    expect(accepts(withProduct({ attributes: [{ attributeDefinitionRef: catalogRef('brand', '4') }] }))).toBe(false);
  });
});

const readLargeBody = () => Schema.decodeUnknownEffect(SymmyProductsBatchPayloadSchema)({ products: products(1000) });

describe('Symmy products batch request: variants', () => {
  it('accepts a variant with every field', () => {
    expect(
      accepts(
        withVariant({
          attributes: [{ attributeDefinitionRef: catalogRef('attribute-definition', '4'), values: [] }],
          gtin: { code: '8590000000011', effectiveAt: '2026-01-01T00:00:00Z' },
          lifecycle: 'WORK_IN_PROGRESS',
          localized: [{ locale: 'cs', name: 'Varianta' }],
          sku: 'SKU-1-A',
        }),
      ),
    ).toBe(true);
    expect(accepts(withVariant({ identifier: { type: 'variantId', value: 'v-1' } }))).toBe(true);
    expect(accepts(withVariant({ identifier: { type: 'ean', value: '8590000000011' } }))).toBe(true);
  });

  it('checks the variant identifier and lifecycle', () => {
    expect(accepts(withVariant({ identifier: { type: 'erpId', value: 'x' } }))).toBe(false);
    expect(accepts(withVariant({ lifecycle: 'DRAFT' }))).toBe(false);
    expect(accepts(withVariant({ lifecycle: 'ACTIVE' }))).toBe(true);
    expect(accepts(withVariant({ lifecycle: 'RETIRED' }))).toBe(true);
  });

  it('accepts a price with the optional price group, scope and unit basis', () => {
    expect(accepts(withVariant({ prices: [price] }))).toBe(true);
    expect(
      accepts(
        withVariant({
          prices: [
            {
              ...price,
              commercialScope: {
                channelRef: { ...productRef, resourceId: 'B2B' },
                commerceMarketRef: {
                  moduleId: 'commerce.market-catalog',
                  resourceId: '99999999-9999-4999-8999-999999999999',
                  resourceType: 'commerce.market-catalog.market',
                  tenantId,
                },
                sellingLegalEntityRef: {
                  moduleId: 'core.identity',
                  resourceId: '88888888-8888-4888-8888-888888888888',
                  resourceType: 'core.identity.legal-entity',
                  tenantId,
                },
              },
              effectiveFrom: '2026-01-01T00:00:00Z',
              priceGroupCode: 'cz-wholesale',
              unitBasis: { quantity: '1', unitRef },
            },
          ],
        }),
      ),
    ).toBe(true);
  });

  it('accepts only the owner channels as a channel reference', () => {
    expect(accepts(channel('B2C'))).toBe(true);
    expect(accepts(channel('B2B'))).toBe(true);
    expect(accepts(channel('retail'))).toBe(false);
    expect(accepts(channel(productRef.resourceId))).toBe(false);
  });

  it('accepts a quantity tier table: a base price at 1 and tiers strictly cheaper as the quantity grows', () => {
    const ladder = [{ ...price, amount: '3.90' }, tier('3.60', '100'), tier('3.46', '1000')];
    expect(accepts(withVariant({ prices: ladder }))).toBe(true);
    expect(accepts(withVariant({ prices: [tier('3.90', '1'), tier('3.60', '100')] }))).toBe(true);
    expect(accepts(withVariant({ prices: [tier('3.90', '1.0'), tier('3.60', '2.5')] }))).toBe(true);
    // Each price group and currency is its own table: the wholesale ladder does not clash with the default one.
    const wholesale = { priceGroupCode: 'wholesale' };
    expect(
      accepts(
        withVariant({
          prices: [
            ...ladder,
            tier('3.95', '1', wholesale),
            tier('3.80', '100', wholesale),
            tier('3.70', '1', { currencyCode: 'EUR' }),
          ],
        }),
      ),
    ).toBe(true);
    expect(accepts(withVariant({ prices: [tier('3.95', '100', wholesale), tier('3.90', '1')] }))).toBe(false);
  });

  it('refuses a quantity tier table that is not ordered as a price ladder', () => {
    const refused = [
      [tier('3.60', '100')],
      [tier('3.60', '100'), tier('3.46', '1000')],
      [tier('3.90', '1'), tier('3.90', '100')],
      [tier('3.90', '1'), tier('3.95', '100')],
      [tier('3.90', '1'), tier('3.60', '100'), tier('3.61', '1000')],
      [tier('3.90', '1'), tier('3.60', '100'), tier('3.46', '100')],
      [tier('3.90', '1'), tier('3.60', '0')],
      [tier('3.90', '1'), tier('3.60', '-5')],
      [tier('3.90', '1'), tier('3.60', 'ten')],
    ];
    for (const prices of refused) {
      expect(accepts(withVariant({ prices })), JSON.stringify(prices)).toBe(false);
    }
  });

  it('rejects a bad price', () => {
    for (const extra of [
      { amount: '-1' },
      { amount: 10 },
      { amount: '1.1234567891' },
      { currencyCode: 'czk' },
      { currencyCode: 'QQQ' },
      { effectiveFrom: 'soon' },
      { priceGroupCode: '' },
      { unitBasis: { quantity: '0', unitRef } },
      { unitBasis: { quantity: '1' } },
      { priceRef: productRef },
      { priceGroupRef },
    ]) {
      expect(accepts(withVariant({ prices: [{ ...price, ...extra }] })), JSON.stringify(extra)).toBe(false);
    }
    expect(accepts(withVariant({ prices: [{ currencyCode: 'CZK' }] }))).toBe(false);
    expect(accepts(withVariant({ prices: [{ amount: '1' }] }))).toBe(false);
  });

  it('rejects unknown variant properties and null', () => {
    expect(accepts(withVariant({ name: 'x' }))).toBe(false);
    expect(accepts(withVariant({ unknown: 1 }))).toBe(false);
    expect(accepts(withVariant({ prices: null }))).toBe(false);
    expect(accepts(withProduct({ description: null }))).toBe(false);
  });

  it('accepts the ERP unit code of a variant of one to sixteen characters and refuses any other', () => {
    for (const unitCode of ['ks', 'St.', 'pár', 'x'.repeat(16)]) {
      expect(accepts(withVariant({ unitCode }))).toBe(true);
    }
    for (const unitCode of ['', 'x'.repeat(17), 1]) {
      expect(accepts(withVariant({ unitCode }))).toBe(false);
    }
  });

  it.live('reads a large body in turns by time, not one for every few products', () =>
    Effect.gen(function* largeBody() {
      const slow = yield* besideNeighbour(1, readLargeBody);
      expect(slow.value.products).toHaveLength(1000);
      expect(slow.elapsed).toBeGreaterThanOrEqual(1000);
      expect(slow.longestHold).toBeLessThanOrEqual(FAIR_TURN_MS + 1);
      // Products that take no time give no turns: in a busy process the body waits for every one of them.
      expect((yield* besideNeighbour(0, readLargeBody)).turns).toBeLessThanOrEqual(1);
    }),
  );

  it.live('gives turns across the many small units of a repeated import, each too short to give one itself', () =>
    Effect.gen(function* manyUnits() {
      const body = yield* Schema.decodeUnknownEffect(SymmyProductsBatchRequestSchema)({ products: products(8) });
      const rows = yield* mapSymmyProductsBatchRequest(body);
      const unit = {
        idempotencyKey: SymmyClientIdempotencyKeySchema.make('unit-of-a-large-import'),
        products: rows,
        route: 'productsBatch' as const,
      };
      const units = Array.from({ length: 200 }, () => unit);
      const [first, ...rest] = units.flatMap((each) => each.products);
      assert.isDefined(first);
      const encoded = Option.some(yield* encodeSymmyProductRows([first, ...rest]));
      const { longestHold, value } = yield* besideNeighbour(1, () => symmyIntentDigests(units, encoded));
      expect(new Set(value).size).toBe(1);
      // A turn is given between two units, so the last unit of a turn still ends: its eight products.
      expect(longestHold).toBeLessThanOrEqual(FAIR_TURN_MS + rows.length + 1);
      expect((yield* besideNeighbour(0, () => symmyIntentDigests(units, encoded))).turns).toBeLessThanOrEqual(1);
    }),
  );

  it.effect('cuts the text of each unit exactly as its products encode alone', () =>
    Effect.gen(function* unitTexts() {
      // Texts that hold the characters the units are cut at, escapes, and characters of two to four bytes.
      const hard = [
        '},{',
        '"],["',
        'Šroub \u{1F529} M8',
        'nul \u0000 end',
        String.raw`\"`,
        'unpaired \uD800',
        '\u2028ß',
        ']',
      ];
      // Six plan items each, so a job of 128 holds 21: one job, one product more, exactly two jobs, and one more.
      for (const count of [21, 22, 42, 43]) {
        const body = yield* Schema.decodeUnknownEffect(SymmyProductsBatchRequestSchema)({
          products: Array.from({ length: count }, (_, index) => {
            const name = `${hard[index % hard.length] ?? ''}${'ž'.repeat(index % 3)}`;
            return {
              ...product,
              description: name.repeat(1 + (index % 5)),
              identifier: { type: 'erpId', value: `${index}-${name}` },
              name,
              variants: [
                {
                  identifier: { type: 'sku', value: name },
                  prices: ['10.123456789', '9.10', '0', '8'].map((amount, group) => ({
                    ...price,
                    amount,
                    ...(group > 0 && { priceGroupCode: `${group}${name}` }),
                  })),
                  sku: `S-${index}`,
                },
              ],
            };
          }),
        });
        const rows = yield* mapSymmyProductsBatchRequest(body);
        const encoded = yield* encodeSymmyProductRows(rows);
        const encodeAlone = Schema.encodeEffect(Schema.fromJsonString(SymmyProductRowsSchema));
        expect(encoded.text).toBe(yield* encodeAlone(rows));
        const cut = symmyAdmissionUnits(rows, symmyProductPlanItems);
        expect(cut.map(({ length }) => length)).toEqual(
          Array.from({ length: Math.ceil(count / 21) }, (_, index) => Math.min(21, count - index * 21)),
        );
        const units = cut.map((own) => ({
          idempotencyKey: SymmyClientIdempotencyKeySchema.make('unit'),
          products: own,
          route: 'productsBatch' as const,
        }));
        const alone = yield* Effect.forEach(cut, (own) => encodeAlone(own), { concurrency: 1 });
        expect(yield* symmyIntentDigests(units, Option.some(encoded))).toEqual(
          alone.map((own) => symmyDigestOf(JSON.stringify(['productsBatch', null, 'INTERNAL_C14', own]))),
        );
      }
    }),
  );
});
