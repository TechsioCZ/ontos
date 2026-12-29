import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { QuantityField } from '@techsio/ui-kit/molecules/quantity-field';
import { TotalsSummary } from '@techsio/ui-kit/molecules/totals-summary';
import type { TotalsSummaryRow } from '@techsio/ui-kit/molecules/totals-summary';
import { LineItem } from '@techsio/ui-kit/organisms/line-item';
import { Match } from 'effect';
import { useState } from 'react';

import { SignInPrompt } from '../session/sign-in-prompt.tsx';
import { amountOf, quantityOf } from '../storefront/amount.ts';
import type { Labels } from '../storefront/labels.ts';
import { committableQuantity } from './cart-model.ts';
import type { CartProblem, CartScreenState, PendingWrite } from './cart-model.ts';
import type { Blocker, CartLine, CartTotals, CartView, Money, PriceChange } from './cart-view.ts';

/** What a customer can decide on the screen. Each is one intent; the screen never sends two for one click. */
export interface CartActions {
  readonly handleChangeQuantity: (lineId: string, quantity: string, ifRevision: string) => void;
  readonly handleConfirmPrice: (lineId: string, proposed: Money, ifRevision: string) => void;
  readonly handleContinue: () => void;
  /** Reads the Cart again where no current Cart came with a conflict. */
  readonly handleReload: () => void;
  readonly handleRemove: (lineId: string, ifRevision: string) => void;
  /** Repeats a write that was decided, with the operation key it already carries. */
  readonly handleRetryWrite: (write: PendingWrite) => void;
  readonly handleReverify: (ifRevision: string) => void;
  readonly handleShowCurrent: () => void;
}

interface CartScreenProps {
  readonly actions: CartActions;
  readonly labels: Labels;
  readonly language: string;
  /** A write is on its way: every control that sends one is off until it answered, so a click never sends two. */
  readonly pending?: boolean;
  readonly state: CartScreenState;
}

type CartWords = Labels['cart'];

/** A text with each `{name}` replaced by its value; a value is put in by a function, so nothing in it is a pattern. */
const filled = (text: string, values: Readonly<Record<string, string>>): string => {
  let result = text;
  for (const [name, value] of Object.entries(values)) {
    result = result.replaceAll(`{${name}}`, () => value);
  }
  return result;
};

const moneyOf = (language: string, { amount, currencyCode }: Money): string => amountOf(language, amount, currencyCode);

/** The one announced notice of the screen: an error interrupts, a warning waits; nothing else on the screen is live. */
const Notice = ({ children, status }: { readonly children: string; readonly status: 'error' | 'warning' }) => (
  <StatusText role={status === 'error' ? 'alert' : 'status'} status={status}>
    {children}
  </StatusText>
);

/** A message that is read in place and never announced: the UI kit makes every error, warning and success text live. */
const Plain = ({ children, status }: { readonly children: string; readonly status: 'error' | 'warning' }) => (
  <StatusText role={undefined} status={status}>
    {children}
  </StatusText>
);

/** The least quantity a field accepts: zero never removes a line, Remove does. The owner decides the packaging. */
const LEAST_QUANTITY = 0.001;

/**
 * A price an owner proposed, in the direction it went. The customer accepts exactly the price shown: the acceptance names
 * that amount and the revision it was shown at, so a price that changed again since is never taken as accepted.
 */
const PriceChangeView = ({
  actions,
  change,
  language,
  lineId,
  pending,
  revision,
  words,
}: {
  readonly actions: CartActions;
  readonly change: PriceChange;
  readonly language: string;
  readonly lineId: string;
  readonly pending: boolean;
  readonly revision: string;
  readonly words: CartWords['line']['priceChange'];
}) => (
  <>
    <Plain status="warning">
      {filled(words[change.direction], {
        previous: change.previous === undefined ? '' : moneyOf(language, change.previous),
        proposed: moneyOf(language, change.proposed),
      })}
    </Plain>
    <Button
      disabled={pending}
      onClick={() => actions.handleConfirmPrice(lineId, change.proposed, revision)}
      type="button"
    >
      {filled(words.confirm, { proposed: moneyOf(language, change.proposed) })}
    </Button>
  </>
);

