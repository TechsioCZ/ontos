import { contentLocale } from "@/content/locale";
import { shippingCopy } from "@/content/pages";
import { readCheckoutOptions } from "@/ontos/checkout-options";
import { formatPrice } from "@/lib/format";
import { getDictionary, getMoney } from "@/ontos/active-market";
import { methodName } from "@/features/checkout/method-name";

export const ShippingSlot = async () => {
  const [locale, options, money, dictionary] = await Promise.all([
    contentLocale(),
    readCheckoutOptions(),
    getMoney(),
    getDictionary(),
  ]);
  const copy = shippingCopy[locale];
  const names = dictionary.checkout.methods;
  return (
    <div className="sf-shipping-layout">
      <section aria-labelledby="shipping-methods-title">
        <h2 id="shipping-methods-title">{copy.methodsHeading}</h2>
        <div className="sf-option-list">
          {options.shippingMethods.map((method) => (
            <article key={method.id}>
              <div className="sf-option-list__heading">
                <h3>{methodName(names, "shipping", method.id, method.title)}</h3>
                <strong>{formatPrice(method.priceMinor, money)}</strong>
              </div>
            </article>
          ))}
        </div>
        {!options.shippingMethods.length && <p>{copy.noMethods}</p>}
      </section>
      <section aria-labelledby="payment-methods-title">
        <h2 id="payment-methods-title">{copy.paymentHeading}</h2>
        <div className="sf-option-list">
          {options.paymentMethods.map((method) => (
            <article key={method.id}>
              <div className="sf-option-list__heading">
                <h3>{methodName(names, "payment", method.id, method.title)}</h3>
                {method.priceMinor > 0 && <strong>{formatPrice(method.priceMinor, money)}</strong>}
              </div>
              {method.shippingMethodIds.length < options.shippingMethods.length && (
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
        {!options.paymentMethods.length && <p>{copy.noPayment}</p>}
        {options.paymentMethods.some((method) => method.id === "ONLINE_GATEWAY") && (
          <p>{copy.cardText}</p>
        )}
      </section>
    </div>
  );
};
