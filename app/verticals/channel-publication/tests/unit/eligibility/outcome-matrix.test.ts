import { DateTime, Effect, Exit, Match } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { decideOutput } from '../../../src/eligibility/continuity.ts';
import type { ContinuityInput } from '../../../src/eligibility/continuity.ts';
import { impactOf } from '../../../src/eligibility/outcome-matrix.ts';
import type { Situation } from '../../../src/eligibility/outcome-matrix.ts';
import type { OwnerKey } from '../../../src/domain/context.ts';
import { OWNER_CONTRACT_MATRIX, heldCopyOwners } from '../../../src/owners/contract-matrix.ts';
import { HELD_COPY_AFTER_FAILURE, heldCopyRuleOf } from '../../../src/owners/content/failures.ts';
import { resolveFact } from '../../../src/offers/projection.ts';
import { absent, down, evidence, refused } from '../../support/eligibility.fixture.ts';
import { digestLayer, selectionOf } from '../../support/feed-world.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';

const now = DateTime.makeUnsafe('2026-12-11T10:00:00Z');

const decide = (
  situation: Situation,
  { now: at = now, partialInterpretation = 'NOT_PROVEN', previous }: Partial<ContinuityInput> = {},
) => decideOutput({ now: at, partialInterpretation, previous, situation });

/** The owner that cannot say, where a situation names one. */
const outage = (owner: OwnerKey = 'PRICING'): Situation => ({ _tag: 'OwnerOutage', owner });

/** The situation of a tag; the ones that carry a decision or an owner get one. */
const situationOfTag = (tag: Situation['_tag']): Situation =>
  Match.value(tag).pipe(
    Match.withReturnType<Situation>(),
    Match.when('MandatoryConfirmedMissing', () => ({ _tag: 'MandatoryConfirmedMissing', omission: 'SAFE' })),
    Match.whenOr(
      'EmptyUnverified',
      'IncompleteInventory',
      'Indeterminate',
      'OwnerConflict',
      'OwnerOutage',
      (withOwner) => ({ _tag: withOwner, owner: 'PRICING' }),
    ),
    Match.orElse((plain) => ({ _tag: plain })),
  );

const goodRevision = {
  evidence: [evidence('PRICING', '2026-12-11T12:00:00Z'), evidence('AVAILABILITY', '2026-12-11T12:00:00Z')],
  knownInvalidation: false,
};

