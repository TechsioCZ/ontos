import { Context, Effect, Match, Option, Schema } from 'effect';

import { CartAccessDenied } from './cart-access-denied-error.ts';
import type { LineLabel } from './cart-line-labels.ts';
import { CartOperationMissing } from './cart-operation-missing-error.ts';
import type { CartOwnerUnavailable } from './cart-owner-unavailable-error.ts';
import type { CartRejected } from './cart-rejected-error.ts';
import type { CartRevisionConflict } from './cart-revision-conflict-error.ts';
import type { CartSelectionRequired } from './cart-selection-required-error.ts';
import type { CartWriteUncertain } from './cart-write-uncertain-error.ts';
import type { Blocker, CartView, Money } from './cart-view.ts';
import type { OwnerCapability, RejectionReason } from './cart-vocabulary.ts';

/*
 * The Cart of the reference storefront as a customer meets it (#1975). Nothing here reaches an owner: the screen is built
 * from what a typed `CartPort` returns, and every state a customer can be in is a value of its own, so that an outage is
 * never shown as an empty Cart, an unverifiable line as a sold-out one, or a conflict as a success.
 *
 * The Storefront API publishes the Cart routes (`GET /carts/current`, `POST /carts/current/lines`, `PATCH` and `DELETE`
 * `/carts/current/lines/{lineId}`, `POST /carts/current/price-confirmation` and `/choices`, `GET /carts/current/checkout-entry`;
 * #1974). Each is one request: a Guest's continuity, the customer's subject and the purchase-purpose context are composed on
 * the server, so this port never holds a context or a Guest reference of its own. The real port is `cart-bff-port.ts`, over the
 * application's own backend; `missingCartPort` is the port of a deployment that publishes none of them. */

/** What a read or a change answered. A Cart that is open and empty is its own answer, apart from no Cart at all. */
export type CartAnswer =
  | { readonly kind: 'EXPIRED' }
  | { readonly kind: 'NO_CART' }
  | { readonly freshness: 'STALE' | 'VERIFIED'; readonly kind: 'CART'; readonly view: CartView };

export type CartFailure =
  | CartAccessDenied
  | CartOperationMissing
  | CartOwnerUnavailable
  | CartRejected
  | CartRevisionConflict
  | CartSelectionRequired
  | CartWriteUncertain;

/**
 * One write is one operation: `operationKey` names it (the Idempotency-Key of ADR-0041), is made once when the customer
 * decides and is sent again, unchanged, by every repeat of that same write, so an answer that was lost is never applied twice.
 */
export interface QuantityChange {
  readonly ifRevision: string;
  readonly lineId: string;
  readonly operationKey: string;
  readonly quantity: string;
}

export interface LineRemoval {
  readonly ifRevision: string;
  readonly lineId: string;
  readonly operationKey: string;
}

/**
 * A held choice of the Cart, as the customer decided it: clearing a slot, setting the Payment Term, or entering a Voucher
 * Code for the whole Cart (#1957). The code is what the customer typed: the owner identifies the Voucher, and the Cart
 * holds that identity, never the code.
 */
export type CartChoice =
  | { readonly kind: 'CLEAR_CART_VOUCHER' }
  | { readonly kind: 'ENTER_VOUCHER_CODE'; readonly target: { readonly kind: 'CART' }; readonly voucherCode: string }
  | { readonly kind: 'CLEAR_PAYMENT_TERM' }
  | { readonly kind: 'SET_PAYMENT_TERM'; readonly paymentTermId: string };

export interface ChoiceChange {
  readonly choice: CartChoice;
  readonly ifRevision: string;
  readonly operationKey: string;
}

/** What the customer adds from a Product: the exact Variant, its Unit and Quantity, and the key of this one decision. */
export interface CartAddition {
  readonly amount: string;
  /** What the storefront calls what it sends: the Cart read states ids only, so the Cart screen is told these names. */
  readonly label?: LineLabel | undefined;
  readonly operationKey: string;
  readonly productId: string;
  readonly unitId: string;
  readonly variantId: string;
}

/** What an addition answers: that the owner accepted it, and the revision it produced. Never the Cart. */
export interface CartAcknowledged {
  readonly outcome: 'CONFIRMED' | 'CREATED' | 'EMPTIED' | 'REMOVED' | 'UPDATED';
  readonly revision: string;
}

/** The customer's own choice of #1934: which of two Carts that both hold content is kept. Nothing is merged. */
export const TransferChoiceSchema = Schema.Literals(['KEEP_RETAIL', 'USE_GUEST']);
export type TransferChoice = typeof TransferChoiceSchema.Type;

