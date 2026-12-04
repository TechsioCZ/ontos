import { describe, expect, it } from 'effect-rstest';
import { Result, Schema } from 'effect';

import { DiscoverySliceKeySchema, discoverySliceIdentity } from '../../src/projection/slice/identity.ts';
import type { DiscoverySliceKey } from '../../src/projection/slice/identity.ts';
import { planEnrolledSlices } from '../../src/projection/slice/planner.ts';
import type { SliceBasisObservation, SliceEnrollment, StoredSlice } from '../../src/projection/slice/planner.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const sellingLegalEntityId = '22222222-2222-4222-8222-222222222222';
const anotherSeller = '33333333-3333-4333-8333-333333333333';
const anotherTenant = '44444444-4444-4444-8444-444444444444';
const scope = { sellingLegalEntityId, tenantId };
const mixedTenant = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const mixedSeller = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const czech: SliceEnrollment = { languageTag: 'cs-CZ', marketId: 'cz-retail', storefrontAppId: 'eshop-cz' };
const mixed: SliceEnrollment = { languageTag: 'cs-CZ', marketId: 'cz-retail', storefrontAppId: 'eshop-cz' };
const slovak: SliceEnrollment = { languageTag: 'sk-SK', marketId: 'sk-retail', storefrontAppId: 'eshop-cz' };

const keyOf = (enrollment: SliceEnrollment): DiscoverySliceKey => ({
  ...enrollment,
  channel: 'B2C',
  sellingLegalEntityId,
  subjectClass: 'GUEST',
  tenantId,
});
const basisKey = (digit: string) => `v1:${digit.repeat(64)}`;
const eligible = (
  enrollment: SliceEnrollment,
  key = basisKey('a'),
  owner: Partial<DiscoverySliceKey> = {},
): SliceBasisObservation => ({
  basis: { basisKey: key, tuple: { ...enrollment, channel: 'B2C', sellingLegalEntityId, tenantId, ...owner } },
  outcome: 'ELIGIBLE_PROJECTION_BASIS',
});
const notApplicable: SliceBasisObservation = { outcome: 'NOT_APPLICABLE' };
const unavailable: SliceBasisObservation = { outcome: 'UNAVAILABLE' };
const stored = (enrollment: SliceEnrollment, sliceId: string, overrides: Partial<StoredSlice> = {}): StoredSlice => ({
  basisKey: basisKey('a'),
  key: keyOf(enrollment),
  retired: false,
  sliceId,
  ...overrides,
});
const czechSlice = stored(czech, 'slice-cz');
const plan = (observation: SliceBasisObservation, slices: readonly StoredSlice[] = [czechSlice]) =>
  planEnrolledSlices({ candidates: [{ enrollment: czech, observation }], scope, slices });

describe('slice natural key', () => {
  const decode = Schema.decodeUnknownResult(DiscoverySliceKeySchema);

  it('accepts only the exact B2C Guest tuple with a canonical language tag', () => {
    expect(Result.isSuccess(decode(keyOf(czech)))).toBe(true);
    expect(Result.isFailure(decode({ ...keyOf(czech), channel: 'B2B' }))).toBe(true);
    expect(Result.isFailure(decode({ ...keyOf(czech), subjectClass: 'RETAIL' }))).toBe(true);
    expect(Result.isFailure(decode({ ...keyOf(czech), languageTag: 'cs-cz' }))).toBe(true);
    expect(Result.isFailure(decode({ ...keyOf(czech), marketId: '' }))).toBe(true);
    expect(Result.isFailure(decode({ ...keyOf(czech), customerGroup: 'vip' }))).toBe(true);
  });

  it('limits canonical language tags to 35 characters', () => {
    const key = keyOf(czech);
    expect(Result.isSuccess(decode({ ...key, languageTag: 'en-x-abcdefgh-abcdefgh-abcdefgh-abc' }))).toBe(true);
    expect(Result.isFailure(decode({ ...key, languageTag: 'en-x-abcdefgh-abcdefgh-abcdefgh-abcd' }))).toBe(true);
  });

  it('rejects padded Market IDs, embedded NUL, and lone surrogates', () => {
    const key = keyOf(czech);
    for (const marketId of [' cz-retail', 'cz-retail ', 'cz\u0000retail', 'cz\uD800retail', 'cz\uDC00retail']) {
      expect(Result.isFailure(decode({ ...key, marketId }))).toBe(true);
    }
  });

  it('counts supplementary Market characters as two UTF-16 code units each', () => {
    const key = keyOf(czech);
    const supplementary = '\u{1F600}';
    expect(Result.isSuccess(decode({ ...key, marketId: supplementary.repeat(150) }))).toBe(true);
    expect(Result.isFailure(decode({ ...key, marketId: supplementary.repeat(151) }))).toBe(true);
  });

  it('gives one identity per tuple and a different one for every changed dimension', () => {
    const identities = [
      keyOf(czech),
      keyOf(slovak),
      keyOf({ ...czech, languageTag: 'cs' }),
      keyOf({ ...czech, storefrontAppId: 'eshop-b2c' }),
      { ...keyOf(czech), sellingLegalEntityId: anotherSeller },
      { ...keyOf(czech), tenantId: anotherTenant },
    ].map(discoverySliceIdentity);
    expect(new Set(identities).size).toBe(identities.length);
    expect(discoverySliceIdentity({ ...keyOf(czech) })).toBe(identities[0]);
  });

  it('gives one identity to a UUID in either letter case and keeps the Market identifier case-sensitive', () => {
    const upper = {
      ...keyOf(mixed),
      sellingLegalEntityId: mixedSeller.toUpperCase(),
      tenantId: mixedTenant.toUpperCase(),
    };
    const lower = { ...keyOf(mixed), sellingLegalEntityId: mixedSeller, tenantId: mixedTenant };
    expect(discoverySliceIdentity(upper)).toBe(discoverySliceIdentity(lower));
    expect(discoverySliceIdentity({ ...lower, marketId: 'CZ-Retail' })).not.toBe(discoverySliceIdentity(lower));
  });

  it('does not let a separator inside a Market identifier collide with another slice', () => {
    const left = keyOf({ ...czech, marketId: 'a|3:B2C', storefrontAppId: 'x' });
    const right = keyOf({ ...czech, marketId: 'a', storefrontAppId: 'x' });
    expect(discoverySliceIdentity(left)).not.toBe(discoverySliceIdentity(right));
  });
});

