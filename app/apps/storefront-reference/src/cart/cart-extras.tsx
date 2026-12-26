import { Button } from '@techsio/ui-kit/atoms/button';
import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { SearchForm } from '@techsio/ui-kit/molecules/search-form';
import { useState } from 'react';

import { CHECKOUT_PAGE_PATH } from '../checkout/checkout-bff-paths.ts';
import type { Labels } from '../storefront/labels.ts';
import type { CheckoutNotice } from './cart-controller.ts';
import type { CartSubject, TransferChoice, TransferNotice } from './cart-model.ts';

type CartWords = Labels['cart'];

const filled = (text: string, values: Readonly<Record<string, string>>): string => {
  let result = text;
  for (const [name, value] of Object.entries(values)) {
    result = result.replaceAll(`{${name}}`, () => value);
  }
  return result;
};

/** The subjects the owner lists, each a button, so the choice is the person's own, by keyboard or pointer. */
const SubjectList = ({
  onChoose,
  subjects,
  words,
}: {
  readonly onChoose: (id: string) => void;
  readonly subjects: readonly CartSubject[];
  readonly words: CartWords;
}) => (
  <ul>
    {subjects.map(({ id, kind }) => (
      <li key={id}>
        <Button onClick={() => onChoose(id)} type="button">
          {filled(words.subject.choose, { name: filled(words.subject[kind], { id }) })}
        </Button>
      </li>
    ))}
  </ul>
);

/**
 * The subjects a person who holds several may buy for, as the owner lists them: none is chosen for them. An empty list is
 * said, never filled in, and while the list is being read the screen says so.
 */
export const SubjectChooser = ({
  onChoose,
  subjects,
  words,
}: {
  readonly onChoose: (id: string) => void;
  readonly subjects: readonly CartSubject[] | undefined;
  readonly words: CartWords;
}) => {
  const { length } = subjects ?? [];
  return (
    <section aria-label={words.subject.title}>
      <h3>{words.subject.title}</h3>
      {subjects === undefined ? <StatusText>{words.subject.loading}</StatusText> : null}
      {subjects !== undefined && length === 0 ? <StatusText status="warning">{words.subject.none}</StatusText> : null}
      {subjects !== undefined && length > 0 ? (
        <SubjectList onChoose={onChoose} subjects={subjects} words={words} />
      ) : null}
    </section>
  );
};

/**
 * The held choices of the Cart that a customer can change today. A typed Voucher Code is sent once, for the whole Cart: the
 * owner identifies the Voucher and the Cart holds that identity, so the code is kept nowhere (not in the address, the
 * storage or a later request) and is forgotten as soon as it is sent. The Cart read does not list the payment terms on offer,
 * so choosing a term is said not to be available, and taking a held choice away is done. A cleared slot that holds nothing
 * changes nothing.
 */
export const ChoicesPanel = ({
  onClearPaymentTerm,
  onClearVoucher,
  onEnterVoucherCode,
  pending,
  words,
}: {
  readonly onClearPaymentTerm: () => void;
  readonly onClearVoucher: () => void;
  readonly onEnterVoucherCode: (voucherCode: string) => void;
  readonly pending: boolean;
  readonly words: CartWords;
}) => {
  const [typed, setTyped] = useState('');
  const code = typed.trim();
  return (
    <section aria-label={words.voucher.title}>
      <h3>{words.voucher.title}</h3>
      <SearchForm
        disabled={pending}
        onSubmit={(event) => {
          event.preventDefault();
          if (code !== '') {
            onEnterVoucherCode(code);
            setTyped('');
          }
        }}
        onValueChange={setTyped}
        value={typed}
      >
        <SearchForm.Label>{words.voucher.codeLabel}</SearchForm.Label>
        <SearchForm.Control>
          <SearchForm.Input
            autoCapitalize="off"
            autoComplete="off"
            maxLength={300}
            name="voucher-code"
            spellCheck={false}
          />
          <SearchForm.Button disabled={pending || code === ''}>{words.voucher.apply}</SearchForm.Button>
        </SearchForm.Control>
        <SearchForm.StatusText>{words.voucher.codeHelp}</SearchForm.StatusText>
      </SearchForm>
      <Button disabled={pending} onClick={onClearVoucher} type="button">
        {words.voucher.clear}
      </Button>
      <h3>{words.paymentTerm.title}</h3>
      <StatusText>{words.paymentTerm.help}</StatusText>
      <Button disabled={pending} onClick={onClearPaymentTerm} type="button">
        {words.paymentTerm.clear}
      </Button>
    </section>
  );
};

/** What the owners said when the customer asked whether the Cart may go on to Checkout. */
export const CheckoutNoticeView = ({
  notice,
  words,
}: {
  readonly notice: CheckoutNotice;
  readonly words: CartWords;
}) => {
  if (notice.entry === 'ALLOWED') {
    return (
      <>
        <StatusText status="success">{words.checkout.allowed}</StatusText>
        <LinkButton href={CHECKOUT_PAGE_PATH}>{words.checkout.open}</LinkButton>
      </>
    );
  }
  if (notice.entry === 'UNKNOWN') {
    return <StatusText status="error">{words.unavailable.CART}</StatusText>;
  }
  return (
    <section aria-live="polite">
      <StatusText status="error">{words.checkout.notAllowed}</StatusText>
      <ul>
        {notice.blockers.map((blocker) => (
          <li key={blocker}>{words.blockers[blocker]}</li>
        ))}
      </ul>
    </section>
  );
};

/**
 * The visitor held a Guest Cart before signing in and the customer's Cart holds content too: both are named and the choice
 * is the person's own, by keyboard or pointer. Nothing is merged, and neither Cart is removed by looking at this.
 */
export const TransferChooser = ({
  onChoose,
  pending,
  words,
}: {
  readonly onChoose: (choice: TransferChoice) => void;
  readonly pending: boolean;
  readonly words: CartWords;
}) => (
  <section aria-label={words.transfer.title}>
    <h3>{words.transfer.title}</h3>
    <StatusText status="warning">{words.transfer.explain}</StatusText>
    <Button disabled={pending} onClick={() => onChoose('USE_GUEST')} type="button">
      {words.transfer.useGuest}
    </Button>
    <Button disabled={pending} onClick={() => onChoose('KEEP_RETAIL')} type="button">
      {words.transfer.keepRetail}
    </Button>
  </section>
);

/** What the transfer did, once it did something: said in a live region, never silently. */
export const TransferNoticeView = ({
  notice,
  words,
}: {
  readonly notice: Exclude<TransferNotice, 'CHOICE_REQUIRED'>;
  readonly words: CartWords;
}) => (
  <section aria-live="polite">
    <StatusText status="success">
      {notice === 'TRANSFERRED' ? words.transfer.transferred : words.transfer.keptTarget}
    </StatusText>
  </section>
);