/** What the customer is told of the Guest Cart they held before signing in: to choose, or what was done. */
export const TransferNoticeSchema = Schema.Literals(['CHOICE_REQUIRED', 'KEPT_TARGET', 'TRANSFERRED']);
export type TransferNotice = typeof TransferNoticeSchema.Type;

/** One ask of the transfer: no choice is the first ask, and the key names this one decision. */
export interface TransferDecision {
  readonly choice?: TransferChoice;
  readonly operationKey: string;
}

/** What the transfer did: `CHOICE_REQUIRED` means both Carts hold content and nothing happened yet. */
export const TransferOutcomeSchema = Schema.Literals([
  'CHOICE_REQUIRED',
  'KEPT_TARGET',
  'NOTHING_TO_TRANSFER',
  'TRANSFERRED',
]);
export interface TransferAnswer {
  readonly outcome: typeof TransferOutcomeSchema.Type;
}

/** Whether the Cart may enter Checkout as the owners verified it now, and what stands in the way when it may not. */
export type CheckoutEntryAnswer =
  | { readonly blockers: readonly Blocker[]; readonly entry: 'NOT_ALLOWED' }
  | { readonly entry: 'ALLOWED' };

/**
 * One deliberate repeat of an Order (#1976, #295). `replaceCurrent` is the customer's confirmation that the Cart they hold
 * now, empty or not, is replaced by the repeat; without it the owner refuses to replace anything.
 */
export interface RepeatOrderRequest {
  readonly operationKey: string;
  readonly orderId: string;
  readonly replaceCurrent: boolean;
}

/** What the Cart said of one source line of the Order: added, changed through Catalog's normalization, or skipped. */
export type RepeatedLine =
  | { readonly outcome: 'ADDED'; readonly sourceLineId: string }
  | {
      readonly outcome: 'CHANGED';
      readonly requested: string;
      readonly resulting: string;
      readonly sourceLineId: string;
    }
  | { readonly outcome: 'SKIPPED'; readonly reason: string; readonly sourceLineId: string };

/** A Cart was made (or the same repeat answered again), or nothing was repeated and no Cart was made or closed. */
export type RepeatOrderAnswer =
  | { readonly kind: 'CART'; readonly lines: readonly RepeatedLine[]; readonly replayed: boolean }
  | { readonly kind: 'NOTHING_REPEATED'; readonly lines: readonly RepeatedLine[]; readonly unreadable: boolean };

/** One subject (a Retail profile or a Counterparty) the signed-in person may act for. */
export interface CartSubject {
  readonly id: string;
  readonly kind: 'COUNTERPARTY' | 'RETAIL_PROFILE';
}

export interface PriceConfirmation {
  readonly ifRevision: string;
  readonly lineId: string;
  readonly operationKey: string;
  /** The exact price the customer saw and agreed to: a price that changed again since is not covered by it. */
  readonly proposed: Money;
}

/** Edits whose port answers with the Cart, unlike a transfer which answers with a decision. */
export type CartEdit =
  | { readonly change: QuantityChange; readonly kind: 'CHANGE_QUANTITY' }
  | { readonly choice: ChoiceChange; readonly kind: 'SET_CHOICE' }
  | { readonly confirmation: PriceConfirmation; readonly kind: 'CONFIRM_PRICE' }
  | { readonly kind: 'REMOVE_LINE'; readonly removal: LineRemoval };

/** A write the customer decided, with the key it carries: what a repeat has to send again. */
export type PendingWrite = CartEdit | { readonly kind: 'TRANSFER'; readonly transfer: TransferDecision };

/**
 * Everything the Cart screen asks of the application. One method is one intent and one public request (ADR-0041): none
 * of them is composed of a read after a write by the browser or the BFF. Not yet in the port, because no owner states them:
 * the first add, the choice of #1934 (a Guest Cart and a Retail one), the options of #1960 and the Repeat Order.
 */
