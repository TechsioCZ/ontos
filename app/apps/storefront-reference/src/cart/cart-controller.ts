import { Effect, Fiber, Result } from 'effect';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import {
  CartPort,
  intentOf,
  performWrite,
  previousOf,
  screenOfAnswer,
  screenOfFailure,
  settleScreen,
} from './cart-model.ts';
import type {
  CartAnswer,
  CartChoice,
  CartEdit,
  CartFailure,
  CartScreenState,
  CartSubject,
  CheckoutEntryAnswer,
  ConflictIntent,
  FailureContext,
  PendingWrite,
  TransferChoice,
  TransferNotice,
} from './cart-model.ts';
import { newOperationKey } from './cart-operation-key.ts';
import { useCartRuntime } from './cart-runtime.ts';
import type { CartActions } from './cart-screen.tsx';
import type { Money } from './cart-view.ts';

/** A decision's key: made once when the customer decides, and sent again unchanged by every repeat of that decision. */
const decisionKey = (): string => browserRuntime.runSync(newOperationKey);

/** What the customer was told when they asked whether the Cart may go on. */
export type CheckoutNotice = CheckoutEntryAnswer | { readonly entry: 'UNKNOWN' };

export interface CartController {
  readonly actions: CartActions;
  readonly checkout: CheckoutNotice | undefined;
  readonly handleChooseSubject: (id: string) => void;
  readonly handleClearPaymentTerm: () => void;
  readonly handleClearVoucher: () => void;
  /** A Voucher Code the customer typed, for the whole Cart: the owner identifies the Voucher, and the code is held nowhere. */
  readonly handleEnterVoucherCode: (voucherCode: string) => void;
  readonly handleSignedOut: () => void;
  /** The customer's own choice between two Carts that both hold content; nothing is merged. */
  readonly handleTransferChoice: (choice: TransferChoice) => void;
  readonly pending: boolean;
  readonly state: CartScreenState;
  /** The subjects of the signed-in person, once read; none while they are being read. */
  readonly subjects: readonly CartSubject[] | undefined;
  readonly transfer: TransferNotice | undefined;
}

const openCart = CartPort.pipe(Effect.flatMap((port) => port.open()));
const verifyCart = (ifRevision: string) => CartPort.pipe(Effect.flatMap((port) => port.reverify(ifRevision)));
const readSubjects = CartPort.pipe(Effect.flatMap((port) => port.subjects()));
const askCheckoutEntry = CartPort.pipe(Effect.flatMap((port) => port.checkoutEntry()));
const switchSubject = (id: string) =>
  CartPort.pipe(Effect.flatMap((port) => Effect.andThen(port.chooseSubject(id), port.open())));

/** The Cart a conflict stated as the current one, when it did. */
const currentOf = (state: CartScreenState) => {
  const problem = state.kind === 'FILLED' || state.kind === 'PROBLEM' ? state.problem : undefined;
  return problem?.kind === 'CONFLICT' ? problem.current : undefined;
};

/** Reads the subjects of the signed-in person and hands them over; none that can be read is none to choose. */
const listing = (hand: (subjects: readonly CartSubject[]) => void) =>
  Effect.result(readSubjects).pipe(Effect.tap((result) => Effect.sync(() => hand(Result.getOrElse(result, () => [])))));

const UNKNOWN_ENTRY: CheckoutNotice = { entry: 'UNKNOWN' };

/** Asks whether the Cart may go on and hands over what the owners said; an owner that did not answer is said as unknown. */
const asking = (hand: (notice: CheckoutNotice) => void) =>
  Effect.result(askCheckoutEntry).pipe(
    Effect.tap((result) => Effect.sync(() => hand(Result.getOrElse(result, () => UNKNOWN_ENTRY)))),
  );

/** What a screen is told of an operation: it is shown unless the scope changed since it was asked. */
interface Display {
  readonly generation: RefObject<number>;
  readonly setPending: (pending: boolean) => void;
  readonly setState: (state: CartScreenState) => void;
  readonly setTransfer: (notice: TransferNotice | undefined) => void;
}

const showing = (
  display: Display,
  asked: number,
  operation: Effect.Effect<CartAnswer, CartFailure, CartPort>,
  context: FailureContext,
) =>
  settleScreen(operation, context).pipe(
    Effect.tap((next) =>
      Effect.sync(() => {
        if (asked === display.generation.current) {
          display.setState(next);
          display.setPending(false);
        }
      }),
    ),
  );

const isConflict = (state: CartScreenState) =>
  (state.kind === 'FILLED' || state.kind === 'PROBLEM') && state.problem?.kind === 'CONFLICT';

