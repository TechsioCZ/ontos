import { emailButton, emailLayout, paragraphs } from '../email-layout.ts';
import { DateTime, Match } from 'effect';
import type {
  AgendaRecipientInput,
  AkrosOrderInput,
  DeliveryOutcome,
  PlannedEmail,
  RentReminderInput,
  StorefrontInquiryTaskInput,
  StorefrontWithdrawalInput,
} from './contract.ts';
import {
  AGENDA_MANDATORY_EMAIL_CATEGORIES,
  AGENDA_OPTIONAL_EMAIL_CATEGORIES,
  AKROS_LEGAL_ENTITY_ID,
  pendingToptransFromMinor,
} from './contract.ts';
import type { OrderEmailLanguage } from './order-email-copy.ts';
import type { AkrosOrderEmailEvent } from './templates.ts';
import {
  agendaNotificationEmail,
  akrosOrderDocumentEmail,
  akrosOrderEmail,
  orderDocumentUrl,
  orderEventLabel,
  rentReminderEmail,
  storefrontWithdrawalEmail,
} from './templates.ts';
import { orderEmailCopy } from './order-email-copy.ts';

const epochMillis = (iso: string): number => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

export interface OrderEmailEvent {
  readonly at: string;
  readonly event: AkrosOrderEmailEvent;
  readonly reason?: string;
}

export const orderStatusEventOfLabel = (label: string | undefined): AkrosOrderEmailEvent | null => {
  if (label === undefined) {
    return null;
  }
  if (label.startsWith('Zpracovává se') || label.startsWith('Potvrzen')) {
    return 'CONFIRMED';
  }
  if (label.startsWith('Předáno dopravci')) {
    return 'SHIPPED';
  }
  if (label.startsWith('Dokončen')) {
    return 'DELIVERED';
  }
  if (label.startsWith('Stornovan') || label.startsWith('Zrušen')) {
    return 'CANCELLED';
  }
  return null;
};

export const orderStatusEventOfStatus = (status: string): AkrosOrderEmailEvent | null =>
  Match.value(status).pipe(
    Match.whenOr('CONFIRMED', 'SHIPPED', 'DELIVERED', 'CANCELLED', (event) => event),
    Match.orElse(() => null),
  );

export const orderEmailEvents = (order: AkrosOrderInput): readonly OrderEmailEvent[] => {
  const seen = new Set<AkrosOrderEmailEvent>(['ORDER_CREATED']);
  const events: OrderEmailEvent[] = [{ at: order.createdAt, event: 'ORDER_CREATED' }];
  for (const entry of order.history ?? []) {
    if (entry.kind === 'STATUS') {
      const event = orderStatusEventOfLabel(entry.after);
      if (event !== null && !seen.has(event)) {
        seen.add(event);
        const candidate = { at: entry.at, event };
        events.push(
          entry.reason === undefined || entry.reason === '' ? candidate : { ...candidate, reason: entry.reason },
        );
      }
    }
  }
  const current = orderStatusEventOfStatus(order.status);
  if (current !== null && !seen.has(current)) {
    events.push({ at: order.updatedAt, event: current });
  }
  const cutoff = order.demoCleanup === undefined ? null : epochMillis(order.demoCleanup.at);
  const kept = cutoff === null ? events : events.filter((e) => epochMillis(e.at) < cutoff);
  return kept.toSorted((a, b) => epochMillis(a.at) - epochMillis(b.at));
};

const paymentNotice = (
  order: AkrosOrderInput,
  payment: NonNullable<AkrosOrderInput['payment']>,
): OrderEmailEvent | null => {
  // Only the stored settlement state is evidence of payment, never a processing transition.
  const at = order.history?.findLast((entry) => entry.kind === 'PAYMENT')?.at ?? order.updatedAt;
  if (payment.status === 'PAID') {
    return { at, event: 'PAYMENT_CONFIRMED' };
  }
  if (
    (order.status === 'NEW' || order.status === 'CONFIRMED') &&
    (payment.method === 'BANK_TRANSFER_ADVANCE' || payment.method === 'ONLINE_GATEWAY') &&
    (payment.status === 'PENDING' || payment.status === 'UNPAID') &&
    pendingToptransFromMinor(order) === undefined
  ) {
    return { at, event: 'PAYMENT_PENDING' };
  }
  return null;
};

