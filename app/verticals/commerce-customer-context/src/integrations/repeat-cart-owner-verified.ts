/**
 * The production binding of the Repeat Order Cart port (E29 #1976, decision of the product owner on H3).
 *
 * Customer Context does not call the Cart, and no pair that would let it exists. A repeat is composed by the public
 * request: it authorizes and reads the customer's own Order here, asks the owners about the lines for the target context,
 * has the Cart verify that evidence and run its own Action as the customer, and only then records the result here. This
 * port therefore answers from what the Cart's Action returned for the very repeat (its identity and Order), never from
 * a Cart call, and fails closed when the request carries no such answer. The Action that uses it still checks the Cart
 * reference, the replaced Cart, every source line and the evidenced changes before it records anything.
 */
import { Effect, Layer } from 'effect';
import { HistoryActionUnavailable } from '../../shared/domain/history-action-errors.ts';
import { RepeatCartOwner } from '../../shared/domain/repeat-cart-public-port.ts';
import type { RepeatCartPublicPort } from '../../shared/domain/repeat-cart-public-port.ts';

export const verifiedRepeatCartOwner: RepeatCartPublicPort = {
  createFromHistoricalIntent: (input) => {
    const { cartResult } = input;
    if (cartResult === undefined) {
      return Effect.fail(
        new HistoryActionUnavailable({
          code: 'history_action_unavailable',
          ownerModuleId: 'commerce.cart',
          reason: 'The Cart has answered no repeat for this request',
        }),
      );
    }
    const base = {
      cartRef: cartResult.cartRef,
      cartRevision: cartResult.cartRevision,
      lines: cartResult.lines,
      outcome: cartResult.outcome,
      repeatPurchaseIntentId: cartResult.repeatPurchaseIntentId,
      sourceOrderRef: input.sourceOrderRef,
      subject: input.subject,
    } as const;
    return Effect.succeed(cartResult.closedCart === undefined ? base : { ...base, closedCart: cartResult.closedCart });
  },
};

export const verifiedRepeatCartOwnerLive = Layer.succeed(RepeatCartOwner, verifiedRepeatCartOwner);