/** What the customer meant to do; terms the Cart owner no longer holds are said as that, whatever the write was. */
const intentAfter = (
  next: CartScreenState,
  decided: PendingWrite,
  previous: FailureContext['previous'],
): ConflictIntent =>
  (next.kind === 'FILLED' || next.kind === 'PROBLEM') &&
  next.problem?.kind === 'CONFLICT' &&
  next.problem.priceTerms === true
    ? { kind: 'PRICE_TERMS_CHANGED' }
    : intentOf(decided, previous);

/** The current Cart after a stale revision: shown as read, with the change it refused beside it. */
const rereadAfterConflict = (display: Display, asked: number, intent: ConflictIntent) =>
  settleScreen(openCart, {}).pipe(
    Effect.tap((next) =>
      Effect.sync(() => {
        if (asked !== display.generation.current || (next.kind !== 'FILLED' && next.kind !== 'EMPTY')) {
          return;
        }
        display.setState(next.kind === 'EMPTY' ? next : { ...next, problem: { intent, kind: 'CHANGED_ELSEWHERE' } });
      }),
    ),
  );

/**
 * The owner answers both the initial probe and the customer's choice. Only an unanswered choice can be repeated.
 * Show what the owner decided before reading the resulting Cart: that read can be slow or fail independently.
 */
const askTransfer = Effect.fn('CartController.askTransfer')(function* transfer(
  display: Display,
  asked: number,
  decided?: Extract<PendingWrite, { readonly kind: 'TRANSFER' }>,
  previous?: FailureContext['previous'],
) {
  if (asked !== display.generation.current) {
    return;
  }
  const port = yield* CartPort;
  const result = yield* Effect.result(port.transfer(decided?.transfer ?? { operationKey: decisionKey() }));
  if (asked !== display.generation.current) {
    return;
  }
  if (Result.isFailure(result)) {
    if (decided !== undefined) {
      display.setState(
        screenOfFailure(result.failure, previous === undefined ? { write: decided } : { previous, write: decided }),
      );
      display.setPending(false);
    }
    return;
  }
  const { outcome } = result.success;
  display.setTransfer(outcome === 'NOTHING_TO_TRANSFER' ? undefined : outcome);
  if (decided === undefined && (outcome === 'CHOICE_REQUIRED' || outcome === 'NOTHING_TO_TRANSFER')) {
    return;
  }
  // The old lines may have been replaced. Never present them as the contents of the resulting Cart.
  display.setPending(true);
  display.setState({ kind: 'LOADING' });
  yield* showing(display, asked, openCart, { afterTransfer: true });
});

/**
 * What the Cart screen does with the Cart port. Each decision of the customer is one request: a write is followed by the
 * Cart being read as a request of its own (inside the port), never as part of the write. An answer that arrives after the
 * customer changed the subject they buy for is dropped, so a Cart of the earlier scope is never shown in the later one.
 */
