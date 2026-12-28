import { BigDecimal, Option } from 'effect';

interface PurchaseAmounts {
  readonly amountBasis: 'GROSS' | 'NET';
  readonly checkoutNetTax: readonly { readonly exactAmount: string; readonly taxableSupplyUnitId: string }[];
  readonly goodsNetMinor: bigint;
  readonly lineCount: number;
  /** Absent only for a seller who adds no VAT. */
  readonly purchaseTaxMinor: bigint | undefined;
  /** Only retained orders can supply revision 1. Its historical VAT split must remain reproducible. */
  readonly roundingRevision: number;
  readonly shippingMinor: bigint;
  readonly shippingTaxMinor: bigint | undefined;
}

const exact = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;

const roundMinor = (value: BigDecimal.BigDecimal) =>
  BigDecimal.scale(BigDecimal.round(value, { mode: 'half-from-zero', scale: 2 }), 2).value;

const validShippingTax = ({
  purchaseTaxMinor,
  roundingRevision,
  shippingMinor,
  shippingTaxMinor,
}: Pick<PurchaseAmounts, 'purchaseTaxMinor' | 'roundingRevision' | 'shippingMinor' | 'shippingTaxMinor'>) => {
  if (roundingRevision !== 1 && roundingRevision !== 2) {
    return false;
  }
  if (roundingRevision === 2 && purchaseTaxMinor !== undefined) {
    if (
      shippingTaxMinor === undefined ||
      shippingTaxMinor < 0n ||
      shippingTaxMinor > purchaseTaxMinor ||
      (shippingMinor === 0n && shippingTaxMinor !== 0n)
    ) {
      return false;
    }
  } else if (shippingTaxMinor !== undefined) {
    return false;
  }
  return true;
};

/**
 * ADR-0029. Both the Checkout quote and the Order check use the same frozen owner amounts, independent of display.
 * TAX supplies the rounded shipping VAT. It enters the payable once, already included for a GROSS charge.
 * Exact merchandise contributions are evidence for reconciliation. They never redefine the shipping VAT.
 */
export const purchasePayable = ({
  amountBasis,
  checkoutNetTax,
  goodsNetMinor,
  lineCount,
  purchaseTaxMinor,
  roundingRevision,
  shippingMinor,
  shippingTaxMinor,
}: PurchaseAmounts): Option.Option<{ readonly includedShippingTaxMinor: bigint; readonly payableMinor: bigint }> => {
  const vat = purchaseTaxMinor ?? 0n;
  if (goodsNetMinor < 0n || shippingMinor < 0n || vat < 0n || lineCount < 1) {
    return Option.none();
  }
  if (!validShippingTax({ purchaseTaxMinor, roundingRevision, shippingMinor, shippingTaxMinor })) {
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
  const exactAmounts = checkoutNetTax.map((item) => BigDecimal.fromStringUnsafe(item.exactAmount));
  if (roundingRevision === 1) {
    const added = roundMinor(BigDecimal.sumAll(exactAmounts));
    const included = vat - added;
    return included < 0n || included > shippingMinor
      ? Option.none()
      : Option.some({ includedShippingTaxMinor: included, payableMinor: base + added });
  }
  const goodsVat = exactAmounts.reduce((sum, item) => sum + roundMinor(item), 0n);
  if (shippingTaxMinor === undefined || shippingTaxMinor > shippingMinor || goodsVat + shippingTaxMinor !== vat) {
    return Option.none();
  }
  return Option.some({ includedShippingTaxMinor: shippingTaxMinor, payableMinor: base + vat - shippingTaxMinor });
};