describe('enrollment planner', () => {
  it('keeps a live slice whose basis is still eligible', () => {
    expect(plan(eligible(czech))).toStrictEqual([
      { basisChanged: false, basisKey: basisKey('a'), key: keyOf(czech), kind: 'KEEP', sliceId: 'slice-cz' },
    ]);
  });

  it('keeps the slice and reports a revised owner basis', () => {
    expect(plan(eligible(czech, basisKey('b')))).toStrictEqual([
      { basisChanged: true, basisKey: basisKey('b'), key: keyOf(czech), kind: 'KEEP', sliceId: 'slice-cz' },
    ]);
  });

  it('plans a slice on enrollment before any traffic exists', () => {
    expect(plan(eligible(czech), [])).toStrictEqual([
      { basisKey: basisKey('a'), key: keyOf(czech), kind: 'PLAN', retiredSliceId: null },
    ]);
  });

  it('plans again a retired slice that became eligible', () => {
    expect(plan(eligible(czech), [stored(czech, 'slice-old', { retired: true })])).toStrictEqual([
      { basisKey: basisKey('a'), key: keyOf(czech), kind: 'PLAN', retiredSliceId: 'slice-old' },
    ]);
  });

  it('retires a live slice when the owner answers NOT_APPLICABLE', () => {
    expect(plan(notApplicable)).toStrictEqual([{ key: keyOf(czech), kind: 'RETIRE', sliceId: 'slice-cz' }]);
  });

  it('has nothing to retire for a tuple that was never enrolled or is already retired', () => {
    expect(plan(notApplicable, [])).toStrictEqual([{ key: keyOf(czech), kind: 'UNCHANGED', reason: 'NEVER_ENROLLED' }]);
    expect(plan(notApplicable, [stored(czech, 'slice-old', { retired: true })])).toStrictEqual([
      { key: keyOf(czech), kind: 'UNCHANGED', reason: 'ALREADY_RETIRED' },
    ]);
  });

  it('changes nothing when the basis is UNAVAILABLE, with or without a stored slice', () => {
    const unchanged = [{ key: keyOf(czech), kind: 'UNCHANGED', reason: 'BASIS_UNAVAILABLE' }];
    expect(plan(unavailable)).toStrictEqual(unchanged);
    expect(plan(unavailable, [])).toStrictEqual(unchanged);
    expect(plan(unavailable, [stored(czech, 'slice-old', { retired: true })])).toStrictEqual(unchanged);
  });

  it('refuses a basis the owner issued for another Market than the enrolled one', () => {
    expect(plan(eligible(czech, basisKey('a'), { marketId: 'cz-default' }), [])).toStrictEqual([
      { enrollment: czech, kind: 'REFUSED', reason: 'AMBIGUOUS_MARKET' },
    ]);
  });

  it('refuses a basis of another seller or Tenant and leaves the stored slice alone', () => {
    const refused = [{ enrollment: czech, kind: 'REFUSED', reason: 'ANOTHER_SELLER' }];
    expect(plan(eligible(czech, basisKey('a'), { sellingLegalEntityId: anotherSeller }))).toStrictEqual(refused);
    expect(plan(eligible(czech, basisKey('a'), { tenantId: anotherTenant }), [])).toStrictEqual(refused);
  });

  it('refuses a basis for another Storefront or language', () => {
    const refused = [{ enrollment: czech, kind: 'REFUSED', reason: 'ANOTHER_TUPLE' }];
    expect(plan(eligible(czech, basisKey('a'), { languageTag: 'cs' }), [])).toStrictEqual(refused);
    expect(plan(eligible(czech, basisKey('a'), { storefrontAppId: 'eshop-sk' }), [])).toStrictEqual(refused);
  });

  it('never matches a stored slice of another seller', () => {
    const foreign = stored(czech, 'slice-foreign', {
      key: { ...keyOf(czech), sellingLegalEntityId: anotherSeller },
    });
    expect(plan(notApplicable, [foreign])).toStrictEqual([
      { key: keyOf(czech), kind: 'UNCHANGED', reason: 'NEVER_ENROLLED' },
    ]);
  });

  it('matches a stored slice, the scope and the owner tuple across UUID letter cases', () => {
    const lowerKey = { ...keyOf(mixed), sellingLegalEntityId: mixedSeller, tenantId: mixedTenant };
    const upperScope = { sellingLegalEntityId: mixedSeller.toUpperCase(), tenantId: mixedTenant.toUpperCase() };
    const slices = [stored(mixed, 'slice-mixed', { key: lowerKey })];
    expect(
      planEnrolledSlices({
        candidates: [{ enrollment: mixed, observation: notApplicable }],
        scope: upperScope,
        slices,
      }),
    ).toStrictEqual([{ key: lowerKey, kind: 'RETIRE', sliceId: 'slice-mixed' }]);
    const observation = eligible(mixed, basisKey('a'), { sellingLegalEntityId: mixedSeller, tenantId: mixedTenant });
    expect(
      planEnrolledSlices({ candidates: [{ enrollment: mixed, observation }], scope: upperScope, slices }),
    ).toStrictEqual([
      { basisChanged: false, basisKey: basisKey('a'), key: lowerKey, kind: 'KEEP', sliceId: 'slice-mixed' },
    ]);
  });

  it('refuses a tuple whose Market identifier differs only in letter case', () => {
    expect(plan(eligible(czech, basisKey('a'), { marketId: 'CZ-RETAIL' }), [])).toStrictEqual([
      { enrollment: czech, kind: 'REFUSED', reason: 'AMBIGUOUS_MARKET' },
    ]);
  });

  it('changes nothing when owner answers for one live slice disagree, in either order', () => {
    const conflict = [{ key: keyOf(czech), kind: 'UNCHANGED', reason: 'CONFLICTING_BASIS' }];
    const answers = [
      { enrollment: czech, observation: notApplicable },
      { enrollment: czech, observation: eligible(czech) },
    ];
    expect(planEnrolledSlices({ candidates: answers, scope, slices: [czechSlice] })).toStrictEqual(conflict);
    expect(planEnrolledSlices({ candidates: answers.toReversed(), scope, slices: [czechSlice] })).toStrictEqual(
      conflict,
    );
  });

  it('treats a different basis key or a different owner tuple for one enrollment as a conflict', () => {
    const conflict = [{ key: keyOf(czech), kind: 'UNCHANGED', reason: 'CONFLICTING_BASIS' }];
    const first = { enrollment: czech, observation: eligible(czech) };
    expect(
      planEnrolledSlices({
        candidates: [first, { enrollment: czech, observation: eligible(czech, basisKey('b')) }],
        scope,
        slices: [czechSlice],
      }),
    ).toStrictEqual(conflict);
    expect(
      planEnrolledSlices({
        candidates: [
          { enrollment: czech, observation: eligible(czech, basisKey('a'), { marketId: 'cz-default' }) },
          first,
        ],
        scope,
        slices: [czechSlice],
      }),
    ).toStrictEqual(conflict);
  });

  it('decides a tuple named twice with identical answers once and leaves unnamed slices untouched', () => {
    const decisions = planEnrolledSlices({
      candidates: [
        { enrollment: slovak, observation: eligible(slovak, basisKey('c')) },
        { enrollment: slovak, observation: eligible(slovak, basisKey('c')) },
      ],
      scope,
      slices: [czechSlice],
    });
    expect(decisions).toStrictEqual([
      { basisKey: basisKey('c'), key: keyOf(slovak), kind: 'PLAN', retiredSliceId: null },
    ]);
  });
});