export const useCartController = (): CartController => {
  const runtime = useCartRuntime();
  const [state, setState] = useState<CartScreenState>({ kind: 'LOADING' });
  const [pending, setPending] = useState(true);
  const [checkout, setCheckout] = useState<CheckoutNotice>();
  const [subjects, setSubjects] = useState<readonly CartSubject[]>();
  const [transfer, setTransfer] = useState<TransferNotice>();
  // Bumped when the scope changes: what was asked in an earlier one is not shown in this one.
  const generation = useRef(0);
  const openingCart = useRef<Fiber.Fiber<unknown> | undefined>(undefined);
  const display: Display = { generation, setPending, setState, setTransfer };

  const run = (operation: Effect.Effect<CartAnswer, CartFailure, CartPort>, context: FailureContext = {}) => {
    setPending(true);
    setCheckout(undefined);
    const previous = previousOf(state);
    openingCart.current = runtime.runFork(
      showing(display, generation.current, operation, previous === undefined ? context : { ...context, previous }),
    );
  };

  /**
   * A write refused for a stale revision reads the current Cart as a request of its own and says it changed, with what the
   * customer meant to do still on screen; nothing is sent again. A Cart that cannot be read stays the plain conflict.
   */
  const write = (decided: CartEdit, lineId?: string) => {
    const context = lineId === undefined ? { write: decided } : { lineId, write: decided };
    const previous = previousOf(state);
    const asked = generation.current;
    setPending(true);
    setCheckout(undefined);
    runtime.runFork(
      showing(display, asked, performWrite(decided), previous === undefined ? context : { ...context, previous }).pipe(
        Effect.flatMap((next) =>
          isConflict(next) ? rereadAfterConflict(display, asked, intentAfter(next, decided, previous)) : Effect.void,
        ),
      ),
    );
  };

  /** The customer's choice between two Carts, or the repeat of it with the same key; the notice says what it did. */
  const decideTransfer = (decided: Extract<PendingWrite, { readonly kind: 'TRANSFER' }>) => {
    setTransfer(undefined);
    setPending(true);
    setCheckout(undefined);
    openingCart.current = runtime.runFork(askTransfer(display, generation.current, decided, previousOf(state)));
  };

  /** Neither a new subject nor a signed-out guest inherits lines or pending answers from the previous scope. */
  const changeScope = (operation: Effect.Effect<CartAnswer, CartFailure, CartPort>) => {
    generation.current += 1;
    setTransfer(undefined);
    setSubjects(undefined);
    setState({ kind: 'LOADING' });
    setPending(true);
    setCheckout(undefined);
    // The port remembers units and terms before the screen sees an answer. Stop the old refresh before reading new ones.
    const prior = openingCart.current;
    const next = showing(display, generation.current, operation, {});
    openingCart.current = runtime.runFork(
      prior === undefined ? next : Fiber.interrupt(prior).pipe(Effect.andThen(next)),
    );
  };

  // The Cart is opened once when the screen is, and its read is given up if the screen goes first.
  useEffect(() => {
    const opening: Display = { generation, setPending, setState, setTransfer };
    const asked = generation.current;
    openingCart.current = runtime.runFork(
      showing(opening, asked, openCart, {}).pipe(Effect.andThen(askTransfer(opening, asked))),
    );
    return () => {
      if (openingCart.current !== undefined) {
        runtime.runFork(Fiber.interrupt(openingCart.current));
      }
    };
  }, [runtime]);

  // A person who must choose a subject is shown the ones they may: one read of their own.
  const needsSubject = state.kind === 'PROBLEM' && state.problem.kind === 'SELECTION_REQUIRED';
  useEffect(() => {
    const fiber = needsSubject ? runtime.runFork(listing(setSubjects)) : undefined;
    return () => {
      if (fiber !== undefined) {
        runtime.runFork(Fiber.interrupt(fiber));
      }
    };
  }, [needsSubject, runtime]);

  const revision = state.kind === 'FILLED' ? state.view.revision : undefined;
  const choose = (choice: CartChoice) => {
    if (revision !== undefined) {
      write({ choice: { choice, ifRevision: revision, operationKey: decisionKey() }, kind: 'SET_CHOICE' });
    }
  };

  const actions: CartActions = {
    handleChangeQuantity: (lineId, quantity, ifRevision) =>
      write({ change: { ifRevision, lineId, operationKey: decisionKey(), quantity }, kind: 'CHANGE_QUANTITY' }, lineId),
    handleConfirmPrice: (lineId: string, proposed: Money, ifRevision: string) =>
      write(
        { confirmation: { ifRevision, lineId, operationKey: decisionKey(), proposed }, kind: 'CONFIRM_PRICE' },
        lineId,
      ),
    handleContinue: () => {
      runtime.runFork(asking(setCheckout));
    },
    handleReload: () =>
      run(
        openCart,
        state.kind === 'PROBLEM' && state.problem.kind === 'REFRESH_UNAVAILABLE' ? { afterTransfer: true } : {},
      ),
    handleRemove: (lineId, ifRevision) =>
      write({ kind: 'REMOVE_LINE', removal: { ifRevision, lineId, operationKey: decisionKey() } }, lineId),
    handleRetryWrite: (decided) => (decided.kind === 'TRANSFER' ? decideTransfer(decided) : write(decided)),
    handleReverify: (ifRevision) => run(verifyCart(ifRevision)),
    handleShowCurrent: () => {
      const current = currentOf(state);
      if (current === undefined) {
        run(openCart);
      } else {
        setState(screenOfAnswer({ freshness: 'VERIFIED', kind: 'CART', view: current }));
      }
    },
  };

  return {
    actions,
    checkout,
    handleChooseSubject: (id) => changeScope(switchSubject(id)),
    handleClearPaymentTerm: () => choose({ kind: 'CLEAR_PAYMENT_TERM' }),
    handleClearVoucher: () => choose({ kind: 'CLEAR_CART_VOUCHER' }),
    handleEnterVoucherCode: (voucherCode) =>
      choose({ kind: 'ENTER_VOUCHER_CODE', target: { kind: 'CART' }, voucherCode }),
    handleSignedOut: () => changeScope(openCart),
    handleTransferChoice: (choice) =>
      decideTransfer({ kind: 'TRANSFER', transfer: { choice, operationKey: decisionKey() } }),
    pending,
    state,
    subjects,
    transfer,
  };
};
