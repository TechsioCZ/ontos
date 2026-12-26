import {
  CheckboxField,
  FormBuilder,
  FormReact,
  FormRegistry,
  FormRoot,
  RadioField,
  SubmitButton,
  TextField,
  useAtomSubscribe,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import { Button } from '@techsio/ui-kit/atoms/button';
import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Dialog } from '@techsio/ui-kit/molecules/dialog';
import { FormErrorSummary } from '@techsio/ui-kit/molecules/form-error-summary';
import type { FormErrorSummaryError } from '@techsio/ui-kit/molecules/form-error-summary';
import { TotalsSummary } from '@techsio/ui-kit/molecules/totals-summary';
import type { TotalsSummaryRow } from '@techsio/ui-kit/molecules/totals-summary';
import { LineItem } from '@techsio/ui-kit/organisms/line-item';
import { Match, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useState } from 'react';

import type { LineLabelStore } from '../cart/cart-line-labels.ts';
import { SignInPrompt } from '../session/sign-in-prompt.tsx';
import { amountOf, quantityOf } from '../storefront/amount.ts';
import type { Labels } from '../storefront/labels.ts';
import { CART_PAGE_PATH } from './checkout-bff-paths.ts';
import type { CheckoutActions } from './checkout-controller.ts';
import { choicesOf, draftOf, isDraftChanged } from './checkout-draft.ts';
import type { CheckoutDraft } from './checkout-draft.ts';
import { problemsOf } from './checkout-model.ts';
import type {
  CheckoutReview,
  CheckoutScreenState,
  CheckoutTerms,
  ProblemField,
  ProblemReason,
  ReviewNotice,
  SubmissionOutcome,
} from './checkout-model.ts';

type Words = Labels['checkout'];

interface CheckoutScreenProps {
  readonly actions: CheckoutActions;
  readonly labels: Labels;
  readonly language: string;
  /** What the storefront itself named the Variants it sent to the Cart; display text only. */
  readonly lineLabels: LineLabelStore;
  /** A request is on its way: what sends one is off until it answered, so a click never sends two. */
  readonly pending?: boolean;
  readonly state: CheckoutScreenState;
}

/** A text with each `{name}` replaced by its value; a value is put in by a function, so nothing in it is a pattern. */
const filled = (text: string, values: Readonly<Record<string, string>>): string => {
  let result = text;
  for (const [name, value] of Object.entries(values)) {
    result = result.replaceAll(`{${name}}`, () => value);
  }
  return result;
};

/** The one announced notice of the screen: an error interrupts, a warning or a success waits. */
const Notice = ({
  children,
  status,
}: {
  readonly children: string;
  readonly status: 'error' | 'success' | 'warning';
}) => (
  <StatusText role={status === 'error' ? 'alert' : 'status'} status={status}>
    {children}
  </StatusText>
);

/** A message read in place and never announced: the UI kit makes every error, warning and success text live. */
const Plain = ({ children, status }: { readonly children: string; readonly status: 'error' | 'warning' }) => (
  <StatusText role={undefined} status={status}>
    {children}
  </StatusText>
);

/* The draft, in the one form model of module UI: its values and format checks live in effect-form. Only format is
 * checked here; what may be bought, delivered or paid is the owners' to decide. */

/** An email the customer may still be typing: empty, or the shape the Storefront API accepts. */
const EmailText = Schema.String.check(Schema.isPattern(/^(?:[^\s@]+@[^\s@]+)?$/u, { message: 'emailFormat' }));
/** A two-letter country code, or nothing yet. */
const CountryText = Schema.String.check(Schema.isPattern(/^(?:[A-Za-z]{2})?$/u, { message: 'countryFormat' }));

