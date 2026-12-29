import { DateTime } from 'effect';

import type { BuyerVatStatus, BuyerVatStatusSource } from '../../shared/actions/buyer-vat-status-declaration.ts';

/**
 * One append-only declaration revision of one Counterparty, pure and storage-shape-free. `source` is who stated it and
 * `recordedAt` when TAX stored it: together they place the revision in the source authority period it was stated in.
 */
export type BuyerVatStatusRevision =
  | {
      readonly kind: 'DECLARED';
      readonly recordedAt: DateTime.Utc;
      readonly revision: number;
      readonly source: BuyerVatStatusSource;
      readonly status: BuyerVatStatus;
      readonly validFrom: DateTime.Utc;
      readonly validTo: DateTime.Utc | undefined;
    }
  | {
      readonly kind: 'WITHDRAWN';
      readonly recordedAt: DateTime.Utc;
      readonly revision: number;
      readonly source: BuyerVatStatusSource;
    };

/** From `since` on, `source` is the only source of the buyer VAT status, until the next handover. */
export interface BuyerVatStatusSourceHandover {
  readonly since: DateTime.Utc;
  readonly source: BuyerVatStatusSource;
}

/**
 * The source authority period that holds at an instant (#2395, PO Q1 B and Q6 A). Before the first configured handover
 * manual administration holds, which is the D-D declaration model. `since`/`until` are the handover moments that open
 * and close the period; an open end is `undefined`.
 */
interface BuyerVatStatusAuthority {
  readonly since: DateTime.Utc | undefined;
  readonly source: BuyerVatStatusSource;
  readonly until: DateTime.Utc | undefined;
}

const bySince = (left: BuyerVatStatusSourceHandover, right: BuyerVatStatusSourceHandover): number =>
  DateTime.toEpochMillis(left.since) - DateTime.toEpochMillis(right.since);

/** The period of `instant` over the handovers, order-independent over the input array. */
export const buyerVatStatusAuthorityAt = (
  handovers: readonly BuyerVatStatusSourceHandover[],
  instant: DateTime.Utc,
): BuyerVatStatusAuthority => {
  const ordered = handovers.toSorted(bySince);
  const next = ordered.findIndex(({ since }) => DateTime.isGreaterThan(since, instant));
  const begun = next === -1 ? ordered : ordered.slice(0, next);
  const current = begun.at(-1);
  return {
    since: current?.since,
    source: current?.source ?? 'ONTOS_MANUAL',
    until: next === -1 ? undefined : ordered[next]?.since,
  };
};

/**
 * The revisions the source of the period stated within it. A revision of an earlier period keeps answering for the
 * instants of that period, and never for a later one: a handover starts the new source without a status, and a
 * delayed or foreign statement cannot carry over (#2395).
 */
const statedWithin = (
  revisions: readonly BuyerVatStatusRevision[],
  authority: BuyerVatStatusAuthority,
): readonly BuyerVatStatusRevision[] =>
  revisions.filter(
    ({ recordedAt, source }) =>
      source === authority.source &&
      (authority.since === undefined || DateTime.isGreaterThanOrEqualTo(recordedAt, authority.since)) &&
      (authority.until === undefined || DateTime.isLessThan(recordedAt, authority.until)),
  );

/**
 * What TAX can say of the Counterparty's VAT status at an instant. Only `DECLARED` is a usable fact; every other answer is
 * a missing fact and never a default (#2284: an unknown status is not a non-payer).
 * - `NOT_DECLARED`: manual administration holds and nothing was declared in its period;
 * - `NOT_DELIVERED_BY_SOURCE`: another source than manual administration holds and it stated nothing in its period;
 * - `WITHDRAWN`: the latest revision of the period withdrew the declaration;
 * - `NOT_YET_VALID` / `EXPIRED`: the latest declaration's validity does not cover the instant;
 * - `CONFLICTING`: the stored revisions are not the contiguous history `1..n`, so no revision can be taken as the head.
 */