export class CartPort extends Context.Service<
  CartPort,
  {
    /** The first or a further addition from a Product. It answers the acknowledgement and reads nothing else. */
    readonly add: (addition: CartAddition) => Effect.Effect<CartAcknowledged, CartFailure>;
    readonly changeQuantity: (change: QuantityChange) => Effect.Effect<CartAnswer, CartFailure>;
    readonly checkoutEntry: () => Effect.Effect<CheckoutEntryAnswer, CartFailure>;
    /** Names the subject the person chose among several; the Cart is then asked for as theirs and no other. */
    readonly chooseSubject: (id: string) => Effect.Effect<void>;
    readonly confirmPrice: (confirmation: PriceConfirmation) => Effect.Effect<CartAnswer, CartFailure>;
    readonly open: () => Effect.Effect<CartAnswer, CartFailure>;
    readonly removeLine: (removal: LineRemoval) => Effect.Effect<CartAnswer, CartFailure>;
    /** Repeats one of the signed-in customer's own Orders as a new Cart: one request, composed on the server. */
    readonly repeatOrder: (request: RepeatOrderRequest) => Effect.Effect<RepeatOrderAnswer, CartFailure>;
    readonly reverify: (ifRevision: string) => Effect.Effect<CartAnswer, CartFailure>;
    readonly setChoice: (change: ChoiceChange) => Effect.Effect<CartAnswer, CartFailure>;
    /** The subjects the signed-in person may name, for the choice a `SELECTION_REQUIRED` asks of them. */
    readonly subjects: () => Effect.Effect<readonly CartSubject[], CartFailure>;
    /** The Guest Cart of the visitor into the Cart of the signed-in customer (#1934); asked without a choice first. */
    readonly transfer: (decision: TransferDecision) => Effect.Effect<TransferAnswer, CartFailure>;
  }
>()('@app/storefront-reference/cart/cart-model/CartPort') {}

/**
 * Who owes what, per operation: the route is published, so what is still owed is the owner behind it: the Cart owner's
 * customer operation (#1971, #1972 first) with its checks of Assortment, Availability, Pricing and TAX, and Customer
 * Context's Market eligibility of the purchase-purpose context (#1930).
 */
const MISSING = {
  add: {
    operation: 'add a Product to the Cart',
    owner: 'commerce.cart (a customer add), then Assortment, Availability and Pricing',
    ownerIssues: [1946, 1972],
  },
  changeQuantity: {
    operation: 'change the quantity of a Cart line',
    owner: 'commerce.cart (a customer change), then TAX',
    ownerIssues: [1972, 1973],
  },
  checkoutEntry: {
    operation: 'ask whether the Cart may enter Checkout',
    owner: 'commerce.cart (Checkout entry readiness)',
    ownerIssues: [1956, 1995],
  },
  confirmPrice: {
    operation: 'confirm a proposed price',
    owner: 'commerce.cart (a customer price confirmation)',
    ownerIssues: [898, 1972],
  },
  open: {
    operation: 'open the Cart of the caller',
    owner: 'commerce.cart (a customer read)',
    ownerIssues: [1971],
  },
  removeLine: {
    operation: 'remove a Cart line',
    owner: 'commerce.cart (a customer remove)',
    ownerIssues: [1972],
  },
  repeatOrder: {
    operation: 'repeat an Order as a new Cart',
    owner: 'commerce.customer-context (the Order history), then commerce.cart (the repeat) and its owners',
    ownerIssues: [295, 1976],
  },
  reverify: {
    operation: 'verify the Cart again',
    owner: 'commerce.cart (a customer read), then Assortment and Availability',
    ownerIssues: [1971],
  },
  setChoice: {
    operation: 'change a held choice of the Cart',
    owner: 'commerce.cart (a customer choice)',
    ownerIssues: [1957, 1960, 1972],
  },
  subjects: {
    operation: 'list the subjects of the signed-in person',
    owner: 'commerce.customer-context (portal access subjects)',
    ownerIssues: [1930],
  },
  transfer: {
    operation: 'move the Guest Cart into the Cart of the signed-in customer',
    owner: 'commerce.cart (a customer transfer)',
    ownerIssues: [1934, 1974],
  },
} as const;

const missing = (key: keyof typeof MISSING) =>
  Effect.fail(new CartOperationMissing({ ...MISSING[key], ownerIssues: [...MISSING[key].ownerIssues] }));

/** The port of a deployment whose Storefront API publishes no Cart operation: every method says which owner is missing. */
export const missingCartPort: (typeof CartPort)['Service'] = {
  add: () => missing('add'),
  changeQuantity: () => missing('changeQuantity'),
  checkoutEntry: () => missing('checkoutEntry'),
  chooseSubject: () => Effect.void,
  confirmPrice: () => missing('confirmPrice'),
  open: () => missing('open'),
  removeLine: () => missing('removeLine'),
  repeatOrder: () => missing('repeatOrder'),
  reverify: () => missing('reverify'),
  setChoice: () => missing('setChoice'),
  subjects: () => missing('subjects'),
  transfer: () => missing('transfer'),
};

/**
 * What went wrong over a Cart a customer may still see, or instead of one. `lineId` ties a refusal to the row it concerns.
 */