const checkoutForm = FormReact.make(
  FormBuilder.empty
    .addField('name', Schema.String)
    .addField('email', EmailText)
    .addField('phone', Schema.String)
    .addField('invoiceRecipientName', Schema.String)
    .addField('invoiceAddressLine1', Schema.String)
    .addField('invoiceCity', Schema.String)
    .addField('invoicePostalCode', Schema.String)
    .addField('invoiceCountryCode', CountryText)
    .addField('sameAsInvoice', Schema.Boolean)
    .addField('destinationRecipientName', Schema.String)
    .addField('destinationAddressLine1', Schema.String)
    .addField('destinationCity', Schema.String)
    .addField('destinationPostalCode', Schema.String)
    .addField('destinationCountryCode', CountryText)
    .addField('deliveryOfferId', Schema.String)
    .addField('paymentMethodId', Schema.String),
  {
    fields: {
      deliveryOfferId: RadioField,
      destinationAddressLine1: TextField,
      destinationCity: TextField,
      destinationCountryCode: TextField,
      destinationPostalCode: TextField,
      destinationRecipientName: TextField,
      email: TextField,
      invoiceAddressLine1: TextField,
      invoiceCity: TextField,
      invoiceCountryCode: TextField,
      invoicePostalCode: TextField,
      invoiceRecipientName: TextField,
      name: TextField,
      paymentMethodId: RadioField,
      phone: TextField,
      sameAsInvoice: CheckboxField,
    },
    // The draft is handed to the screen, which sends it as one review of the customer's choices.
    onSubmit: (_submit, { decoded }): CheckoutDraft => decoded,
  },
);

/** What a format check of the form says, in the page's own words. */
const wordsOfKey = (key: string, words: Words): string => {
  if (key === 'emailFormat') {
    return words.contact.emailFormat;
  }
  return key === 'countryFormat' ? words.address.countryFormat : words.unavailable;
};

/* Ids of the parts of the form, so the summary of what to fix moves the customer to each one. */
const PART_ID = {
  authority: 'checkout-authority',
  cart: 'checkout-lines',
  contact: 'checkout-contact',
  delivery: 'checkout-delivery',
  destination: 'checkout-destination',
  invoice: 'checkout-invoice',
  payment: 'checkout-payment',
  terms: 'checkout-totals',
} as const satisfies Record<ProblemField, string>;

const PROBLEM_FIELDS: readonly ProblemField[] = [
  'contact',
  'invoice',
  'destination',
  'delivery',
  'payment',
  'cart',
  'terms',
  'authority',
];

/** A problem the customer could not yet have fixed is said once they tried to go on: a fresh form is not an error. */
const shownReasons = (review: CheckoutReview, field: ProblemField, attempted: boolean): readonly ProblemReason[] =>
  problemsOf(review, field).filter((reason) => attempted || reason !== 'REQUIRED');

const ProblemTexts = ({
  field,
  reasons,
  words,
}: {
  readonly field: ProblemField;
  readonly reasons: readonly ProblemReason[];
  readonly words: Words;
}) =>
  reasons.length === 0 ? null : (
    <div id={`${PART_ID[field]}-problems`}>
      {reasons.map((reason) => (
        <Plain key={reason} status="error">
          {words.problem[field][reason]}
        </Plain>
      ))}
    </div>
  );

/* Amounts: always the owners' own, labelled for the display mode they stated; line amounts are before tax. */

const money = (language: string, terms: CheckoutTerms, amount: string): string =>
  amountOf(language, amount, terms.currencyCode);

const taxRows = (terms: CheckoutTerms, language: string, words: Words['totals']): readonly TotalsSummaryRow[] => {
  if (terms.tax !== undefined) {
    return [{ id: 'tax', label: words.tax[terms.displayMode], value: money(language, terms, terms.tax) }];
  }
  // No tax stated is a seller adding none only where the owners said so; it is never a made-up zero.
  return terms.displayMode === 'NO_TAX_ADDED'
    ? [{ id: 'tax', label: words.tax.NO_TAX_ADDED, value: words.notVatPayer }]
    : [];
};

const totalsRows = (
  review: CheckoutReview,
  terms: CheckoutTerms,
  language: string,
  words: Words['totals'],
): readonly TotalsSummaryRow[] => [
  { id: 'goods', label: words.goods[terms.displayMode], value: money(language, terms, terms.goods) },
  // No delivery chosen is not free delivery: the row says what is still to choose.
  {
    id: 'shipping',
    label: words.shipping[terms.displayMode],
    value: review.choices.deliveryOfferId === undefined ? words.shippingChoose : money(language, terms, terms.shipping),
  },
  ...taxRows(terms, language, words),
];

const TotalsView = ({
  language,
  review,
  words,
}: {
  readonly language: string;
  readonly review: CheckoutReview;
  readonly words: Words;
}) => (
  <div id={PART_ID.terms} tabIndex={-1}>
    {review.terms === undefined ? (
      <Plain status="warning">{words.totals.unknown}</Plain>
    ) : (
      <TotalsSummary
        rows={totalsRows(review, review.terms, language, words.totals)}
        totalLabel={words.totals.payable}
        totalValue={money(language, review.terms, review.terms.payable)}
      />
    )}
  </div>
);

