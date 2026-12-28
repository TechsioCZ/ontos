import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Match, Schema } from 'effect';
import { useState } from 'react';

import type { Labels } from '../storefront/labels.ts';
import { CartPort } from './cart-model.ts';
import type { CartFailure, RepeatedLine, RepeatOrderAnswer, RepeatOrderRequest } from './cart-model.ts';
import { newOperationKey } from './cart-operation-key.ts';
import { useCartRuntime } from './cart-runtime.ts';
import { CartWriteUncertain } from './cart-write-uncertain-error.ts';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';

type CartWords = Labels['cart'];
type RepeatWords = CartWords['repeatOrder'];

/** What the repeat came to: a lost answer keeps the decision to repeat, anything else is said as it is. */
type RepeatState =
  | { readonly answer: RepeatOrderAnswer; readonly kind: 'DONE' }
  | { readonly failure: CartFailure; readonly kind: 'FAILED' }
  | { readonly kind: 'IDLE' }
  | { readonly kind: 'PENDING' }
  | { readonly kind: 'UNCERTAIN'; readonly request: RepeatOrderRequest };

const failureWords = (failure: CartFailure, words: RepeatWords): string =>
  Match.value(failure).pipe(
    Match.tagsExhaustive({
      CartAccessDenied: () => words.forbidden,
      CartOperationMissing: () => words.unavailable,
      CartOwnerUnavailable: () => words.unavailable,
      CartRejected: () => words.rejected,
      CartRevisionConflict: () => words.conflict,
      CartSelectionRequired: () => words.selection,
      CartWriteUncertain: () => words.uncertain,
    }),
  );

const reasonWords = (reason: string, words: RepeatWords): string =>
  Object.entries(words.reasons).find(([code]) => code === reason)?.[1] ?? words.reasons.SOURCE_NOT_REPEATABLE;

const filled = (text: string, values: Readonly<Record<string, string>>): string => {
  let result = text;
  for (const [name, value] of Object.entries(values)) {
    result = result.replaceAll(`{${name}}`, () => value);
  }
  return result;
};

/** One result per source line of the Order, each said in its own words: nothing is hidden and nothing is guessed. */
const LineResults = ({ lines, words }: { readonly lines: readonly RepeatedLine[]; readonly words: RepeatWords }) => (
  <ul>
    {lines.map((line) => (
      <li key={line.sourceLineId}>
        {Match.value(line).pipe(
          Match.discriminator('outcome')('ADDED', () => words.line.added),
          Match.discriminator('outcome')('CHANGED', ({ requested, resulting }) =>
            filled(words.line.changed, { requested, resulting }),
          ),
          Match.discriminator('outcome')('SKIPPED', ({ reason }) =>
            filled(words.line.skipped, { reason: reasonWords(reason, words) }),
          ),
          Match.exhaustive,
        )}
      </li>
    ))}
  </ul>
);

const Outcome = ({
  onRetry,
  state,
  words,
}: {
  readonly onRetry: (request: RepeatOrderRequest) => void;
  readonly state: RepeatState;
  readonly words: RepeatWords;
}) => {
  if (state.kind === 'DONE') {
    const { answer } = state;
    if (answer.kind === 'NOTHING_REPEATED') {
      return (
        <section aria-live="polite">
          <StatusText status={answer.unreadable ? 'warning' : 'error'}>
            {answer.unreadable ? words.nothingUnreadable : words.nothingRepeatable}
          </StatusText>
          <LineResults lines={answer.lines} words={words} />
        </section>
      );
    }
    return (
      <section aria-live="polite">
        <StatusText status="success">{answer.replayed ? words.repeated : words.created}</StatusText>
        <LineResults lines={answer.lines} words={words} />
      </section>
    );
  }
  if (state.kind === 'FAILED') {
    return <StatusText status="error">{failureWords(state.failure, words)}</StatusText>;
  }
  if (state.kind === 'UNCERTAIN') {
    return (
      <>
        <StatusText status="warning">{words.uncertain}</StatusText>
        <Button onClick={() => onRetry(state.request)} type="button">
          {words.retry}
        </Button>
      </>
    );
  }
  return null;
};

const settled = (request: RepeatOrderRequest) =>
  CartPort.pipe(
    Effect.flatMap((port) => port.repeatOrder(request)),
    Effect.match({
      onFailure: (failure): RepeatState =>
        Schema.is(CartWriteUncertain)(failure) ? { kind: 'UNCERTAIN', request } : { failure, kind: 'FAILED' },
      onSuccess: (answer): RepeatState => ({ answer, kind: 'DONE' }),
    }),
  );

/**
 * Repeats one of the customer's own Orders as a new Cart (#1976, #295). The Order is the one the page was opened for
 * (`?repeat=`, the link an order history gives, #336): nothing here lets the customer type an Order that was not offered.
 * When they hold a Cart with lines, the button itself says it replaces that Cart, so pressing it is the confirmation of
 * exactly that Cart; the server decides everything else and answers one result for each line of the Order. A lost answer
 * repeats the very same decision (the same key), so a repeat is never applied twice. The Cart is shown again only after
 * the owner answered that a Cart was made.
 */
export const RepeatOrderEntry = ({
  holdsCart,
  onRepeated,
  orderId,
  words,
}: {
  readonly holdsCart: boolean;
  readonly onRepeated: () => void;
  readonly orderId: string | undefined;
  readonly words: CartWords;
}) => {
  const own = words.repeatOrder;
  const runtime = useCartRuntime();
  const [state, setState] = useState<RepeatState>({ kind: 'IDLE' });

  const send = (request: RepeatOrderRequest) => {
    setState({ kind: 'PENDING' });
    runtime.runFork(
      settled(request).pipe(
        Effect.tap((next) =>
          Effect.sync(() => {
            setState(next);
            if (next.kind === 'DONE' && next.answer.kind === 'CART') {
              onRepeated();
            }
          }),
        ),
      ),
    );
  };

  const idle = holdsCart ? own.replaceAndRepeat : own.repeat;
  if (orderId === undefined) {
    return (
      <section aria-label={own.title}>
        <h3>{own.title}</h3>
        <StatusText>{own.needsOrder}</StatusText>
      </section>
    );
  }
  return (
    <section aria-label={own.title}>
      <h3>{own.title}</h3>
      <StatusText>{filled(own.help, { order: orderId })}</StatusText>
      <Button
        disabled={state.kind === 'PENDING'}
        onClick={() =>
          send({ operationKey: browserRuntime.runSync(newOperationKey), orderId, replaceCurrent: holdsCart })
        }
        type="button"
      >
        {state.kind === 'PENDING' ? own.pending : idle}
      </Button>
      <Outcome onRetry={send} state={state} words={own} />
    </section>
  );
};
