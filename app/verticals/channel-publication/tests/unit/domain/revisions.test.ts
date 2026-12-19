import { Predicate } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { canTransitionAttempt, decideServing, decideSwitch } from '../../../src/domain/revisions.ts';
import type { ServingInput, SwitchInput } from '../../../src/domain/revisions.ts';
import {
  earlier,
  epoch,
  invalidations,
  later,
  now,
  revisionA,
  revisionB,
  sequence,
  switchable,
  version,
} from './fixtures.ts';

const refusals = (input: SwitchInput) => {
  const decision = decideSwitch(input);
  return Predicate.isTagged(decision, 'Refused') ? decision.reasons : [];
};

const servable = (): ServingInput => ({
  intent: { _tag: 'Active', epoch: epoch(1) },
  invalidationSequence: invalidations(0),
  now,
  published: {
    activationEpoch: epoch(1),
    invalidationSequenceSeen: invalidations(0),
    revisionId: revisionA,
    validUntil: later,
  },
});

const refusalOf = (input: ServingInput) => {
  const decision = decideServing(input);
  return Predicate.isTagged(decision, 'DoNotServe') ? decision.reason : undefined;
};

describe('Switching the published revision (#1721, invariants 1 and 3)', () => {
  it('switches a completed, current candidate and records the revision it ends', () => {
    const decision = decideSwitch(switchable());
    expect(Predicate.isTagged(decision, 'Switch')).toBe(true);
    expect(decision).toMatchObject({ ended: revisionA });
  });

  it('switches the first revision of a target that has none', () => {
    const { expectedPrevious: _previous, published: _published, ...rest } = switchable();
    const decision = decideSwitch(rest);
    expect(Predicate.isTagged(decision, 'Switch')).toBe(true);
    expect(decision).not.toHaveProperty('ended');
  });

  it('refuses a candidate that is unfinished, unvalidated or has no completeness evidence', () => {
    const base = switchable();
    expect(refusals({ ...base, candidate: { ...base.candidate, completed: false } })).toContain('NOT_COMPLETED');
    expect(refusals({ ...base, candidate: { ...base.candidate, validated: false } })).toContain('NOT_VALIDATED');
    expect(refusals({ ...base, candidate: { ...base.candidate, completeness: 'NOT_ESTABLISHED' } })).toContain(
      'COMPLETENESS_NOT_ESTABLISHED',
    );
  });

  it('refuses a candidate whose context was not verified or whose stored bytes are not whole', () => {
    const base = switchable();
    expect(refusals({ ...base, candidate: { ...base.candidate, contextVerified: false } })).toEqual([
      'CONTEXT_NOT_VERIFIED',
    ]);
    expect(refusals({ ...base, candidate: { ...base.candidate, artifactsComplete: false } })).toEqual([
      'ARTIFACTS_INCOMPLETE',
    ]);
  });

  it('refuses a withdrawn or never activated target and a candidate built in an older epoch', () => {
    const base = switchable();
    expect(refusals({ ...base, target: { ...base.target, intent: { _tag: 'Withdrawn', epoch: epoch(1) } } })).toContain(
      'TARGET_NOT_ACTIVE',
    );
    expect(refusals({ ...base, target: { ...base.target, intent: { _tag: 'Active', epoch: epoch(2) } } })).toContain(
      'ACTIVATION_EPOCH_CHANGED',
    );
  });

  it('refuses a candidate built for an older configuration than the effective one', () => {
    const base = switchable();
    expect(refusals({ ...base, target: { ...base.target, currentConfigurationVersion: version(3) } })).toContain(
      'CONFIGURATION_SUPERSEDED',
    );
  });

  it('refuses a candidate whose evidence is older than a known invalidation, and one past its bound', () => {
    const base = switchable();
    expect(refusals({ ...base, target: { ...base.target, invalidationSequence: invalidations(1) } })).toContain(
      'INVALIDATED_AFTER_EVIDENCE',
    );
    expect(refusals({ ...base, candidate: { ...base.candidate, validUntil: earlier } })).toContain('EVIDENCE_EXPIRED');
  });

  it('lets a candidate without an owner bound switch: no age or TTL stands in for evidence', () => {
    const base = switchable();
    const { validUntil: _bound, ...unbounded } = base.candidate;
    expect(Predicate.isTagged(decideSwitch({ ...base, candidate: unbounded }), 'Switch')).toBe(true);
  });

  it('lets the late finisher lose: an older generation never replaces a newer one', () => {
    const base = switchable();
    expect(refusals({ ...base, candidate: { ...base.candidate, generationSequence: sequence(1) } })).toContain(
      'OLDER_THAN_PUBLISHED',
    );
  });

  it('refuses when the published revision is no longer the one the caller saw', () => {
    const base = switchable();
    expect(refusals({ ...base, expectedPrevious: revisionB })).toContain('PUBLISHED_REVISION_CHANGED');
    const { expectedPrevious: _seen, ...unseen } = base;
    expect(refusals(unseen)).toContain('PUBLISHED_REVISION_CHANGED');
  });

  it('refuses a feed whose recipient registration is not exclusively held and accepts a sitemap that needs none', () => {
    const base = switchable();
    expect(refusals({ ...base, target: { ...base.target, registration: 'NOT_HELD' } })).toContain(
      'REGISTRATION_NOT_HELD',
    );
    expect(
      Predicate.isTagged(decideSwitch({ ...base, target: { ...base.target, registration: 'NOT_REQUIRED' } }), 'Switch'),
    ).toBe(true);
  });

  it('reports every failed condition, not only the first', () => {
    const base = switchable();
    const reasons = refusals({ ...base, candidate: { ...base.candidate, completed: false, validated: false } });
    expect(reasons).toEqual(expect.arrayContaining(['NOT_COMPLETED', 'NOT_VALIDATED']));
  });
});