const LineView = ({
  actions,
  language,
  line,
  pending,
  problem,
  revision,
  showAmounts,
  words,
}: {
  readonly actions: CartActions;
  readonly language: string;
  readonly line: CartLine;
  readonly pending: boolean;
  readonly problem?: CartProblem | undefined;
  readonly revision: string;
  readonly showAmounts: boolean;
  readonly words: CartWords;
}) => {
  const lineWords = words.line;
  const total = showAmounts ? (line.lineTotalBeforeTax ?? line.lineTotal) : undefined;
  // A line the storefront never named is said to be unnamed in the customer's own words, never given another's name.
  const title = line.title === '' ? lineWords.untitled : line.title;
  const shown = line.normalizedQuantity ?? line.requestedQuantity;
  // What the customer is typing; the Cart's own quantity is only ever what an owner answered.
  const [draft, setDraft] = useState(shown);
  const [seen, setSeen] = useState(shown);
  const [invalid, setInvalid] = useState(false);
  // The owner normalized (or changed) the quantity: what is shown is its answer, not what was typed.
  if (seen !== shown) {
    setSeen(shown);
    setDraft(shown);
    setInvalid(false);
  }
  const commit = (typed: string) => {
    const decision = committableQuantity(shown, typed);
    setInvalid(decision.kind === 'INVALID');
    if (decision.kind === 'SEND') {
      actions.handleChangeQuantity(line.id, decision.quantity, revision);
    } else {
      setDraft(shown);
    }
  };
  const refused =
    problem?.kind === 'REJECTED' && problem.lineId === line.id ? words.rejected[problem.reason] : undefined;
  const fieldError =
    (invalid ? lineWords.quantityInvalid : undefined) ??
    refused ??
    (line.issue === 'INSUFFICIENT_QUANTITY' ? lineWords.issue.INSUFFICIENT_QUANTITY : undefined);
  return (
    <LineItem title={title}>
      <LineItem.Body>
        <LineItem.Heading>
          <LineItem.Title>{title}</LineItem.Title>
          {total === undefined ? null : (
            <LineItem.Price>
              {filled(line.lineTotalBeforeTax === undefined ? lineWords.totalPlain : lineWords.total, {
                amount: moneyOf(language, total),
              })}
            </LineItem.Price>
          )}
        </LineItem.Heading>
        <LineItem.Options>
          {[line.variantLabel, line.selectionDetail].filter((text) => text !== undefined).join(' · ')}
        </LineItem.Options>
        {line.normalizedQuantity === undefined ? null : (
          <Plain status="warning">
            {filled(lineWords.requestedNormalized, {
              quantity: quantityOf(language, line.normalizedQuantity),
              requested: quantityOf(language, line.requestedQuantity),
              unit: line.unitLabel,
            })}
          </Plain>
        )}
        {line.issue === undefined || line.issue === 'INSUFFICIENT_QUANTITY' ? null : (
          <Plain status="error">{lineWords.issue[line.issue]}</Plain>
        )}
        {line.availableQuantity === undefined ? null : (
          <StatusText>
            {filled(lineWords.available, { quantity: line.availableQuantity, unit: line.unitLabel })}
          </StatusText>
        )}
        {line.priceChange === undefined ? null : (
          <PriceChangeView
            actions={actions}
            change={line.priceChange}
            language={language}
            lineId={line.id}
            pending={pending}
            revision={revision}
            words={lineWords.priceChange}
          />
        )}
        <LineItem.Controls>
          <LineItem.Quantity
            readOnlyLabel={filled(lineWords.quantityWithUnit, { quantity: shown, unit: line.unitLabel })}
          >
            <QuantityField
              error={fieldError}
              label={lineWords.quantity}
              min={LEAST_QUANTITY}
              onValueChange={({ value }) => setDraft(value)}
              onValueCommit={({ value }) => commit(value)}
              pending={pending}
              pendingLabel={words.pending}
              unitLabel={line.unitLabel}
              value={draft}
            />
          </LineItem.Quantity>
          <LineItem.Actions>
            <LineItem.Remove
              disabled={pending}
              label={lineWords.remove}
              onClick={() => actions.handleRemove(line.id, revision)}
            />
          </LineItem.Actions>
        </LineItem.Controls>
      </LineItem.Body>
    </LineItem>
  );
};

const voucherRows = (voucher: NonNullable<CartTotals['voucher']>, language: string, words: CartWords['totals']) =>
  Match.value(voucher).pipe(
    Match.discriminatorsExhaustive('kind')({
      APPLIED: ({ discount }): readonly TotalsSummaryRow[] => [
        {
          id: 'voucher',
          label: words.voucherApplied[discount.amountBasis],
          severity: 'discount',
          value: moneyOf(language, discount),
        },
      ],
      NOT_APPLIED: (): readonly TotalsSummaryRow[] => [
        { id: 'voucher', label: words.voucher, value: words.voucherNotApplied },
      ],
    }),
  );

