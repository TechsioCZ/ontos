import { Context } from 'effect';
import type { Effect } from 'effect';
import type { OpenCartReplacement, RepeatCartResult, RepeatOrderCartLineResult } from './history-action-contracts.ts';
import type { HistoryActionUnavailable } from './history-action-unavailable.ts';
import type { RepeatOrderLineResult } from './history-contracts.ts';
import type { CustomerHistorySubject, HistoricalRecordRef } from './record-visibility-contracts.ts';

export type RepeatCartCreationOutcome =
  | {
      readonly cartRef: HistoricalRecordRef;
      readonly cartRevision: number;
      readonly closedCart?: OpenCartReplacement;
      readonly lines: readonly RepeatOrderCartLineResult[];
      readonly outcome: 'CREATED';
      readonly repeatPurchaseIntentId: string;
      readonly sourceOrderRef: HistoricalRecordRef;
      readonly subject: CustomerHistorySubject;
    }
  | {
      readonly cartRef: HistoricalRecordRef;
      readonly cartRevision: number;
      readonly closedCart?: OpenCartReplacement;
      readonly lines: readonly RepeatOrderCartLineResult[];
      readonly outcome: 'ALREADY_CREATED';
      readonly repeatPurchaseIntentId: string;
      readonly sourceOrderRef: HistoricalRecordRef;
      readonly subject: CustomerHistorySubject;
    }
  | { readonly outcome: 'CONFLICT' }
  /**
   * The Cart owner inserted no historical line after its own last check: no Cart was created and no OPEN Cart was
   * closed. It is an explicit outcome so that "nothing was written" is never inferred from the lines of a Cart.
   */
  | { readonly outcome: 'NOTHING_INSERTED' };

export interface RepeatCartPublicPort {
  /** Owner-side idempotency is keyed by the originating Action invocation; this never accepts price or terms. */
  readonly createFromHistoricalIntent: (input: {
    readonly actionInvocationId: string;
    /**
     * What the Cart's own Action answered for this repeat, handed on by the public request that ran it (E29 #1976). The
     * production owner binding relays nothing to the Cart: it answers from this, and without it the Cart is unavailable.
     */
    readonly cartResult?: RepeatCartResult;
    /** All source lines, including owner-evaluated changes/skips; Cart returns one outcome per line. */
    readonly lines: readonly RepeatOrderLineResult[];
    /** The originating Action invocation is the stable identity of one deliberate repeat-purchase intent. */
    readonly repeatPurchaseIntentId: string;
    /** The exact OPEN Cart the customer confirmed replacing; absent when the customer named none. */
    readonly replaceOpenCart?: OpenCartReplacement;
    readonly sourceOrderRef: HistoricalRecordRef;
    /** The trusted Storefront of the operation: the Cart scope the new Cart belongs to. */
    readonly storefrontId: string;
    readonly subject: CustomerHistorySubject;
  }) => Effect.Effect<RepeatCartCreationOutcome, HistoryActionUnavailable>;
}

export class RepeatCartOwner extends Context.Service<RepeatCartOwner, RepeatCartPublicPort>()(
  '@app/commerce-customer-context/shared/domain/repeat-cart-public-port/RepeatCartOwner',
) {}
