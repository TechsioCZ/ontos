import { Predicate } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  BusinessIntentKeys,
  activate,
  activationEpochOf,
  canTransitionRefresh,
  initialIntent,
  mayActIn,
  withdraw,
} from '../../../src/domain/intent.ts';
import type { TargetIntent } from '../../../src/domain/intent.ts';
import { epoch, target } from './fixtures.ts';

const active = (value: number): TargetIntent => ({ _tag: 'Active', epoch: epoch(value) });

describe('Target intent and activation epochs (#1721)', () => {
  it('starts a feed without intent and a sitemap in its first epoch', () => {
    expect(Predicate.isTagged(initialIntent('HEUREKA'), 'NeverActivated')).toBe(true);
    expect(Predicate.isTagged(initialIntent('GOOGLE_MERCHANT'), 'NeverActivated')).toBe(true);
    expect(initialIntent('SITEMAP')).toEqual(active(1));
  });

  it('opens a new epoch at every activation after a withdrawal and keeps an active target as it is', () => {
    const first = activate({ _tag: 'NeverActivated' });
    expect(Predicate.isTagged(first.outcome, 'Activated')).toBe(true);
    expect(first.outcome).toMatchObject({ epoch: epoch(1) });
    const repeated = activate(first.intent);
    expect(Predicate.isTagged(repeated.outcome, 'AlreadyActive')).toBe(true);
    expect(repeated.intent).toEqual(first.intent);
    const again = activate({ _tag: 'Withdrawn', epoch: epoch(1) });
    expect(again.intent).toEqual(active(2));
  });

  it('withdraws only in the epoch it was issued for', () => {
    expect(withdraw(active(1), epoch(1))).toEqual({
      intent: { _tag: 'Withdrawn', epoch: epoch(1) },
      outcome: 'WITHDRAWN',
    });
    expect(withdraw(active(2), epoch(1)).outcome).toBe('STALE_EPOCH');
    expect(withdraw(active(1), epoch(2)).outcome).toBe('EPOCH_NOT_REACHED');
    expect(withdraw({ _tag: 'NeverActivated' }, epoch(0)).outcome).toBe('NOTHING_TO_WITHDRAW');
  });

  it('recognizes the repeat of an executed withdrawal and never lets a late one stop a later activation', () => {
    const withdrawn = withdraw(active(1), epoch(1)).intent;
    expect(withdraw(withdrawn, epoch(1)).outcome).toBe('ALREADY_WITHDRAWN');
    const reactivated = activate(withdrawn).intent;
    const late = withdraw(reactivated, epoch(1));
    expect(late.outcome).toBe('STALE_EPOCH');
    expect(late.intent).toEqual(active(2));
  });

  it('lets work take effect only in the active epoch it carries', () => {
    expect(mayActIn(active(2), epoch(2))).toBe(true);
    expect(mayActIn(active(2), epoch(1))).toBe(false);
    expect(mayActIn({ _tag: 'Withdrawn', epoch: epoch(2) }, epoch(2))).toBe(false);
    expect(mayActIn({ _tag: 'NeverActivated' }, epoch(0))).toBe(false);
    expect(activationEpochOf({ _tag: 'NeverActivated' })).toBe(0);
  });

  it('keys a business intent by what was intended: two activations with identical settings differ', () => {
    expect(BusinessIntentKeys.activation(target, epoch(1))).not.toBe(BusinessIntentKeys.activation(target, epoch(2)));
    expect(BusinessIntentKeys.withdrawal(target, epoch(1))).not.toBe(BusinessIntentKeys.withdrawal(target, epoch(2)));
    expect(BusinessIntentKeys.scheduledRefresh(target, epoch(1), 'slot-1')).not.toBe(
      BusinessIntentKeys.scheduledRefresh(target, epoch(1), 'slot-2'),
    );
    expect(BusinessIntentKeys.manualRefresh(target, epoch(1), 'a')).not.toBe(
      BusinessIntentKeys.scheduledRefresh(target, epoch(1), 'a'),
    );
  });

  it('leaves a refresh request traceable: satisfied, rejected, or unresolved until verified', () => {
    expect(canTransitionRefresh('REQUESTED', 'SATISFIED')).toBe(true);
    expect(canTransitionRefresh('REQUESTED', 'UNRESOLVED')).toBe(true);
    expect(canTransitionRefresh('UNRESOLVED', 'SATISFIED')).toBe(true);
    expect(canTransitionRefresh('SATISFIED', 'REQUESTED')).toBe(false);
    expect(canTransitionRefresh('REJECTED', 'SATISFIED')).toBe(false);
  });
});
