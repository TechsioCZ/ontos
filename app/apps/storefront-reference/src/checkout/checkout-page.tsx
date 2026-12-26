import { Helmet } from '@modern-js/runtime/head';

import { SessionBar } from '../session/session-bar.tsx';
import { labelsOf } from '../storefront/labels.ts';
import { useCheckoutController } from './checkout-controller.ts';
import { CheckoutScreen } from './checkout-screen.tsx';

/**
 * Checkout a customer opens: the real screen over the Checkout port of the application's own backend. A test gives it
 * another port through `CheckoutEnvironmentContext`.
 */
export const CheckoutPage = ({ language }: { readonly language: string }) => {
  const labels = labelsOf(language);
  const checkout = useCheckoutController();
  return (
    <main>
      {/* Checkout is a client island with no server head: its language and title are stated here. */}
      <Helmet htmlAttributes={{ lang: language }}>
        <title>{labels.checkout.title}</title>
      </Helmet>
      <SessionBar language={language} onSignedOut={checkout.actions.handleReload} />
      <CheckoutScreen
        actions={checkout.actions}
        labels={labels}
        language={language}
        lineLabels={checkout.labels}
        pending={checkout.pending}
        state={checkout.state}
      />
    </main>
  );
};
