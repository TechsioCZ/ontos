// Platform after-commit e-mail receipts. Shell staff reads are scoped to the authenticated company;
// storefront buyer reads require both the order number and its recipient. No content or address is exposed.

import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import { DealerDiscountSchema } from '@app/shared-contracts/order-line-amounts';
import { CalendarDateSchema } from '@app/shared-contracts';
import { Schema } from 'effect';

export { isTestRecipient } from './recipients.ts';

export const DEMO_TENANT_ID = '70000000-0000-4000-8000-000000000020';
export const AKROS_LEGAL_ENTITY_ID = '71000000-0000-4000-8000-000000000024';

export const EmailDeliverySourceSchema = Schema.Literals([
  'akros-order',
  'b2b-request',
  'facility-agenda',
  'rent-reminder',
  'storefront-inquiry',
  'storefront-withdrawal',
  'person-invitation',
]);
export type EmailDeliverySource = typeof EmailDeliverySourceSchema.Type;
export const emailDeliverySources = EmailDeliverySourceSchema.literals;

export const EmailDeliveryEventSchema = Schema.Literals([
  'ORDER_CREATED',
  'PAYMENT_PENDING',
  'PAYMENT_CONFIRMED',
  'CONFIRMED',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
  'ERP_DOCUMENT',
  'PAYMENT_REMINDER',
  'AGENDA_NOTIFICATION',
  'INQUIRY_RECEIVED',
  'WITHDRAWAL_RECEIVED',
  'PERSON_INVITED',
  'B2B_REQUEST_REJECTED',
]);
export type EmailDeliveryEvent = typeof EmailDeliveryEventSchema.Type;
export const emailDeliveryEvents = EmailDeliveryEventSchema.literals;
/**
 * SENDING: claimed, SMTP submission in progress. SENT: SMTP server accepted DATA (250).
 * RETRY: SMTP server unreachable BEFORE any data was sent; safe to retry. FAILED: rejected permanently.
 * UNKNOWN: connection broke after DATA or the process died mid-send; never retried (never twice).
 */
export const EmailDeliveryStatusSchema = Schema.Literals(['SENDING', 'SENT', 'RETRY', 'FAILED', 'UNKNOWN', 'SKIPPED']);
export type EmailDeliveryStatus = typeof EmailDeliveryStatusSchema.Type;
export const emailDeliveryStatuses = EmailDeliveryStatusSchema.literals;

const TenantIdSchema = Schema.String.pipe(Schema.brand('EmailDeliveryTenantId'));
const LegalEntityIdSchema = Schema.String.pipe(Schema.brand('EmailDeliveryLegalEntityId'));
const SubjectIdSchema = Schema.String.pipe(Schema.brand('EmailDeliverySubjectId'));

/**
 * E-mail provider state served on GET /shell-super-app-api/email/provider (no credentials, no cookies needed). `configured: false` when the
 * deployment sets EMAIL_PROVIDER=none: the dispatcher then sends nothing and the UI must not offer „Odeslat e-mailem“.
 */
export const EmailProviderViewSchema = Schema.Struct({
  configured: Schema.Boolean,
  /** Czech provider description; null on the wire when not configured. */
  label: Schema.OptionFromNullOr(Schema.String),
});
export type EmailProviderView = typeof EmailProviderViewSchema.Encoded;

/** Result of one SMTP attempt as recorded in the ledger. */
export const DeliveryOutcomeSchema = Schema.Union([
  Schema.Struct({
    messageId: Schema.String.pipe(Schema.brand('EmailProviderMessageId')),
    status: Schema.Literal('SENT'),
  }),
  Schema.Struct({
    errorTag: Schema.String,
    status: EmailDeliveryStatusSchema.pick(['RETRY', 'FAILED', 'UNKNOWN', 'SKIPPED']),
  }),
]);
export type DeliveryOutcome = typeof DeliveryOutcomeSchema.Encoded;

