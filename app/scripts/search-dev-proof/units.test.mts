import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontProductSearchRequestSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { Exchange, JsonValue } from './http.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';
import { PRODUCT_TYPE_BASIS_NEED, judgeMeasurementBucket, rangeQuestion, runUnitChecks, sameAmount } from './units.mts';

/*
 * Catalog units as storefront filters (#1683, #1686), judged from answers DEV could give: one bucket for the cm value
 * in its own Unit counting its Product, never a bucket matched by spelling alone; a range in mm is a valid public
 * question. Until DEV can seed a Variant Axis the checks are BLOCKED and the missing read is listed.
 */

const attributeId = '44444444-4444-4444-8444-444444444444';
const cm = '55555555-5555-4555-8555-555555555555';
const mm = '66666666-6666-4666-8666-666666666666';
const productId = '2f6d0b64-4a4e-4e43-9a51-3c3f7a1d2b01';

const listing = (facets: JsonValue): Exchange => ({
  body: JSON.stringify({
    facets,
    items: [
      { link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' }, matches: [], name: 'Vrták', productId },
    ],
    sort: 'RELEVANCE',
    state: 'results',
    total: 1,
  }),
  elapsedMs: 1,
  status: 200,
});
const axis = (
  values: readonly { readonly amount: string; readonly count: number; readonly unitId: string }[],
): JsonValue => ({
  items: [
    {
      key: { attributeId, kind: 'attribute' },
      kind: 'values',
      values: values.map(({ amount, count, unitId }) => ({ count, value: { amount, kind: 'measurement', unitId } })),
    },
  ],
  state: 'ready',
});
const value = { amount: '25', attributeId, count: 1, unitId: cm };

it.effect('finds one cm bucket counting its Product, whatever trailing zeros its amount spells', () =>
  Effect.sync(() => {
    expect(judgeMeasurementBucket(listing(axis([{ amount: '25.0', count: 1, unitId: cm }])), value).verdict).toBe(
      'PASS',
    );
    expect(sameAmount('25.50', '25.5')).toBe(true);
    expect(sameAmount('250', '25')).toBe(false);
    // The same amount in another Unit is another value; a wrong count, unavailable facets or no answer fail.
    expect(judgeMeasurementBucket(listing(axis([{ amount: '25', count: 1, unitId: mm }])), value).verdict).toBe('FAIL');
    expect(judgeMeasurementBucket(listing(axis([{ amount: '25', count: 2, unitId: cm }])), value).verdict).toBe('FAIL');
    expect(judgeMeasurementBucket(listing({ state: 'unavailable' }), value).verdict).toBe('FAIL');
    expect(judgeMeasurementBucket({ body: '', elapsedMs: 1, status: 503 }, value).verdict).toBe('FAIL');
  }),
);

it.effect('asks a range in mm as a valid public Product search', () =>
  Effect.sync(() => {
    const question = rangeQuestion('alfazkabcdefghijeb', { attributeId, max: '250', min: '250', unitId: mm });
    expect(Schema.is(StorefrontProductSearchRequestSchema)(question)).toBe(true);
  }),
);

it.effect('reports every unit check BLOCKED with the missing Catalog read, never PASS', () =>
  Effect.gen(function* blocked() {
    yield* runUnitChecks;
    const recorder = yield* ProofRecorder;
    expect((yield* recorder.checks).map(({ verdict }) => verdict)).toEqual([
      'BLOCKED',
      'BLOCKED',
      'BLOCKED',
      'BLOCKED',
    ]);
    expect(yield* recorder.needsOnDev).toEqual([PRODUCT_TYPE_BASIS_NEED]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);
