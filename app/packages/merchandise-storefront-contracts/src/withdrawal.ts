/**
 * Storefront withdrawal from a consumer contract (AKROS #2468): the declaration the customer confirms, the statutory
 * deadline evaluation and the records exchanged by the storefront, the Storefront API edge and Merchandise.
 */
import { CalendarDateSchema } from '@app/shared-contracts';
import { DateTime, Schema } from 'effect';
import { OrderIdSchema } from './domain/merchandise-model.ts';

type CalendarDate = typeof CalendarDateSchema.Type;

export const WithdrawalRequestIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('WithdrawalRequestId'));
export const WithdrawalIdSchema = Schema.String.pipe(Schema.brand('WithdrawalId'));

export const WITHDRAWAL_PERIOD_DAYS = 14;
export const WITHDRAWAL_EXTENSION_YEARS = 1;

export const WITHDRAWAL_INFO_TEXT =
  'Prostřednictvím tohoto formuláře můžete odstoupit od kupní smlouvy uzavřené v našem e-shopu. Lhůta pro odstoupení u běžného zboží činí 14 dnů od jeho převzetí. Důvod odstoupení nemusíte uvádět.';

export const WITHDRAWAL_DECLARATION_SENTENCE =
  'Tímto odstupuji od kupní smlouvy vztahující se k výše uvedené objednávce.';

export const WITHDRAWAL_SUCCESS_TEXT =
  'Vaše odstoupení od smlouvy jsme přijali. Na uvedenou e-mailovou adresu vám zasíláme potvrzení a informace o dalším postupu.';

export const WITHDRAWAL_EXPIRED_WARNING =
  'Podle dostupných údajů již uplynula lhůta pro odstoupení od smlouvy. Pokud se domníváte, že máte na odstoupení stále právo, kontaktujte nás nebo odešlete své prohlášení k ověření.';

export const AKROS_RETURN_ADDRESS = 'AKROS, s.r.o., Chřibská 2017/41, 182 00 Praha 8';

const withdrawalText = (maximum: number) => Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));

/** The customer-entered declaration fields; only these cross the customer boundary. */
export const StorefrontWithdrawalRequestSchema = Schema.Struct({
  customerEmail: Schema.Trim.check(Schema.isMaxLength(254), Schema.isPattern(/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u)),
  customerName: withdrawalText(200),
  orderNumber: withdrawalText(40),
  requestId: WithdrawalRequestIdSchema,
});
export type StorefrontWithdrawalRequest = typeof StorefrontWithdrawalRequestSchema.Type;

/** Merchandise's command for one guest's withdrawal statement. */
export const SubmitStorefrontWithdrawalCommandSchema = Schema.TaggedStruct('SubmitStorefrontWithdrawal', {
  customerEmail: StorefrontWithdrawalRequestSchema.fields.customerEmail,
  customerName: StorefrontWithdrawalRequestSchema.fields.customerName,
  orderNumber: StorefrontWithdrawalRequestSchema.fields.orderNumber,
  requestId: StorefrontWithdrawalRequestSchema.fields.requestId,
});
export type SubmitStorefrontWithdrawalCommand = typeof SubmitStorefrontWithdrawalCommandSchema.Type;

/**
 * How the statutory deadline was evaluated. TIMELY covers an undelivered order too; UNKNOWN_DELIVERY_DATE keeps a
 * statement for review instead of rejecting it; EXPIRED is recorded for review but never processed as a timely
 * withdrawal; LEGAL_EXCEPTION records an order outside the statutory consumer right for staff to assess.
 */
export const StorefrontWithdrawalDeadlineStateSchema = Schema.Literals([
  'TIMELY',
  'UNKNOWN_DELIVERY_DATE',
  'EXPIRED',
  'LEGAL_EXCEPTION',
]);
export type StorefrontWithdrawalDeadlineState = typeof StorefrontWithdrawalDeadlineStateSchema.Type;

/** The answer to a guest's withdrawal statement. No private order content or foreign order data is ever included. */
export const StorefrontWithdrawalResultSchema = Schema.Struct({
  deadlineAt: Schema.optionalKey(CalendarDateSchema),
  deadlineReason: Schema.optionalKey(Schema.String),
  deadlineState: Schema.optionalKey(StorefrontWithdrawalDeadlineStateSchema),
  outcome: Schema.Literals(['RECORDED', 'REPLAYED', 'NOT_VERIFIED']),
  submittedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  withdrawalId: Schema.optionalKey(WithdrawalIdSchema),
});
export type StorefrontWithdrawalResult = typeof StorefrontWithdrawalResultSchema.Type;

