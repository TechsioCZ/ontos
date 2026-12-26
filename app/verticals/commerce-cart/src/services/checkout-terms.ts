/**
 * The customer-visible purchase terms of one open Cart revision and its chosen Delivery price (E33 #2130, #2131, #2132,
 * #2133, #2397; ADR-0029).
 *
 * Checkout prices nothing and decides no Tax. It composes the amounts the owners stated, each exactly once and in its
 * own source basis (#921): the Pricing Result before Tax (#898, #901, with every Promotion effect Pricing already
 * applied, #2131), the merchandise Tax and the customer display mode TAX verified for exactly those terms (#1958, #2284),
 * and the Delivery price with its own source basis and TAX’s whole-purchase total. The shared payable rule uses
 * separately rounded shipping VAT and preserves the published merchandise VAT independently of delivery.
 *
 * Terms that the owners' statements do not prove are not composed: no amount, a display mode or Tax TAX did not verify,
 * a Delivery price in another mode (#2397 forbids a second switch), another currency, or a line set that is not the
 * Cart's are all `undefined`, never a zero, an old price or a guess.
 */
import type { CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CheckoutTermsSchema } from '@app/commerce-cart-contracts/domain/checkout';
import type { CheckoutTerms } from '@app/commerce-cart-contracts/domain/checkout';
import { purchasePayable } from '@app/commerce-cart-finalization-contracts/domain/purchase-payable';
import { decimalSumEquals } from '@app/pricing-contracts/domain/exact-decimal';
import { Option, Schema } from 'effect';
import type { CheckoutPurchaseTax } from './checkout-choices-owners.ts';

type OpenCartRead = Extract<CartCurrentRead, { readonly state: 'OPEN_CART' }>;
type DisplayMode = CheckoutTerms['displayMode'];

/** The customer-charged Delivery price the owner issued, in its own basis, with the Tax for the whole purchase. */
export interface CheckoutShippingPrice {
  readonly amount: string;
  readonly amountBasis: 'NET' | 'GROSS';
  readonly checkoutNetTax?: CheckoutPurchaseTax['checkoutNetTax'];
  readonly currencyCode: string;
  /** The basis of `amount`; it must be the very mode TAX verified for the goods (#2284, #2397). */
  readonly displayMode: DisplayMode;
  /** TAX publishes the VAT for the complete purchase, including Delivery. */
  readonly purchaseTaxTotal?: string | undefined;
  readonly shippingTax?: string;
  /** Delivery's original charge, before display conversion. */
  readonly sourceAmount: string;
}

const NON_NEGATIVE_DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;

/** Only published whole hellers are money. Higher precision is reserved for exact TAX contributions. */
const minorOf = (amount: string): Option.Option<bigint> => {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/u.test(amount)) {
    return Option.none();
  }
  const [whole, fraction = ''] = amount.split('.');
  return Option.some(BigInt(`${whole}${fraction.padEnd(2, '0')}`));
};

type AmountsRead = NonNullable<OpenCartRead['amounts']>;

/**
 * Every held occurrence with exactly its priced line, in the Cart's order. The quantity and unit are the Catalog
 * preparation Pricing priced (#1949), never the customer's request; an occurrence without one has no proven quantity.
 * The line amount is Pricing's published pre-Tax value of the whole line, never a unit price (#2133 F1).
 */
const linesOf = (cart: OpenCartRead, lines: AmountsRead['lines']): Option.Option<CheckoutTerms['lines']> => {
  const priced = new Map(lines.map((line) => [line.occurrenceId, line.amount] as const));
  if (cart.occurrences.length === 0 || priced.size !== lines.length || priced.size !== cart.occurrences.length) {
    return Option.none();
  }
  return Option.all(
    cart.occurrences.map(({ occurrenceId, preparation }) =>
      Option.all({
        amount: Option.fromUndefinedOr(priced.get(occurrenceId)),
        prepared: Option.fromUndefinedOr(preparation),
      }).pipe(
        Option.map(({ amount, prepared }) => ({
          amount,
          occurrenceId,
          quantity: prepared.resultingAmount,
          unitId: prepared.unitRef.resourceId,
        })),
      ),
    ),
  );
};

const verifiedMode = ({ currencyCode, displayMode, tax }: AmountsRead): DisplayMode | undefined => {
  if (tax === undefined || displayMode === undefined) {
    return undefined;
  }
  if (tax.kind === 'SELLER_NOT_VAT_PAYER') {
    return displayMode === 'NO_TAX_ADDED' ? displayMode : undefined;
  }
  return displayMode !== 'NO_TAX_ADDED' && tax.currencyCode === currencyCode && NON_NEGATIVE_DECIMAL.test(tax.amount)
    ? displayMode
    : undefined;
};