/** The quantity and the Variant's own name, as the storefront named them; the Cart states ids only. */
const lineDetail = (
  line: CheckoutReview['lines'][number],
  language: string,
  lineLabels: LineLabelStore,
  words: Words,
): string => {
  const label = lineLabels.get(line.variantId);
  const quantity = filled(words.lines.quantity, {
    quantity: quantityOf(language, line.quantity.amount),
    unit: label?.unitLabel ?? '',
  }).trim();
  return label?.variantLabel === undefined ? quantity : `${label.variantLabel} · ${quantity}`;
};

/** The lines of the purchase: what the storefront named each, its quantity and the owners' amount before tax. */
const LinesView = ({
  language,
  lineLabels,
  review,
  words,
}: {
  readonly language: string;
  readonly lineLabels: LineLabelStore;
  readonly review: CheckoutReview;
  readonly words: Words;
}) => (
  <section aria-labelledby={PART_ID.cart}>
    <h2 id={PART_ID.cart} tabIndex={-1}>
      {words.lines.heading}
    </h2>
    <ul>
      {review.lines.map((line) => {
        const named = lineLabels.get(line.variantId)?.title ?? '';
        const title = named === '' ? words.lines.unnamed : named;
        const amount = review.terms?.lines.find((priced) => priced.lineId === line.lineId)?.amount;
        return (
          <li key={line.lineId}>
            <LineItem readOnly title={title}>
              <LineItem.Body>
                <LineItem.Heading>
                  <LineItem.Title>{title}</LineItem.Title>
                  {amount === undefined || review.terms === undefined ? null : (
                    <LineItem.Price>
                      {filled(words.lines.amountBeforeTax, { amount: money(language, review.terms, amount) })}
                    </LineItem.Price>
                  )}
                </LineItem.Heading>
                <LineItem.Options>{lineDetail(line, language, lineLabels, words)}</LineItem.Options>
              </LineItem.Body>
            </LineItem>
          </li>
        );
      })}
    </ul>
  </section>
);

/* The price-change dialog: what changed, previous and current, and an acceptance that never submits. */

interface PriceRow {
  readonly id: string;
  readonly label: string;
  readonly value: string;
}

const priceRow = (
  row: {
    readonly before: string | undefined;
    readonly id: string;
    readonly label: string;
    readonly now: string | undefined;
  },
  review: CheckoutReview,
  language: string,
  words: Words,
): readonly PriceRow[] => {
  const { previousTerms: previous, terms: current } = review;
  if (current === undefined || row.now === undefined) {
    return [];
  }
  const now = money(language, current, row.now);
  if (row.before === undefined || row.before === row.now) {
    return [{ id: row.id, label: row.label, value: filled(words.price.unchanged, { current: now }) }];
  }
  const before = previous === undefined ? row.before : money(language, previous, row.before);
  return [{ id: row.id, label: row.label, value: filled(words.price.changed, { current: now, previous: before }) }];
};

const priceRows = (review: CheckoutReview, language: string, words: Words): readonly PriceRow[] => {
  const { previousTerms: previous, terms: current } = review;
  if (current === undefined) {
    return [];
  }
  const mode = current.displayMode;
  return [
    { before: previous?.goods, id: 'goods', label: words.totals.goods[mode], now: current.goods },
    { before: previous?.shipping, id: 'shipping', label: words.totals.shipping[mode], now: current.shipping },
    { before: previous?.tax, id: 'tax', label: words.totals.tax[mode], now: current.tax },
    { before: previous?.payable, id: 'payable', label: words.totals.payable, now: current.payable },
  ].flatMap((row) => priceRow(row, review, language, words));
};