// AKROS leaves carrier handoff, pickup and cancellation notices to the ERP.
const akrosCustomerEvents = (
  order: AkrosOrderInput,
  paymentsSince: string | null | undefined,
): readonly OrderEmailEvent[] => {
  const events = orderEmailEvents(order).filter(
    ({ event }) => event === 'ORDER_CREATED' || (event === 'CONFIRMED' && order.status !== 'CANCELLED'),
  );
  const { payment } = order;
  if (
    paymentsSince === null ||
    paymentsSince === undefined ||
    epochMillis(order.createdAt) < epochMillis(paymentsSince) ||
    order.demoCleanup !== undefined ||
    order.status === 'CANCELLED' ||
    payment === undefined ||
    payment.provider === 'MOCK_HOSTED' ||
    (payment.method === 'ONLINE_GATEWAY' &&
      (payment.provider !== 'COMGATE' || !/^[A-Za-z0-9._~-]{1,64}$/u.test(payment.providerRef ?? '')))
  ) {
    return events;
  }
  const notice = paymentNotice(order, payment);
  return notice === null ? events : [...events, notice];
};

/** How one storefront company's order e-mails are planned. */
interface OrderPlanOptions {
  readonly enabledSince: string;
  /** The order's Market language (`orderEmailLanguage`): every e-mail of the order is written in it. */
  readonly language: OrderEmailLanguage;
  readonly legalEntityId: string;
  readonly paymentsSince?: string | null;
  readonly storefrontName: 'AKROS' | 'ŠroubShop';
  readonly storefrontUrl: string;
  readonly tenantId: string;
}

/**
 * One e-mail per ERP document of the order whose PDF arrived, once each (`akros-order:<id>:ERP_DOCUMENT:<kind>:<number>`),
 * with a download link proven by the order's secret submission id; an order without one gets no document e-mail. A
 * document stands at its issue date, or at the ERP report that brought it.
 */
const planOrderDocumentEmails = (
  order: AkrosOrderInput,
  recipient: string,
  options: OrderPlanOptions,
): readonly PlannedEmail[] => {
  const { clientRequestId: proof, erpState } = order;
  if (proof === undefined || proof === '' || erpState === undefined) {
    return [];
  }
  const cutoff = order.demoCleanup === undefined ? null : epochMillis(order.demoCleanup.at);
  return (erpState.documents ?? []).flatMap((document): PlannedEmail[] => {
    const eventAt = document.issuedAt ?? erpState.observedAt;
    if (document.file === undefined || (cutoff !== null && epochMillis(eventAt) >= cutoff)) {
      return [];
    }
    const rendered = akrosOrderDocumentEmail(order, document, {
      downloadUrl: orderDocumentUrl(options.storefrontUrl, order, document, proof),
      language: options.language,
      storefrontName: options.storefrontName,
      storefrontUrl: options.storefrontUrl,
    });
    return [
      {
        dedupeKey: `akros-order:${order.id}:ERP_DOCUMENT:${document.kind}:${document.number}`,
        event: 'ERP_DOCUMENT',
        eventAt,
        eventLabel: `${orderEmailCopy.cs.document.kinds[document.kind]} ${document.number}`,
        html: rendered.html,
        legalEntityId: options.legalEntityId,
        recipient,
        source: 'akros-order',
        subject: rendered.subject,
        subjectId: order.id,
        subjectNumber: order.number,
        tenantId: options.tenantId,
        text: rendered.text,
      },
    ];
  });
};

export const planAkrosOrderEmails = (order: AkrosOrderInput, options: OrderPlanOptions): readonly PlannedEmail[] => {
  const recipient = order.contact?.email?.trim() ?? '';
  if (
    order.channel !== 'STOREFRONT' ||
    recipient === '' ||
    epochMillis(order.createdAt) < epochMillis(options.enabledSince)
  ) {
    return [];
  }
  const events =
    options.storefrontName === 'AKROS' ? akrosCustomerEvents(order, options.paymentsSince) : orderEmailEvents(order);
  const statusEmails = events.map((e) => {
    const rendered = akrosOrderEmail(order, e.event, {
      language: options.language,
      reason: e.reason,
      storefrontName: options.storefrontName,
      storefrontUrl: options.storefrontUrl,
    });
    return {
      dedupeKey: `akros-order:${order.id}:${e.event}`,
      event: e.event,
      eventAt: e.at,
      eventLabel: orderEventLabel(order, e.event),
      html: rendered.html,
      legalEntityId: options.legalEntityId,
      recipient,
      source: 'akros-order' as const,
      subject: rendered.subject,
      subjectId: order.id,
      subjectNumber: order.number,
      tenantId: options.tenantId,
      text: rendered.text,
    };
  });
  return options.storefrontName === 'AKROS'
    ? statusEmails
    : [...statusEmails, ...planOrderDocumentEmails(order, recipient, options)];
};