export type CartProblem =
  /** The Cart changed elsewhere and was read again: what the customer meant to do was not done and stays visible. */
  | { readonly intent: ConflictIntent; readonly kind: 'CHANGED_ELSEWHERE' }
  | { readonly current?: CartView; readonly kind: 'CONFLICT'; readonly priceTerms?: true }
  | { readonly kind: 'REFRESH_UNAVAILABLE' }
  | { readonly kind: 'REJECTED'; readonly lineId?: string; readonly reason: RejectionReason }
  | { readonly kind: 'SELECTION_REQUIRED' }
  | { readonly capability: OwnerCapability; readonly kind: 'UNAVAILABLE' }
  | { readonly kind: 'UNCERTAIN_WRITE'; readonly write?: PendingWrite };

/** The change a stale revision refused, in the words of the line it concerned: never the owner's, never an id. */
export interface ConflictIntent {
  readonly kind: 'CHANGE_QUANTITY' | 'OTHER' | 'PRICE_TERMS_CHANGED' | 'REMOVE_LINE';
  readonly quantity?: string;
  readonly title?: string;
}

/** What the customer meant to do, as far as the line they saw says it. */
export const intentOf = (write: PendingWrite, previous: FailureContext['previous']): ConflictIntent => {
  const titleOf = (lineId: string) => previous?.view.lines.find(({ id }) => id === lineId)?.title;
  const named = (kind: 'CHANGE_QUANTITY' | 'REMOVE_LINE', lineId: string, quantity?: string): ConflictIntent => {
    const title = titleOf(lineId);
    const stated = quantity === undefined ? { kind } : { kind, quantity };
    return title === undefined || title === '' ? stated : { ...stated, title };
  };
  return Match.value(write).pipe(
    Match.discriminatorsExhaustive('kind')({
      CHANGE_QUANTITY: ({ change }) => named('CHANGE_QUANTITY', change.lineId, change.quantity),
      CONFIRM_PRICE: (): ConflictIntent => ({ kind: 'OTHER' }),
      REMOVE_LINE: ({ removal }) => named('REMOVE_LINE', removal.lineId),
      SET_CHOICE: (): ConflictIntent => ({ kind: 'OTHER' }),
      TRANSFER: (): ConflictIntent => ({ kind: 'OTHER' }),
    }),
  );
};

export const FreshnessSchema = Schema.Literals(['STALE', 'VERIFIED']);
export type Freshness = typeof FreshnessSchema.Type;

/**
 * Every state the screen can be in. A problem over a Cart that was shown keeps its lines (`FILLED` with a `problem`):
 * a refusal, an outage, a lost answer or a conflict never wipes what the customer was looking at.
 */
export type CartScreenState =
  | { readonly freshness: Freshness; readonly kind: 'FILLED'; readonly problem?: CartProblem; readonly view: CartView }
  | { readonly kind: 'EMPTY' }
  | { readonly kind: 'EXPIRED' }
  | { readonly expired?: true; readonly kind: 'FORBIDDEN' }
  | { readonly kind: 'LOADING' }
  | { readonly kind: 'PROBLEM'; readonly problem: CartProblem };

/** An open Cart without a line is empty: it offers no way on. A Cart with lines is shown with what it says of them. */
export const screenOfAnswer = (answer: CartAnswer): CartScreenState => {
  if (answer.kind === 'EXPIRED') {
    return { kind: 'EXPIRED' };
  }
  return answer.kind === 'NO_CART' || answer.view.lines.length === 0
    ? { kind: 'EMPTY' }
    : { freshness: answer.freshness, kind: 'FILLED', view: answer.view };
};

/** What the screen showed when an operation failed, and what the operation was. */
export interface FailureContext {
  /** The transfer already answered. Only the read of the resulting Cart can be repeated. */
  readonly afterTransfer?: true;
  /** The row a rejected change concerned. */
  readonly lineId?: string;
  readonly previous?: { readonly freshness: Freshness; readonly view: CartView };
  /** The write that failed, so that a lost answer can be repeated with the same key. */
  readonly write?: PendingWrite;
}

