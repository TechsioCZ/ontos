import { orderLineGrossesMinor } from '@app/shared-contracts/order-line-amounts';
import { Match } from 'effect';
import type {
  AgendaNotificationInput,
  AkrosOrderDocument,
  AkrosOrderInput,
  RentReminderInput,
  StorefrontWithdrawalInput,
} from './contract.ts';
import { EmailDeliveryEventSchema, pendingToptransFromMinor, SIAMPARK_LEGAL_ENTITY_ID } from './contract.ts';
import type { OrderEmailCopy, OrderEmailLanguage } from './order-email-copy.ts';
import { orderEmailCopy } from './order-email-copy.ts';

export const AkrosOrderEmailEventSchema = EmailDeliveryEventSchema.pick([
  'ORDER_CREATED',
  'PAYMENT_PENDING',
  'PAYMENT_CONFIRMED',
  'CONFIRMED',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
]);
export type AkrosOrderEmailEvent = typeof AkrosOrderEmailEventSchema.Type;

export interface RenderedEmail {
  readonly html: string;
  readonly subject: string;
  readonly text: string;
}

export const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/** Orders without a market are denominated in CZK. */
export const formatOrderMoney = (order: AkrosOrderInput, numberLocale: string) => {
  const currency = order.market?.currency ?? 'CZK';
  const formatter = new Intl.NumberFormat(numberLocale, {
    currency,
    currencyDisplay: currency === 'PLN' ? 'narrowSymbol' : 'symbol',
    style: 'currency',
  });
  const digits = formatter.formatToParts(0).find(({ type }) => type === 'fraction')?.value.length ?? 0;
  const scale = 10n ** BigInt(digits);
  return (minor: number, style: 'charge' | 'estimate' = 'charge'): string => {
    const whole = BigInt(minor) / scale;
    const remainder = BigInt(Math.abs(minor)) % scale;
    const fraction = remainder.toString().padStart(digits, '0');
    const omitFraction = style === 'estimate' && remainder === 0n;
    return formatter
      .formatToParts(minor < 0 && whole === 0n ? -0 : whole)
      .map(({ type, value }) => {
        if (omitFraction && (type === 'decimal' || type === 'fraction')) {
          return '';
        }
        return type === 'fraction' ? fraction : value;
      })
      .join('')
      .replaceAll('\u00A0', ' ');
  };
};

/** The lines' grosses as the order shows them: the lines, the shipping tariff and the fee add up to the order's total. */
export const lineGrossesMinor = (order: AkrosOrderInput): readonly number[] =>
  orderLineGrossesMinor({ lines: order.lines, pricesIncludeVat: order.pricesIncludeVat, shipping: order.shipping });