type Totals = Pick<CheckoutTerms, 'goods' | 'payable' | 'tax'>;

const displayAmount = (minor: bigint, preserveFraction: boolean) => {
  if (!preserveFraction && minor % 100n === 0n) {
    return (minor / 100n).toString();
  }
  const digits = minor.toString().padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
};

/** Display is a projection of the payable. It must reconcile with the source charge in the mode TAX verified. */
const totalsOf = (
  goodsNet: string,
  lineCount: number,
  merchandiseTax: string | undefined,
  shipping: CheckoutShippingPrice,
): Option.Option<Totals> => {
  const { amount, amountBasis, displayMode, purchaseTaxTotal: tax, sourceAmount } = shipping;
  if (
    (displayMode === 'NO_TAX_ADDED') !== (tax === undefined) ||
    (shipping.shippingTax === undefined) !== (tax === undefined)
  ) {
    return Option.none();
  }
  const amounts = Option.all({
    goodsNetMinor: minorOf(goodsNet),
    goodsVat: minorOf(merchandiseTax ?? '0'),
    shippingMinor: minorOf(sourceAmount),
    shippingVat: minorOf(shipping.shippingTax ?? '0'),
    shown: minorOf(amount),
    vat: minorOf(tax ?? '0'),
  });
  if (Option.isNone(amounts)) {
    return Option.none();
  }
  const { goodsNetMinor, goodsVat, shippingMinor, shippingVat, shown, vat } = amounts.value;
  if (goodsVat + shippingVat !== vat) {
    return Option.none();
  }
  const total = purchasePayable({
    amountBasis,
    checkoutNetTax: shipping.checkoutNetTax ?? [],
    goodsNetMinor,
    lineCount,
    purchaseTaxMinor: tax === undefined ? undefined : vat,
    roundingRevision: 2,
    shippingMinor,
    shippingTaxMinor: tax === undefined ? undefined : shippingVat,
  });
  if (Option.isNone(total)) {
    return Option.none();
  }
  const { includedShippingTaxMinor, payableMinor } = total.value;
  const payable = displayAmount(payableMinor, goodsNet.includes('.') || amount.includes('.'));
  if (displayMode !== 'GROSS') {
    if (shown !== shippingMinor - includedShippingTaxMinor) {
      return Option.none();
    }
    return Option.some(tax === undefined ? { goods: goodsNet, payable } : { goods: goodsNet, payable, tax });
  }
  const goodsMinor = payableMinor - shown;
  if (
    shown !== (amountBasis === 'GROSS' ? shippingMinor : shippingMinor + shippingVat) ||
    goodsMinor !== goodsNetMinor + goodsVat ||
    tax === undefined
  ) {
    return Option.none();
  }
  return Option.some({ goods: displayAmount(goodsMinor, goodsNet.includes('.')), payable, tax });
};

const isCheckoutTerms = Schema.is(CheckoutTermsSchema);

const termsOf = (cart: OpenCartRead, shipping: CheckoutShippingPrice): Option.Option<CheckoutTerms> => {
  const { amounts } = cart;
  if (amounts === undefined || shipping.currencyCode !== amounts.currencyCode) {
    return Option.none();
  }
  const displayMode = verifiedMode(amounts);
  if (displayMode === undefined || displayMode !== shipping.displayMode) {
    return Option.none();
  }
  return linesOf(cart, amounts.lines).pipe(
    Option.flatMap((lines) => {
      // Pricing's own algebra: the published lines sum exactly to its pre-Tax total; anything else is not its statement.
      const lineAmounts = lines.map(({ amount }) => amount);
      const balanced =
        NON_NEGATIVE_DECIMAL.test(amounts.total) &&
        lineAmounts.every((amount) => NON_NEGATIVE_DECIMAL.test(amount)) &&
        decimalSumEquals(amounts.total, lineAmounts);
      if (!balanced) {
        return Option.none();
      }
      const merchandiseTax = amounts.tax?.kind === 'TAX_AMOUNT' ? amounts.tax.amount : undefined;
      return totalsOf(amounts.total, lines.length, merchandiseTax, shipping).pipe(
        Option.map((totals): CheckoutTerms => ({
          currencyCode: amounts.currencyCode,
          displayMode,
          lines,
          shipping: shipping.amount,
          ...totals,
        })),
        Option.filter(isCheckoutTerms),
      );
    }),
  );
};

/**
 * The exact terms of this open Cart revision with the chosen Delivery price, or `undefined` when the owners' statements
 * do not prove them. The caller then reports the terms unavailable and lets nothing be submitted.
 */
export const composeCheckoutTerms = (cart: OpenCartRead, shipping: CheckoutShippingPrice): CheckoutTerms | undefined =>
  Option.getOrUndefined(termsOf(cart, shipping));
