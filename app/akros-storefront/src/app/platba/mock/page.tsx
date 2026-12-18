import { Option, Schema } from "effect";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import StoreLink from "@/components/store-link";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { formatPrice } from "@/lib/format";
import { getDictionary, getMoney } from "@/ontos/active-market";
import { decodeShownPaymentRefusal, verifyMockPaymentToken } from "@/ontos/mock-payment";

export const dynamic = "force-dynamic";
export const generateMetadata = async (): Promise<Metadata> => {
  const { checkout } = await getDictionary();
  return { robots: { follow: false, index: false }, title: checkout.paymentMock.title };
};

const tokenDecoder = Schema.decodeUnknownOption(Schema.String.check(Schema.isMinLength(1)));

/**
 * The demo gateway, in the checkout's look: what is paid, one primary "pay", and the two ways a payment ends unpaid: the
 * shopper cancels it, or the payment fails. When OntOS recorded no outcome, the page says why and leads back to the order.
 */
const MockPaymentPage = async ({
  searchParams,
}: {
  /** `refused` is MOCK_PAYMENT_REFUSAL_PARAM: why OntOS recorded no outcome of this session. */
  searchParams: Promise<{ refused?: string | string[]; token?: string | string[] }>;
}) => {
  const [{ refused, token: rawToken }, { checkout, server }, market] = await Promise.all([
    searchParams,
    getDictionary(),
    getMoney(),
  ]);
  const token = Option.getOrUndefined(tokenDecoder(rawToken));
  const session = token === undefined ? null : verifyMockPaymentToken(token);
  if (session === null || token === undefined) {
    notFound();
  }
  const copy = checkout.paymentMock;
  const shownRefusal = Option.getOrUndefined(decodeShownPaymentRefusal(refused));
  const refusalText = {
    "not-found": server.payment.notFound,
    "not-payable": server.payment.notPayable,
    paid: server.payment.paid,
  } as const;
  // The amount is in the order's currency, written the way this market writes money.
  const money = { currency: session.currency, locale: market.locale };
  return (
    <StorefrontWideShell>
      <div
        className="bg-(--color-fill-surface) px-(--sf-checkout-page-gutter) pt-(--sf-checkout-padding-top) pb-(--sf-checkout-padding-bottom) font-medium leading-(--sf-checkout-body-leading) text-(--sf-checkout-ink)"
        data-mock-payment=""
        data-sf-checkout
      >
        <section
          aria-labelledby="mock-payment-title"
          className="sf-checkout-panel mx-auto grid w-full max-w-2xl gap-(--dimension-24)"
        >
          <header className="grid justify-items-start gap-(--dimension-12)">
            <Badge severity="warning" size="sm">
              {copy.demo}
            </Badge>
            <h1 className="sf-checkout-section-heading mb-0" id="mock-payment-title">
              {copy.title}
            </h1>
            <p className="sf-checkout-compact-copy">{copy.intro}</p>
          </header>
          <dl className="sf-checkout-compact-copy divide-y divide-(--color-border-primary) border-y border-(--color-border-primary)">
            <div className="sf-checkout-review-detail">
              <dt>{copy.order}</dt>
              <dd className="whitespace-nowrap">{session.orderNumber}</dd>
            </div>
            <div className="sf-checkout-review-detail flex-wrap">
              <dt>{copy.amount}</dt>
              <dd className="text-(length:--sf-checkout-body-size) font-extrabold">
                {formatPrice(session.totalMinor, money)}
              </dd>
            </div>
          </dl>
          {shownRefusal === undefined ? (
            <form
              action="/api/ontos/payments/mock/complete"
              className="grid gap-(--dimension-16) sm:grid-cols-3"
              method="post"
            >
              <input name="token" type="hidden" value={token} />
              <Button
                data-sf-checkout-action
                name="outcome"
                severity="primary"
                size="sm"
                type="submit"
                uppercase
                value="PAID"
              >
                {copy.pay}
              </Button>
              <Button
                data-sf-checkout-action
                name="outcome"
                severity="secondary"
                size="sm"
                type="submit"
                uppercase
                value="CANCELLED"
              >
                {copy.cancel}
              </Button>
              <Button
                data-sf-checkout-action
                name="outcome"
                severity="secondary"
                size="sm"
                type="submit"
                uppercase
                value="FAILED"
              >
                {copy.fail}
              </Button>
            </form>
          ) : (
            <div className="grid justify-items-start gap-(--dimension-16)">
              <StatusText size="sm" status={shownRefusal === "paid" ? "success" : "warning"}>
                {refusalText[shownRefusal]}
              </StatusText>
              <LinkButton
                appearance="outline"
                as={StoreLink}
                href={`/potvrzeni-objednavky?order=${encodeURIComponent(session.orderId)}`}
                severity="primary"
                size="sm"
              >
                {copy.backToOrder}
              </LinkButton>
            </div>
          )}
          <StatusText role="note" size="sm">
            {copy.note}
          </StatusText>
        </section>
      </div>
    </StorefrontWideShell>
  );
};

export default MockPaymentPage;