const layout = (
  language: string,
  brand: string,
  color: string,
  title: string,
  bodyHtml: string,
  footerHtml: string,
): string =>
  `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
  `<body style="margin:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#18181b">` +
  `<div style="max-width:600px;margin:0 auto;background:#ffffff;padding:24px">` +
  `<div style="font-size:22px;font-weight:bold;color:${color};margin-bottom:16px">${escapeHtml(brand)}</div>` +
  `<h1 style="font-size:18px;margin:0 0 16px">${escapeHtml(title)}</h1>${bodyHtml}` +
  `<hr style="border:none;border-top:1px solid #e4e4e7;margin:24px 0"><div style="font-size:12px;color:#52525b">${footerHtml}</div></div></body></html>`;

/** Personal pickup: the SHIPPED transition means „ready for pickup“, never „handed to a carrier“. */
export const isPickupOrder = (order: AkrosOrderInput): boolean => order.shipping?.method === 'OSOBNI_ODBER';

/**
 * The shopper's name of the order's shipping method in the e-mail's language, by method code (the stored label is the
 * Czech staff and ERP name). Personal pickup names the e-shop's own pickup point, as the order does.
 */
export const shippingMethodName = (
  shipping: NonNullable<AkrosOrderInput['shipping']>,
  language: OrderEmailLanguage,
  brand: string,
): string => {
  const name = orderEmailCopy[language].shippingMethods[shipping.method];
  if (shipping.method !== 'OSOBNI_ODBER') {
    return name;
  }
  if (brand === 'AKROS' && shipping.pickupBranch !== undefined) {
    // The branch is part of the stored pickup label, not a lookup against the shop's current offers.
    return language === 'cs' && shipping.label !== undefined
      ? shipping.label
      : `${name} – ${brand} ${shipping.pickupBranch}`;
  }
  return `${name} – ${brand}`;
};

const awaitingMerchantReview = (order: AkrosOrderInput): boolean =>
  order.payment?.method === 'BANK_TRANSFER_ADVANCE' || pendingToptransFromMinor(order) !== undefined;

/** Czech receipt label of one e-mailed event (shown next to „Odesláno e-mailem“ in the shop and staff app). */
export const orderEventLabel = (order: AkrosOrderInput, event: AkrosOrderEmailEvent): string =>
  Match.value(event).pipe(
    Match.when('ORDER_CREATED', () => 'Přijetí objednávky'),
    Match.when('PAYMENT_PENDING', () =>
      awaitingMerchantReview(order) ? orderEmailCopy.cs.paymentReview.status : 'Čekáme na platbu',
    ),
    Match.when('PAYMENT_CONFIRMED', () => 'Potvrzení úhrady'),
    Match.when('CONFIRMED', () => 'Zpracovává se'),
    Match.when('SHIPPED', () => (isPickupOrder(order) ? 'Připraveno k vyzvednutí' : 'Předáno dopravci')),
    Match.when('DELIVERED', () => 'Dokončená'),
    Match.when('CANCELLED', () => 'Stornovaná'),
    Match.exhaustive,
  );

const orderRecap = (
  order: AkrosOrderInput,
  brand: string,
  copy: OrderEmailCopy,
  shippingName: string | undefined,
  money: ReturnType<typeof formatOrderMoney>,
) => {
  const { payment, shipping } = order;
  const fromMinor = brand === 'AKROS' ? pendingToptransFromMinor(order) : undefined;
  const recap: string[] = [];
  if (shipping !== undefined && shippingName !== undefined) {
    const freight =
      fromMinor === undefined
        ? `${money(shipping.priceMinor)} ${copy.inclVat}`
        : copy.pendingFreight.estimate(money(fromMinor, 'estimate'));
    recap.push(`${copy.shipping} – ${shippingName}: ${freight}`);
  }
  if (payment !== undefined) {
    const method =
      fromMinor !== undefined && payment.method === 'CASH_ON_DELIVERY'
        ? copy.pendingFreight.cod
        : copy.paymentMethods[payment.method];
    const fee = payment.priceMinor ?? 0;
    const feeLabel = fee > 0 ? ` – ${money(fee)}` : '';
    recap.push(`${copy.payment}: ${method}${feeLabel}`);
    if (
      brand === 'AKROS' &&
      payment.method === 'BANK_TRANSFER_ADVANCE' &&
      (order.status === 'NEW' || order.status === 'CONFIRMED') &&
      (payment.status === undefined || payment.status === 'PENDING' || payment.status === 'UNPAID')
    ) {
      recap.push(copy.paymentReview.advanceNote);
    }
  }
  // The stored net and VAT cover goods alone until the carrier's charge is booked.
  const netLabel = fromMinor === undefined ? copy.totalExclVat : copy.pendingFreight.goodsExclVat;
  const grossLabel = fromMinor === undefined ? copy.totalInclVat : copy.pendingFreight.goodsInclVat;
  recap.push(
    `${netLabel}: ${money(order.totalMinor - order.totalVatMinor)}`,
    `${copy.vat}: ${money(order.totalVatMinor)}`,
  );
  return { recap, total: `${grossLabel}: `, totalAmount: money(order.totalMinor) };
};

/** One storefront order e-mail to the shopper, wholly in `language` (the order's Market language). */
export const akrosOrderEmail = (
  order: AkrosOrderInput,
  event: AkrosOrderEmailEvent,
  options: {
    readonly language: OrderEmailLanguage;
    readonly reason?: string | undefined;
    readonly storefrontName?: 'AKROS' | 'ŠroubShop';
    readonly storefrontUrl: string;
  },
): RenderedEmail => {
  const copy = orderEmailCopy[options.language];
  const { number, shipping } = order;
  const brand = options.storefrontName ?? 'ŠroubShop';
  const shippingName = shipping === undefined ? undefined : shippingMethodName(shipping, options.language, brand);
  const { lead, status, subject } = Match.value(event).pipe(
    Match.when('SHIPPED', () => {
      const pickup = isPickupOrder(order);
      return {
        lead: copy.lead.SHIPPED(number, shippingName === undefined ? '' : ` (${shippingName})`, pickup),
        status: pickup ? copy.pickupStatus : copy.carrierStatus,
        subject: copy.subject.SHIPPED(brand, number, pickup),
      };
    }),
    Match.orElse((other) => {
      if (brand === 'AKROS' && other === 'PAYMENT_PENDING' && awaitingMerchantReview(order)) {
        const review = copy.paymentReview;
        return { lead: review.lead(number), status: review.status, subject: review.subject(brand, number) };
      }
      const { reason } = options;
      const reasonSuffix =
        other === 'CANCELLED' && reason !== undefined && reason !== '' ? ` ${copy.reason} ${reason}` : '';
      return {
        lead: `${copy.lead[other](number)}${reasonSuffix}`,
        status: copy.statuses[other],
        subject: copy.subject[other](brand, number),
      };
    }),
  );
  const { numberLocale } = copy;
  const money = formatOrderMoney(order, numberLocale);
  const lineGrosses = lineGrossesMinor(order);
  const lines = order.lines.map((line, index) => {
    const hasVariant = line.variantName !== undefined && line.variantName !== '';
    return {
      name: hasVariant ? `${line.productName} – ${line.variantName}` : line.productName,
      price: money(lineGrosses[index] ?? 0),
      quantity:
        line.cut === undefined
          ? line.quantity.toLocaleString(numberLocale)
          : `${line.cut.pieceCount.toLocaleString(numberLocale)} × ${line.cut.cutLengthMm.toLocaleString(numberLocale)} mm`,
    };
  });
  const { recap, total, totalAmount } = orderRecap(order, brand, copy, shippingName, money);
  const address = order.deliveryAddress;
  const { storefrontUrl } = options;

  const text = [
    copy.greeting,
    lead,
    `${copy.currentStatus}: ${status}`,
    [copy.summary, ...lines.map((l) => `${l.name}\n${copy.quantity}: ${l.quantity}\n${l.price}`)].join('\n\n'),
    [...recap, `${total}${totalAmount}`].join('\n'),
    ...(address === undefined
      ? []
      : [`${copy.deliveryAddress}\n${address.street}\n${address.postalCode} ${address.city}`]),
    `${copy.regards}\n${copy.team(brand)}`,
    `${copy.demoNote}\n${copy.shop(brand)}: ${storefrontUrl}`,
  ].join('\n\n');

  const rows = lines
    .map(
      (l) =>
        `<tr><td style="padding:8px 0;border-bottom:1px solid #f4f4f5">${escapeHtml(l.name)}</td>` +
        `<td style="padding:8px 0;border-bottom:1px solid #f4f4f5;text-align:right">${escapeHtml(l.quantity)}</td>` +
        `<td style="padding:8px 0;border-bottom:1px solid #f4f4f5;text-align:right">${escapeHtml(l.price)}</td></tr>`,
    )
    .join('');
  const deliveryAddress =
    address === undefined
      ? ''
      : `<h2 style="font-size:15px;margin:24px 0 8px">${escapeHtml(copy.deliveryAddress)}</h2>` +
        `<p>${escapeHtml(address.street)}<br>${escapeHtml(address.postalCode)} ${escapeHtml(address.city)}</p>`;
  const header = (label: string, align: 'left' | 'right') =>
    `<th style="text-align:${align};padding:6px 0;border-bottom:1px solid #e4e4e7">${escapeHtml(label)}</th>`;
  const body =
    `<p>${escapeHtml(copy.greeting)}</p>` +
    `<p>${escapeHtml(lead)}</p>` +
    `<p>${escapeHtml(copy.currentStatus)}: <strong>${escapeHtml(status)}</strong></p>` +
    `<h2 style="font-size:15px;margin:24px 0 8px">${escapeHtml(copy.summary)}</h2>` +
    `<table style="width:100%;border-collapse:collapse;font-size:14px">` +
    `<thead><tr>${header(copy.item, 'left')}${header(copy.quantity, 'right')}${header(copy.price, 'right')}</tr></thead>` +
    `<tbody>${rows}</tbody></table>` +
    `<p style="margin:12px 0 0">${recap.map(escapeHtml).join('<br>')}<br>` +
    `${escapeHtml(total)}<strong>${escapeHtml(totalAmount)}</strong></p>${deliveryAddress}` +
    `<p>${escapeHtml(copy.regards)}<br>${escapeHtml(copy.team(brand))}</p>`;
  const footer =
    `<p style="margin:0 0 8px">${escapeHtml(copy.demoNote)}</p>` +
    `<p style="margin:0">${escapeHtml(copy.shop(brand))}: <a href="${escapeHtml(storefrontUrl)}">${escapeHtml(storefrontUrl)}</a></p>`;

  return {
    html: layout(options.language, brand, brand === 'AKROS' ? '#e5a900' : '#c8102e', subject, body, footer),
    subject,
    text,
  };
};

/**
 * Where the shopper downloads one ERP document of the order: the storefront's document route with the order's secret
 * submission id as the proof, so the link works without signing in (akros-storefront `orderDocumentHref`).
 */
export const orderDocumentUrl = (
  storefrontUrl: string,
  order: Pick<AkrosOrderInput, 'id'>,
  document: Pick<AkrosOrderDocument, 'kind' | 'number'>,
  proof: string,
): string =>
  `${storefrontUrl.endsWith('/') ? storefrontUrl.slice(0, -1) : storefrontUrl}/api/ontos/orders/${encodeURIComponent(order.id)}/documents/${encodeURIComponent(
    `${document.kind}~${document.number}`,
  )}?proof=${encodeURIComponent(proof)}`;

/** The e-mail of one ERP document whose PDF arrived, wholly in `language`, with its download link. */
export const akrosOrderDocumentEmail = (
  order: AkrosOrderInput,
  document: AkrosOrderDocument,
  options: {
    readonly downloadUrl: string;
    readonly language: OrderEmailLanguage;
    readonly storefrontName?: 'AKROS' | 'ŠroubShop';
    readonly storefrontUrl: string;
  },
): RenderedEmail => {
  const copy = orderEmailCopy[options.language];
  const brand = options.storefrontName ?? 'ŠroubShop';
  const name = `${copy.document.kinds[document.kind]} ${document.number}`;
  const subject = copy.document.subject(brand, name, order.number);
  const lead = copy.document.lead(order.number, name);
  const { downloadUrl, storefrontUrl } = options;
  const text = [
    copy.greeting,
    lead,
    `${copy.document.download}: ${downloadUrl}`,
    `${copy.regards}\n${copy.team(brand)}`,
    `${copy.demoNote}\n${copy.shop(brand)}: ${storefrontUrl}`,
  ].join('\n\n');
  const body =
    `<p>${escapeHtml(copy.greeting)}</p>` +
    `<p>${escapeHtml(lead)}</p>` +
    `<p><a href="${escapeHtml(downloadUrl)}" style="font-weight:bold">${escapeHtml(copy.document.download)}: ${escapeHtml(name)}</a></p>` +
    `<p>${escapeHtml(copy.regards)}<br>${escapeHtml(copy.team(brand))}</p>`;
  const footer =
    `<p style="margin:0 0 8px">${escapeHtml(copy.demoNote)}</p>` +
    `<p style="margin:0">${escapeHtml(copy.shop(brand))}: <a href="${escapeHtml(storefrontUrl)}">${escapeHtml(storefrontUrl)}</a></p>`;
  return {
    html: layout(options.language, brand, brand === 'AKROS' ? '#e5a900' : '#c8102e', subject, body, footer),
    subject,
    text,
  };
};

/** AKROS return address for goods withdrawn by the customer. */
export const AKROS_RETURN_ADDRESS = 'AKROS, s.r.o., Chřibská 2017/41, 182 00 Praha 8';

/** Czech confirmation of a received withdrawal statement; the declaration text is copied verbatim from storage. */
export const storefrontWithdrawalEmail = (withdrawal: StorefrontWithdrawalInput): RenderedEmail => {
  const subject = `Potvrzení přijetí odstoupení od smlouvy – objednávka č. ${withdrawal.orderNumber}`;
  const returnInstruction =
    'Pokud jste již zboží převzali, zašlete nám jej prosím nejpozději do 14 dnů od odstoupení od smlouvy na níže uvedenou adresu, pokud jsme se nedohodli jinak.';
  const text = [
    'Dobrý den,',
    'potvrzujeme přijetí Vašeho prohlášení o odstoupení od kupní smlouvy uzavřené prostřednictvím našeho e-shopu.',
    'Obsah přijatého prohlášení',
    withdrawal.declarationText,
    returnInstruction,
    AKROS_RETURN_ADDRESS,
    'S pozdravem\nAKROS',
  ].join('\n\n');
  const paragraphs = text
    .split(/\n{2,}/u)
    .map((paragraph) => {
      if (paragraph === 'Obsah přijatého prohlášení') {
        return `<h2 style="font-size:15px;margin:24px 0 8px">${escapeHtml(paragraph)}</h2>`;
      }
      return `<p style="margin:0 0 12px">${escapeHtml(paragraph).replaceAll('\n', '<br>')}</p>`;
    })
    .join('');
  return {
    html: layout('cs', 'AKROS', '#e5a900', subject, paragraphs, ''),
    subject,
    text,
  };
};

/** Display name of the issuing company: legal name without the „(demo)“ suffix. */
export const companyDisplayName = (legalName: string | null): string =>
  (legalName ?? '').replace(/(?<!\s)\s*\(demo\)\s*$/iu, '').trim() || 'Finanční oddělení';

/** Payment reminder in the name of the company that issued the invoice (Siampark, Obchodní firma, …). */
export const rentReminderEmail = (input: RentReminderInput): RenderedEmail => {
  const company = companyDisplayName(input.legalName);
  const { invoiceNumber } = input;
  const subject =
    invoiceNumber === null || invoiceNumber === ''
      ? `${company} – upomínka k neuhrazené faktuře`
      : `${company} – upomínka k faktuře ${invoiceNumber}`;
  const footerText = `Ukázkové prostředí OntOS (DEMO): e-mail odeslán přes SMTP z finančního modulu OntOS jménem společnosti ${company}.`;
  const text = `${input.reminder.text}\n\n—\n${footerText}`;
  const paragraphs = input.reminder.text
    .split(/\n{2,}/u)
    .map((paragraph) => `<p style="margin:0 0 12px">${escapeHtml(paragraph).replaceAll('\n', '<br>')}</p>`)
    .join('');
  const color = input.legalEntityId === SIAMPARK_LEGAL_ENTITY_ID ? '#0f766e' : '#1e3a8a';
  return { html: layout('cs', company, color, subject, paragraphs, escapeHtml(footerText)), subject, text };
};

/** Same wording as the in-app notification centre (facility-operations locales agenda.json „inbox.category“). */
export const agendaCategoryLabels = {
  ASSIGNED: 'Přiřazeno vám',
  CHANGE: 'Změna',
  DEADLINE: 'Blíží se termín',
  OVERDUE: 'Po termínu',
} satisfies Readonly<Record<AgendaNotificationInput['category'], string>>;

const czechDate = (iso: string): string => {
  const [year, month, day] = iso.slice(0, 10).split('-');
  return `${Number(day)}. ${Number(month)}. ${year}`;
};

/** One e-mail per delivery batch (all notifications one person received at the same instant) from the agenda. */
export const agendaNotificationEmail = (input: {
  readonly appUrl: string;
  readonly legalName: string | null;
  readonly notifications: readonly AgendaNotificationInput[];
}): RenderedEmail => {
  const company = companyDisplayName(input.legalName);
  const items = input.notifications;
  const [first] = items;
  const count = items.length;
  const plural = Match.value(count).pipe(
    Match.when(1, () => 'nové upozornění'),
    Match.when(
      (value) => value < 5,
      () => 'nová upozornění',
    ),
    Match.orElse(() => 'nových upozornění'),
  );
  const subject =
    count === 1 && first !== undefined
      ? `${company} – ${agendaCategoryLabels[first.category].toLowerCase()}: ${first.title}`
      : `${company} – ${count} ${plural} v agendě`;
  const linkOf = (item: AgendaNotificationInput) => `${input.appUrl}/cs${item.href ?? '/provoz/agenda?tab=notifikace'}`;
  const lineOf = (item: AgendaNotificationInput) =>
    [
      `${agendaCategoryLabels[item.category]}: ${item.title}`,
      ...(item.detail === undefined ? [] : [item.detail]),
      ...(item.dueDate === undefined ? [] : [`Termín: ${czechDate(item.dueDate)}`]),
      `Otevřít: ${linkOf(item)}`,
    ].join('\n');
  const footerText =
    `Ukázkové prostředí OntOS (DEMO): e-mail odeslán přes SMTP z agendy OntOS (${company}), protože máte v nastavení ` +
    'upozornění zapnuté posílání e-mailem. Změnit to můžete v Moje agenda → Nastavení upozornění.';
  const agendaUrl = `${input.appUrl}/cs/provoz/agenda`;
  const introduction = count === 1 ? 'v agendě máte nové upozornění:' : `v agendě máte ${count} ${plural}:`;
  const text = [
    'Dobrý den,',
    introduction,
    ...items.map(lineOf),
    `Všechna upozornění: ${agendaUrl}`,
    `—\n${footerText}`,
  ].join('\n\n');
  const rows = items
    .map((item) => {
      const detail =
        item.detail === undefined ? '' : `<br><span style="color:#52525b">${escapeHtml(item.detail)}</span>`;
      const dueDate = item.dueDate === undefined ? '' : `<br>Termín: ${escapeHtml(czechDate(item.dueDate))}`;
      return (
        `<li style="margin:0 0 12px"><strong>${escapeHtml(agendaCategoryLabels[item.category])}:</strong> ` +
        `<a href="${escapeHtml(linkOf(item))}">${escapeHtml(item.title)}</a>${detail}${dueDate}</li>`
      );
    })
    .join('');
  const body =
    `<p>Dobrý den,</p><p>${escapeHtml(introduction)}</p>` +
    `<ul style="padding-left:20px">${rows}</ul>` +
    `<p><a href="${escapeHtml(agendaUrl)}">Otevřít Moje agenda</a></p>`;
  return { html: layout('cs', company, '#0f766e', subject, body, escapeHtml(footerText)), subject, text };
};
