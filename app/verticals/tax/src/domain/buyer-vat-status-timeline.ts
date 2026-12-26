import { DateTime } from 'effect';

import type { BuyerVatStatus } from '../../shared/actions/buyer-vat-status-declaration.ts';

/** One append-only declaration revision of one Counterparty, pure and storage-shape-free. */
export type BuyerVatStatusRevision =
  | {
      readonly kind: 'DECLARED';
      readonly revision: number;
      readonly status: BuyerVatStatus;
      readonly validFrom: DateTime.Utc;
      readonly validTo: DateTime.Utc | undefined;
    }
  | { readonly kind: 'WITHDRAWN'; readonly revision: number };

/**
 * What TAX can say of the Counterparty's VAT status at an instant. Only `DECLARED` is a usable fact; every other answer is
 * a missing fact and never a default (#2284: an unknown status is not a non-payer).
 * - `NOT_DECLARED`: nothing was ever declared;
 * - `WITHDRAWN`: the latest revision withdrew the declaration;
 * - `NOT_YET_VALID` / `EXPIRED`: the latest declaration's validity does not cover the instant;
 * - `CONFLICTING`: the stored revisions are not the contiguous history `1..n`, so no revision can be taken as the head.
 */
export type BuyerVatStatusAt =
  | { readonly revision: number; readonly state: 'DECLARED'; readonly status: BuyerVatStatus }
  | {
      readonly reason: 'CONFLICTING' | 'EXPIRED' | 'NOT_DECLARED' | 'NOT_YET_VALID' | 'WITHDRAWN';
      readonly state: 'MISSING';
    };

const byRevision = (left: BuyerVatStatusRevision, right: BuyerVatStatusRevision): number =>
  left.revision - right.revision;

const isContiguousHistory = (revisions: readonly BuyerVatStatusRevision[]): boolean =>
  revisions.toSorted(byRevision).every(({ revision }, index) => revision === index + 1);

/** The head of the history: the highest revision, which supersedes every earlier one. */
export const buyerVatStatusHead = (revisions: readonly BuyerVatStatusRevision[]): number =>
  Math.max(0, ...revisions.map(({ revision }) => revision));

/** The status the head declares at `instant`, order-independent over the input array. */
export const buyerVatStatusAt = (
  revisions: readonly BuyerVatStatusRevision[],
  instant: DateTime.Utc,
): BuyerVatStatusAt => {
  if (revisions.length === 0) {
    return { reason: 'NOT_DECLARED', state: 'MISSING' };
  }
  if (!isContiguousHistory(revisions)) {
    return { reason: 'CONFLICTING', state: 'MISSING' };
  }
  const head = revisions.find(({ revision }) => revision === buyerVatStatusHead(revisions));
  if (head === undefined || head.kind === 'WITHDRAWN') {
    return { reason: 'WITHDRAWN', state: 'MISSING' };
  }
  if (DateTime.isLessThan(instant, head.validFrom)) {
    return { reason: 'NOT_YET_VALID', state: 'MISSING' };
  }
  if (head.validTo !== undefined && DateTime.isGreaterThanOrEqualTo(instant, head.validTo)) {
    return { reason: 'EXPIRED', state: 'MISSING' };
  }
  return { revision: head.revision, state: 'DECLARED', status: head.status };
};

/** What a declare/withdraw intent evaluates to against the history, before anything is stored. */
export type BuyerVatStatusEvaluation =
  | { readonly revision: number; readonly verdict: 'ACCEPTED' }
  | {
      readonly reason: 'NOTHING_TO_WITHDRAW' | 'VALID_FROM_IN_THE_FUTURE' | 'VALID_TO_NOT_AFTER_VALID_FROM';
      readonly verdict: 'REJECTED';
    }
  | { readonly verdict: 'STALE_BASIS' };

export type BuyerVatStatusIntent =
  | {
      readonly action: 'declare';
      readonly expectedCurrentRevision: number;
      readonly validFrom: DateTime.Utc;
      readonly validTo: DateTime.Utc | undefined;
    }
  | { readonly action: 'withdraw'; readonly expectedCurrentRevision: number };

/**
 * Evaluates one intent against the Counterparty's history. The optimistic basis is checked first, so a stale caller
 * learns that rather than a rule violation of a state it did not see; a withdrawal needs a live (declared) head.
 */
export const evaluateBuyerVatStatusIntent = (input: {
  readonly intent: BuyerVatStatusIntent;
  readonly operationTime: DateTime.Utc;
  readonly revisions: readonly BuyerVatStatusRevision[];
}): BuyerVatStatusEvaluation => {
  const head = buyerVatStatusHead(input.revisions);
  const { intent } = input;
  if (intent.expectedCurrentRevision !== head || !isContiguousHistory(input.revisions)) {
    return { verdict: 'STALE_BASIS' };
  }
  if (intent.action === 'withdraw') {
    const current = input.revisions.find(({ revision }) => revision === head);
    return current === undefined || current.kind === 'WITHDRAWN'
      ? { reason: 'NOTHING_TO_WITHDRAW', verdict: 'REJECTED' }
      : { revision: head + 1, verdict: 'ACCEPTED' };
  }
  if (intent.validTo !== undefined && DateTime.isLessThanOrEqualTo(intent.validTo, intent.validFrom)) {
    return { reason: 'VALID_TO_NOT_AFTER_VALID_FROM', verdict: 'REJECTED' };
  }
  if (DateTime.isGreaterThan(intent.validFrom, input.operationTime)) {
    return { reason: 'VALID_FROM_IN_THE_FUTURE', verdict: 'REJECTED' };
  }
  return { revision: head + 1, verdict: 'ACCEPTED' };
};
