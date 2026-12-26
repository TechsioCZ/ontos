/**
 * The customer-visible purchase terms of one open Cart revision and its chosen Delivery price (E33 #2130, #2131, #2132,
 * #2133, #2397; ADR-0029).
 *
 * Checkout prices nothing and decides no Tax. It composes the amounts the owners stated, each exactly once and in its
 * own source basis (#921): the Pricing Result before Tax (#898, #901, with every Promotion effect Pricing already
 * applied, #2131), the merchandise Tax and the customer display mode TAX verified for exactly those terms (#1958, #2284),
 * and the Delivery price with its own basis and TAX’s whole-purchase total. Only the VAT of NET amounts is added; VAT already inside a GROSS
 * amount is never added again. Nothing is rounded, converted, estimated from a rate or derived from a status.
 *
 * Terms that the owners' statements do not prove are not composed: no amount, a display mode or Tax TAX did not verify,
 * a Delivery price in another mode (#2397 forbids a second switch), another currency, or a line set that is not the
 * Cart's are all `undefined`, never a zero, an old price or a guess.
 */
import type { CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CheckoutTermsSchema } from '@app/commerce-cart-contracts/domain/checkout';
import type { CheckoutTerms } from '@app/commerce-cart-contracts/domain/checkout';
import { Option, Schema } from 'effect';

type OpenCartRead = Extract<CartCurrentRead, { readonly state: 'OPEN_CART' }>;
type DisplayMode = CheckoutTerms['displayMode'];

/** The customer-charged Delivery price the owner issued, in its own basis, with the Tax for the whole purchase. */
export interface CheckoutShippingPrice {
  readonly amount: string;
  readonly currencyCode: string;
  /** The basis of `amount`; it must be the very mode TAX verified for the goods (#2284, #2397). */
  readonly displayMode: DisplayMode;
  /** TAX rounds all supplies together. Never add two independently rounded taxes. */
  readonly purchaseTaxTotal?: string | undefined;
}

const NON_NEGATIVE_DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;

interface Decimal {
  readonly coefficient: bigint;
  readonly scale: number;
}

const parseDecimal = (value: string): Option.Option<Decimal> => {
  if (!NON_NEGATIVE_DECIMAL.test(value)) {
    return Option.none();
  }
  const [integer = '0', fraction = ''] = value.split('.');
  return Option.some({ coefficient: BigInt(`${integer}${fraction}`), scale: fraction.length });
};

const aligned = ({ coefficient, scale }: Decimal, target: number): bigint =>
  coefficient * 10n ** BigInt(target - scale);

const formatDecimal = ({ coefficient, scale }: Decimal): string => {
  if (scale === 0) {
    return coefficient.toString();
  }
  const digits = coefficient.toString().padStart(scale + 1, '0');
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
};

/** The exact sum of non-negative decimal amounts at the widest stated scale; none when any is not one. */
const exactSum = (values: readonly string[]): Option.Option<string> =>
  Option.all(values.map(parseDecimal)).pipe(
    Option.map((decimals) => {
      const scale = Math.max(0, ...decimals.map((value) => value.scale));
      return formatDecimal({ coefficient: decimals.reduce((sum, value) => sum + aligned(value, scale), 0n), scale });
    }),
  );

const sameAmount = (left: string, right: string): boolean =>
  Option.all([parseDecimal(left), parseDecimal(right)]).pipe(
    Option.exists(([first, second]) => {
      const scale = Math.max(first.scale, second.scale);
      return aligned(first, scale) === aligned(second, scale);
    }),
  );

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

/** What TAX verified for the goods of these terms: the display mode and, for a VAT-payer seller, the merchandise Tax. */
type MerchandiseTax =
  | { readonly displayMode: 'NO_TAX_ADDED' }
  | { readonly displayMode: 'GROSS' | 'NET'; readonly tax: string };

