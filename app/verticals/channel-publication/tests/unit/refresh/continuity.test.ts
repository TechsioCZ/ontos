import { describe, expect, it } from 'effect-rstest';

import { Match } from 'effect';

import { situationOf } from '../../../src/refresh/continuity.ts';

/* What a failed build means for the published revision: a disclosure that ended is never read as an outage (#1740). */

const catalogOnly = new Set(['CATALOG'] as const);
const withContent = new Set(['CATALOG', 'CONTENT'] as const);

const report = (reason: string, detail?: string) => {
  const offer = { key: 'offer-1', reason };
  return {
    ineligible: [],
    missing: [],
    withheld: [detail === undefined ? offer : { ...offer, detail }],
    withoutLastmod: [],
  };
};

/** The situation as one word, with the owner it names. */
const read = (input: Parameters<typeof situationOf>[0], owners: Parameters<typeof situationOf>[1] = catalogOnly) =>
  Match.value(situationOf(input, owners)).pipe(
    Match.tag('Indeterminate', ({ owner }) => `unsure ${owner}`),
    Match.tag('IncompleteInventory', ({ owner }) => `incomplete ${owner}`),
    Match.tag('OwnerRefusedContext', () => 'refused context'),
    Match.tag('OwnerWithdrawal', () => 'withdrawal'),
    Match.orElse(() => 'other'),
  );

describe('the situation a failed build leaves', () => {
  it('treats a refused context as a known loss and an unverified one as unsure', () => {
    expect(read({ reason: 'OWNER_REFUSED_CONTEXT' })).toBe('refused context');
    expect(read({ reason: 'CONTEXT_NOT_VERIFIED' })).toBe('unsure STOREFRONT_REGISTRY');
  });

  it('cannot keep a published file that holds a withdrawn item, whatever stopped the next one', () => {
    expect(read({ reason: 'MANDATORY_FACT_UNVERIFIABLE', withdrawsPublished: true })).toBe('withdrawal');
  });

  it('assumes Content failed whenever the previous revision rests on it', () => {
    expect(read({ reason: 'MANDATORY_FACT_UNVERIFIABLE' }, withContent)).toBe('unsure CONTENT');
    expect(read({ reason: 'ELIGIBLE_SET_NOT_ESTABLISHED' })).toBe('incomplete CATALOG');
  });

  it('reads withheld offers as a withdrawal when a reason says so or the report leaves some unstated', () => {
    const stopped = { reason: 'ALL_OFFERS_WITHHELD' } as const;
    expect(read({ ...stopped, report: report('TENANT_EXCLUDED') })).toBe('withdrawal');
    expect(read({ ...stopped, report: report('OWNER_ABSENT', 'DISCLOSURE: ended') })).toBe('withdrawal');
    expect(read(stopped)).toBe('withdrawal');
    expect(read({ ...stopped, report: report('OWNER_ABSENT', 'PRICE: unknown'), reportTruncated: 1 })).toBe(
      'withdrawal',
    );
    expect(read({ ...stopped, report: report('OWNER_ABSENT', 'PRICE: unknown') })).toBe('unsure CATALOG');
  });
});