/** Encoded message derived from persisted state. `dedupeKey` is the never-twice identity within `tenantId` + `legalEntityId`. */
export const PlannedEmailSchema = Schema.Struct({
  /** Optional hidden copy recipient of the same message (BCC), never replacing the primary recipient. */
  bcc: Schema.String.pipe(Schema.RedactedFromValue, Schema.optionalKey),
  dedupeKey: Schema.String.pipe(Schema.brand('EmailDeliveryDedupeKey')),
  event: EmailDeliveryEventSchema,
  eventAt: Schema.DateTimeUtcFromString,
  eventLabel: Schema.String,
  html: Schema.RedactedFromValue(Schema.String),
  legalEntityId: LegalEntityIdSchema,
  recipient: Schema.RedactedFromValue(Schema.String),
  source: EmailDeliverySourceSchema,
  subject: Schema.String,
  subjectId: SubjectIdSchema,
  /** Order or invoice number; an empty string means unknown. */
  subjectNumber: Schema.String,
  tenantId: TenantIdSchema,
  text: Schema.RedactedFromValue(Schema.String),
});
export type PlannedEmail = typeof PlannedEmailSchema.Encoded;

/**
 * Why a delivery was not sent, as a category staff can act on (never the provider's message):
 * provider_rejected: the e-mail service refused the message, e.g. a sender domain it does not allow;
 * invalid_message: the message could not be built, e.g. an invalid sender or recipient address;
 * provider_unavailable: the e-mail service could not be reached (still retried, or given up after the retry window);
 * outcome_unknown: the submission broke off, so it may or may not have been sent; never retried;
 * undeliverable_recipient: the address is on a test or undeliverable domain, so nothing was sent.
 */
export const EmailDeliveryReasonSchema = Schema.Literals([
  'provider_rejected',
  'invalid_message',
  'provider_unavailable',
  'outcome_unknown',
  'undeliverable_recipient',
]);
export type EmailDeliveryReason = typeof EmailDeliveryReasonSchema.Type;

/** Public acceptance receipt. No recipient, content or provider identifier can be serialized. */
export const EmailDeliveryViewSchema = Schema.Struct({
  createdAt: Schema.DateTimeUtcFromString,
  event: EmailDeliveryEventSchema,
  eventAt: Schema.DateTimeUtcFromString,
  /** Older rows encode an absent label as null. */
  eventLabel: Schema.OptionFromNullOr(Schema.String),
  /** Null while sending, once sent, and for outcomes without a category (e.g. a reminder without an invoice). */
  reason: Schema.OptionFromNullOr(EmailDeliveryReasonSchema),
  /** SMTP acceptance instant; null unless the message is SENT. */
  sentAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
  source: EmailDeliverySourceSchema,
  status: EmailDeliveryStatusSchema,
  subjectId: SubjectIdSchema,
  subjectNumber: Schema.String,
});
/** SQL rows retain the encoded receipt shape. Public clients decode the owning schema. */
export type EmailDeliveryView = typeof EmailDeliveryViewSchema.Encoded;

export const EmailDeliveriesResponseSchema = Schema.Struct({
  deliveries: Schema.Array(EmailDeliveryViewSchema),
  /**
   * For `akros-order` reads: when the company's storefront order e-mails started. None: this company's orders get no
   * e-mails (the dispatcher does not serve it, or no e-mail provider is configured). Always none for other sources.
   */
  orderEmailsSince: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
});
export type EmailDeliveriesResponse = typeof EmailDeliveriesResponseSchema.Encoded;

export const emailEventLabels = {
  AGENDA_NOTIFICATION: 'Upozornění z agendy',
  B2B_REQUEST_REJECTED: 'B2B žádost zamítnuta',
  CANCELLED: 'Stornovaná',
  CONFIRMED: 'Zpracovává se',
  DELIVERED: 'Dokončená',
  ERP_DOCUMENT: 'Doklad z ERP',
  INQUIRY_RECEIVED: 'Nový dotaz z e-shopu',
  ORDER_CREATED: 'Přijetí objednávky',
  PAYMENT_CONFIRMED: 'Potvrzení úhrady',
  PAYMENT_PENDING: 'Čekáme na platbu',
  PAYMENT_REMINDER: 'Upomínka k úhradě',
  PERSON_INVITED: 'Pozvánka do OntOS',
  SHIPPED: 'Předáno dopravci',
  WITHDRAWAL_RECEIVED: 'Potvrzení odstoupení od smlouvy',
} as const satisfies Readonly<Record<EmailDeliveryEvent, string>>;

export const emailStatusLabels = {
  FAILED: 'Odeslání selhalo',
  RETRY: 'Čeká na opakování – e-mailová služba nedostupná',
  SENDING: 'Odesílá se…',
  SENT: 'Odesláno e-mailem',
  SKIPPED: 'Přeskočeno – nedoručitelná adresa příjemce',
  UNKNOWN: 'Výsledek odeslání nejistý – neopakuje se',
} as const satisfies Readonly<Record<EmailDeliveryStatus, string>>;