/** One persisted withdrawal statement as staff read it in Merchandise records. */
export const StorefrontWithdrawalRecordSchema = Schema.Struct({
  customerEmail: Schema.String,
  customerName: Schema.String,
  deadlineAt: Schema.optionalKey(CalendarDateSchema),
  deadlineReason: Schema.optionalKey(Schema.String),
  deadlineState: StorefrontWithdrawalDeadlineStateSchema,
  declarationText: Schema.String,
  deliveryDate: Schema.optionalKey(CalendarDateSchema),
  id: WithdrawalIdSchema,
  orderId: OrderIdSchema,
  orderNumber: Schema.String,
  requestId: WithdrawalRequestIdSchema,
  submittedAt: Schema.DateTimeUtcFromString,
});
export type StorefrontWithdrawalRecord = typeof StorefrontWithdrawalRecordSchema.Type;

/** Structured facts of an order the deadline evaluation needs; history entries and shipments are optional. */
export interface WithdrawalOrderFacts {
  readonly billingCompany?: { readonly dic?: string | undefined; readonly ico?: string | undefined } | undefined;
  readonly channel?: string | undefined;
  readonly erpState?:
    | {
        readonly shipments?: readonly { readonly deliveredAt?: DateTime.Utc | undefined }[] | undefined;
      }
    | undefined;
  readonly history?: readonly {
    readonly after?: string | undefined;
    readonly at: string;
    readonly kind: string;
  }[];
  readonly lines?: readonly { readonly cut?: unknown }[] | undefined;
  readonly status: string;
  /** Whether the shop proved it informed the consumer of the right to withdraw before the period expired. */
  readonly withdrawalInstructionProvided?: boolean | undefined;
}

export interface WithdrawalDeadlineEvaluation {
  readonly deadlineAt?: CalendarDate;
  readonly deadlineReason: string;
  readonly deadlineState: StorefrontWithdrawalDeadlineState;
  readonly deliveryDate?: CalendarDate;
}

