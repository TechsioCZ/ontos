import { Predicate } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  describeTarget,
  eligibleSetOutcome,
  moveLanguageToScope,
  reportReceipt,
  sitemapLanguageChange,
  withdrawalProgress,
} from '../../../src/domain/facts.ts';
import type { Acknowledgement } from '../../../src/domain/facts.ts';
import { LanguageTagSchema } from '../../../src/domain/identifiers.ts';
import { epoch, now, otherTarget, revisionA, revisionB, target } from './fixtures.ts';

const language = (value: string) => LanguageTagSchema.make(value);
const observed = (revisionId: typeof revisionA): Acknowledgement => ({
  _tag: 'AcknowledgementObserved',
  evidenceRef: 'recipient-import-log-1',
  observedAt: now,
  revisionId,
});

describe('Facts of a target (#1719, #1721)', () => {
  const base = { acknowledgements: [], configured: true, intent: { _tag: 'Active', epoch: epoch(1) } as const, target };

  it('keeps the issued revision and a failed latest attempt apart', () => {
    const facts = describeTarget({ ...base, latestAttempt: 'FAILED', publishedRevisionId: revisionA });
    expect(Predicate.isTagged(facts.issuing, 'Issuing')).toBe(true);
    expect(facts.issuing).toMatchObject({ revisionId: revisionA });
    expect(Predicate.isTagged(facts.latestAttempt, 'LatestAttempt')).toBe(true);
    expect(facts.latestAttempt).toMatchObject({ state: 'FAILED' });
  });

  it('reports a configured target that was never activated as not activated and issuing nothing', () => {
    const facts = describeTarget({ ...base, intent: { _tag: 'NeverActivated' } });
    expect(facts).toMatchObject({
      activation: 'NOT_ACTIVATED',
      configured: true,
      issuing: { _tag: 'NothingIssued' },
      latestAttempt: { _tag: 'NoAttemptYet' },
    });
  });

  it('never calls recipient use confirmed without evidence of the registration and of the used source', () => {
    expect(Predicate.isTagged(describeTarget(base).recipientUse, 'RecipientUseUnconfirmed')).toBe(true);
    // Nobody is named yet: a stated fact, not a placeholder name.
    const { recipientUse } = describeTarget(base);
    expect(
      Predicate.isTagged(recipientUse, 'RecipientUseUnconfirmed') &&
        Predicate.isTagged(recipientUse.verificationOwner, 'VerificationOwnerUnassigned'),
    ).toBe(true);
    const evidenced = describeTarget({
      ...base,
      recipientUse: {
        _tag: 'RecipientUseEvidenced',
        registrationEvidenceRef: 'ticket-1',
        sourceEvidenceRef: 'access-log-1',
      },
    });
    expect(Predicate.isTagged(evidenced.recipientUse, 'RecipientUseEvidenced')).toBe(true);
  });

  it('reports receipt unknown when the path cannot acknowledge, when only a fetch happened, or for another revision', () => {
    expect(reportReceipt(revisionA, [{ _tag: 'AcknowledgementUnsupported' }])).toBe('RECEIPT_UNKNOWN');
    expect(reportReceipt(revisionA, [])).toBe('RECEIPT_UNKNOWN');
    expect(reportReceipt(revisionA, [observed(revisionB)])).toBe('RECEIPT_UNKNOWN');
    expect(reportReceipt(revisionA, [observed(revisionA)])).toBe('RECEIPT_CONFIRMED');
    expect(describeTarget({ ...base, acknowledgements: [observed(revisionA)] }).receipt).toBe('RECEIPT_UNKNOWN');
  });

  it('completes a withdrawal only when every controlled path is proven stopped', () => {
    expect(withdrawalProgress({})).toBe('ACCEPTED');
    expect(withdrawalProgress({ ORIGIN: 'PROVEN_STOPPED', RESPONSE_CACHE: 'UNVERIFIED' })).toBe('PARTIALLY_VERIFIED');
    expect(
      withdrawalProgress({
        ORIGIN: 'PROVEN_STOPPED',
        PART_URLS: 'PROVEN_STOPPED',
        RESPONSE_CACHE: 'PROVEN_STOPPED',
        STOREFRONT_ROUTE: 'PROVEN_STOPPED',
      }),
    ).toBe('COMPLETE');
  });
});

describe('Sitemap target survival (#1721 acceptance)', () => {
  it('keeps the target when a language is added or removed inside one scope and asks for a new revision', () => {
    const change = sitemapLanguageChange([language('cs')], [language('cs'), language('de')]);
    expect(change).toMatchObject({ addedLanguages: ['de'], identityChanges: false, needsNewRevision: true });
    expect(sitemapLanguageChange([language('cs'), language('de')], [language('cs')]).removedLanguages).toEqual(['de']);
    expect(sitemapLanguageChange([language('cs')], [language('cs')]).needsNewRevision).toBe(false);
  });

  it('keeps a target with zero eligible pages, and calls zero proven only with complete owner evidence', () => {
    expect(eligibleSetOutcome(0, 'COMPLETE')).toBe('PROVEN_EMPTY');
    expect(eligibleSetOutcome(0, 'NOT_ESTABLISHED')).toBe('EMPTY_UNVERIFIED');
    expect(eligibleSetOutcome(3, 'NOT_ESTABLISHED')).toBe('NON_EMPTY');
  });

  it('moves a language to the destination scope reusing its target, or creating one, and never ends the source', () => {
    expect(moveLanguageToScope(otherTarget)).toEqual({
      destination: { _tag: 'ExistingTarget', target: otherTarget },
      reassesses: 'BOTH_SCOPES',
      sourceEnds: false,
    });
    expect(Predicate.isTagged(moveLanguageToScope().destination, 'NewTargetForScope')).toBe(true);
  });
});
