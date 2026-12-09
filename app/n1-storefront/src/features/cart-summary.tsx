"use client";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import NextLink from "next/link";
import { TotalsSummary } from "@techsio/ui-kit/molecules/totals-summary";
import type { Dictionary } from "@/i18n";
import type { CartQuote } from "@/ontos/cart-quote";
import { CartQuoteFeedback } from "./cart-quote-feedback";
import type { useCartQuote } from "./use-cart-quote";

const formatMoney = (amount: number, locale: string, currency: string) =>
  new Intl.NumberFormat(locale, { currency, style: "currency" }).format(amount / 100);

export const CartSummary = ({
  currency,
  dictionary: d,
  displayed,
  invalid,
  locale,
  onRefreshMarket,
  quote,
}: {
  currency: string;
  dictionary: Dictionary;
  displayed: CartQuote | null;
  invalid: boolean;
  locale: string;
  onRefreshMarket?: () => void;
  quote: ReturnType<typeof useCartQuote>;
}) => {
  const money = (amount: number) => formatMoney(amount, locale, currency);
  const canContinue = displayed !== null && !invalid && quote.state === "ready";
  let net = d.shopping.unresolved;
  let vat = d.shopping.unresolved;
  let total = d.shopping.unresolved;
  if (displayed !== null && displayed.totalMinor !== null && displayed.totalVatMinor !== null) {
    net = money(displayed.totalMinor - displayed.totalVatMinor);
    vat = money(displayed.totalVatMinor);
    total = money(displayed.totalMinor);
  }
  return (
    <section aria-label={d.shopping.summary} className="min-w-0">
      <h2 className="mb-4 text-lg font-semibold">{d.shopping.summary}</h2>
      <TotalsSummary
        actions={
          // ui-kit Button sets its own aria-busy from isLoading, so the pending validation is announced on the actions.
          <div aria-busy={quote.state === "pending" || undefined} className="flex flex-col gap-3">
            <CartQuoteFeedback dictionary={d} invalid={invalid} quote={quote} />
            {displayed === null && quote.state === "unavailable" && (
              <Button
                appearance="solid"
                disabled={invalid}
                onClick={() => quote.verify()}
                severity="secondary"
                size="md"
              >
                {d.shopping.retryQuote}
              </Button>
            )}
            {quote.state === "scope-mismatch" && onRefreshMarket !== undefined && (
              <Button appearance="outline" onClick={onRefreshMarket} severity="secondary" size="md">
                {d.retry}
              </Button>
            )}
            {canContinue ? (
              <LinkButton
                appearance="solid"
                as={NextLink}
                href={`/${locale}/pokladna`}
                severity="secondary"
                size="md"
              >
                {d.shopping.checkout}
              </LinkButton>
            ) : (
              <Button appearance="solid" disabled severity="secondary" size="md" type="button">
                {d.shopping.checkout}
              </Button>
            )}
          </div>
        }
        rows={[
          { id: "net", label: d.shopping.net, value: net },
          { id: "vat", label: d.shopping.vat, value: vat },
          { id: "shipping", label: d.shopping.shipping, value: d.shopping.chooseShipping },
        ]}
        totalLabel={d.shopping.subtotal}
        totalValue={total}
      />
    </section>
  );
};