/** What the Tax row says: the amount, the amount still to be added, or that the seller adds none. It is never a made-up zero. */
const taxRow = (totals: CartTotals, language: string, words: CartWords['totals']): readonly TotalsSummaryRow[] => {
  if (totals.tax === undefined) {
    return totals.displayMode === 'NO_TAX_ADDED' ? [{ id: 'tax', label: words.tax, value: words.notVatPayer }] : [];
  }
  return [
    {
      id: 'tax',
      label: totals.displayMode === 'NET' ? words.taxNet : words.tax,
      value: moneyOf(language, totals.tax),
    },
  ];
};

const totalLabelOf = (totals: CartTotals, words: CartWords['totals']): string =>
  Match.value(totals.displayMode).pipe(
    Match.when('GROSS', () => words.totalGross),
    Match.when('NET', () => words.totalNet),
    Match.when('NO_TAX_ADDED', () => words.totalFinal),
    Match.orElse(() => words.total),
  );

const totalsRows = (totals: CartTotals, language: string, words: CartWords['totals']): readonly TotalsSummaryRow[] => [
  { id: 'goods', label: words.goods, value: moneyOf(language, totals.goodsBeforeTax) },
  ...(totals.voucher === undefined ? [] : voucherRows(totals.voucher, language, words)),
  ...taxRow(totals, language, words),
  // Not known is not free: the row names what is still unresolved, so the sum below is not read as the whole price.
  { id: 'shipping', label: words.shipping, value: words.shippingUnknown },
];

/**
 * The verified sum of the goods before tax, the tax of the goods and the total in the owners' own currency. Shipping is
 * not yet known and is never shown as free. Without a verified sum no amount is shown at all.
 */
const TotalsView = ({
  language,
  view,
  words,
}: {
  readonly language: string;
  readonly view: CartView;
  readonly words: CartWords;
}) => {
  if (view.totals !== undefined) {
    return (
      <TotalsSummary
        rows={totalsRows(view.totals, language, words.totals)}
        totalLabel={totalLabelOf(view.totals, words.totals)}
        totalValue={moneyOf(language, view.totals.total)}
      />
    );
  }
  if (view.verifiedTotal === undefined) {
    return <Plain status="warning">{words.totals.unknown}</Plain>;
  }
  return (
    <TotalsSummary
      rows={[{ id: 'shipping', label: words.totals.shipping, value: words.totals.shippingUnknown }]}
      totalLabel={words.totals.verified}
      totalValue={moneyOf(language, view.verifiedTotal)}
    />
  );
};

/** The reasons the Cart cannot go on, as one polite announcement: the title and every reason are inside the region. */
const BlockerList = ({ blockers, words }: { readonly blockers: readonly Blocker[]; readonly words: CartWords }) =>
  blockers.length === 0 ? null : (
    <section aria-label={words.blockers.title} aria-live="polite">
      <Plain status="error">{words.blockers.title}</Plain>
      <ul>
        {blockers.map((blocker) => (
          <li key={blocker}>{words.blockers[blocker]}</li>
        ))}
      </ul>
    </section>
  );

/** The one problem over, or instead of, a Cart: what happened and what the customer can do about it. */
const ProblemView = ({
  actions,
  overCart = false,
  pending,
  problem,
  words,
}: {
  readonly actions: CartActions;
  readonly overCart?: boolean;
  readonly pending: boolean;
  readonly problem: CartProblem;
  readonly words: CartWords;
}) =>
  Match.value(problem).pipe(
    Match.discriminatorsExhaustive('kind')({
      CHANGED_ELSEWHERE: ({ intent }) => (
        <>
          <Notice status="warning">
            {intent.kind === 'PRICE_TERMS_CHANGED' ? words.priceTermsChanged : words.changedElsewhere}
          </Notice>
          {intent.kind === 'OTHER' || intent.kind === 'PRICE_TERMS_CHANGED' ? null : (
            <Plain status="warning">
              {[
                `${words.intent[intent.kind]}: ${intent.title ?? words.line.untitled}`,
                intent.quantity === undefined ? '' : ` → ${intent.quantity}`,
              ].join('')}
            </Plain>
          )}
        </>
      ),
      CONFLICT: ({ current }) => (
        <>
          <Notice status="warning">{words.conflict}</Notice>
          <Button
            disabled={pending}
            onClick={() => (current === undefined ? actions.handleReload() : actions.handleShowCurrent())}
            type="button"
          >
            {current === undefined ? words.reload : words.conflictUse}
          </Button>
        </>
      ),
      REFRESH_UNAVAILABLE: () => (
        <>
          <Notice status="error">{words.refreshUnavailable}</Notice>
          <Button disabled={pending} onClick={actions.handleReload} type="button">
            {words.reload}
          </Button>
        </>
      ),
      // A refusal tied to a row is said on that row; a refusal of a first add has no row and is said here.
      REJECTED: ({ lineId, reason }) =>
        lineId === undefined ? <Notice status="error">{words.rejected[reason]}</Notice> : null,
      SELECTION_REQUIRED: () => <Notice status="warning">{words.selectionRequired}</Notice>,
      UNAVAILABLE: ({ capability }) => (
        <Notice status="error">
          {overCart && capability === 'CART' ? words.refreshUnavailable : words.unavailable[capability]}
        </Notice>
      ),
      UNCERTAIN_WRITE: ({ write }) => (
        <>
          <Notice status="warning">{words.uncertain}</Notice>
          {write === undefined ? null : (
            <Button disabled={pending} onClick={() => actions.handleRetryWrite(write)} type="button">
              {words.uncertainRetry}
            </Button>
          )}
        </>
      ),
    }),
  );

