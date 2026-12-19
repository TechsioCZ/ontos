import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { buildReportOfFeed } from '../../../src/feeds/report.ts';
import type { FeedBuildReport, WithheldOffer } from '../../../src/feeds/report.ts';
import { RECEIVER_CLAIM, RECEIVER_SEMANTICS } from '../../../src/feeds/update-removal.ts';
import type { EndedOffer } from '../../../src/feeds/update-removal.ts';
import { OfferExternalIdSchema, OfferIdentityKeySchema } from '../../../src/offers/external-id.ts';
import { BuildReportSchema, REPORT_MAX_ENTRIES, boundedEntries, omittedOf } from '../../../src/ports/output-builder.ts';
import { selectionOf, uuid } from '../../support/feed-world.fixture.ts';

/*
 * #1729 to #1733 and the interface: the report of a build is bounded in count whatever the inventory, with the number of
 * entries a list left out. The synthetic report below is 400 000 offers withheld by one
 * systematic refusal, which is what one broken owner answer does to a large target.
 */

const SYSTEMATIC = 400_000;

const withheldOffer = (n: number): WithheldOffer => {
  const selection = selectionOf({ variantId: uuid(n + 1) });
  return {
    evidence: [],
    exclusion: {
      _tag: 'FormatRefused',
      detail: 'brand is required and no owner states it',
      reason: 'REQUIRED_FIELD_MISSING',
    },
    identity: {
      externalId: OfferExternalIdSchema.make(n.toString(16).padStart(32, '0')),
      identityKey: OfferIdentityKeySchema.make(`offer|${selection.productId}|${selection.variantId}||||1|piece`),
      selection,
    },
  };
};

const feedReport = (count: number): FeedBuildReport => {
  const withheld = Array.from({ length: count }, (_unused, n) => withheldOffer(n));
  const ended = withheld.map(({ identity }): EndedOffer => ({
    cause: 'FORMAT_REFUSAL',
    externalId: identity.externalId,
    identityKey: identity.identityKey,
  }));
  return {
    changes: { added: [], ended, retained: [] },
    collisions: [],
    excludedUnjudged: [],
    notes: withheld.map(({ identity }) => ({
      field: 'gtin',
      identityKey: identity.identityKey,
      reason: 'not published',
    })),
    notEstablished: [],
    receiver: RECEIVER_SEMANTICS.HEUREKA,
    receiverClaim: RECEIVER_CLAIM,
    registrationChanged: 0,
    registrationScopeKey: 'HEUREKA|acct|source',
    unmatchedRules: withheld.map(({ identity }) => ({
      detail: 'no offer of this build has this key',
      key: identity.identityKey,
      kind: 'EXCLUSION',
    })),
    withheld,
  };
};

describe('A bounded build report (#1729 to #1733)', () => {
  it('keeps the first entries of every list and counts what 400 000 withheld offers left out', () => {
    const report = buildReportOfFeed(feedReport(SYSTEMATIC));
    for (const list of [report.withheld, report.ended, report.fieldNotes, report.unmatchedRules]) {
      expect(list).toHaveLength(REPORT_MAX_ENTRIES);
    }
    const left = SYSTEMATIC - REPORT_MAX_ENTRIES;
    expect(report.omitted).toEqual({ ended: left, fieldNotes: left, unmatchedRules: left, withheld: left });
    // The first entries are the first offers the build judged, in that order.
    expect(report.withheld?.[0]?.key).toContain(uuid(1));
    // Fixed in size: what the lifecycle stores does not grow with the inventory.
    expect(JSON.stringify(report).length).toBeLessThan(200_000);
    expect(Schema.is(BuildReportSchema)(report)).toBe(true);
  });

  it('states no omitted count when every list is whole', () => {
    const report = buildReportOfFeed(feedReport(REPORT_MAX_ENTRIES));
    expect(report.omitted).toBeUndefined();
    expect(report.withheld).toHaveLength(REPORT_MAX_ENTRIES);
  });

  it('is the one cap for every builder: the schema refuses a longer list', () => {
    const note = { key: 'k', reason: 'R' };
    const whole = Array.from({ length: REPORT_MAX_ENTRIES }, () => note);
    const tooLong = Array.from({ length: REPORT_MAX_ENTRIES + 1 }, () => note);
    const sitemapReport = (list: readonly (typeof note)[]) => ({ ineligible: list, missing: [], withoutLastmod: [] });
    expect(Schema.is(BuildReportSchema)(sitemapReport(whole))).toBe(true);
    expect(Schema.is(BuildReportSchema)(sitemapReport(tooLong))).toBe(false);
    expect(boundedEntries(tooLong, ({ key }) => key)).toEqual({ entries: whole.map(({ key }) => key), omitted: 1 });
    expect(omittedOf({ ineligible: 1, missing: 0 })).toEqual({ ineligible: 1 });
    expect(omittedOf({ missing: 0 })).toBeUndefined();
  });
});