describe('Deciding whether to serve a published revision (invariant 12)', () => {
  it('serves the published revision of an active target', () => {
    const decision = decideServing(servable());
    expect(Predicate.isTagged(decision, 'Serve')).toBe(true);
    expect(decision).toMatchObject({ revisionId: revisionA });
  });

  it('does not serve when nothing was issued', () => {
    const { published: _none, ...nothing } = servable();
    expect(refusalOf(nothing)).toBe('NOT_ISSUED');
  });

  it.each([
    [
      'a withdrawn target',
      (input: ServingInput): ServingInput => ({ ...input, intent: { _tag: 'Withdrawn', epoch: epoch(1) } }),
      'WITHDRAWN',
    ],
    [
      'another epoch',
      (input: ServingInput): ServingInput => ({ ...input, intent: { _tag: 'Active', epoch: epoch(2) } }),
      'NOT_ACTIVE',
    ],
    [
      'a newer invalidation',
      (input: ServingInput): ServingInput => ({ ...input, invalidationSequence: invalidations(1) }),
      'INVALIDATED',
    ],
  ])('does not serve %s', (_name, change, reason) => {
    expect(refusalOf(change(servable()))).toBe(reason);
  });

  it('answers a withdrawn target as withdrawn even when nothing is issued, and not as never issued', () => {
    const { published: _none, ...nothing } = servable();
    expect(refusalOf({ ...nothing, intent: { _tag: 'Withdrawn', epoch: epoch(1) } })).toBe('WITHDRAWN');
    expect(refusalOf({ ...nothing, intent: { _tag: 'NeverActivated' } })).toBe('NOT_ISSUED');
  });

  it('does not serve evidence past its bound', () => {
    const input = servable();
    expect(refusalOf({ ...input, now: later })).toBe('EVIDENCE_EXPIRED');
  });
});

describe('Generation attempts', () => {
  it('moves forward only, and resolves an unknown outcome before anything is repeated', () => {
    expect(canTransitionAttempt('RUNNING', 'UNKNOWN')).toBe(true);
    expect(canTransitionAttempt('UNKNOWN', 'COMPLETED')).toBe(true);
    expect(canTransitionAttempt('UNKNOWN', 'RUNNING')).toBe(false);
    expect(canTransitionAttempt('COMPLETED', 'RUNNING')).toBe(false);
    expect(canTransitionAttempt('FAILED', 'COMPLETED')).toBe(false);
  });
});
