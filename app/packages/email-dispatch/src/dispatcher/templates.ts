import { amountRuleOf, lineGrossMinor as orderLineGrossMinor } from '@app/shared-contracts/order-line-amounts';
import { Match } from 'effect';
import type { AgendaNotificationInput, AkrosOrderInput, RentReminderInput } from './contract.ts';
import { EmailDeliveryEventSchema, SIAMPARK_LEGAL_ENTITY_ID } from './contract.ts';

export const AkrosOrderEmailEventSchema = EmailDeliveryEventSchema.pick([
  'ORDER_CREATED',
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

const currencySymbols = { CZK: 'Kč', EUR: '€', PLN: 'zł' } as const;

/** Amounts of one order in the currency of the Market it was placed in (CZK for orders without a Market). */
export const formatOrderMoney =
  (order: AkrosOrderInput) =>
  (minor: number): string =>
    `${(minor / 100).toLocaleString('cs-CZ', { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${
      currencySymbols[order.market?.currency ?? 'CZK']
    }`;

/** A line's gross as the order shows it (net first; an order stored gross first shows its stored line gross). */
export const lineGrossMinor = (order: AkrosOrderInput, line: AkrosOrderInput['lines'][number]): number =>
  orderLineGrossMinor(line, amountRuleOf(order));

const layout = (brand: string, color: string, title: string, bodyHtml: string, footerHtml: string): string =>
  `<!doctype html><html lang="cs"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
  `<body style="margin:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#18181b">` +
  `<div style="max-width:600px;margin:0 auto;background:#ffffff;padding:24px">` +
  `<div style="font-size:22px;font-weight:bold;color:${color};margin-bottom:16px">${escapeHtml(brand)}</div>` +
  `<h1 style="font-size:18px;margin:0 0 16px">${escapeHtml(title)}</h1>${bodyHtml}` +
  `<hr style="border:none;border-top:1px solid #e4e4e7;margin:24px 0"><div style="font-size:12px;color:#52525b">${footerHtml}</div></div></body></html>`;

const statusLabels = {
  CANCELLED: 'Stornovaná',
  CONFIRMED: 'Zpracovává se',
  DELIVERED: 'Dokončená',
  ORDER_CREATED: 'Nová',
  SHIPPED: 'Předáno dopravci',
} satisfies Readonly<Record<AkrosOrderEmailEvent, string>>;

const demoNote =
  'Ukázkové prostředí OntOS (DEMO): tento e-mail byl skutečně odeslán přes SMTP, ale zboží se nevychystává, ' +
  'nepředává dopravci ani nedoručuje a nic se neplatí.';

/** Personal pickup: the SHIPPED transition means „ready for pickup“, never „handed to a carrier“. */
export const isPickupOrder = (order: AkrosOrderInput): boolean => order.shipping?.method === 'OSOBNI_ODBER';

/** Customer-facing shipping label: the staff-side „(simulace)“ marker is covered by the DEMO footer instead. */
export const customerShippingLabel = (order: AkrosOrderInput): string =>
  (order.shipping?.label ?? 'doprava dle objednávky').replace(/(?<!\s)\s*\(simulace\)\s*$/u, '').trim() ||
  'doprava dle objednávky';

/** Czech receipt label of one e-mailed event (shown next to „Odesláno e-mailem“ in the shop and staff app). */
export const orderEventLabel = (order: AkrosOrderInput, event: AkrosOrderEmailEvent): string =>
  Match.value(event).pipe(
    Match.when('ORDER_CREATED', () => 'Přijetí objednávky'),
    Match.when('CONFIRMED', () => 'Zpracovává se'),
    Match.when('SHIPPED', () => (isPickupOrder(order) ? 'Připraveno k vyzvednutí' : 'Předáno dopravci')),
    Match.when('DELIVERED', () => 'Dokončená'),
    Match.when('CANCELLED', () => 'Stornovaná'),
    Match.exhaustive,
  );

const subjectOf = (event: AkrosOrderEmailEvent, number: string, pickup: boolean, brand: string): string =>
  Match.value(event).pipe(
    Match.when('ORDER_CREATED', () => `${brand} – přijali jsme vaši objednávku ${number}`),
    Match.when('CONFIRMED', () => `${brand} – objednávka ${number} se zpracovává`),
    Match.when('SHIPPED', () =>
      pickup
        ? `${brand} – objednávka ${number} je připravena k vyzvednutí`
        : `${brand} – objednávka ${number} byla předána dopravci`,
    ),
    Match.when('DELIVERED', () => `${brand} – objednávka ${number} je dokončená`),
    Match.when('CANCELLED', () => `${brand} – objednávka ${number} byla stornována`),
    Match.exhaustive,
  );

const leadOf = (event: AkrosOrderEmailEvent, number: string, shippingLabel: string, pickup: boolean): string =>
  Match.value(event).pipe(
    Match.when(
      'ORDER_CREATED',
      () => `Děkujeme za vaši objednávku č. ${number}. Přijali jsme ji a předali ke zpracování.`,
    ),
    Match.when(
      'CONFIRMED',
      () => `Vaši objednávku č. ${number} jsme přijali ke zpracování a připravujeme ji k expedici.`,
    ),
    Match.when('SHIPPED', () =>
      pickup
        ? `Objednávka č. ${number} je připravena k vyzvednutí (${shippingLabel}).`
        : `Objednávku č. ${number} jsme předali dopravci (${shippingLabel}).`,
    ),
    Match.when('DELIVERED', () => `Objednávka č. ${number} je dokončená. Děkujeme za nákup.`),
    Match.when('CANCELLED', () => `Objednávka č. ${number} byla stornována.`),
    Match.exhaustive,
  );

export const akrosOrderEmail = (
  order: AkrosOrderInput,
  event: AkrosOrderEmailEvent,
  options: {
    readonly reason?: string | undefined;
    readonly storefrontName?: 'AKROS' | 'ŠroubShop';
    readonly storefrontUrl: string;
  },
): RenderedEmail => {
  const { number } = order;
  const pickup = isPickupOrder(order);
  const shippingLabel = customerShippingLabel(order);
  const brand = options.storefrontName ?? 'ŠroubShop';
  const subject = subjectOf(event, number, pickup, brand);
  const { reason } = options;
  const reasonSuffix = event === 'CANCELLED' && reason !== undefined && reason !== '' ? ` Důvod: ${reason}` : '';
  const lead = `${leadOf(event, number, shippingLabel, pickup)}${reasonSuffix}`;
  const status = event === 'SHIPPED' && pickup ? 'Připraveno k vyzvednutí' : statusLabels[event];
  const money = formatOrderMoney(order);
  const lines = order.lines.map((line) => {
    const hasVariant = line.variantName !== undefined && line.variantName !== '';
    return {
      name: hasVariant ? `${line.productName} – ${line.variantName}` : line.productName,
      price: money(lineGrossMinor(order, line)),
      quantity:
        line.cut === undefined
          ? line.quantity.toLocaleString('cs-CZ')
          : `${line.cut.pieceCount.toLocaleString('cs-CZ')} × ${line.cut.cutLengthMm.toLocaleString('cs-CZ')} mm`,
    };
  });
  const shippingPrice = money(order.shipping?.priceMinor ?? 0);
  // The stored totals: VAT is computed once per rate over all the order's nets (shipping included), so the recap is
  // net + VAT = total; line grosses and the shipping tariff are information and can differ from it by a rounding unit.
  const net = money(order.totalMinor - order.totalVatMinor);
  const total = money(order.totalMinor);
  const vat = money(order.totalVatMinor);
  const address = order.deliveryAddress;
  const { storefrontUrl } = options;

  const text = [
    'Dobrý den,',
    lead,
    `Aktuální stav: ${status}`,
    ['Shrnutí objednávky', ...lines.map((l) => `${l.name}\nMnožství: ${l.quantity}\n${l.price}`)].join('\n\n'),
    `Doprava – ${shippingLabel}: ${shippingPrice} vč. DPH\nCelkem bez DPH: ${net}\nDPH: ${vat}\nCelkem vč. DPH: ${total}`,
    ...(address === undefined ? [] : [`Doručovací adresa\n${address.street}\n${address.postalCode} ${address.city}`]),
    `S pozdravem\nTým e-shopu ${brand}`,
    `${demoNote}\nObchod ${brand}: ${storefrontUrl}`,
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
      : `<h2 style="font-size:15px;margin:24px 0 8px">Doručovací adresa</h2>` +
        `<p>${escapeHtml(address.street)}<br>${escapeHtml(address.postalCode)} ${escapeHtml(address.city)}</p>`;
  const body =
    `<p>Dobrý den,</p>` +
    `<p>${escapeHtml(lead)}</p>` +
    `<p>Aktuální stav: <strong>${escapeHtml(status)}</strong></p>` +
    `<h2 style="font-size:15px;margin:24px 0 8px">Shrnutí objednávky</h2>` +
    `<table style="width:100%;border-collapse:collapse;font-size:14px">` +
    `<thead><tr>` +
    `<th style="text-align:left;padding:6px 0;border-bottom:1px solid #e4e4e7">Položka</th>` +
    `<th style="text-align:right;padding:6px 0;border-bottom:1px solid #e4e4e7">Množství</th>` +
    `<th style="text-align:right;padding:6px 0;border-bottom:1px solid #e4e4e7">Cena</th>` +
    `</tr></thead><tbody>${rows}</tbody></table>` +
    `<p style="margin:12px 0 0">Doprava – ${escapeHtml(shippingLabel)}: ${escapeHtml(shippingPrice)} vč. DPH<br>` +
    `Celkem bez DPH: ${escapeHtml(net)}<br>` +
    `DPH: ${escapeHtml(vat)}<br>` +
    `Celkem vč. DPH: <strong>${escapeHtml(total)}</strong></p>${deliveryAddress}<p>S pozdravem<br>Tým e-shopu ${brand}</p>`;
  const footer =
    `<p style="margin:0 0 8px">${escapeHtml(demoNote)}</p>` +
    `<p style="margin:0">Obchod ${brand}: <a href="${escapeHtml(storefrontUrl)}">${escapeHtml(storefrontUrl)}</a></p>`;

  return { html: layout(brand, brand === 'AKROS' ? '#e5a900' : '#c8102e', subject, body, footer), subject, text };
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
  return { html: layout(company, color, subject, paragraphs, escapeHtml(footerText)), subject, text };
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
  return { html: layout(company, '#0f766e', subject, body, escapeHtml(footerText)), subject, text };
};
