import type { CzVatClassificationCode } from '@app/shared-contracts/cz-vat-classifications';
import { DateTime, Option, Schema } from 'effect';
import type { InvoiceLine, InvoiceLineSchema } from '../apis/records.ts';
import type { VatChoices } from '../apis/vat-choices.ts';
import { computeInvoiceTotals } from './invoice-totals.ts';
import { lineVatIssue, lineVatOf } from './line-vat.ts';
import type { InvoiceDirection, LineVatChoice } from './line-vat.ts';

/** Payment terms offered on a new invoice, in calendar days after the issue date. */
export const PAYMENT_TERM_DAYS = [7, 14, 30] as const;
export type PaymentTermDays = (typeof PAYMENT_TERM_DAYS)[number];

export const DraftLineKindSchema = Schema.Literals(['free', 'product']);
export type DraftLineKind = typeof DraftLineKindSchema.Type;

/**
 * One line on the create form. A product line carries a snapshot of the catalog product taken when it is
 * picked; a free line is typed by hand. Both end up as the same stored `InvoiceLine`.
 */
export const DraftDiscountKindSchema = Schema.Literals(['AMOUNT', 'NONE', 'PERCENT']);
export type DraftDiscountKind = typeof DraftDiscountKindSchema.Type;

export interface DraftLine {
  readonly description: string;
  /** Raw typed discount text, so a half-typed "10," stays visible. */
  readonly discountInput?: string;
  /** Approved discount: NONE, a whole percentage, or a fixed amount in CZK; the reason is required with it. */
  readonly discountKind?: DraftDiscountKind;
  readonly discountReason?: string;
  /** PERCENT: whole percent 1–100; AMOUNT: CZK (two decimals). */
  readonly discountValue?: number;
  readonly key: string;
  readonly kind: DraftLineKind;
  /** Price-list item the free line was filled from. */
  readonly priceListItemId?: string | null;
  readonly productId: string | null;
  readonly quantity: number;
  readonly unitPriceMinor: number;
  /** The line's VAT: a Tax classification (its rate comes from Tax at the issue date), a treatment, or a stored rate. */
  readonly vat: LineVatChoice;
}

export const DraftLineIssueSchema = Schema.Literals([
  'amount',
  'description',
  'discount',
  'price',
  'product',
  'quantity',
  'vat',
]);
export type DraftLineIssue = typeof DraftLineIssueSchema.Type;

/** Largest quantity the stored invoice line accepts (`InvoiceLineSchema`). */
export const MAX_LINE_QUANTITY = 1_000_000;

export const newDraftLine = (key: string, kind: DraftLineKind, vat: LineVatChoice): DraftLine => ({
  description: '',
  key,
  kind,
  productId: null,
  quantity: 1,
  unitPriceMinor: 0,
  vat,
});

/**
 * Copies the product name, current net price and VAT classification into the line; later catalog changes do not
 * reach it. The rate is the one Tax gives the classification at the issue date (a company that is not a VAT payer
 * invoices it with the non-payer treatment). A product without a classification (never on a staff read) keeps the
 * line's VAT as it was.
 */
export const withProductSnapshot = (
  line: DraftLine,
  product: {
    readonly currentPriceMinor: number;
    readonly id: string;
    readonly name: string;
    readonly taxClassificationCode?: CzVatClassificationCode | undefined;
  },
): DraftLine => ({
  ...line,
  description: product.name,
  productId: product.id,
  unitPriceMinor: product.currentPriceMinor,
  vat:
    product.taxClassificationCode === undefined
      ? line.vat
      : { code: product.taxClassificationCode, kind: 'classification' },
});

/** Form amounts are entered in CZK and stored in minor units (haléře). */
export const czkToMinor = (czk: number): number => Math.round(czk * 100);

/** The stored discount of a draft line, or undefined for none (or an incomplete one, which `lineIssue` flags). */
export const draftLineDiscount = (line: DraftLine): InvoiceLine['discount'] => {
  const kind = line.discountKind ?? 'NONE';
  const value = line.discountValue ?? Number.NaN;
  const reason = (line.discountReason ?? '').trim();
  if (kind === 'NONE' || !Number.isFinite(value) || value <= 0 || reason === '') {
    return undefined;
  }
  return { kind, reason, value: kind === 'PERCENT' ? Math.round(value) : czkToMinor(value) };
};

type EncodedInvoiceLine = typeof InvoiceLineSchema.Encoded;
type MutableInvoiceLine = { -readonly [Key in keyof EncodedInvoiceLine]: EncodedInvoiceLine[Key] };

/**
 * The stored line, with the rate and revision Tax publishes in `choices`. Undefined while the line's classification
 * has no rate there (Tax has not answered, or publishes none for that date).
 */
export const toInvoiceLine = (line: DraftLine, choices: VatChoices | undefined): EncodedInvoiceLine | undefined => {
  const vat = lineVatOf(line.vat, choices);
  if (vat === undefined) {
    return undefined;
  }
  const discount = draftLineDiscount(line);
  // `vat` holds exactly the VAT fields the line stores: a rate, plus a classification and revision or a treatment.
  const invoiceLine: MutableInvoiceLine = {
    ...vat,
    description: line.description.trim(),
    quantity: line.quantity,
    unitPriceMinor: line.unitPriceMinor,
  };
  if (discount !== undefined) {
    invoiceLine.discount = discount;
  }
  if (line.kind === 'free' && line.priceListItemId !== undefined && line.priceListItemId !== null) {
    invoiceLine.priceListItemId = line.priceListItemId;
  }
  if (line.kind === 'product' && line.productId !== null) {
    return { ...invoiceLine, productId: line.productId };
  }
  return invoiceLine;
};