describe('Outcome matrix (#1724)', () => {
  const tags = [
    'AvailabilityConfirmedUnavailable',
    'ConfirmedIneligible',
    'EmptyUnverified',
    'IncompleteInventory',
    'Indeterminate',
    'MandatoryConfirmedMissing',
    'OptionalMissing',
    'OwnerConflict',
    'OwnerOutage',
    'OwnerRefusedContext',
    'OwnerWithdrawal',
    'ProvenEmpty',
    'TargetWithdrawn',
  ] as const satisfies readonly Situation['_tag'][];

  it('has a field, item and output impact for every situation, not one general error', () => {
    expect(tags).toHaveLength(13);
    for (const tag of tags) {
      const impact = impactOf(situationOfTag(tag));
      expect(impact.field).toBeDefined();
      expect(impact.item).toBeDefined();
      expect(impact.output).toBeDefined();
    }
    const distinct = new Set(tags.map((tag) => JSON.stringify(impactOf(situationOfTag(tag)))));
    expect(distinct.size).toBeGreaterThanOrEqual(10);
  });

  it('omits an optional field, keeps the item and does not block the rest', () => {
    expect(impactOf({ _tag: 'OptionalMissing' })).toMatchObject({
      field: 'OMIT_FIELD',
      item: 'KEEP',
      output: 'UNAFFECTED',
    });
    expectTagged(decide({ _tag: 'OptionalMissing' }), 'IssueCurrent');
  });

  it('omits an item with a confirmed missing mandatory value and issues the rest, unless omission is unsafe', () => {
    expect(impactOf({ _tag: 'MandatoryConfirmedMissing', omission: 'SAFE' })).toMatchObject({
      item: 'OMIT_ITEM',
      newFullExport: 'ALLOWED',
      output: 'ISSUE_REMAINING_ITEMS',
    });
    expectTagged(decide({ _tag: 'MandatoryConfirmedMissing', omission: 'SAFE' }), 'IssueCurrent');
    const unsafe = impactOf({ _tag: 'MandatoryConfirmedMissing', omission: 'UNSAFE' });
    expect(unsafe).toMatchObject({ newFullExport: 'FORBIDDEN', output: 'RESOLVE_CONTINUITY' });
    expectTagged(decide({ _tag: 'MandatoryConfirmedMissing', omission: 'UNSAFE' }), 'StopIssuing', {
      reason: 'NO_PREVIOUS_REVISION',
    });
  });

  it('keeps a confirmed UNAVAILABLE as a truthful outcome and not as a technical outage', () => {
    expect(impactOf({ _tag: 'AvailabilityConfirmedUnavailable' })).toMatchObject({
      field: 'TRUTHFUL_OUTCOME_KEPT',
      output: 'UNAFFECTED',
    });
  });

  it('does not show an unverifiable mandatory value as fact for an indeterminate answer, an outage or a conflict', () => {
    for (const tag of ['Indeterminate', 'OwnerOutage', 'OwnerConflict'] as const) {
      expect(impactOf(situationOfTag(tag))).toMatchObject({
        confirmsWithdrawal: false,
        field: 'NOT_PUBLISHED_AS_FACT',
        item: 'NOT_JUDGED',
        output: 'RESOLVE_CONTINUITY',
      });
    }
    expect(impactOf(situationOfTag('OwnerConflict')).operator.nextStep).toBe('OWNER_RESOLVES_CONTRADICTION');
  });

  it('lets an operator tell a missing value, an unverifiable state and a technical outage apart', () => {
    const causes = [
      impactOf({ _tag: 'MandatoryConfirmedMissing', omission: 'SAFE' }).operator,
      impactOf(situationOfTag('Indeterminate')).operator,
      impactOf(outage()).operator,
    ];
    expect(new Set(causes.map(({ cause }) => cause)).size).toBe(3);
    expect(causes[0]?.nextStep).toBe('OWNER_CORRECTS_MISSING_DATA');
  });

  it('continues the previous revision only while the evidence it needs is usable, and does not call it newly generated', () => {
    expectTagged(decide(outage(), { previous: goodRevision }), 'ContinuePreviousRevision', {
      reportedAs: 'NOT_NEWLY_GENERATED',
    });
  });

  it('does not use a previous revision whose evidence bound has passed, or that has no evidence, or that an invalidation binds', () => {
    const expired = { ...goodRevision, evidence: [evidence('PRICING', '2026-12-11T09:00:00Z')] };
    expectTagged(decide(outage(), { previous: expired }), 'StopIssuing', {
      reason: 'PREVIOUS_REVISION_NOT_SAFE',
    });
    expectTagged(decide(outage(), { previous: { ...goodRevision, evidence: [] } }), 'StopIssuing');
    expectTagged(decide(outage(), { previous: { ...goodRevision, knownInvalidation: true } }), 'StopIssuing', {
      reason: 'PREVIOUS_REVISION_NOT_SAFE',
    });
  });

  it('is not extended by age, a time to live or an earlier success: evidence without an owner bound stops the revision', () => {
    const unbounded = { ...goodRevision, evidence: [evidence('PRICING')] };
    // Whatever the age, a year of silence or one minute, there is no bound to prove the revision is still safe.
    for (const at of ['2026-12-11T10:01:00Z', '2026-12-12T10:00:00Z', '2027-12-11T10:00:00Z']) {
      expectTagged(decide(outage(), { now: DateTime.makeUnsafe(at), previous: unbounded }), 'StopIssuing', {
        reason: 'UNBOUNDED_EVIDENCE',
      });
    }
    // An owner's bound that has not passed continues the revision, however long ago the evidence was observed.
    const bounded = { ...goodRevision, evidence: [evidence('PRICING', '2027-12-11T10:00:00Z')] };
    expectTagged(
      decide(outage(), { now: DateTime.makeUnsafe('2026-12-30T10:00:00Z'), previous: bounded }),
      'ContinuePreviousRevision',
    );
  });

  it('lets one expired or unbounded piece of evidence stop a revision that other pieces still support', () => {
    const expired = {
      ...goodRevision,
      evidence: [evidence('PRICING', '2027-12-11T10:00:00Z'), evidence('AVAILABILITY', '2026-12-11T09:00:00Z')],
    };
    expectTagged(decide(outage(), { previous: expired }), 'StopIssuing', { reason: 'PREVIOUS_REVISION_NOT_SAFE' });
    const mixed = {
      ...goodRevision,
      evidence: [evidence('PRICING', '2027-12-11T10:00:00Z'), evidence('AVAILABILITY')],
    };
    expectTagged(decide(outage(), { previous: mixed }), 'StopIssuing', { reason: 'UNBOUNDED_EVIDENCE' });
    // A passed bound is the stronger statement when both are present.
    const both = { ...goodRevision, evidence: [evidence('AVAILABILITY'), evidence('PRICING', '2026-12-11T09:00:00Z')] };
    expectTagged(decide(outage(), { previous: both }), 'StopIssuing', { reason: 'PREVIOUS_REVISION_NOT_SAFE' });
  });

  it('applies the stricter Content rule from the failing owner, without the caller naming it', () => {
    const withContent = {
      ...goodRevision,
      evidence: [...goodRevision.evidence, evidence('CONTENT', '2026-12-11T12:00:00Z')],
    };
    expectTagged(decide(outage('CONTENT'), { previous: withContent }), 'StopIssuing', { reason: 'OWNER_HOLDS_COPY' });
    for (const failure of [
      { _tag: 'Indeterminate', owner: 'CONTENT' },
      { _tag: 'OwnerConflict', owner: 'CONTENT' },
      { _tag: 'IncompleteInventory', owner: 'CONTENT' },
      { _tag: 'EmptyUnverified', owner: 'CONTENT' },
    ] as const satisfies readonly Situation[]) {
      expectTagged(decide(failure, { previous: withContent }), 'StopIssuing', { reason: 'OWNER_HOLDS_COPY' });
    }
    // A revision that was not built from Content, and another owner's outage, keep the general continuity.
    expectTagged(decide(outage('CONTENT'), { previous: goodRevision }), 'ContinuePreviousRevision');
    expectTagged(decide(outage('PRICING'), { previous: withContent }), 'ContinuePreviousRevision');
  });

  it('reads the held-copy rule from the owner contract matrix, so exactly the owners that state it hold copies', () => {
    expect(HELD_COPY_AFTER_FAILURE).toBe('NOT_SERVED_UNTIL_CONFIRMED');
    const declared = OWNER_CONTRACT_MATRIX.filter((row) => row.heldCopyAfterFailure === true);
    expect(declared.map((row) => row.owner)).toEqual(['CONTENT']);
    // A rule exists only where an owner published one, so it cannot be declared for an owner that has no contract yet.
    expect(declared.map((row) => row.adapter)).toEqual(['GOVERNED_ADAPTER_BOUND']);
    // The behaviour follows the matrix for every owner it names: the revision stops after that owner's failure iff declared.
    // Privacy states rules about this module's own records, so it is never evidence a revision rests on.
    for (const owner of new Set(OWNER_CONTRACT_MATRIX.flatMap((row) => (row.owner === 'PRIVACY' ? [] : [row.owner])))) {
      const previous = { evidence: [evidence(owner, '2026-12-11T12:00:00Z')], knownInvalidation: false };
      expect(heldCopyRuleOf(owner) !== undefined).toBe(heldCopyOwners.has(owner));
      const decision = decide({ _tag: 'OwnerOutage', owner }, { previous });
      if (heldCopyOwners.has(owner)) {
        expectTagged(decision, 'StopIssuing', { reason: 'OWNER_HOLDS_COPY' });
      } else {
        expectTagged(decision, 'ContinuePreviousRevision');
      }
    }
  });

  it('never lets a proven partial output outrank a known loss, an owner refusal or a withdrawal', () => {
    for (const situation of [
      { _tag: 'OwnerRefusedContext' },
      { _tag: 'OwnerWithdrawal' },
    ] as const satisfies readonly Situation[]) {
      for (const partialInterpretation of ['PROVEN', 'NOT_PROVEN'] as const) {
        expectTagged(decide(situation, { partialInterpretation, previous: goodRevision }), 'StopIssuing', {
          reason: 'KNOWN_LOSS_OF_DISCLOSURE',
        });
      }
    }
    expectTagged(decide({ _tag: 'TargetWithdrawn' }, { partialInterpretation: 'PROVEN' }), 'Withdrawn');
  });

  it('issues a partial output only where the recipient reading of it is proven, and by default none is', () => {
    expectTagged(decide(outage(), { partialInterpretation: 'PROVEN' }), 'IssueSafePartial');
    expectTagged(decide(outage()), 'StopIssuing');
  });

  it('stops issuing when no revision is safe and no partial output is established', () => {
    expectTagged(decide(outage()), 'StopIssuing', { reason: 'NO_PREVIOUS_REVISION' });
  });

  it('does not issue a traversal that failed or an empty set without completeness as a complete replacement', () => {
    for (const tag of ['IncompleteInventory', 'EmptyUnverified'] as const) {
      expect(impactOf(situationOfTag(tag))).toMatchObject({
        confirmsWithdrawal: false,
        item: 'ITEMS_NOT_CONFIRMED_REMOVED',
        newFullExport: 'FORBIDDEN',
        output: 'RESOLVE_CONTINUITY',
      });
    }
  });

  it('separates the three results for the last item: confirmed ineligible, read error, proven zero, and none withdraws', () => {
    expect(impactOf({ _tag: 'ProvenEmpty' }).output).toBe('ASSESS_EMPTY_REPLACEMENT');
    expect(impactOf({ _tag: 'ConfirmedIneligible' })).toMatchObject({ confirmsWithdrawal: false, item: 'OMIT_ITEM' });
    for (const tag of ['ProvenEmpty', 'EmptyUnverified', 'ConfirmedIneligible'] as const) {
      expect(impactOf(situationOfTag(tag)).confirmsWithdrawal).toBe(false);
    }
  });

  it('lets a known loss of disclosure or a refusal end the issuing even while another owner is down', () => {
    for (const tag of ['OwnerWithdrawal', 'OwnerRefusedContext'] as const) {
      expect(impactOf(situationOfTag(tag))).toMatchObject({
        output: 'STOP_ISSUING_AFFECTED',
        previousRevision: 'NEVER',
      });
      expectTagged(decide({ _tag: tag }, { previous: goodRevision }), 'StopIssuing', {
        reason: 'KNOWN_LOSS_OF_DISCLOSURE',
      });
    }
  });

  it('gives a withdrawn target precedence over every continuity, partial and retry', () => {
    expectTagged(
      decide({ _tag: 'TargetWithdrawn' }, { partialInterpretation: 'PROVEN', previous: goodRevision }),
      'Withdrawn',
    );
    expect(impactOf({ _tag: 'TargetWithdrawn' }).confirmsWithdrawal).toBe(true);
  });
});

