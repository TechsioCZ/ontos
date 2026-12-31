import { getBrand } from "@/brand";
import type { BrandLocale } from "@/brand/types";
import type { Dictionary } from "@/i18n";
import type { MoneyFormat } from "@/lib/format";
import { contentLocale } from "@/content/locale";
import { shippingCopy } from "@/content/pages";
import type { readCheckoutOptions } from "@/ontos/checkout-options";
import { formatPrice } from "@/lib/format";
import { getDictionary, getMoney } from "@/ontos/active-market";
import { methodName } from "@/features/checkout/method-name";

export const ShippingOffers = ({
  locale,
  money,
  names,
  options,
}: {
  locale: BrandLocale;
  money: MoneyFormat;
  names: Dictionary["checkout"]["methods"];
  options: Awaited<ReturnType<typeof readCheckoutOptions>>;
}) => {
  const copy = shippingCopy[locale];
  const isAkros = getBrand().id === "akros";
  const tariffs = isAkros ? options.parcelTariffs : undefined;
  const anchorClass = isAkros
    ? "scroll-mt-[calc(var(--sf-header-height)+var(--dimension-16))]"
    : undefined;
  const payments = options.paymentMethods.filter(
    (payment) =>
      tariffs === undefined ||
      payment.id !== "CASH_ON_DELIVERY" ||
      options.shippingMethods.some(({ id }) => payment.shippingMethodIds.includes(id)),
  );
  const cod = payments.find(({ id }) => id === "CASH_ON_DELIVERY");
  return (
    <div className="sf-shipping-layout">
      <section aria-labelledby="shipping-methods-title">
        <h2 className={anchorClass} id="shipping-methods-title">
          {copy.methodsHeading}
        </h2>
        <div className="sf-option-list">
          {options.shippingMethods.map((method) => {
            const tariff =
              method.id === "PPL" || method.id === "DPD" ? tariffs?.[method.id] : undefined;
            const withCod = cod?.shippingMethodIds.includes(method.id) === true;
            return (
              <article key={method.id}>
                <div className="sf-option-list__heading">
                  <h3>{methodName(names, "shipping", method.id, method.title)}</h3>
                  <strong>{formatPrice(method.priceMinor, money)}</strong>
                </div>
                {tariff && withCod && <p>{copy.codFee(formatPrice(tariff.codMinor, money))}</p>}
                {tariff && (
                  <p>{copy.freeFrom(formatPrice(tariff.freeFromMinor, money), withCod)}</p>
                )}
              </article>
            );
          })}
        </div>
        {!options.shippingMethods.length && <p>{copy.noMethods}</p>}
      </section>
      <section aria-labelledby="payment-methods-title">
        <h2 className={anchorClass} id="payment-methods-title">
          {copy.paymentHeading}
        </h2>
        <div className="sf-option-list">
          {payments.map((method) => (
            <article key={method.id}>
              <div className="sf-option-list__heading">
                <h3>{methodName(names, "payment", method.id, method.title)}</h3>
                {method.priceMinor > 0 && !(tariffs && method === cod) && (
                  <strong>{formatPrice(method.priceMinor, money)}</strong>
                )}
              </div>
              {options.shippingMethods.some(({ id }) => !method.shippingMethodIds.includes(id)) && (
                <p>
                  {copy.paymentWith}{" "}
                  {options.shippingMethods
                    .flatMap((shipping) =>
                      method.shippingMethodIds.includes(shipping.id)
                        ? [methodName(names, "shipping", shipping.id, shipping.title)]
                        : [],
                    )
                    .join(", ")}
                </p>
              )}
            </article>
          ))}
        </div>
        {!payments.length && <p>{copy.noPayment}</p>}
        {options.paymentMethods.some((method) => method.id === "ONLINE_GATEWAY") && (
          <p>{copy.cardText}</p>
        )}
      </section>
    </div>
  );
};

export const ShippingSlot = async ({
  tariffs,
}: {
  tariffs: Promise<[PromiseSettledResult<Awaited<ReturnType<typeof readCheckoutOptions>>>]>;
}) => {
  const [[read], locale, money, dictionary] = await Promise.all([
    tariffs,
    contentLocale(),
    getMoney(),
    getDictionary(),
  ]);
  if (read.status === "rejected") {
    throw read.reason;
  }
  return (
    <ShippingOffers
      locale={locale}
      money={money}
      names={dictionary.checkout.methods}
      options={read.value}
    />
  );
};