/**
 * Confirmation of a received withdrawal statement to the address the guest entered and matched to the order. A
 * configured copy goes as the same message's hidden BCC recipient, never instead of the customer.
 */
export const planStorefrontWithdrawalEmail = (
  withdrawal: StorefrontWithdrawalInput,
  options: { readonly copyTo?: string | undefined; readonly legalEntityId: string; readonly tenantId: string },
): PlannedEmail | null => {
  const recipient = withdrawal.customerEmail.trim();
  if (recipient === '') {
    return null;
  }
  const copy = options.copyTo?.trim() ?? '';
  const bcc = copy === '' || copy.toLowerCase() === recipient.toLowerCase() ? undefined : copy;
  const rendered = storefrontWithdrawalEmail(withdrawal);
  const email: PlannedEmail = {
    dedupeKey: `storefront-withdrawal:${withdrawal.id}`,
    event: 'WITHDRAWAL_RECEIVED',
    eventAt: withdrawal.submittedAt,
    eventLabel: 'Potvrzení odstoupení od smlouvy',
    html: rendered.html,
    legalEntityId: options.legalEntityId,
    recipient,
    source: 'storefront-withdrawal',
    subject: rendered.subject,
    subjectId: withdrawal.id,
    subjectNumber: withdrawal.orderNumber,
    tenantId: options.tenantId,
    text: rendered.text,
  };
  return bcc === undefined ? email : { ...email, bcc };
};

export const planRentReminderEmail = (input: RentReminderInput, enabledSince: string): PlannedEmail | null => {
  const recipient = input.reminder.recipient.trim();
  if (
    input.invoiceDirection !== 'OUTGOING' ||
    input.reminder.deliveryMode !== 'EMAIL' ||
    recipient === '' ||
    epochMillis(input.reminder.createdAt) < epochMillis(enabledSince)
  ) {
    return null;
  }
  return {
    dedupeKey: `rent-reminder:${input.reminder.id}`,
    event: 'PAYMENT_REMINDER',
    eventAt: input.reminder.createdAt,
    eventLabel: 'Upomínka k úhradě',
    legalEntityId: input.legalEntityId,
    recipient,
    source: 'rent-reminder',
    subjectId: input.reminder.id,
    subjectNumber: input.invoiceNumber ?? '',
    tenantId: input.tenantId,
    ...rentReminderEmail(input),
  };
};

/**
 * Agenda e-mails of one person: only with e-mail switched on, only notifications created after it was switched on (and
 * after the dispatcher's first start), mandatory categories always, optional ones only when chosen. Older preference
 * rows without `emailCategories` get every optional category. One e-mail per delivery batch (same createdAt).
 */
export const planAgendaEmails = (
  input: AgendaRecipientInput,
  options: { readonly appUrl: string; readonly enabledSince: string },
): readonly PlannedEmail[] => {
  const recipient = input.email?.trim() ?? '';
  if (!input.preference.emailOptIn || recipient === '') {
    return [];
  }
  const since = Math.max(
    epochMillis(options.enabledSince),
    epochMillis(input.preference.emailSince ?? input.preference.updatedAt),
  );
  const optional = input.preference.emailCategories ?? AGENDA_OPTIONAL_EMAIL_CATEGORIES;
  const wanted = new Set([...AGENDA_MANDATORY_EMAIL_CATEGORIES, ...optional]);
  const batches = new Map<string, AgendaRecipientInput['notifications'][number][]>();
  for (const notification of input.notifications) {
    if (!wanted.has(notification.category) || epochMillis(notification.createdAt) < since) {
      continue;
    }
    const batch = batches.get(notification.createdAt) ?? [];
    batch.push(notification);
    batches.set(notification.createdAt, batch);
  }
  return [...batches.entries()].map(([createdAt, notifications]): PlannedEmail => {
    const subjectId = `${input.principalId}:${createdAt}`;
    return {
      dedupeKey: `facility-agenda:${subjectId}`,
      event: 'AGENDA_NOTIFICATION',
      eventAt: createdAt,
      eventLabel: notifications.length === 1 ? 'Upozornění z agendy' : `Upozornění z agendy (${notifications.length})`,
      legalEntityId: input.legalEntityId,
      recipient,
      source: 'facility-agenda',
      subjectId,
      subjectNumber: '',
      tenantId: input.tenantId,
      ...agendaNotificationEmail({ appUrl: options.appUrl, legalName: input.legalName, notifications }),
    };
  });
};

