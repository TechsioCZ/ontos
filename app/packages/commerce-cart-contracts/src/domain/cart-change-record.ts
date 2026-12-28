/**
 * What the Cart recorded for a versioned change a customer sent and got no answer for (E29 #1973, ADR-0041, ADR-0037).
 *
 * A versioned change states the revision the customer saw, so once the first send moved the Cart its honest repeat can no
 * longer be judged against the Cart as it is: the recorded effect is looked up first, by the Idempotency-Key the change
 * was sent under and the intent it states, as the caller (the same Principal the Action ran as). The answer only says
 * whether the Cart's own Action recorded this very request; it carries no Cart content, never runs the Action and grants
 * nothing: the repeat still goes through the Action, whose replay is authorized again for every attempt.
 */
import { Schema } from 'effect';
import {
  ChangeCartItemPayloadSchema,
  ChangeCartChoicePayloadSchema,
  ConfirmCartPriceTermsPayloadSchema,
  RemoveCartItemPayloadSchema,
} from './cart-evaluation.ts';

const sent = <const Action extends string, Payload extends Schema.Top>(action: Action, payload: Payload) =>
  Schema.Struct({ action: Schema.Literal(action), payload });

/** Exactly the Actions that state the revision they are based on, each with its own payload. */
export const CartVersionedChangeSchema = Schema.Union([
  sent('change-cart-item', ChangeCartItemPayloadSchema),
  sent('remove-cart-item', RemoveCartItemPayloadSchema),
  sent('change-cart-choice', ChangeCartChoicePayloadSchema),
  sent('confirm-cart-price-terms', ConfirmCartPriceTermsPayloadSchema),
]);

const idempotencyKeyText = Schema.String.check(Schema.isPattern(/^\P{Cc}{1,200}$/u));
const IdempotencyKeySchema = idempotencyKeyText.pipe(
  Schema.brand('IdempotencyKey'),
  Schema.decodeTo(idempotencyKeyText),
);

/** The change as it was sent, with the Idempotency-Key it was sent under. */
export const CartChangeCommitRequestSchema = Schema.Struct({
  change: CartVersionedChangeSchema,
  idempotencyKey: IdempotencyKeySchema,
});
export type CartChangeCommitRequest = typeof CartChangeCommitRequestSchema.Type;

const invocationId = Schema.String.pipe(Schema.brand('ActionInvocationId'), Schema.decodeTo(Schema.String));

/**
 * `OPEN`: no commit is recorded yet and the same request may be sent again under the same key. `REJECTED`: refused, nothing
 * changed. `OTHER_INTENT`: the caller sent another request of this Action under the key, so this one is never a repeat of it.
 */
export const CartChangeCommitSchema = Schema.Struct({
  invocationId: Schema.optionalKey(invocationId),
  state: Schema.Literals(['COMMITTED', 'OPEN', 'OTHER_INTENT', 'REJECTED']),
});
