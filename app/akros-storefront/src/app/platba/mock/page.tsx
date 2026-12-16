import { Option, Schema } from "effect";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { formatPrice } from "@/lib/format";
import { getDictionary } from "@/ontos/active-market";
import { verifyMockPaymentToken } from "@/ontos/mock-payment";

export const dynamic = "force-dynamic";
export const generateMetadata = async (): Promise<Metadata> => {
  const { checkout } = await getDictionary();
  return { robots: { follow: false, index: false }, title: checkout.paymentMock.title };
};

const tokenDecoder = Schema.decodeUnknownOption(Schema.String.check(Schema.isMinLength(1)));
const formatLocaleOf = (locale: string, currency: "CZK" | "EUR" | "PLN") => {
  if (currency === "CZK") {
    return `${locale}-CZ`;
  }
  return currency === "EUR" ? `${locale}-DE` : `${locale}-PL`;
};

const MockPaymentPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[] }>;
}) => {
  const [{ token: rawToken }, { checkout }] = await Promise.all([searchParams, getDictionary()]);
  const token = Option.getOrUndefined(tokenDecoder(rawToken));
  const session = token === undefined ? null : verifyMockPaymentToken(token);
  if (session === null || token === undefined) {
    notFound();
  }
  const copy = checkout.paymentMock;
  const money = {
    currency: session.currency,
    locale: formatLocaleOf(session.locale, session.currency),
  };
  return (
    <StorefrontWideShell>
      <article className="sf-landing-page py-8" data-mock-payment="">
        <h1>{copy.title}</h1>
        <p>{copy.intro}</p>
        <dl>
          <div>
            <dt>{copy.order}</dt>
            <dd>{session.orderNumber}</dd>
          </div>
          <div>
            <dt>{copy.amount}</dt>
            <dd>
              <strong>{formatPrice(session.totalMinor, money)}</strong>
            </dd>
          </div>
        </dl>
        <form action="/api/ontos/payments/mock/complete" method="post">
          <input name="token" type="hidden" value={token} />
          <button name="outcome" type="submit" value="PAID">
            {copy.pay}
          </button>
          <button name="outcome" type="submit" value="CANCELLED">
            {copy.cancel}
          </button>
        </form>
        <p>{copy.note}</p>
      </article>
    </StorefrontWideShell>
  );
};

export default MockPaymentPage;