const Filled = ({
  actions,
  freshness,
  language,
  pending,
  problem,
  view,
  words,
}: {
  readonly actions: CartActions;
  readonly freshness: 'STALE' | 'VERIFIED';
  readonly language: string;
  readonly pending: boolean;
  readonly problem?: CartProblem | undefined;
  readonly view: CartView;
  readonly words: CartWords;
}) => (
  <>
    {problem === undefined ? null : (
      <ProblemView actions={actions} overCart pending={pending} problem={problem} words={words} />
    )}
    {freshness === 'STALE' ? (
      <>
        {problem === undefined ? (
          <Notice status="warning">{words.stale}</Notice>
        ) : (
          <Plain status="warning">{words.stale}</Plain>
        )}
        <Button disabled={pending} onClick={() => actions.handleReverify(view.revision)} type="button">
          {words.reverify}
        </Button>
      </>
    ) : null}
    <ul>
      {view.lines.map((line) => (
        <li key={line.id}>
          <LineView
            actions={actions}
            language={language}
            line={line}
            pending={pending}
            problem={problem}
            revision={view.revision}
            showAmounts={!pending && freshness === 'VERIFIED'}
            words={words}
          />
        </li>
      ))}
    </ul>
    {!pending && freshness === 'VERIFIED' ? <TotalsView language={language} view={view} words={words} /> : null}
    <BlockerList blockers={view.blockers} words={words} />
    {freshness === 'VERIFIED' &&
    (view.blockers.includes('UNVERIFIABLE') || view.blockers.includes('MERCHANDISE_TAX_UNKNOWN')) ? (
      <Button disabled={pending} onClick={() => actions.handleReverify(view.revision)} type="button">
        {words.reverify}
      </Button>
    ) : null}
    {!pending && view.blockers.length === 0 && freshness === 'VERIFIED' ? (
      <StatusText status="success">{words.ready}</StatusText>
    ) : null}
    {/* The button only mirrors the server: the Cart owner refuses the continuation whatever this button says. */}
    <Button
      disabled={pending || view.blockers.length > 0 || freshness === 'STALE'}
      onClick={() => actions.handleContinue()}
      type="button"
    >
      {words.continue}
    </Button>
  </>
);

const CartBody = ({
  actions,
  language,
  pending,
  state,
  words,
}: {
  readonly actions: CartActions;
  readonly language: string;
  readonly pending: boolean;
  readonly state: CartScreenState;
  readonly words: CartWords;
}) =>
  Match.value(state).pipe(
    Match.discriminatorsExhaustive('kind')({
      EMPTY: () => <StatusText>{words.empty}</StatusText>,
      EXPIRED: () => <StatusText>{words.expired}</StatusText>,
      FILLED: ({ freshness, problem, view }) => (
        <Filled
          actions={actions}
          freshness={freshness}
          language={language}
          pending={pending}
          problem={problem}
          view={view}
          words={words}
        />
      ),
      FORBIDDEN: ({ expired }) => (
        <>
          <Notice status="error">{words.forbidden}</Notice>
          <SignInPrompt expired={expired === true} language={language} />
        </>
      ),
      LOADING: () => <StatusText>{words.loading}</StatusText>,
      PROBLEM: ({ problem }) => <ProblemView actions={actions} pending={pending} problem={problem} words={words} />,
    }),
  );

/**
 * The Cart a customer sees, each state in its own words: an owner that did not answer is never an empty Cart, a line that
 * could not be verified is never a sold-out one, a lost answer keeps the operation to repeat, and a price the customer
 * has not accepted is never accepted for them. Presentation only: it receives values and emits intents.
 */
export const CartScreen = ({ actions, labels, language, pending = false, state }: CartScreenProps) => (
  <section aria-busy={pending} aria-label={labels.cart.title}>
    <h1>{labels.cart.title}</h1>
    <CartBody actions={actions} language={language} pending={pending} state={state} words={labels.cart} />
  </section>
);
