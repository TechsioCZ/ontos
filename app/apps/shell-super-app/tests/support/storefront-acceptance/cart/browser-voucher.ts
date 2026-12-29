import { storefrontProblemCatalogue } from '@app/commerce-storefront-api-contracts/error-catalogue';
import type { StorefrontCartReadResponse } from '@app/commerce-storefront-api-contracts/carts';
import { Result, Schema } from 'effect';

// The seeded B2C unit is 100 CZK before 21% VAT. The 10% benefit is a saving on the gross price,
// already reflected in both the line and the taxable goods. It must not be subtracted a second time.
const original = {
  basis: 'NONE',
  discount: 'NONE',
  gross: '121.00',
  line: '100.00',
  net: '100.00',
  quantity: '1',
  tax: '21.00',
};
const applied = {
  basis: 'GROSS',
  discount: '12.10',
  gross: '108.90',
  line: '90.00',
  net: '90.00',
  quantity: '1',
  tax: '18.90',
};
const doubled = {
  basis: 'GROSS',
  discount: '24.20',
  gross: '217.80',
  line: '180.00',
  net: '180.00',
  quantity: '2',
  tax: '37.80',
};

export const voucherVisits = {
  'voucher.code': { apply: applied, before: original, refuse: applied, reload: applied },
  'voucher.return': { double: doubled, remove: original, reopen: original, restore: applied, resume: applied },
};
export const voucherAmounts = { ...voucherVisits['voucher.code'], ...voucherVisits['voucher.return'] };
export type VoucherStep = keyof typeof voucherAmounts;
export const voucherCode = 'JARO-2027';
export const unknownVoucherCode = 'NEPLATNY-2027';

export const expectedReply = (step: VoucherStep) => {
  if (step === 'refuse') {
    return { code: 'ACTION_INVALID_INPUT', refusal: 'NONE', status: 422 };
  }
  if (step === 'reload' || step === 'resume' || step === 'reopen') {
    return { code: 'OPEN_CART', refusal: 'NONE', status: 200 };
  }
  return { code: step === 'before' ? 'CREATED' : 'UPDATED', refusal: 'NONE', status: 200 };
};

const answer = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      outcome: Schema.optionalKey(Schema.Literals(['CREATED', 'UPDATED', 'CONFIRMED', 'REMOVED', 'EMPTIED'])),
      refusal: Schema.optionalKey(Schema.String),
      state: Schema.optionalKey(Schema.Literals(['OPEN_CART', 'CART_EXPIRED', 'NO_OPEN_CART'])),
    }),
  ),
);

const refusals = new Set([
  'VOUCHER_BASIS_MISSING',
  'PRICE_TERMS_CHANGED',
  'QUANTITY_NORMALIZATION_REQUIRED',
  'QUANTITY_NOT_PERMITTED',
  'PRODUCT_NOT_PURCHASABLE',
]);

/** Never quote a body or accept a string merely because it looks like a code. */
export const voucherReply = (status: number, body: string) => {
  const decoded = Result.getOrUndefined(answer(body));
  const problem = decoded?.code;
  const problemCode = problem !== undefined && Object.hasOwn(storefrontProblemCatalogue, problem) ? problem : 'UNKNOWN';
  const code = problem === undefined ? (decoded?.outcome ?? decoded?.state ?? 'UNKNOWN') : problemCode;
  const refusal = decoded?.refusal;
  return {
    code,
    refusal: refusal !== undefined && !refusals.has(refusal) ? 'UNKNOWN' : (refusal ?? 'NONE'),
    status,
  };
};

// Accept a different scale only for trailing zeroes. A fractional haléř is not a rounding tolerance.
const decimal = (value: string | undefined) => {
  const match = /^(?<whole>\d{1,3})(?:\.(?<part>\d{1,2})0*)?$/u.exec(value ?? '')?.groups;
  return match === undefined ? 'INVALID' : `${match['whole']}.${(match['part'] ?? '').padEnd(2, '0')}`;
};
const czk = (value: string | undefined) => {
  const match = /^(?<amount>\d{1,3},\d{2}0*) Kč$/u.exec((value ?? '').replaceAll(/[\u00A0\u202F]/gu, ' '));
  return decimal(match?.groups?.['amount']?.replace(',', '.'));
};

const basisByLabel = new Map([
  ['Sleva s DPH (již započtena)', 'GROSS'],
  ['Sleva bez DPH (již započtena)', 'NET_TAX_EXCLUSIVE'],
]);

/** Only paired, visible terms and values in the Cart totals can prove prices. A page-wide word cannot. */
export const voucherScreen = (
  step: VoucherStep,
  labels: readonly string[],
  values: readonly string[],
  lines: readonly string[],
  quantity: string,
) => {
  const value = (label: string) => czk(values[labels.indexOf(label)]);
  const label = labels.find((name) => /^(?:Sleva|Voucher)/u.test(name));
  const money = {
    basis: label === undefined ? 'NONE' : (basisByLabel.get(label) ?? 'UNKNOWN'),
    discount: label === undefined ? 'NONE' : value(label),
    gross: value('Cena s DPH (bez dopravy)'),
    line:
      lines.length === 1 && lines[0]?.startsWith('Částka: ') === true
        ? czk(lines[0].slice('Částka: '.length))
        : 'INVALID',
    net: value('Zboží před daní'),
    quantity: ['1', '2'].includes(quantity) ? quantity : 'INVALID',
    tax: value('Daň'),
  };
  const rows =
    labels.length === values.length && labels.includes('Doprava') && labels.length === (label === undefined ? 4 : 5);
  const expected: Readonly<Record<string, string>> = voucherAmounts[step];
  const mismatch = Object.entries(money)
    .filter(([key, amount]) => expected[key] !== amount)
    .map(([key]) => key);
  if (!rows) {
    mismatch.push('rows');
  }
  return { mismatch, money };
};

type OpenCart = Extract<StorefrontCartReadResponse, { state: 'OPEN_CART' }>;

const voucherOfRead = (read: OpenCart, expected: typeof original) => {
  const voucher = read.amounts?.voucher;
  const held = read.choices?.vouchers?.cartVoucherId !== undefined;
  const discount = voucher?.kind === 'APPLIED' ? voucher.discount : undefined;
  return {
    basis: (discount?.amountBasis ?? 'NONE') === expected.basis,
    discount:
      expected.discount === 'NONE'
        ? voucher === undefined && !held
        : held && discount?.currencyCode === 'CZK' && decimal(discount.amount) === expected.discount,
  };
};

/** Independent of the page: the Guest holds the choice and D24 states the post-discount net, tax and gross benefit. */
export const voucherReadMismatch = (step: VoucherStep, read: OpenCart) => {
  const { amounts, lines } = read;
  const expected = voucherAmounts[step];
  const tax = amounts?.tax;
  const checks = {
    ...voucherOfRead(read, expected),
    currency: amounts?.currencyCode === 'CZK' && amounts.displayMode === 'GROSS',
    line:
      amounts?.lines.length === 1 &&
      amounts.lines[0]?.lineId === lines[0]?.lineId &&
      decimal(amounts.lines[0]?.amount) === expected.line,
    net: decimal(amounts?.total) === expected.net,
    quantity: lines.length === 1 && lines[0]?.quantity.amount === expected.quantity,
    ready: read.readiness.state === 'READY' && read.readiness.blockers.length === 0,
    tax: tax?.kind === 'TAX_AMOUNT' && tax.currencyCode === 'CZK' && decimal(tax.amount) === expected.tax,
  };
  return Object.entries(checks)
    .filter(([, verified]) => !verified)
    .map(([field]) => field);
};