/** The merchandise Tax TAX verified, when it agrees with the display mode TAX stated with it. */
const merchandiseTaxOf = ({ currencyCode, displayMode, tax }: AmountsRead): Option.Option<MerchandiseTax> => {
  if (displayMode === undefined || tax === undefined) {
    return Option.none();
  }
  if (tax.kind === 'SELLER_NOT_VAT_PAYER') {
    // A seller who is no VAT payer adds no Tax and claims no 0 % rate (ADR-0029 Q02).
    return displayMode === 'NO_TAX_ADDED' ? Option.some({ displayMode }) : Option.none();
  }
  return displayMode !== 'NO_TAX_ADDED' && tax.currencyCode === currencyCode
    ? Option.some({ displayMode, tax: tax.amount })
    : Option.none();
};

type Totals = Pick<CheckoutTerms, 'goods' | 'payable' | 'tax'>;

/** Goods, Tax and payable for one display mode, each owner amount added exactly once (#921, ADR-0029). */
const totalsOf = (
  merchandise: MerchandiseTax,
  preTaxGoods: string,
  shipping: CheckoutShippingPrice,
): Option.Option<Totals> => {
  if (merchandise.displayMode === 'NO_TAX_ADDED') {
    // No Tax exists: a Delivery Tax stated for a seller who is no VAT payer contradicts TAX and proves nothing.
    return shipping.purchaseTaxTotal === undefined
      ? exactSum([preTaxGoods, shipping.amount]).pipe(Option.map((payable) => ({ goods: preTaxGoods, payable })))
      : Option.none();
  }
  const purchaseTax = Option.fromUndefinedOr(shipping.purchaseTaxTotal);
  if (merchandise.displayMode === 'NET') {
    // Every amount is NET: the VAT added is the Tax of the goods and of the Delivery, each once.
    return purchaseTax.pipe(
      Option.flatMap((tax) =>
        exactSum([preTaxGoods, shipping.amount, tax]).pipe(
          Option.map((payable) => ({ goods: preTaxGoods, payable, tax })),
        ),
      ),
    );
  }
  // GROSS: the goods are TAX's own GROSS, the NET lines plus their Tax; the GROSS Delivery price already holds its VAT.
  return exactSum([preTaxGoods, merchandise.tax]).pipe(
    Option.flatMap((goods) =>
      exactSum([goods, shipping.amount]).pipe(
        Option.map((payable): Totals =>
          Option.match(purchaseTax, {
            onNone: () => ({ goods, payable }),
            onSome: (contained) => ({ goods, payable, tax: contained }),
          }),
        ),
      ),
    ),
  );
};

const isCheckoutTerms = Schema.is(CheckoutTermsSchema);

const shippingIsDecimal = ({ amount, purchaseTaxTotal }: CheckoutShippingPrice): boolean =>
  Option.isSome(parseDecimal(amount)) &&
  (purchaseTaxTotal === undefined || Option.isSome(parseDecimal(purchaseTaxTotal)));

const termsOf = (cart: OpenCartRead, shipping: CheckoutShippingPrice): Option.Option<CheckoutTerms> => {
  const { amounts } = cart;
  if (amounts === undefined || shipping.currencyCode !== amounts.currencyCode || !shippingIsDecimal(shipping)) {
    return Option.none();
  }
  return Option.all({ lines: linesOf(cart, amounts.lines), merchandise: merchandiseTaxOf(amounts) }).pipe(
    Option.flatMap(({ lines, merchandise }) => {
      // Pricing's own algebra: the published lines sum exactly to its pre-Tax total; anything else is not its statement.
      const balanced = exactSum(lines.map(({ amount }) => amount)).pipe(
        Option.exists((sum) => sameAmount(sum, amounts.total)),
      );
      if (!balanced || shipping.displayMode !== merchandise.displayMode) {
        return Option.none();
      }
      return totalsOf(merchandise, amounts.total, shipping).pipe(
        Option.map((totals): CheckoutTerms => ({
          currencyCode: amounts.currencyCode,
          displayMode: merchandise.displayMode,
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