export const SIAMPARK_LEGAL_ENTITY_ID = '71000000-0000-4000-8000-000000000021';
export const OBCHODNI_FIRMA_LEGAL_ENTITY_ID = '71000000-0000-4000-8000-000000000020';

export const EmailMarketIdSchema = Schema.String.pipe(Schema.brand('EmailMarketId'));

/** The shipping method codes of a storefront order (merchandise `ShippingMethodSchema`). */
export const AkrosOrderShippingMethodSchema = Schema.Literals([
  'ZASILKOVNA',
  'PPL',
  'DPD',
  'TOPTRANS',
  'CESKA_POSTA',
  'OSOBNI_ODBER',
]);
export type AkrosOrderShippingMethod = typeof AkrosOrderShippingMethodSchema.Type;

/** The payment method codes of a storefront order (merchandise `StorefrontPaymentMethodSchema`). */
export const AkrosOrderPaymentMethodSchema = Schema.Literals([
  'BANK_TRANSFER_ADVANCE',
  'CASH_ON_DELIVERY',
  'CASH_AT_STORE',
  'ONLINE_GATEWAY',
]);
export type AkrosOrderPaymentMethod = typeof AkrosOrderPaymentMethodSchema.Type;

/** The kinds of ERP documents of an order (merchandise `OrderErpDocumentKindSchema`). */
export const AkrosOrderDocumentKindSchema = Schema.Literals([
  'DEPOSIT_INVOICE',
  'INVOICE',
  'CREDIT_NOTE',
  'DELIVERY_NOTE',
]);
export type AkrosOrderDocumentKind = typeof AkrosOrderDocumentKindSchema.Type;

const AkrosOrderAddressSchema = Schema.Struct({
  city: Schema.String,
  country: Schema.optionalKey(Schema.String),
  postalCode: Schema.String,
  street: Schema.String,
});

const OrderBillingDicSchema = Schema.String.pipe(Schema.brand('OrderBillingDic'));
const OrderBillingIcoSchema = Schema.String.pipe(Schema.brand('OrderBillingIco'));

/** An ERP document of the order as merchandise stores it; `file` once the integrator delivered its PDF. */
export const AkrosOrderDocumentSchema = Schema.Struct({
  file: Schema.optionalKey(Schema.Struct({ filename: Schema.String })),
  issuedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  kind: AkrosOrderDocumentKindSchema,
  number: Schema.String,
});
export type AkrosOrderDocument = typeof AkrosOrderDocumentSchema.Encoded;

