import { Effect, Option } from 'effect';

import type { Exchange, JsonBody } from './http.mts';
import { check, needOnDev, record } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { judged, listingOf, passOrFail } from './settle.mts';
import type { Judgement } from './settle.mts';

/*
 * Catalog attributes, values and units as storefront filters (#1683) and their changes (#1686): a run Product whose
 * Variant Axis is a length measured in cm, with Catalog's cm and mm Units bound for discovery, must show the axis value
 * as a facet bucket counting it once, and a range asked in mm must find it through Catalog's evidenced conversion.
 *
 * DEV cannot seed that Product today. A Variant Axis needs the attribute applicable at Variant level, which needs a
 * Product Type assignment, and Catalog validates that assignment against the Cart open-selection impact basis that no
 * staff read answers (only Catalog's own delegated owner call reads it). The judges below decide the answers once the
 * proof can seed; until then each check is BLOCKED and the missing read is listed in `needsOnDev`.
 */

const PHASE = 'storefront';
export const PRODUCT_TYPE_BASIS_NEED =
  'A staff-governed Catalog read of the Product Type assignment impact basis (the Cart open-selection revision ' +
  'token), so the DEV proof can assign a Product Type and seed a Variant Axis with cm and mm values.';

/** A decimal without the trailing zeros of its fraction, nor a bare point. */
const canonicalAmount = (amount: string) => {
  if (!amount.includes('.')) {
    return amount;
  }
  let end = amount.length;
  while (amount[end - 1] === '0') {
    end -= 1;
  }
  return amount.slice(0, amount[end - 1] === '.' ? end - 1 : end);
};

/** Two decimals stating the same amount, whatever trailing zeros either spells. */
export const sameAmount = (left: string, right: string) => canonicalAmount(left) === canonicalAmount(right);

/** One measured axis value as Catalog published it: its attribute, Unit and amount, and the Products it should count. */
export interface MeasuredValue {
  readonly amount: string;
  readonly attributeId: string;
  readonly count: number;
  readonly unitId: string;
}

/** The attribute's facet group in a ready answer has exactly one bucket for the value, counting the expected Products. */
export const judgeMeasurementBucket = (answer: Exchange, value: MeasuredValue): Judgement =>
  Option.match(listingOf(answer), {
    onNone: () => judged('FAIL', { problem: 'no strict HTTP 200 listing' }),
    onSome: (page) => {
      if (page.facets?.state !== 'ready') {
        return judged('FAIL', { facets: page.facets?.state ?? 'none' });
      }
      const groups = page.facets.items.filter(
        (facet) => facet.key.kind === 'attribute' && facet.key.attributeId === value.attributeId,
      );
      const buckets = groups.flatMap((facet) =>
        facet.kind === 'values'
          ? facet.values.filter(
              (bucket) =>
                bucket.value.kind === 'measurement' &&
                bucket.value.unitId === value.unitId &&
                sameAmount(bucket.value.amount, value.amount),
            )
          : [],
      );
      return passOrFail(groups.length === 1 && buckets.length === 1 && buckets[0]?.count === value.count, {
        buckets: buckets.length,
        count: buckets[0]?.count ?? null,
        groups: groups.length,
      });
    },
  });

/** A browse of the run word narrowed to a range of the attribute in one Unit, inclusive at both bounds. */
export const rangeQuestion = (
  query: string,
  range: { readonly attributeId: string; readonly max: string; readonly min: string; readonly unitId: string },
): JsonBody => ({
  facets: true,
  filters: {
    attributes: [{ attributeId: range.attributeId, range: { max: range.max, min: range.min, unitId: range.unitId } }],
  },
  limit: 24,
  locale: STOREFRONT_LOCALE,
  query,
});

const UNIT_CHECKS = [
  'units: a cm axis value is one facet bucket counting its Product',
  'units: a range asked in mm finds the cm value',
  'units: a changed axis value moves its bucket and count',
  'units: a changed Unit reaches the facet and the range',
] as const;

export const runUnitChecks = Effect.gen(function* unitChecks() {
  for (const step of UNIT_CHECKS) {
    yield* record(
      check(PHASE, step, 'BLOCKED', {
        expected:
          'a run Product with a Variant Axis in cm; Catalog needs a Product Type assignment basis staff can read',
      }),
    );
  }
  yield* needOnDev(PRODUCT_TYPE_BASIS_NEED);
});
