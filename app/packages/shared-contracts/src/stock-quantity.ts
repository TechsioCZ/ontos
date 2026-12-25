import { Schema } from 'effect';

const STOCK_QUANTITY_PRECISION = 38;
const STOCK_QUANTITY_SCALE = 9;
const STOCK_QUANTITY_INTEGER_DIGITS = STOCK_QUANTITY_PRECISION - STOCK_QUANTITY_SCALE;
const canonicalDecimalPattern = /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/u;

export const ExactStockQuantityAmountSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (!canonicalDecimalPattern.test(value)) {
      return 'Stock Quantity must be a canonical non-negative decimal without exponent, sign, leading zero, or trailing fractional zero';
    }
    const [integer = '', fraction = ''] = value.split('.');
    return integer.length <= STOCK_QUANTITY_INTEGER_DIGITS && fraction.length <= STOCK_QUANTITY_SCALE
      ? undefined
      : `Stock Quantity must fit numeric(${STOCK_QUANTITY_PRECISION}, ${STOCK_QUANTITY_SCALE})`;
  }),
).pipe(Schema.brand('ExactStockQuantityAmount'));