/** Minimal read shape of a persisted AKROS order (demo_merchandise.orders document, encoded form). */
export const AkrosOrderInputSchema = Schema.Struct({
  billingAddress: Schema.optionalKey(AkrosOrderAddressSchema),
  billingCompany: Schema.optionalKey(
    Schema.Struct({
      dic: Schema.optionalKey(OrderBillingDicSchema),
      ico: Schema.optionalKey(OrderBillingIcoSchema),
      name: Schema.optionalKey(Schema.String),
    }),
  ),
  channel: Schema.optionalKey(Schema.String),
  storefrontAppId: Schema.optionalKey(Schema.String.pipe(Schema.brand('EmailStorefrontAppId'))),
  /** The order's secret submission id: the proof its documents are downloaded with from the e-mail. */
  clientRequestId: Schema.optionalKey(Schema.String.pipe(Schema.brand('EmailOrderClientRequestId'))),
  contact: Schema.optionalKey(
    Schema.Struct({
      email: Schema.RedactedFromValue(Schema.String),
      name: Schema.String,
      phone: Schema.optionalKey(Schema.String),
    }),
  ),
  createdAt: Schema.DateTimeUtcFromString,
  deliveryAddress: Schema.optionalKey(AkrosOrderAddressSchema),
  deliveryRecipient: Schema.optionalKey(
    Schema.Struct({
      firstName: Schema.String,
      lastName: Schema.String,
      phone: Schema.String,
    }),
  ),
  demo: Schema.optionalKey(Schema.Boolean),
  demoCleanup: Schema.optionalKey(Schema.Struct({ at: Schema.DateTimeUtcFromString })),
  /** What the ERP reported: its documents, each e-mailed once when its PDF arrives. */
  erpState: Schema.optionalKey(
    Schema.Struct({
      documents: AkrosOrderDocumentSchema.pipe(Schema.Array, Schema.optionalKey),
      observedAt: Schema.DateTimeUtcFromString,
    }),
  ),
  history: Schema.Struct({
    after: Schema.optionalKey(Schema.String),
    at: Schema.DateTimeUtcFromString,
    before: Schema.optionalKey(Schema.String),
    kind: Schema.String,
    reason: Schema.optionalKey(Schema.String),
  }).pipe(Schema.Array, Schema.optionalKey),
  id: Schema.String.pipe(Schema.brand('EmailOrderId')),
  lines: Schema.Array(
    Schema.Struct({
      availabilityAtOrder: Schema.optionalKey(
        Schema.Struct({
          backordered: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
          inStock: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
        }),
      ),
      cut: Schema.optionalKey(
        Schema.Struct({
          cutLengthMm: Schema.Int,
          cuttingGrossMinor: Schema.Int,
          cuttingVatMinor: Schema.Int,
          materialNetMinor: Schema.optionalKey(Schema.Int),
          pieceCount: Schema.Int,
        }),
      ),
      dealerDiscount: Schema.optionalKey(DealerDiscountSchema),
      productName: Schema.String,
      quantity: Schema.Finite,
      sku: Schema.String,
      unit: Schema.optionalKey(Schema.String),
      unitPriceMinor: Schema.Finite,
      variantName: Schema.optionalKey(Schema.String),
      vatRate: Schema.Finite,
    }),
  ),
  /** The Commerce Market the storefront order was placed in; its prices and totals are in this currency. */
  market: Schema.optionalKey(
    Schema.Struct({
      currency: PricingCurrencyCodeSchema,
      marketCode: Schema.String,
      marketId: EmailMarketIdSchema,
    }),
  ),
  note: Schema.optionalKey(Schema.String),
  number: Schema.String,
  /** The storefront payment selection; its stored label is Czech (staff, ERP), so e-mails name it by `method`. */
  payment: Schema.optionalKey(
    Schema.Struct({
      method: AkrosOrderPaymentMethodSchema,
      priceMinor: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      provider: Schema.optionalKey(Schema.String),
      providerRef: Schema.optionalKey(Schema.String),
      status: Schema.optionalKey(Schema.Literals(['UNPAID', 'PENDING', 'PAID', 'FAILED', 'CANCELLED'])),
    }),
  ),
  pricesIncludeVat: Schema.optionalKey(Schema.Boolean),
  shipTogether: Schema.optionalKey(Schema.Boolean),
  /** The storefront shipping selection; its stored label is Czech (staff, ERP), so e-mails name it by `method`. */
  shipping: Schema.optionalKey(
    Schema.Struct({
      /** Indicative minimum, not a charge. The order totals exclude freight until it is confirmed. */
      fromMinor: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      label: Schema.optionalKey(Schema.String),
      method: AkrosOrderShippingMethodSchema,
      pickupBranch: Schema.optionalKey(Schema.NonEmptyString),
      priceMinor: Schema.Finite,
      vatRate: Schema.Finite,
    }),
  ),
  status: Schema.String,
  totalMinor: Schema.Finite,
  totalVatMinor: Schema.Finite,
  updatedAt: Schema.DateTimeUtcFromString,
});
export type AkrosOrderInput = typeof AkrosOrderInputSchema.Encoded;

export const pendingToptransFromMinor = ({ shipping }: AkrosOrderInput): number | undefined =>
  shipping?.method === 'TOPTRANS' &&
  shipping.priceMinor === 0 &&
  shipping.fromMinor !== undefined &&
  shipping.fromMinor > 0
    ? shipping.fromMinor
    : undefined;

/** Encoded reminder plus its issuer and current invoice evidence, read from persisted finance state. */
export const RentReminderInputSchema = Schema.Struct({
  /** No matching invoice is explicit absence, never assumed to be an outgoing receivable. */
  invoiceDirection: Schema.OptionFromNullOr(Schema.Literals(['INCOMING', 'OUTGOING'])),
  invoiceNumber: Schema.OptionFromNullOr(Schema.String),
  legalEntityId: LegalEntityIdSchema,
  legalName: Schema.OptionFromNullOr(Schema.String),
  reminder: Schema.Struct({
    createdAt: Schema.DateTimeUtcFromString,
    deliveryMode: Schema.String,
    id: Schema.String.pipe(Schema.brand('EmailRentReminderId')),
    invoiceResourceId: Schema.String.pipe(Schema.brand('EmailInvoiceId')),
    recipient: Schema.RedactedFromValue(Schema.String),
    text: Schema.RedactedFromValue(Schema.String),
  }),
  tenantId: TenantIdSchema,
});
export type RentReminderInput = typeof RentReminderInputSchema.Encoded;