const PriceDialog = ({
  language,
  onAccept,
  onClose,
  open,
  pending,
  review,
  words,
}: {
  readonly language: string;
  readonly onAccept: () => void;
  readonly onClose: () => void;
  readonly open: boolean;
  readonly pending: boolean;
  readonly review: CheckoutReview;
  readonly words: Words;
}) => (
  <Dialog
    actions={
      <>
        <Button disabled={pending} onClick={onAccept} type="button">
          {words.price.accept}
        </Button>
        <Button onClick={onClose} severity="secondary" type="button">
          {words.price.close}
        </Button>
      </>
    }
    closeLabel={words.price.close}
    description={words.price.description}
    onOpenChange={({ open: stillOpen }) => {
      if (!stillOpen) {
        onClose();
      }
    }}
    open={open}
    role="alertdialog"
    title={words.price.title}
  >
    <dl>
      {priceRows(review, language, words).map((row) => (
        <div key={row.id}>
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </dl>
  </Dialog>
);

/* The form. */

const ADDRESS_FIELDS = {
  destination: {
    addressLine1: checkoutForm.destinationAddressLine1,
    city: checkoutForm.destinationCity,
    countryCode: checkoutForm.destinationCountryCode,
    postalCode: checkoutForm.destinationPostalCode,
    recipientName: checkoutForm.destinationRecipientName,
  },
  invoice: {
    addressLine1: checkoutForm.invoiceAddressLine1,
    city: checkoutForm.invoiceCity,
    countryCode: checkoutForm.invoiceCountryCode,
    postalCode: checkoutForm.invoicePostalCode,
    recipientName: checkoutForm.invoiceRecipientName,
  },
} as const;

const AddressFields = ({ part, words }: { readonly part: 'destination' | 'invoice'; readonly words: Words }) => {
  const fields = ADDRESS_FIELDS[part];
  const section = part === 'invoice' ? 'billing' : 'shipping';
  return (
    <>
      <fields.recipientName
        autoComplete={`${section} name`}
        id={`${PART_ID[part]}-recipientName`}
        label={words.address.recipientName}
        required
        requiredLabel={words.required}
      />
      <fields.addressLine1
        autoComplete={`${section} address-line1`}
        id={`${PART_ID[part]}-addressLine1`}
        label={words.address.addressLine1}
        required
        requiredLabel={words.required}
      />
      <fields.city
        autoComplete={`${section} address-level2`}
        id={`${PART_ID[part]}-city`}
        label={words.address.city}
        required
        requiredLabel={words.required}
      />
      <fields.postalCode
        autoComplete={`${section} postal-code`}
        id={`${PART_ID[part]}-postalCode`}
        label={words.address.postalCode}
        required
        requiredLabel={words.required}
      />
      <fields.countryCode
        autoComplete={`${section} country`}
        helpText={words.address.countryHelp}
        id={`${PART_ID[part]}-countryCode`}
        label={words.address.countryCode}
        maxLength={2}
        required
        requiredLabel={words.required}
      />
    </>
  );
};

const ReviewForm = ({
  attempted,
  language,
  pending,
  review,
  words,
}: {
  readonly attempted: boolean;
  readonly language: string;
  readonly pending: boolean;
  readonly review: CheckoutReview;
  readonly words: Words;
}) => {
  const sameAsInvoice = Option.exists(useAtomValue(checkoutForm.values), (draft) => draft.sameAsInvoice);
  const deliveryReasons = shownReasons(review, 'delivery', attempted);
  const paymentReasons = shownReasons(review, 'payment', attempted);
  return (
    <FormRoot
      aria-label={words.title}
      blocked={pending}
      className="grid gap-200"
      defaultValues={draftOf(review.choices)}
      form={checkoutForm}
      translateMessage={(key) => wordsOfKey(key, words)}
    >
      <fieldset id={PART_ID.contact} tabIndex={-1}>
        <legend>{words.contact.heading}</legend>
        <ProblemTexts field="contact" reasons={shownReasons(review, 'contact', attempted)} words={words} />
        <checkoutForm.name
          autoComplete="name"
          id="checkout-contact-name"
          label={words.contact.name}
          required
          requiredLabel={words.required}
        />
        <checkoutForm.email
          autoComplete="email"
          helpText={words.contact.emailHelp}
          id="checkout-contact-email"
          label={words.contact.email}
          required
          requiredLabel={words.required}
          type="email"
        />
        <checkoutForm.phone
          autoComplete="tel"
          helpText={words.contact.phoneHelp}
          id="checkout-contact-phone"
          label={words.contact.phone}
          type="tel"
        />
      </fieldset>

      <fieldset id={PART_ID.invoice} tabIndex={-1}>
        <legend>{words.invoice.heading}</legend>
        <ProblemTexts field="invoice" reasons={shownReasons(review, 'invoice', attempted)} words={words} />
        <AddressFields part="invoice" words={words} />
      </fieldset>

      <fieldset id={PART_ID.destination} tabIndex={-1}>
        <legend>{words.destination.heading}</legend>
        <ProblemTexts field="destination" reasons={shownReasons(review, 'destination', attempted)} words={words} />
        <checkoutForm.sameAsInvoice id="checkout-destination-same" label={words.destination.sameAsInvoice} />
        {sameAsInvoice ? null : <AddressFields part="destination" words={words} />}
      </fieldset>

      <div id={PART_ID.delivery} tabIndex={-1}>
        <ProblemTexts field="delivery" reasons={deliveryReasons} words={words} />
        {review.deliveryOffers.length === 0 ? (
          <StatusText>{words.delivery.none}</StatusText>
        ) : (
          <checkoutForm.deliveryOfferId
            describedBy={deliveryReasons.length === 0 ? undefined : `${PART_ID.delivery}-problems`}
            invalid={deliveryReasons.length > 0}
            items={review.deliveryOffers.map((offer) => ({
              label: `${offer.label} · ${amountOf(language, offer.amount, offer.currencyCode)}`,
              value: offer.deliveryOfferId,
            }))}
            label={words.delivery.heading}
          />
        )}
      </div>

      <div id={PART_ID.payment} tabIndex={-1}>
        <ProblemTexts field="payment" reasons={paymentReasons} words={words} />
        {review.paymentMethods.length === 0 ? (
          <StatusText>{words.payment.none}</StatusText>
        ) : (
          <checkoutForm.paymentMethodId
            describedBy={paymentReasons.length === 0 ? undefined : `${PART_ID.payment}-problems`}
            invalid={paymentReasons.length > 0}
            items={review.paymentMethods.map((method) => ({ label: method.label, value: method.paymentMethodId }))}
            label={words.payment.heading}
          />
        )}
      </div>

      <SubmitButton severity="secondary">{words.review}</SubmitButton>
    </FormRoot>
  );
};

const ReviewNoticeView = ({
  actions,
  notice,
  pending,
  words,
}: {
  readonly actions: CheckoutActions;
  readonly notice: ReviewNotice;
  readonly pending: boolean;
  readonly words: Words;
}) =>
  Match.value(notice).pipe(
    Match.discriminatorsExhaustive('kind')({
      CHANGED_ELSEWHERE: () => <Notice status="warning">{words.notice.CHANGED_ELSEWHERE}</Notice>,
      CONSENTED: () => <Notice status="success">{words.notice.CONSENTED}</Notice>,
      REJECTED: ({ reason }) => <Notice status="error">{words.notice.REJECTED[reason]}</Notice>,
      REVIEW_AFTER_SUBMIT: () => <Notice status="warning">{words.notice.REVIEW_AFTER_SUBMIT}</Notice>,
      UNAVAILABLE: () => <Notice status="error">{words.notice.UNAVAILABLE}</Notice>,
      UNCERTAIN_CHANGE: ({ pending: change }) => (
        <>
          <Notice status="warning">{words.notice.UNCERTAIN_CHANGE}</Notice>
          <Button disabled={pending} onClick={() => actions.handleRetryChange(change)} type="button">
            {words.notice.retryChange}
          </Button>
        </>
      ),
    }),
  );

/** Everything the owners reported, for the summary shown once the customer tried to go on. */
const summaryOf = (review: CheckoutReview, words: Words): FormErrorSummaryError[] =>
  PROBLEM_FIELDS.flatMap((field) =>
    problemsOf(review, field).map((reason) => ({
      id: `${field}-${reason}`,
      label: words.problem[field][reason],
      targetId: PART_ID[field],
    })),
  );

/** What the Submit button decides: nothing is sent unless the review shown is of the draft and the owners allow it. */
const SubmitDecisionSchema = Schema.Literals(['BLOCKED', 'CONSENT', 'DIRTY', 'SEND']);
type SubmitDecision = typeof SubmitDecisionSchema.Type;

const decisionOf = (review: CheckoutReview, changed: boolean): SubmitDecision => {
  if (changed) {
    return 'DIRTY';
  }
  if (review.priceConsentRequired) {
    return 'CONSENT';
  }
  return review.canSubmit && review.terms !== undefined ? 'SEND' : 'BLOCKED';
};

const ReviewBody = ({
  actions,
  language,
  lineLabels,
  notice,
  pending,
  review,
  words,
}: {
  readonly actions: CheckoutActions;
  readonly language: string;
  readonly lineLabels: LineLabelStore;
  readonly notice?: ReviewNotice | undefined;
  readonly pending: boolean;
  readonly review: CheckoutReview;
  readonly words: Words;
}) => {
  const [attempted, setAttempted] = useState(false);
  const [held, setHeld] = useState<SubmitDecision | null>(null);
  // The price dialog opens by itself once for each review that needs consent; closing it is never consent.
  const [dismissedReview, setDismissedReview] = useState<string | null>(null);
  const [reopened, setReopened] = useState(false);
  const draft = useAtomValue(checkoutForm.values);
  const changed = Option.exists(draft, (values) => isDraftChanged(values, review));

  // A draft that passed its format checks is sent as one review of the customer's choices.
  useAtomSubscribe(checkoutForm.submit, (result) => {
    if (AsyncResult.isSuccess(result) && !result.waiting) {
      setAttempted(true);
      setHeld(null);
      actions.handleReview(choicesOf(result.value, review));
    }
  });

  const openDialog = () => {
    setDismissedReview(null);
    setReopened(true);
  };
  const handleSubmit = () => {
    setAttempted(true);
    const decided = decisionOf(review, changed);
    setHeld(decided);
    if (decided === 'CONSENT') {
      openDialog();
    }
    if (decided === 'SEND') {
      actions.handleSubmit();
    }
  };

  return (
    <>
      {notice === undefined ? null : (
        <ReviewNoticeView actions={actions} notice={notice} pending={pending} words={words} />
      )}
      <LinesView language={language} lineLabels={lineLabels} review={review} words={words} />
      <ProblemTexts field="cart" reasons={shownReasons(review, 'cart', attempted)} words={words} />
      {attempted ? <FormErrorSummary errors={summaryOf(review, words)} title={words.errorSummary} /> : null}
      <ReviewForm attempted={attempted} language={language} pending={pending} review={review} words={words} />
      {changed ? <Plain status="warning">{words.dirty}</Plain> : null}
      <TotalsView language={language} review={review} words={words} />
      <ProblemTexts field="terms" reasons={shownReasons(review, 'terms', attempted)} words={words} />
      <div id={PART_ID.authority} tabIndex={-1}>
        <ProblemTexts field="authority" reasons={shownReasons(review, 'authority', attempted)} words={words} />
      </div>
      {review.priceConsentRequired ? (
        <>
          <Plain status="warning">{words.price.required}</Plain>
          <Button onClick={openDialog} severity="secondary" type="button">
            {words.price.reopen}
          </Button>
        </>
      ) : null}
      {held === 'DIRTY' && changed ? <Notice status="warning">{words.dirty}</Notice> : null}
      {held === 'BLOCKED' && !review.canSubmit ? <Notice status="error">{words.submitBlocked}</Notice> : null}
      {/* The button stays usable so the customer always learns why nothing was sent; the owners decide regardless. */}
      <Button disabled={pending} onClick={handleSubmit} type="button">
        {words.submit}
      </Button>
      <PriceDialog
        language={language}
        onAccept={() => {
          setReopened(false);
          actions.handleConsentPrice();
        }}
        onClose={() => {
          setDismissedReview(review.reviewId);
          setReopened(false);
        }}
        open={review.priceConsentRequired && (reopened || dismissedReview !== review.reviewId)}
        pending={pending}
        review={review}
        words={words}
      />
    </>
  );
};

/* After a submission. */

/** An outcome not yet final: what is known, and a way to read it again that never submits. */
const CheckView = ({
  actions,
  checking,
  pending,
  text,
  words,
}: {
  readonly actions: CheckoutActions;
  readonly checking: boolean;
  readonly pending: boolean;
  readonly text: string;
  readonly words: Words['submission'];
}) => (
  <>
    <Notice status="warning">{text}</Notice>
    <Button disabled={pending || checking} onClick={actions.handleCheckOutcome} type="button">
      {words.check}
    </Button>
  </>
);

const OutcomeView = ({
  actions,
  checking,
  outcome,
  pending,
  words,
}: {
  readonly actions: CheckoutActions;
  readonly checking: boolean;
  readonly outcome: SubmissionOutcome;
  readonly pending: boolean;
  readonly words: Words['submission'];
}) =>
  Match.value(outcome).pipe(
    Match.discriminatorsExhaustive('outcome')({
      ACCEPTED: ({ orderNumber }) => (
        <>
          <Notice status="success">{words.ACCEPTED}</Notice>
          <dl>
            <dt>{words.orderNumber}</dt>
            <dd>{orderNumber}</dd>
          </dl>
        </>
      ),
      NOT_ACCEPTED: () => (
        <>
          <Notice status="error">{words.NOT_ACCEPTED}</Notice>
          <Button disabled={pending} onClick={actions.handleStartOver} type="button">
            {words.startOver}
          </Button>
        </>
      ),
      PROCESSING: () => (
        <CheckView actions={actions} checking={checking} pending={pending} text={words.PROCESSING} words={words} />
      ),
      SUBMITTED: () => (
        <CheckView actions={actions} checking={checking} pending={pending} text={words.SUBMITTED} words={words} />
      ),
      UNKNOWN: () => (
        <CheckView actions={actions} checking={checking} pending={pending} text={words.UNKNOWN} words={words} />
      ),
    }),
  );

const CheckoutBody = ({
  actions,
  language,
  lineLabels,
  pending,
  state,
  words,
}: {
  readonly actions: CheckoutActions;
  readonly language: string;
  readonly lineLabels: LineLabelStore;
  readonly pending: boolean;
  readonly state: CheckoutScreenState;
  readonly words: Words;
}) =>
  Match.value(state).pipe(
    Match.discriminatorsExhaustive('kind')({
      EXPIRED: () => (
        <>
          <StatusText>{words.expired}</StatusText>
          <LinkButton href={CART_PAGE_PATH}>{words.backToCart}</LinkButton>
        </>
      ),
      FORBIDDEN: ({ expired }) => (
        <>
          <Notice status="error">{words.forbidden}</Notice>
          <SignInPrompt expired={expired === true} language={language} />
        </>
      ),
      LOADING: () => <StatusText>{words.loading}</StatusText>,
      NO_CART: () => (
        <>
          <StatusText>{words.noCart}</StatusText>
          <LinkButton href={CART_PAGE_PATH}>{words.backToCart}</LinkButton>
        </>
      ),
      // One form per Cart: the draft is the customer's across every answer and starts again only for another Cart.
      REVIEW: ({ notice, review }) => (
        <FormRegistry key={review.cartId}>
          <ReviewBody
            actions={actions}
            language={language}
            lineLabels={lineLabels}
            notice={notice}
            pending={pending}
            review={review}
            words={words}
          />
        </FormRegistry>
      ),
      SELECTION_REQUIRED: () => (
        <>
          <Notice status="warning">{words.selectionRequired}</Notice>
          <LinkButton href={CART_PAGE_PATH}>{words.backToCart}</LinkButton>
        </>
      ),
      SUBMISSION: ({ checking, outcome, unverified }) => (
        <>
          {unverified === true ? <Plain status="warning">{words.submission.unverified}</Plain> : null}
          <OutcomeView
            actions={actions}
            checking={checking === true}
            outcome={outcome}
            pending={pending}
            words={words.submission}
          />
        </>
      ),
      SUBMIT_UNCERTAIN: ({ committed }) => (
        <>
          <Notice status="warning">
            {committed === true ? words.submission.committed : words.submission.uncertain}
          </Notice>
          <Button disabled={pending} onClick={actions.handleRetrySubmit} type="button">
            {words.submission.retry}
          </Button>
        </>
      ),
      UNAVAILABLE: () => (
        <>
          <Notice status="error">{words.unavailable}</Notice>
          <Button disabled={pending} onClick={actions.handleReload} type="button">
            {words.reload}
          </Button>
        </>
      ),
    }),
  );

/**
 * Checkout as a customer sees it, each state in its own words: the owners' options, problems and amounts, a draft the
 * customer owns until they send it, a changed price that only the customer accepts, and a submission that is sent once
 * per decision and returned to after a refresh. Presentation only: it receives values and emits intents.
 */
export const CheckoutScreen = ({
  actions,
  labels,
  language,
  lineLabels,
  pending = false,
  state,
}: CheckoutScreenProps) => (
  <section aria-busy={pending} aria-label={labels.checkout.title}>
    <h1>{labels.checkout.title}</h1>
    <CheckoutBody
      actions={actions}
      language={language}
      lineLabels={lineLabels}
      pending={pending}
      state={state}
      words={labels.checkout}
    />
  </section>
);
