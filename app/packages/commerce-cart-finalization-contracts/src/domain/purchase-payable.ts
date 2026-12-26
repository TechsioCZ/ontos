import { BigDecimal, Option } from 'effect';

interface PurchaseAmounts {
  readonly amountBasis: 'GROSS' | 'NET';
  readonly checkoutNetTax: readonly { readonly exactAmount: string; readonly taxableSupplyUnitId: string }[];
  readonly goodsNetMinor: bigint;
  readonly lineCount: number;
  /** Absent only for a seller who adds no VAT. */
  readonly purchaseTaxMinor: bigint | undefined;
  readonly shippingMinor: bigint;
}

const exact = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;

/**
 * ADR-0029. Both the Checkout quote and the Order check use the same frozen owner amounts, independent of display.
 * TAX publishes the sum of the rounded combined units. With GROSS shipping only the exact NET contributions are
 * added, rounded once after summing. The remainder of published VAT is already inside the shipping charge.
 */
export const purchasePayable = ({
  amountBasis,
  checkoutNetTax,
  goodsNetMinor,
  lineCount,
  purchaseTaxMinor,
  shippingMinor,
}: PurchaseAmounts): Option.Option<{ readonly includedShippingTaxMinor: bigint; readonly payableMinor: bigint }> => {
  const vat = purchaseTaxMinor ?? 0n;
  if (goodsNetMinor < 0n || shippingMinor < 0n || vat < 0n || lineCount < 1) {
    return Option.none();
  }
  const base = goodsNetMinor + shippingMinor;
  if (amountBasis === 'NET' || purchaseTaxMinor === undefined) {
    return checkoutNetTax.length === 0
      ? Option.some({ includedShippingTaxMinor: 0n, payableMinor: base + vat })
      : Option.none();
  }
  if (
    checkoutNetTax.length !== lineCount ||
    new Set(checkoutNetTax.map((item) => item.taxableSupplyUnitId)).size !== lineCount ||
    !checkoutNetTax.every((item) => exact.test(item.exactAmount))
  ) {
    return Option.none();
  }
  const sum = BigDecimal.sumAll(checkoutNetTax.map((item) => BigDecimal.fromStringUnsafe(item.exactAmount)));
  const added = BigDecimal.scale(BigDecimal.round(sum, { mode: 'half-from-zero', scale: 2 }), 2).value;
  const includedShippingTaxMinor = vat - added;
  return includedShippingTaxMinor < 0n || includedShippingTaxMinor > shippingMinor
    ? Option.none()
    : Option.some({ includedShippingTaxMinor, payableMinor: base + added });
};