/** ASSIGNED and OVERDUE are mandatory; DEADLINE and CHANGE are optional. */
export const AgendaNotificationCategorySchema = Schema.Literals(['ASSIGNED', 'CHANGE', 'DEADLINE', 'OVERDUE']);
export type AgendaNotificationCategory = typeof AgendaNotificationCategorySchema.Type;
export const AGENDA_MANDATORY_EMAIL_CATEGORIES = AgendaNotificationCategorySchema.pick([
  'ASSIGNED',
  'OVERDUE',
]).literals;
export const AGENDA_OPTIONAL_EMAIL_CATEGORIES = AgendaNotificationCategorySchema.pick(['DEADLINE', 'CHANGE']).literals;

/** Encoded notifications of one person; equal createdAt values form one e-mail batch. */
export const AgendaNotificationInputSchema = Schema.Struct({
  category: AgendaNotificationCategorySchema,
  createdAt: Schema.DateTimeUtcFromString,
  detail: Schema.optionalKey(Schema.String),
  dueDate: Schema.optionalKey(CalendarDateSchema),
  href: Schema.optionalKey(Schema.String),
  id: Schema.String.pipe(Schema.brand('EmailAgendaNotificationId')),
  source: Schema.String,
  title: Schema.String,
});
export type AgendaNotificationInput = typeof AgendaNotificationInputSchema.Encoded;

/** Optional keys preserve older persisted preference snapshots. */
export const AgendaPreferenceInputSchema = Schema.Struct({
  emailCategories: AgendaNotificationCategorySchema.pipe(Schema.Array, Schema.optionalKey),
  emailOptIn: Schema.Boolean,
  emailSince: Schema.optionalKey(Schema.DateTimeUtcFromString),
  updatedAt: Schema.DateTimeUtcFromString,
});
export type AgendaPreferenceInput = typeof AgendaPreferenceInputSchema.Encoded;

export const AgendaRecipientInputSchema = Schema.Struct({
  email: Schema.String.pipe(Schema.RedactedFromValue, Schema.OptionFromNullOr),
  legalEntityId: LegalEntityIdSchema,
  legalName: Schema.OptionFromNullOr(Schema.String),
  notifications: Schema.Array(AgendaNotificationInputSchema),
  preference: AgendaPreferenceInputSchema,
  principalId: Schema.String.pipe(Schema.brand('EmailAgendaPrincipalId')),
  tenantId: TenantIdSchema,
});
export type AgendaRecipientInput = typeof AgendaRecipientInputSchema.Encoded;

/** Persisted actionable task intake; no marketing consent or price/stock snapshot. */
export const StorefrontInquiryTaskSchema = Schema.Struct({
  createdAt: Schema.DateTimeUtcFromString,
  ref: Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('StorefrontInquiryTaskId')) }),
  storefrontInquiry: Schema.Struct({
    email: Schema.String,
    kind: Schema.Literals(['CONTACT', 'PRODUCT_QUESTION', 'COMPLAINT']),
    message: Schema.String,
    name: Schema.String,
    productId: Schema.optionalKey(Schema.String.pipe(Schema.brand('StorefrontInquiryProductId'))),
    productName: Schema.optionalKey(Schema.String),
    productSlug: Schema.optionalKey(Schema.String),
    requestId: Schema.String.pipe(Schema.brand('StorefrontInquiryRequestId')),
    subject: Schema.String,
  }),
  title: Schema.String,
});
export type StorefrontInquiryTaskInput = typeof StorefrontInquiryTaskSchema.Encoded;

/** A persisted storefront withdrawal statement whose customer receipt is due. */
export const StorefrontWithdrawalInputSchema = Schema.Struct({
  customerEmail: Schema.String,
  customerName: Schema.String,
  declarationText: Schema.String,
  id: Schema.String.pipe(Schema.brand('EmailWithdrawalId')),
  orderNumber: Schema.String,
  submittedAt: Schema.DateTimeUtcFromString,
});
export type StorefrontWithdrawalInput = typeof StorefrontWithdrawalInputSchema.Encoded;