/** Every line as stored, or undefined while one of them has no VAT Tax publishes. */
export const storedLinesOf = (
  lines: readonly DraftLine[],
  choices: VatChoices | undefined,
): readonly EncodedInvoiceLine[] | undefined => {
  const stored = lines.flatMap((line) => {
    const invoiceLine = toInvoiceLine(line, choices);
    return invoiceLine === undefined ? [] : [invoiceLine];
  });
  return stored.length === lines.length ? stored : undefined;
};

/** Whether the line's amount leaves the stored money range; the range does not depend on the rate. */
const amountOutOfRange = (line: DraftLine): boolean => {
  const amounts = { quantity: line.quantity, unitPriceMinor: line.unitPriceMinor, vatRate: 0 };
  const discount = draftLineDiscount(line);
  return computeInvoiceTotals([discount === undefined ? amounts : { ...amounts, discount }]) === undefined;
};

/**
 * A problem with a typed number on the line: quantity, price, or a line amount past the money range. Unlike a
 * missing product or description, it is never the state of a fresh line, so the form shows it while typing.
 */
export const lineValueIssue = (line: DraftLine): DraftLineIssue | undefined => {
  if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_LINE_QUANTITY) {
    return 'quantity';
  }
  if (!Number.isSafeInteger(line.unitPriceMinor) || line.unitPriceMinor < 0) {
    return 'price';
  }
  if ((line.discountKind ?? 'NONE') !== 'NONE') {
    const value = line.discountValue ?? Number.NaN;
    const percentInvalid = line.discountKind === 'PERCENT' && (!Number.isInteger(value) || value < 1 || value > 100);
    const amountInvalid =
      line.discountKind === 'AMOUNT' &&
      (!Number.isFinite(value) || value <= 0 || czkToMinor(value) > line.quantity * line.unitPriceMinor);
    if (percentInvalid || amountInvalid || (line.discountReason ?? '').trim() === '') {
      return 'discount';
    }
  }
  // A valid quantity times a large price can pass the stored money range, which would total as 0 Kč.
  return amountOutOfRange(line) ? 'amount' : undefined;
};

/**
 * Whether the line's VAT can be stored as the server checks it: Tax must publish a rate for its classification, and
 * the classification or treatment must suit the direction and the company's VAT regime. An older rate without a
 * classification cannot be chosen for a new line.
 */
export const lineVatProblem = (
  line: Pick<DraftLine, 'vat'>,
  choices: VatChoices | undefined,
  direction: InvoiceDirection,
): boolean => {
  const stored = lineVatOf(line.vat, choices);
  return stored === undefined || (choices !== undefined && lineVatIssue(stored, choices, direction) !== undefined);
};

export const lineIssue = (
  line: DraftLine,
  choices: VatChoices | undefined,
  direction: InvoiceDirection,
): DraftLineIssue | undefined => {
  if (line.kind === 'product' && line.productId === null) {
    return 'product';
  }
  if (line.kind === 'free' && line.description.trim() === '') {
    return 'description';
  }
  return lineValueIssue(line) ?? (lineVatProblem(line, choices, direction) ? 'vat' : undefined);
};

export interface DraftTotals {
  readonly subtotalMinor: number;
  readonly totalMinor: number;
  readonly vatMinor: number;
}

/**
 * Totals of the complete lines, using the same arithmetic the backend stores on create. Returns `undefined` when
 * the lines together pass the money range, so the form flags the sum instead of showing 0 Kč.
 */
export const draftTotals = (
  lines: readonly DraftLine[],
  choices: VatChoices | undefined,
  direction: InvoiceDirection,
): DraftTotals | undefined => {
  const totals = computeInvoiceTotals(
    lines.flatMap((line) => {
      const stored = lineIssue(line, choices, direction) === undefined ? toInvoiceLine(line, choices) : undefined;
      return stored === undefined ? [] : [stored];
    }),
  );
  return totals === undefined
    ? undefined
    : { subtotalMinor: totals.subtotalMinor, totalMinor: totals.totalMinor, vatMinor: totals.vatMinor };
};

/**
 * Calendar date `days` after an ISO date (`YYYY-MM-DD`), computed as the backend computes due dates.
 * Returns `undefined` for a date that does not parse, such as a half-typed year from a date input.
 */
export const addCalendarDays = (isoDate: string, days: number): string | undefined =>
  DateTime.make(`${isoDate}T00:00:00.000Z`).pipe(
    Option.map((date) => date.pipe(DateTime.add({ days }), DateTime.formatIsoDateUtc)),
    Option.getOrUndefined,
  );

/** Years an issue date may fall in; a mistyped year such as 0001 is rejected instead of producing a 1900s due date. */
const ISSUE_DATE_YEARS = { max: 2100, min: 2000 } as const;

/** A parseable calendar date in the accepted issue-date years. */
export const isPlausibleIssueDate = (isoDate: string): boolean => {
  const year = Number(isoDate.slice(0, 4));
  return year >= ISSUE_DATE_YEARS.min && year <= ISSUE_DATE_YEARS.max && addCalendarDays(isoDate, 0) !== undefined;
};
