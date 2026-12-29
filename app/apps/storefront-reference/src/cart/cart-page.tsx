import { Helmet } from '@modern-js/runtime/head';

import { SessionBar } from '../session/session-bar.tsx';
import { labelsOf } from '../storefront/labels.ts';
import { useCartController } from './cart-controller.ts';
import {
  ChoicesPanel,
  CheckoutNoticeView,
  SubjectChooser,
  TransferChooser,
  TransferNoticeView,
} from './cart-extras.tsx';
import { RepeatOrderEntry } from './repeat-order-entry.tsx';
import { useRepeatOrderParameter } from './repeat-order-parameter.ts';
import { CartScreen } from './cart-screen.tsx';

/**
 * The Cart a customer opens: the real screen over the Cart port of the application's own backend, the choice of the
 * subject they buy for when the owner asks for one, the choices a Cart holds, and the entry of a repeated order. A test gives it another port through `CartRuntimeContext`.
 */
export const CartPage = ({ language }: { readonly language: string }) => {
  const labels = labelsOf(language);
  const cart = useCartController();
  const { state } = cart;
  const orderId = useRepeatOrderParameter();
  return (
    <main>
      {/* The Cart is a client island with no server head: its language and title are stated here. */}
      <Helmet htmlAttributes={{ lang: language }}>
        <title>{labels.cart.title}</title>
      </Helmet>
      <SessionBar language={language} onSignedOut={cart.handleSignedOut} />
      <CartScreen actions={cart.actions} labels={labels} language={language} pending={cart.pending} state={state} />
      {state.kind === 'PROBLEM' && state.problem.kind === 'SELECTION_REQUIRED' ? (
        <SubjectChooser onChoose={cart.handleChooseSubject} subjects={cart.subjects} words={labels.cart} />
      ) : null}
      {cart.transfer === 'CHOICE_REQUIRED' ? (
        <TransferChooser onChoose={cart.handleTransferChoice} pending={cart.pending} words={labels.cart} />
      ) : null}
      {cart.transfer === 'TRANSFERRED' || cart.transfer === 'KEPT_TARGET' ? (
        <TransferNoticeView notice={cart.transfer} words={labels.cart} />
      ) : null}
      {state.kind === 'FILLED' ? (
        <ChoicesPanel
          onClearPaymentTerm={cart.handleClearPaymentTerm}
          onClearVoucher={cart.handleClearVoucher}
          onEnterVoucherCode={cart.handleEnterVoucherCode}
          pending={cart.pending || state.freshness === 'STALE'}
          words={labels.cart}
        />
      ) : null}
      {cart.checkout === undefined ? null : <CheckoutNoticeView notice={cart.checkout} words={labels.cart} />}
      <RepeatOrderEntry
        holdsCart={state.kind === 'FILLED'}
        onRepeated={cart.actions.handleReload}
        orderId={orderId}
        words={labels.cart}
      />
    </main>
  );
};