export type BuyerVatStatusAt =
  | { readonly revision: number; readonly state: 'DECLARED'; readonly status: BuyerVatStatus }
  | {
      readonly reason:
        | 'CONFLICTING'
        | 'EXPIRED'
        | 'NOT_DECLARED'
        | 'NOT_DELIVERED_BY_SOURCE'
        | 'NOT_YET_VALID'
        | 'WITHDRAWN';
      readonly state: 'MISSING';
    };

const byRevision = (left: BuyerVatStatusRevision, right: BuyerVatStatusRevision): number =>
  left.revision - right.revision;

const isContiguousHistory = (revisions: readonly BuyerVatStatusRevision[]): boolean =>
  revisions.toSorted(byRevision).every(({ revision }, index) => revision === index + 1);

/** The head of the history: the highest revision, which supersedes every earlier one. */
export const buyerVatStatusHead = (revisions: readonly BuyerVatStatusRevision[]): number =>
  Math.max(0, ...revisions.map(({ revision }) => revision));

const headOf = (revisions: readonly BuyerVatStatusRevision[]): BuyerVatStatusRevision | undefined =>
  revisions.find(({ revision }) => revision === buyerVatStatusHead(revisions));

/**
 * The status the head of the period of `instant` declares at `instant`, order-independent over the input arrays. No
 * configured handover keeps manual administration for every instant.
 */
export const buyerVatStatusAt = (
  revisions: readonly BuyerVatStatusRevision[],
  instant: DateTime.Utc,
  handovers: readonly BuyerVatStatusSourceHandover[] = [],
): BuyerVatStatusAt => {
  if (!isContiguousHistory(revisions)) {
    return { reason: 'CONFLICTING', state: 'MISSING' };
  }
  const authority = buyerVatStatusAuthorityAt(handovers, instant);
  const period = statedWithin(revisions, authority);
  // A later customer update must not erase the status effective at an earlier receipt.
  const head = headOf(
    authority.source === 'ERP_VIA_SYMMY'
      ? period.filter((row) => row.kind === 'DECLARED' && DateTime.isLessThanOrEqualTo(row.validFrom, instant))
      : period,
  );
  if (head === undefined) {
    return {
      reason: authority.source === 'ONTOS_MANUAL' ? 'NOT_DECLARED' : 'NOT_DELIVERED_BY_SOURCE',
      state: 'MISSING',
    };
  }
  if (head.kind === 'WITHDRAWN') {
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
      readonly reason:
        | 'NOTHING_TO_WITHDRAW'
        | 'SOURCE_NOT_AUTHORITATIVE'
        | 'VALID_FROM_IN_THE_FUTURE'
        | 'VALID_TO_NOT_AFTER_VALID_FROM';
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
 * Evaluates one manual administration intent against the Counterparty's history. Manual administration must be the
 * source that holds at the operation time: no basis makes a manual statement take another source's authority, so that
 * is refused first. The optimistic basis is checked next, so a stale caller learns that rather than a rule violation of
 * a state it did not see; a withdrawal needs a live (declared) head stated in the current manual period.
 */
export const evaluateBuyerVatStatusIntent = (input: {
  readonly handovers?: readonly BuyerVatStatusSourceHandover[];
  readonly intent: BuyerVatStatusIntent;
  readonly operationTime: DateTime.Utc;
  readonly revisions: readonly BuyerVatStatusRevision[];
}): BuyerVatStatusEvaluation => {
  const authority = buyerVatStatusAuthorityAt(input.handovers ?? [], input.operationTime);
  if (authority.source !== 'ONTOS_MANUAL') {
    return { reason: 'SOURCE_NOT_AUTHORITATIVE', verdict: 'REJECTED' };
  }
  const head = buyerVatStatusHead(input.revisions);
  const { intent } = input;
  if (intent.expectedCurrentRevision !== head || !isContiguousHistory(input.revisions)) {
    return { verdict: 'STALE_BASIS' };
  }
  if (intent.action === 'withdraw') {
    const current = headOf(statedWithin(input.revisions, authority));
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