const problemOf = (failure: CartFailure, { lineId, write }: FailureContext): Option.Option<CartProblem> =>
  Match.value(failure).pipe(
    Match.tagsExhaustive({
      CartAccessDenied: () => Option.none<CartProblem>(),
      CartOperationMissing: () => Option.some<CartProblem>({ capability: 'CART', kind: 'UNAVAILABLE' }),
      CartOwnerUnavailable: ({ capability }) => Option.some<CartProblem>({ capability, kind: 'UNAVAILABLE' }),
      CartRejected: ({ reason }) =>
        Option.some<CartProblem>(
          lineId === undefined ? { kind: 'REJECTED', reason } : { kind: 'REJECTED', lineId, reason },
        ),
      CartRevisionConflict: ({ current, priceTerms }) =>
        Option.some<CartProblem>({
          ...(current === undefined ? undefined : { current }),
          kind: 'CONFLICT',
          ...(priceTerms === undefined ? undefined : { priceTerms }),
        }),
      CartSelectionRequired: () => Option.some<CartProblem>({ kind: 'SELECTION_REQUIRED' }),
      CartWriteUncertain: () =>
        Option.some<CartProblem>(
          write === undefined ? { kind: 'UNCERTAIN_WRITE' } : { kind: 'UNCERTAIN_WRITE', write },
        ),
    }),
  );

/**
 * What a failure is to a customer. An owner that did not answer is `UNAVAILABLE`, never an empty Cart and never a sold-out
 * line; a lost answer keeps the write to be repeated; a refusal of access hides the content it would have shown. Any other
 * problem over a Cart that was on screen keeps its lines: a rejected change keeps them as they were verified, anything that
 * leaves the Cart unknown (an outage, a lost answer, a conflict) keeps them as stale, so Remove and a new verification stay.
 */
export const screenOfFailure = (failure: CartFailure, context: FailureContext = {}): CartScreenState => {
  const found = problemOf(failure, context);
  if (Option.isNone(found)) {
    return Schema.is(CartAccessDenied)(failure) && failure.expired === true
      ? { expired: true, kind: 'FORBIDDEN' }
      : { kind: 'FORBIDDEN' };
  }
  const problem = found.value;
  if (context.afterTransfer === true && problem.kind === 'UNAVAILABLE' && problem.capability === 'CART') {
    return { kind: 'PROBLEM', problem: { kind: 'REFRESH_UNAVAILABLE' } };
  }
  const { previous } = context;
  if (previous === undefined || previous.view.lines.length === 0) {
    return { kind: 'PROBLEM', problem };
  }
  return {
    freshness: problem.kind === 'REJECTED' ? previous.freshness : 'STALE',
    kind: 'FILLED',
    problem,
    view: previous.view,
  };
};

/** Runs an edit as it was decided; a repeat sends the same operation key. */
export const performWrite = Effect.fn('CartModel.performWrite')(function* performing(write: CartEdit) {
  const port = yield* CartPort;
  return yield* Match.value(write).pipe(
    Match.discriminatorsExhaustive('kind')({
      CHANGE_QUANTITY: ({ change }) => port.changeQuantity(change),
      CONFIRM_PRICE: ({ confirmation }) => port.confirmPrice(confirmation),
      REMOVE_LINE: ({ removal }) => port.removeLine(removal),
      SET_CHOICE: ({ choice }) => port.setChoice(choice),
    }),
  );
});

const DECIMAL_COMMA = /^\d+,\d+$/u;

/** What was typed with the one decimal point the API reads: a Czech customer's decimal comma is that point. */
const decimalPointOf = (typed: string): string => {
  const trimmed = typed.trim();
  return DECIMAL_COMMA.test(trimmed) ? trimmed.replace(',', '.') : trimmed;
};

/**
 * The quantity to send for what a customer typed, or nothing: an unchanged quantity is no change, and an empty one, zero or
 * a negative one is never an implicit removal (Remove is its own intent).
 */
export const committableQuantity = (
  shown: string,
  typed: string,
): { readonly kind: 'INVALID' | 'UNCHANGED' } | { readonly kind: 'SEND'; readonly quantity: string } => {
  const quantity = decimalPointOf(typed);
  const value = quantity === '' ? Number.NaN : Number(quantity);
  if (!Number.isFinite(value) || value <= 0) {
    return { kind: 'INVALID' };
  }
  return value === Number(decimalPointOf(shown)) ? { kind: 'UNCHANGED' } : { kind: 'SEND', quantity };
};
/** The screen state an operation leaves, whichever way it ended: the failure channel is consumed here and nowhere else. */
export const settleScreen = <R>(
  operation: Effect.Effect<CartAnswer, CartFailure, R>,
  context: FailureContext = {},
): Effect.Effect<CartScreenState, never, R> =>
  Effect.match(operation, {
    onFailure: (failure) => screenOfFailure(failure, context),
    onSuccess: screenOfAnswer,
  });

/** What a failure over a Cart on screen keeps: the Cart as the customer was looking at it, when there was one. */
export const previousOf = (state: CartScreenState): FailureContext['previous'] =>
  state.kind === 'FILLED' ? { freshness: state.freshness, view: state.view } : undefined;