export const deliveryOutcomeOf = (error: { readonly _tag: string }): DeliveryOutcome =>
  Match.value(error).pipe(
    Match.when({ _tag: 'EmailDeliveryUnavailable' }, (failure): DeliveryOutcome => ({
      errorTag: failure._tag,
      status: 'RETRY',
    })),
    Match.whenOr(
      { _tag: 'EmailDeliveryRejected' },
      { _tag: 'EmailDeliveryInvalidMessage' },
      (failure): DeliveryOutcome => ({ errorTag: failure._tag, status: 'FAILED' }),
    ),
    Match.orElse((failure): DeliveryOutcome => ({ errorTag: failure._tag, status: 'UNKNOWN' })),
  );

/**
 * A due inquiry notification: SEND to the configured staff inbox, or INBOX_MISSING when the deployment names none. The
 * dispatcher records INBOX_MISSING in the ledger instead of dropping it, so the inquiry neither disappears silently nor
 * is rediscovered unseen on every tick. No mailbox is ever invented.
 */
export type StorefrontInquiryPlan =
  | { readonly email: PlannedEmail; readonly kind: 'SEND' }
  | { readonly email: PlannedEmail; readonly kind: 'INBOX_MISSING' };

/** One staff notification from committed inquiry task state. Ledger guarantees never-twice submission. */
export const planStorefrontInquiryEmail = (
  task: StorefrontInquiryTaskInput,
  options: {
    readonly appUrl: string;
    readonly enabledSince: string;
    readonly legalEntityId: string;
    readonly recipient: string;
    readonly tenantId: string;
  },
): StorefrontInquiryPlan | null => {
  if (
    DateTime.toEpochMillis(DateTime.makeUnsafe(task.createdAt)) <
    DateTime.toEpochMillis(DateTime.makeUnsafe(options.enabledSince))
  ) {
    return null;
  }
  const recipient = options.recipient.trim();
  const inquiry = task.storefrontInquiry;
  const taskUrl = `${options.appUrl.replace(/(?<!\/)\/+$/u, '')}/cs/ukoly`;
  const labels = {
    COMPLAINT: 'Podnět k reklamaci (zatím ne reklamace)',
    CONTACT: 'Kontaktní dotaz',
    PRODUCT_QUESTION: 'Dotaz na produkt',
  };
  const details = [
    task.title,
    `Kontakt: ${inquiry.name} <${inquiry.email}>`,
    `Druh: ${labels[inquiry.kind]}`,
    ...(inquiry.productId !== undefined && inquiry.productId !== ''
      ? [`Produkt: ${inquiry.productName ?? 'Název není k dispozici'}`]
      : []),
    '',
    inquiry.message,
  ].join('\n');
  const text = `${details}\n\nÚkol v OntOS: ${taskUrl}`;

  const email: PlannedEmail = {
    dedupeKey: `storefront-inquiry:${task.ref.resourceId}`,
    event: 'INQUIRY_RECEIVED',
    eventAt: task.createdAt,
    eventLabel: 'Nový dotaz z e-shopu',
    html: emailLayout({
      bodyHtml: paragraphs(details) + emailButton('OntOS', 'Otevřít úkol v OntOS', taskUrl),
      heading: inquiry.subject,
      theme: 'OntOS',
    }),
    legalEntityId: options.legalEntityId,
    recipient,
    source: 'storefront-inquiry',
    subject: `${options.legalEntityId === AKROS_LEGAL_ENTITY_ID ? 'ŠroubShop' : 'E-shop'}: ${inquiry.subject}`,
    subjectId: task.ref.resourceId,
    subjectNumber: '',
    tenantId: options.tenantId,
    text,
  };
  return { email, kind: recipient === '' ? 'INBOX_MISSING' : 'SEND' };
};