/*
 * The matrix agrees with the feed layer: an owner answer that stops the output in the projection is one the matrix does
 * not treat as a confirmed item omission, and a confirmed absence withholds one offer in both.
 */
describe('Outcome matrix against the offer projection of the feed layer', () => {
  const selection = selectionOf();
  const answers = [
    ['Absent', absent('CATALOG'), { _tag: 'MandatoryConfirmedMissing', omission: 'SAFE' }],
    ['Unverifiable', down, { _tag: 'OwnerOutage', owner: 'CATALOG' }],
    ['OwnerRefused', refused('CATALOG'), { _tag: 'OwnerRefusedContext' }],
  ] as const;

  for (const [name, answer, situation] of answers) {
    it.effect(`treats ${name} as the feed layer does`, () =>
      Effect.gen(function* treat() {
        const exit = yield* Effect.exit(resolveFact('PRICE', answer, selection).pipe(Effect.provide(digestLayer)));
        expect(Exit.isFailure(exit)).toBe(true);
        const impact = impactOf(situation);
        if (name === 'Absent') {
          expect(JSON.stringify(exit)).toContain('OfferWithheld');
          expect(impact.item).toBe('OMIT_ITEM');
        } else {
          expect(JSON.stringify(exit)).toContain('OutputStopped');
          expect(impact.item).not.toBe('OMIT_ITEM');
          expect(impact.newFullExport).toBe('FORBIDDEN');
        }
      }),
    );
  }
});
