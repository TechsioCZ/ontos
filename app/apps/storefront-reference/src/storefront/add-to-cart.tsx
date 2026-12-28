import { Button } from '@techsio/ui-kit/atoms/button';
import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Match, Schema } from 'effect';
import { useState } from 'react';

import { CartAccessDenied } from '../cart/cart-access-denied-error.ts';
import { CartWriteUncertain } from '../cart/cart-write-uncertain-error.ts';
import { CartPort } from '../cart/cart-model.ts';
import type { CartAddition, CartFailure } from '../cart/cart-model.ts';
import { newOperationKey } from '../cart/cart-operation-key.ts';
import { useCartRuntime } from '../cart/cart-runtime.ts';
import { withOptional } from '../cart/with-optional.ts';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { SignInPrompt } from '../session/sign-in-prompt.tsx';
import type { Labels } from './labels.ts';

/** Where the Cart screen of a storefront is. A deployment reserves it (`reservedPaths`), so no address authority decides it. */
const CART_ADDRESS = '/cart';

/** What the visitor chose to buy: the exact Variant, in its Unit, and how many. */
export interface Choice {
  readonly amount: string;
  readonly productId: string;
  readonly productName: string;
  readonly unitId: string;
  readonly unitLabel?: string | undefined;
  readonly variantId: string;
  readonly variantLabel?: string | undefined;
}

type AddState =
  | { readonly addition: CartAddition; readonly kind: 'UNCERTAIN' }
  | { readonly failure: CartFailure; readonly kind: 'FAILED' }
  | { readonly kind: 'ADDED' }
  | { readonly kind: 'IDLE' }
  | { readonly kind: 'PENDING' };

type AddWords = Labels['product']['addToCart'];

/** The words of a refusal, each in its own: an outage is never a refusal and a lost answer is never either. */
const failureWords = (failure: CartFailure, words: AddWords): string =>
  Match.value(failure).pipe(
    Match.tagsExhaustive({
      CartAccessDenied: () => words.forbidden,
      CartOperationMissing: () => words.unavailable,
      CartOwnerUnavailable: () => words.unavailable,
      CartRejected: ({ reason }) =>
        Match.value(reason).pipe(
          Match.when('NOT_IN_ASSORTMENT', () => words.notPurchasable),
          Match.when('QUANTITY_NORMALIZATION_REQUIRED', () => words.quantityNormalizationRequired),
          Match.when('QUANTITY_NOT_PERMITTED', () => words.quantityNotPermitted),
          Match.orElse(() => words.rejected),
        ),
      CartRevisionConflict: () => words.conflict,
      CartSelectionRequired: () => words.selection,
      CartWriteUncertain: () => words.uncertain,
    }),
  );

const additionOf = (choice: Choice, operationKey: string): CartAddition => {
  const named = withOptional({ title: choice.productName }, 'unitLabel', choice.unitLabel);
  return {
    amount: choice.amount,
    label: withOptional(named, 'variantLabel', choice.variantLabel),
    operationKey,
    productId: choice.productId,
    unitId: choice.unitId,
    variantId: choice.variantId,
  };
};

/** What the add came to: a lost answer keeps the decision to repeat, anything else is said as it is. */
const settled = (addition: CartAddition) =>
  CartPort.pipe(
    Effect.flatMap((port) => port.add(addition)),
    Effect.match({
      onFailure: (failure): AddState =>
        Schema.is(CartWriteUncertain)(failure) ? { addition, kind: 'UNCERTAIN' } : { failure, kind: 'FAILED' },
      onSuccess: (): AddState => ({ kind: 'ADDED' }),
    }),
  );

const AddOutcome = ({
  language,
  onRetry,
  state,
  words,
}: {
  readonly language: string;
  readonly onRetry: (addition: CartAddition) => void;
  readonly state: AddState;
  readonly words: AddWords;
}) => {
  if (state.kind === 'ADDED') {
    return (
      <>
        <StatusText status="success">{words.added}</StatusText>
        <LinkButton href={CART_ADDRESS}>{words.viewCart}</LinkButton>
      </>
    );
  }
  if (state.kind === 'FAILED') {
    return (
      <>
        <StatusText status="error">{failureWords(state.failure, words)}</StatusText>
        {Schema.is(CartAccessDenied)(state.failure) ? (
          <SignInPrompt expired={state.failure.expired === true} language={language} />
        ) : null}
      </>
    );
  }
  if (state.kind === 'UNCERTAIN') {
    return (
      <>
        <StatusText status="warning">{words.uncertain}</StatusText>
        <Button onClick={() => onRetry(state.addition)} type="button">
          {words.retry}
        </Button>
      </>
    );
  }
  return null;
};

/**
 * Adds the chosen Variant to the Cart through the application's own backend. Success is shown only after the owner
 * acknowledged it; a refusal, an outage, a conflict and a lost answer are each said in their own words, and a lost answer
 * repeats the very same decision (the same key), so it is never applied twice. The price and availability shown above
 * decide nothing: the server refuses what the owners cannot prove, and this button only asks.
 */
export const AddToCart = ({
  choice,
  labels,
  language,
}: {
  readonly choice: Choice | undefined;
  readonly labels: Labels;
  readonly language: string;
}) => {
  const words = labels.product.addToCart;
  const runtime = useCartRuntime();
  const [state, setState] = useState<AddState>({ kind: 'IDLE' });

  const send = (addition: CartAddition) => {
    setState({ kind: 'PENDING' });
    runtime.runFork(settled(addition).pipe(Effect.tap((next) => Effect.sync(() => setState(next)))));
  };

  return (
    <section aria-label={words.label}>
      {choice === undefined ? (
        <StatusText>{words.needsVariant}</StatusText>
      ) : (
        <Button
          disabled={state.kind === 'PENDING'}
          onClick={() => send(additionOf(choice, browserRuntime.runSync(newOperationKey)))}
          type="button"
        >
          {state.kind === 'PENDING' ? words.pending : words.label}
        </Button>
      )}
      <AddOutcome language={language} onRetry={send} state={state} words={words} />
    </section>
  );
};