const FIXED_CZECH_HOLIDAYS = new Set([
  '01-01',
  '05-01',
  '05-08',
  '07-05',
  '07-06',
  '09-28',
  '10-28',
  '11-17',
  '12-24',
  '12-25',
  '12-26',
]);
const dateTimeOfDate = (date: string) => DateTime.makeUnsafe(`${date}T00:00:00.000Z`);
const dateParts = (date: string) => DateTime.toParts(dateTimeOfDate(date));
const dateString = (year: number, month: number, day: number): CalendarDate =>
  CalendarDateSchema.make(
    `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  );
const addDays = (date: string, days: number): CalendarDate =>
  CalendarDateSchema.make(dateTimeOfDate(date).pipe(DateTime.add({ days }), DateTime.formatIsoDateUtc));
const addYears = (date: string, years: number): CalendarDate =>
  CalendarDateSchema.make(dateTimeOfDate(date).pipe(DateTime.add({ years }), DateTime.formatIsoDateUtc));

/** The calendar date in the shop's time zone (Europe/Prague); a date-only value is already a calendar date. */
export const pragueDateOf = (value: string): CalendarDate => {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return CalendarDateSchema.make(value);
  }
  const zoned = DateTime.setZoneNamedUnsafe(DateTime.makeUnsafe(value), 'Europe/Prague');
  const { day, month, year } = DateTime.toParts(zoned);
  return dateString(year, month, day);
};

const easterSunday = (year: number): string => {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return dateString(year, month, day);
};

export const isCzechPublicHoliday = (date: string): boolean => {
  const { year } = dateParts(date);
  if (FIXED_CZECH_HOLIDAYS.has(date.slice(5))) {
    return true;
  }
  const easter = easterSunday(year);
  return date === addDays(easter, -2) || date === addDays(easter, 1);
};

export const isCzechWorkingDay = (date: string): boolean => {
  const weekday = DateTime.toParts(dateTimeOfDate(date)).weekDay;
  return weekday !== 0 && weekday !== 6 && !isCzechPublicHoliday(date);
};

/** The nearest following working day, including the date itself when it is a working day. */
export const nextCzechWorkingDay = (date: string): CalendarDate => {
  let current = date;
  for (let step = 0; step < 400; step += 1) {
    if (isCzechWorkingDay(current)) {
      return CalendarDateSchema.make(current);
    }
    current = addDays(current, 1);
  }
  return CalendarDateSchema.make(current);
};

/** The delivery dates the order evidences: each ERP shipment with a delivered date and each DELIVERED status change. */
export const withdrawalDeliveryDates = (order: WithdrawalOrderFacts): readonly CalendarDate[] => {
  const dates = new Set<CalendarDate>();
  for (const shipment of order.erpState?.shipments ?? []) {
    if (shipment.deliveredAt !== undefined) {
      dates.add(shipment.deliveredAt.pipe(DateTime.formatIso, pragueDateOf));
    }
  }
  for (const entry of order.history ?? []) {
    if (entry.kind === 'STATUS' && entry.after !== undefined && /^(?:Dokon|Delivered)/iu.test(entry.after)) {
      dates.add(pragueDateOf(entry.at));
    }
  }
  return [...dates].toSorted();
};

/**
 * Evaluates the statutory 14-day withdrawal period at `submittedAt`:
 * - a sale of goods runs from the day the consumer took delivery (the last part when delivered in parts);
 * - the first day is the day after delivery, so the last day is delivery + 14 calendar days, moved to the nearest
 *   following working day when it lands on a weekend or a Czech public holiday;
 * - an undelivered order may be withdrawn from immediately;
 * - an unavailable delivery date never blocks the statement; it is kept for verification;
 * - without proof that the consumer was informed of the right to withdraw, § 1829(4) extends the period by one year;
 * - business contracts and custom-made goods are recorded as legal exceptions for staff assessment instead of being
 *   processed automatically as timely consumer withdrawals.
 */
export const evaluateWithdrawalDeadline = (
  order: WithdrawalOrderFacts,
  submittedAt: string,
): WithdrawalDeadlineEvaluation => {
  if (
    (order.billingCompany?.ico !== undefined && order.billingCompany.ico !== '') ||
    (order.billingCompany?.dic !== undefined && order.billingCompany.dic !== '')
  ) {
    return { deadlineReason: 'BUSINESS_CONTRACT', deadlineState: 'LEGAL_EXCEPTION' };
  }
  if ((order.lines ?? []).some((line) => line.cut !== undefined)) {
    return { deadlineReason: 'CUSTOMISED_GOODS', deadlineState: 'LEGAL_EXCEPTION' };
  }
  if (order.channel !== undefined && order.channel !== 'STOREFRONT') {
    return { deadlineReason: 'NOT_ONLINE_ORDER', deadlineState: 'LEGAL_EXCEPTION' };
  }
  if (order.status !== 'DELIVERED') {
    return { deadlineReason: 'NOT_YET_DELIVERED', deadlineState: 'TIMELY' };
  }
  const deliveries = withdrawalDeliveryDates(order);
  const deliveryDate = deliveries.at(-1);
  if (deliveryDate === undefined) {
    return { deadlineReason: 'DELIVERY_DATE_UNAVAILABLE', deadlineState: 'UNKNOWN_DELIVERY_DATE' };
  }
  const normalDeadline = nextCzechWorkingDay(addDays(deliveryDate, WITHDRAWAL_PERIOD_DAYS));
  const deadlineAt =
    order.withdrawalInstructionProvided === true
      ? normalDeadline
      : nextCzechWorkingDay(addYears(normalDeadline, WITHDRAWAL_EXTENSION_YEARS));
  const submittedDate = pragueDateOf(submittedAt);
  if (submittedDate <= deadlineAt) {
    return {
      deadlineAt,
      deadlineReason: order.withdrawalInstructionProvided === true ? 'WITHIN_PERIOD' : 'INSTRUCTION_NOT_PROVEN',
      deadlineState: 'TIMELY',
      deliveryDate,
    };
  }
  return {
    deadlineAt,
    deadlineReason: 'PERIOD_EXPIRED',
    deadlineState: 'EXPIRED',
    deliveryDate,
  };
};

/** The human-readable submission instant stored in the declaration and copied verbatim into the confirmation e-mail. */
export const withdrawalTimestampLabel = (iso: string): string => {
  const zoned = DateTime.setZoneNamedUnsafe(DateTime.makeUnsafe(iso), 'Europe/Prague');
  const { day, hour, minute, month, year } = DateTime.toParts(zoned);
  return `${day}. ${month}. ${year} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
};

export const withdrawalDeclarationText = (input: {
  readonly customerEmail: string;
  readonly customerName: string;
  readonly orderNumber: string;
  readonly submittedAtLabel: string;
}): string =>
  [
    `Jméno a příjmení: ${input.customerName}`,
    `Číslo objednávky: ${input.orderNumber}`,
    `E-mail: ${input.customerEmail}`,
    `Datum a čas odeslání: ${input.submittedAtLabel}`,
    '',
    WITHDRAWAL_DECLARATION_SENTENCE,
  ].join('\n');

/** The declaration preview shown in the modal before the customer confirms it (the timestamp is filled on receipt). */
export const withdrawalDeclarationPreview = (input: {
  readonly customerEmail: string;
  readonly customerName: string;
  readonly orderNumber: string;
}): string =>
  withdrawalDeclarationText({
    ...input,
    submittedAtLabel: 'doplní se při odeslání',
  });
