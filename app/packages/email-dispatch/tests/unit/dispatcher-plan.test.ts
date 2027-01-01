import { Effect, Option, Schema } from 'effect';
import { describe, expect, it as test } from 'effect-rstest';
import type {
  AgendaRecipientInput,
  AkrosOrderInput,
  RentReminderInput,
  StorefrontWithdrawalInput,
} from '../../src/dispatcher/contract.ts';
import { AkrosOrderInputSchema, StorefrontWithdrawalInputSchema } from '../../src/dispatcher/contract.ts';
import {
  deliveryOutcomeOf,
  orderEmailEvents,
  planAgendaEmails,
  planAkrosOrderEmails,
  planRentReminderEmail,
  planStorefrontInquiryEmail,
  planStorefrontWithdrawalEmail,
} from '../../src/dispatcher/plan.ts';
import { recipientKind, testCaptureFromEnvironment } from '../../src/dispatcher/recipients.ts';
import { addressOf, agendaSenderFor, senderFor } from '../../src/dispatcher/senders.ts';
import { akrosOrderEmail, formatOrderMoney } from '../../src/dispatcher/templates.ts';

const orderId = 'e8747ac9-8730-4fc5-b7ba-8ae9f9daade1';
const enabledSince = '2026-10-21T07:00:00.000Z';
const planOptions = {
  enabledSince,
  language: 'cs' as const,
  legalEntityId: '71000000-0000-4000-8000-000000000024',
  storefrontName: 'ŠroubShop' as const,
  storefrontUrl: 'http://localhost:3070',
  tenantId: '70000000-0000-4000-8000-000000000020',
};

const internalCarrierStatus = 'Předáno dopravci (simulace)';
const baseOrder: AkrosOrderInput = {
  channel: 'STOREFRONT',
  contact: { email: 'pavel@zakaznik.example', name: 'Pavel Dvořák' },
  createdAt: '2026-10-21T08:00:00.000Z',
  deliveryAddress: { city: 'Praha 10', country: 'CZ', postalCode: '102 00', street: 'Průmyslová 1420' },
  history: [
    { at: '2026-10-21T08:00:00.000Z', kind: 'CREATED' },
    { after: 'Zpracovává se', at: '2026-10-21T08:01:00.000Z', kind: 'STATUS' },
    { after: 'Připravená k předání', at: '2026-10-21T08:02:00.000Z', kind: 'STATUS' },
    { after: internalCarrierStatus, at: '2026-10-21T08:03:00.000Z', kind: 'STATUS' },
    { after: 'Dokončená', at: '2026-10-21T08:04:00.000Z', kind: 'STATUS' },
  ],
  id: orderId,
  lines: [
    {
      productName: 'ŠROUBY DIN 912/A2',
      quantity: 500,
      sku: '10091200010004',
      unitPriceMinor: 108,
      variantName: 'šroub M 1.6 x 4',
      vatRate: 21,
    },
  ],
  number: 'OBJ-2026-0030',
  pricesIncludeVat: true,
  shipping: { method: 'OSOBNI_ODBER', priceMinor: 0, vatRate: 21 },
  status: 'DELIVERED',
  totalMinor: 54_000,
  totalVatMinor: 9372,
  updatedAt: '2026-10-21T08:05:00.000Z',
};

const reminder: RentReminderInput = {
  invoiceDirection: 'OUTGOING',
  invoiceNumber: 'FV-2026-0007',
  legalEntityId: '71000000-0000-4000-8000-000000000021',
  legalName: 'Nájempark',
  reminder: {
    createdAt: '2026-10-21T09:00:00.000Z',
    deliveryMode: 'EMAIL',
    id: 'rem-0001',
    invoiceResourceId: 'inv-0007',
    recipient: ' obchod@najempark.demo ',
    text: 'Dobrý den,\n\nk faktuře FV-2026-0007 nebyla dosud přijata úhrada.',
  },
  tenantId: '70000000-0000-4000-8000-000000000001',
};

describe('AKROS order e-mail', () => {
  test('uses the AKROS brand and the saved quantity and price of a cut', () => {
    const [line] = baseOrder.lines;
    if (line === undefined) {
      throw new Error('Missing fixture order line.');
    }
    const [created] = planAkrosOrderEmails(
      {
        ...baseOrder,
        lines: [
          {
            ...line,
            cut: {
              cutLengthMm: 2000,
              cuttingGrossMinor: 2400,
              cuttingVatMinor: 417,
              materialNetMinor: 24_000,
              pieceCount: 3,
            },
          },
        ],
      },
      {
        enabledSince: '2026-10-01T00:00:00.000Z',
        language: 'cs',
        legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
        storefrontName: 'AKROS',
        storefrontUrl: 'https://akros.example.test',
        tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
      },
    );
    expect(created?.subject).toContain(baseOrder.number);
    expect(created?.text).toContain(`3 × ${(2000).toLocaleString('cs-CZ')} mm`);
    expect(created?.text).toContain('314,40 Kč');
    expect(created?.html).toContain('https://akros.example.test');
    expect(created?.html).not.toContain('ŠroubShop');
    expect(created?.html).toContain('src="https://www.akros.cz/data/upload/images/assets/logo-1.png"');
    expect(created?.html).not.toContain('SMTP');
  });
});

describe('AKROS order created confirmation e-mail', () => {
  const confirmationOrder: AkrosOrderInput = {
    billingAddress: { city: 'Brno', country: 'CZ', postalCode: '602 00', street: 'Masarykova 1' },
    billingCompany: { dic: 'CZ12345678', ico: '12345678', name: 'Firma s.r.o.' },
    channel: 'STOREFRONT',
    contact: { email: 'buyer@firma.cz', name: 'Jan Novák', phone: '777 123 456' },
    createdAt: '2026-12-10T08:00:00.000Z',
    deliveryAddress: { city: 'Praha 8', country: 'CZ', postalCode: '182 00', street: 'Chřibská 207/41' },
    deliveryRecipient: { firstName: 'Petr', lastName: 'Světlý', phone: '777 654 321' },
    id: orderId,
    lines: [
      {
        productName: 'Šroub M6',
        quantity: 10,
        sku: 'SKU-1',
        unit: 'ks',
        unitPriceMinor: 1000,
        variantName: 'nerez A2',
        vatRate: 21,
      },
    ],
    market: { currency: 'CZK', marketCode: 'AKROS-CZ', marketId: 'market' },
    note: 'Prosím doručit po 12. hodině.',
    number: 'OBJ-2026-0200',
    payment: { method: 'BANK_TRANSFER_ADVANCE', priceMinor: 0, status: 'UNPAID' },
    pricesIncludeVat: false,
    shipping: { method: 'PPL', priceMinor: 12_100, vatRate: 21 },
    status: 'NEW',
    totalMinor: 24_200,
    totalVatMinor: 4200,
    updatedAt: '2026-12-10T08:00:00.000Z',
  };
  const confirmationOptions = {
    enabledSince: '2026-12-01T00:00:00.000Z',
    language: 'cs' as const,
    legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
    storefrontName: 'AKROS' as const,
    storefrontUrl: 'https://akros.example.test',
    tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
  };
  const created = (order: AkrosOrderInput = confirmationOrder) => planAkrosOrderEmails(order, confirmationOptions)[0];

  test('keeps the delivery choice and order-time quantities through the dispatcher read in both formats', () => {
    for (const [shipTogether, instruction] of [
      [false, 'Částečné dodání povoleno'],
      [true, 'Odeslat objednávku najednou'],
    ] as const) {
      const order = Schema.decodeUnknownSync(Schema.toEncoded(AkrosOrderInputSchema))({
        ...confirmationOrder,
        lines: [
          { backordered: 94, inStock: 6 },
          { backordered: 0, inStock: 100 },
          { backordered: 100, inStock: 0 },
        ].map((availabilityAtOrder, index) => ({
          availabilityAtOrder,
          productName: 'Lepidlo',
          quantity: 100,
          sku: `SKU-${index}`,
          unit: 'ks',
          unitPriceMinor: 1000,
          vatRate: 21,
        })),
        shipTogether,
        totalMinor: 375_100,
        totalVatMinor: 65_100,
      });
      const email = created(order);
      for (const body of [email?.text, email?.html]) {
        expect(body).toContain(instruction);
        expect(body).toContain('Množství při objednání');
        expect(body).toContain('100 ks celkem · 6 ks skladem · 94 ks na objednání');
        expect(body).toContain('100 ks celkem · 100 ks skladem · 0 ks na objednání');
        expect(body).toContain('100 ks celkem · 0 ks skladem · 100 ks na objednání');
      }
    }
  });

  test('shows the supplier, both parties, order details, item columns, note and totals', () => {
    const email = created();
    expect(email?.subject).toContain(confirmationOrder.number);
    expect(email?.html).toContain('https://www.akros.cz/data/upload/images/assets/logo-1.png');
    for (const detail of [
      'Přehled objednávky',
      'Dodavatel',
      'AKROS, s.r.o.',
      '00536792',
      'CZ00536792',
      'akros@akros.cz',
      '737 591 849',
      'Nakupující – fakturační adresa',
      'Jan Novák',
      'Firma s.r.o.',
      '12345678',
      'CZ12345678',
      'buyer@firma.cz',
      '777 123 456',
      'Nakupující – doručovací adresa',
      'Petr Světlý',
      '777 654 321',
      'Bližší informace o objednávce',
      'Bankovní převod',
      'PPL – doručení na adresu: 121,00 Kč vč. DPH',
      'Položky objednávky',
      'Kód produktu',
      'Cena za kus vč. DPH',
      'Cena bez DPH',
      'Cena s DPH',
      'SKU-1',
      'Šroub M6 – nerez A2',
      '12,10 Kč',
      '100,00 Kč',
      '121,00 Kč',
      'Shrnutí objednávky',
      '200,00 Kč',
      '42,00 Kč',
      '242,00 Kč',
      'Poznámka k objednávce',
      'Prosím doručit po 12. hodině.',
      'Tým e-shopu AKROS',
    ]) {
      expect(email?.html).toContain(detail);
      expect(email?.text).toContain(detail);
    }
    expect(email?.text).toContain('Platba: Bankovní převod');
    expect(email?.text).toContain('Adresa: Masarykova 1, 602 00 Brno, CZ');
    expect(email?.html).toContain('Masarykova 1<br>602 00 Brno<br>CZ');
    expect(email?.text).toContain('Adresa: Chřibská 207/41, 182 00 Praha 8, CZ');
    expect(email?.html).toContain('Chřibská 207/41<br>182 00 Praha 8<br>CZ');
    expect(email?.text).toContain('AKROS, s.r.o.\nChřibská 207/41, 182 00 Praha 8 – Ďáblice');
    expect(email?.html).not.toContain('ŠroubShop');
    expect(email?.html).not.toContain('AKROS b2c');
    for (const body of [email?.text, email?.html]) {
      expect(body).not.toContain('Pokyn k dodání');
      expect(body).not.toContain('Množství při objednání');
    }
  });

  test('decodes a persisted order with its billing company, addresses, recipient and note', () => {
    const decoded = Schema.decodeUnknownSync(Schema.toEncoded(AkrosOrderInputSchema))(confirmationOrder);
    expect(decoded.billingCompany).toEqual(confirmationOrder.billingCompany);
    expect(decoded.billingAddress).toEqual(confirmationOrder.billingAddress);
    expect(decoded.deliveryRecipient).toEqual(confirmationOrder.deliveryRecipient);
    expect(decoded.note).toBe(confirmationOrder.note);
    expect(created(decoded)?.html).toContain('Firma s.r.o.');
  });

  test('keeps the advance-payment note and omits empty sections for an order without the newer fields', () => {
    const email = created();
    expect(email?.text).toContain('Pokyny k platbě vám obchodník pošle po ověření ceny a dostupnosti zboží.');
    expect(email?.html).toContain('Pokyny k platbě vám obchodník pošle po ověření ceny a dostupnosti zboží.');

    const legacy: AkrosOrderInput = {
      channel: 'STOREFRONT',
      contact: { email: 'pavel@zakaznik.example', name: '<b>Pavel</b>' },
      createdAt: '2026-12-10T08:00:00.000Z',
      deliveryAddress: { city: 'Praha 10', country: 'CZ', postalCode: '102 00', street: 'Průmyslová 1420' },
      id: orderId,
      lines: [{ productName: 'Šroub & matice', quantity: 1, sku: 'A<1>', unitPriceMinor: 100, vatRate: 21 }],
      note: '<script>alert(1)</script>\nDruhý řádek',
      number: 'OBJ-2026-0201',
      pricesIncludeVat: false,
      status: 'NEW',
      totalMinor: 121,
      totalVatMinor: 21,
      updatedAt: '2026-12-10T08:00:00.000Z',
    };
    const plain = created(legacy);
    expect(plain?.html).toContain('&lt;b&gt;Pavel&lt;/b&gt;');
    expect(plain?.html).not.toContain('<b>Pavel</b>');
    expect(plain?.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;<br>Druhý řádek');
    expect(plain?.html).not.toContain('<script>');
    expect(plain?.html).toContain('Šroub &amp; matice');
    expect(plain?.html).toContain('A&lt;1&gt;');
    expect(plain?.html).toContain('Nakupující – fakturační adresa');
    expect(plain?.text).toContain('Adresa: Průmyslová 1420, 102 00 Praha 10, CZ');
    expect(plain?.text).not.toContain('Společnost');
    expect(plain?.text).not.toContain('Bližší informace o objednávce');
    expect(plain?.html).not.toContain('Bližší informace o objednávce');
  });
});

describe('ERP document e-mails', () => {
  const proof = 'sf-12345678-1234-4234-8234-123456789abc';
  const withDocuments: AkrosOrderInput = {
    ...baseOrder,
    clientRequestId: proof,
    erpState: {
      documents: [
        {
          file: { filename: 'FV-12-2026.pdf' },
          issuedAt: '2026-10-22T08:00:00.000Z',
          kind: 'INVOICE',
          number: 'FV-12/2026',
        },
        { kind: 'DELIVERY_NOTE', number: 'DL-3/2026' },
        { file: { filename: 'DB-1.pdf' }, kind: 'CREDIT_NOTE', number: 'DB-1/2026' },
      ],
      observedAt: '2026-10-23T08:00:00.000Z',
    },
  };
  const shop = { ...planOptions, storefrontUrl: 'https://akros.example.test/' };
  const documentEmails = (order: AkrosOrderInput, options: Parameters<typeof planAkrosOrderEmails>[1] = shop) =>
    planAkrosOrderEmails(order, options).filter((email) => email.event === 'ERP_DOCUMENT');

  test('plans one e-mail per document with a PDF, once by its kind and number, with a link proven by the order', () => {
    expect(documentEmails(withDocuments, { ...shop, storefrontName: 'AKROS' })).toEqual([]);
    const emails = documentEmails(withDocuments);
    expect(emails.map(({ dedupeKey, eventAt }) => ({ dedupeKey, eventAt }))).toEqual([
      {
        dedupeKey: `akros-order:${orderId}:ERP_DOCUMENT:INVOICE:FV-12/2026`,
        eventAt: '2026-10-22T08:00:00.000Z',
      },
      {
        dedupeKey: `akros-order:${orderId}:ERP_DOCUMENT:CREDIT_NOTE:DB-1/2026`,
        eventAt: '2026-10-23T08:00:00.000Z',
      },
    ]);
    const [invoice] = emails;
    const link = `https://akros.example.test/api/ontos/orders/${orderId}/documents/${encodeURIComponent('INVOICE~FV-12/2026')}?proof=${proof}`;
    expect(invoice?.subject).toContain('FV-12/2026');
    expect(invoice?.subject).toContain(baseOrder.number);
    expect(invoice?.text).toContain(link);
    expect(invoice?.html).toContain(`href="${link}"`);
  });

  test('writes the document e-mail in the order language', () => {
    const [slovak] = documentEmails(withDocuments, { ...shop, language: 'sk' });
    expect(slovak?.html).toContain('<html lang="sk">');
    expect(slovak?.subject).toContain('FV-12/2026');
    const [english] = documentEmails(withDocuments, { ...shop, language: 'en' });
    expect(english?.html).toContain('<html lang="en">');
    expect(english?.subject).toContain('FV-12/2026');
  });

  test('sends none without the order proof, after a demo cleanup or for an order outside the e-mails', () => {
    const { clientRequestId: _proof, ...unproven } = withDocuments;
    expect(documentEmails(unproven)).toEqual([]);
    expect(documentEmails({ ...withDocuments, demoCleanup: { at: '2026-10-22T07:00:00.000Z' } })).toEqual([]);
    expect(documentEmails({ ...withDocuments, channel: 'STAFF' })).toEqual([]);
  });
});

const shipped = (order: AkrosOrderInput) => planAkrosOrderEmails(order, planOptions).find((e) => e.event === 'SHIPPED');

describe('ŠroubShop order e-mail planning', () => {
  test('uses the pseudonym in every subject, signature and HTML header for the fixed demo company', () => {
    for (const event of ['ORDER_CREATED', 'CONFIRMED', 'SHIPPED', 'DELIVERED', 'CANCELLED'] as const) {
      const rendered = akrosOrderEmail(baseOrder, event, {
        language: 'cs',
        storefrontUrl: 'https://ontos-stage-shop.web-revolution.cz',
      });
      expect(rendered.subject).toContain('ŠroubShop');
      expect(rendered.text).toContain('ŠroubShop');
      expect(`${rendered.subject}${rendered.html}${rendered.text}`).not.toMatch(/akros/iu);
    }
  });

  test('derives the lifecycle events from history in order', () => {
    const events = orderEmailEvents(baseOrder).map((e) => e.event);
    expect(events).toEqual(['ORDER_CREATED', 'CONFIRMED', 'SHIPPED', 'DELIVERED']);
  });

  test('uses current status with updatedAt when history has no matching entry', () => {
    const { history: _history, ...withoutHistory } = baseOrder;
    const order: AkrosOrderInput = { ...withoutHistory, status: 'CANCELLED' };
    const events = orderEmailEvents(order);
    expect(events.map((e) => e.event)).toEqual(['ORDER_CREATED', 'CANCELLED']);
    const cancelled = events.find((e) => e.event === 'CANCELLED');
    expect(cancelled?.at).toBe(order.updatedAt);
  });

  test('renders the cancellation reason from history into the CANCELLED e-mail', () => {
    const order: AkrosOrderInput = {
      ...baseOrder,
      history: [
        { at: '2026-10-21T08:00:00.000Z', kind: 'CREATED' },
        { after: 'Stornovaná', at: '2026-10-21T08:06:00.000Z', kind: 'STATUS', reason: 'Zákazník zrušil' },
      ],
      status: 'CANCELLED',
    };
    const emails = planAkrosOrderEmails(order, planOptions);
    const cancelled = emails.find((e) => e.event === 'CANCELLED');
    expect(cancelled?.text.includes('Zákazník zrušil')).toBe(true);
    expect(cancelled?.subject).toContain(baseOrder.number);
  });

  test('plans one e-mail per event with stable dedupe keys and recipient', () => {
    const emails = planAkrosOrderEmails(baseOrder, planOptions);
    expect(emails).toHaveLength(4);
    expect(emails.map((e) => e.dedupeKey)).toEqual([
      `akros-order:${orderId}:ORDER_CREATED`,
      `akros-order:${orderId}:CONFIRMED`,
      `akros-order:${orderId}:SHIPPED`,
      `akros-order:${orderId}:DELIVERED`,
    ]);
    expect(emails[0]?.subject).toContain(baseOrder.number);
    expect(emails[0]?.recipient).toBe('pavel@zakaznik.example');
  });

  test('plans nothing before enabledSince, for non-storefront channels, or without a contact e-mail', () => {
    const early: AkrosOrderInput = { ...baseOrder, createdAt: '2026-10-21T06:59:00.000Z' };
    const staff: AkrosOrderInput = { ...baseOrder, channel: 'STAFF' };
    const { contact: _contact, ...withoutContact } = baseOrder;
    const noContact: AkrosOrderInput = withoutContact;
    expect(planAkrosOrderEmails(early, planOptions)).toEqual([]);
    expect(planAkrosOrderEmails(staff, planOptions)).toEqual([]);
    expect(planAkrosOrderEmails(noContact, planOptions)).toEqual([]);
  });

  test('drops events at or after the demo cleanup instant', () => {
    const order: AkrosOrderInput = { ...baseOrder, demoCleanup: { at: '2026-10-21T08:02:30.000Z' } };
    const events = orderEmailEvents(order).map((e) => e.event);
    expect(events).toEqual(['ORDER_CREATED', 'CONFIRMED']);
  });

  test('escapes product names in the HTML body', () => {
    const [line] = baseOrder.lines;
    if (line === undefined) {
      expect.unreachable('The order fixture must include its product line');
    }
    const order: AkrosOrderInput = {
      ...baseOrder,
      lines: [{ ...line, productName: '<b>Šroub</b>' }],
    };
    const emails = planAkrosOrderEmails(order, planOptions);
    const html = emails[0]?.html ?? '';
    expect(html).toContain('&lt;b&gt;Šroub&lt;/b&gt;');
    expect(html).not.toContain('<b>Šroub');
  });

  test('formats minor units as Czech koruna with decimals', () => {
    expect(formatOrderMoney(baseOrder, 'cs-CZ')(54_000).replaceAll(/\s/gu, ' ')).toBe('540,00 Kč');
  });

  test('uses the market currency’s minor units for yen and Kuwaiti dinars', () => {
    const market = { marketCode: 'shop', marketId: 'market' };
    const money = (currency: string) => formatOrderMoney({ ...baseOrder, market: { ...market, currency } }, 'en-US');
    expect(money('JPY')(123)).toBe('¥123');
    expect(money('KWD')(123)).toContain('0.123');
  });

  for (const [currency, totalMinor, expected] of [
    ['JPY', 123, '123 JP¥'],
    ['KWD', Number.MAX_SAFE_INTEGER, '9 007 199 254 740,991 KWD'],
    ['USD', 123, '1,23 US$'],
    ['CAD', 123, '1,23 CA$'],
    ['CZK', 123, '1,23 Kč'],
    ['EUR', 123, '1,23 €'],
    ['PLN', 123, '1,23 zł'],
  ] as const) {
    test(`renders the exact ${currency} total in Czech HTML and plain text`, () => {
      const market = { currency, marketCode: 'shop', marketId: 'market' };
      const order = { ...baseOrder, market, totalMinor, totalVatMinor: 0 };
      const { html, text } = akrosOrderEmail(order, 'ORDER_CREATED', planOptions);
      expect(html).toContain(`<strong>${expected}</strong>`);
      expect(text).toContain(`${expected}\n`);
    });
  }

  test('an order placed in a euro Market is e-mailed in euros', () => {
    const order = { ...baseOrder, market: { currency: 'EUR' as const, marketCode: 'AKROS-SK', marketId: 'sk' } };
    expect(formatOrderMoney(order, 'cs-CZ')(1160).replaceAll(/\s/gu, ' ')).toBe('11,60 €');
    const rendered = akrosOrderEmail(order, 'ORDER_CREATED', {
      language: 'sk',
      storefrontUrl: 'http://localhost:3070',
    });
    expect(rendered.text.includes('Kč')).toBe(false);
    expect(rendered.text.includes('€')).toBe(true);
  });

  test('renders the order e-mail directly with the storefront link in the footer', () => {
    const rendered = akrosOrderEmail(baseOrder, 'SHIPPED', { language: 'cs', storefrontUrl: 'http://localhost:3070' });
    expect(rendered.text.includes('http://localhost:3070')).toBe(true);
  });

  test('pickup and carrier dispatch share the shipping event but distinguish fulfillment', () => {
    const carrier: AkrosOrderInput = { ...baseOrder, shipping: { method: 'PPL', priceMinor: 12_900, vatRate: 21 } };
    const pickup = shipped(baseOrder);
    const delivery = shipped(carrier);
    expect(pickup?.dedupeKey).toBe(`akros-order:${orderId}:SHIPPED`);
    expect(delivery?.dedupeKey).toBe(pickup?.dedupeKey);
    expect(delivery?.subject).not.toBe(pickup?.subject);
    expect(delivery?.eventLabel).not.toBe(pickup?.eventLabel);
    expect(delivery?.text).toContain('PPL');
    expect(pickup?.text).not.toContain('PPL');
    for (const email of planAkrosOrderEmails(baseOrder, planOptions)) {
      expect(`${email.text}${email.html}`).not.toContain(internalCarrierStatus);
    }
  });
});

describe('Nájempark reminder e-mail planning', () => {
  test('never plans a supplier invoice or a reminder whose invoice no longer exists', () => {
    for (const invoiceDirection of ['INCOMING', null] as const) {
      expect(planRentReminderEmail({ ...reminder, invoiceDirection }, enabledSince)).toBeNull();
    }
  });

  test('plans an EMAIL-mode reminder with the invoice number in the subject', () => {
    const planned = planRentReminderEmail(reminder, enabledSince);
    expect(planned?.subjectNumber).toBe(reminder.invoiceNumber);
    expect(planned?.event).toBe('PAYMENT_REMINDER');
    expect(planned?.dedupeKey).toBe('rent-reminder:rem-0001');
    expect(planned?.recipient).toBe('obchod@najempark.demo');
    expect(planned?.text.startsWith(reminder.reminder.text)).toBe(true);
  });

  test('plans nothing for SIMULATED mode or before enabledSince', () => {
    const simulated: RentReminderInput = {
      ...reminder,
      reminder: { ...reminder.reminder, deliveryMode: 'SIMULATED' },
    };
    const early: RentReminderInput = {
      ...reminder,
      reminder: { ...reminder.reminder, createdAt: '2026-10-21T06:00:00.000Z' },
    };
    expect(planRentReminderEmail(simulated, enabledSince)).toBeNull();
    expect(planRentReminderEmail(early, enabledSince)).toBeNull();
  });

  test('falls back to a generic subject when the invoice number is unknown', () => {
    const noInvoice: RentReminderInput = { ...reminder, invoiceNumber: null };
    const planned = planRentReminderEmail(noInvoice, enabledSince);
    expect(planned?.event).toBe('PAYMENT_REMINDER');
    expect(planned?.subjectNumber).toBe('');
  });
});

describe('reminders in the name of the issuing company', () => {
  const obchodni: RentReminderInput = {
    ...reminder,
    legalEntityId: '71000000-0000-4000-8000-000000000020',
    legalName: 'Obchodní firma',
  };

  test('an Obchodní firma reminder carries the Obchodní firma header, subject and footer, never Nájempark', () => {
    const planned = planRentReminderEmail(obchodni, enabledSince);
    expect(planned?.legalEntityId).toBe(obchodni.legalEntityId);
    expect(planned?.html.includes('Nájempark')).toBe(false);
    const unrelated = planRentReminderEmail({ ...obchodni, legalName: 'AKROS' }, enabledSince);
    expect(unrelated?.html).not.toContain('www.akros.cz');
    expect(unrelated?.html).not.toContain('mailto:akros@akros.cz');
    expect(planned?.subject).toContain(obchodni.legalName);
  });

  test.effect(
    'each company sends from its own address; env overrides it; SMTP_FROM supplies the fallback address',
    () =>
      Effect.gen(function* companySenders() {
        expect(addressOf(yield* senderFor(obchodni, 'Obchodní firma', {}))).toBe('ucetni@demo.ontos');
        expect(addressOf(yield* senderFor(reminder, 'Nájempark', {}))).toBe('finance@najempark.demo');
        expect(
          addressOf(yield* senderFor({ legalEntityId: '71000000-0000-4000-8000-000000000024' }, 'AKROS', {})),
        ).toBe('eshop@sroubarna.demo');
        // The AKROS storefront's company is whatever the deployment configures.
        const customer = { legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7' };
        const legacySender = {
          AKROS_EMAIL_FROM: 'ŠroubShop <shop@example.test>',
          ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
        };
        expect(addressOf(yield* senderFor(customer, 'AKROS', legacySender))).toBe('eshop@akros.demo');
        expect(
          yield* senderFor(customer, 'AKROS', {
            ...legacySender,
            AKROS_CUSTOMER_ORDER_EMAIL_FROM: 'AKROS <orders@example.test>',
          }),
        ).toBe('AKROS <orders@example.test>');
        expect(
          yield* senderFor(reminder, 'Nájempark', { SIAMPARK_EMAIL_FROM: 'Nájempark <fakturace@najempark.demo>' }),
        ).toBe('Nájempark <fakturace@najempark.demo>');
        expect(
          addressOf(
            yield* senderFor(reminder, 'Nájempark', {
              SIAMPARK_EMAIL_FROM: ' ',
              SMTP_FROM: 'OntOS <noreply@ontos.example>',
            }),
          ),
        ).toBe('noreply@ontos.example');
        expect(
          addressOf(yield* senderFor(obchodni, 'Obchodní firma', { SMTP_FROM: 'OntOS <noreply@vase-domena.cz>' })),
        ).toBe('noreply@vase-domena.cz');
        expect(
          addressOf(
            yield* senderFor({ legalEntityId: '71000000-0000-4000-8000-000000000022' }, 'Velkoobchod Hanák s.r.o.', {}),
          ),
        ).toBe('oznameni@ontos.demo');
        expect(addressOf('Name <a@b.cz>')).toBe('a@b.cz');
        expect(addressOf('a@b.cz')).toBe('a@b.cz');
        expect(addressOf('bez adresy')).toBeNull();
      }),
  );
});

describe('delivery outcome classification', () => {
  test('maps SMTP error tags to ledger statuses', () => {
    const statuses = [
      deliveryOutcomeOf({ _tag: 'EmailDeliveryUnavailable' }).status,
      deliveryOutcomeOf({ _tag: 'EmailDeliveryRejected' }).status,
      deliveryOutcomeOf({ _tag: 'EmailDeliveryInvalidMessage' }).status,
      deliveryOutcomeOf({ _tag: 'SomethingElse' }).status,
    ];
    expect(statuses).toEqual(['RETRY', 'FAILED', 'FAILED', 'UNKNOWN']);
  });
});

describe('AKROS order status history', () => {
  test('renders confirmation independently of the latest order status', () => {
    const confirmed = akrosOrderEmail({ ...baseOrder, status: 'CONFIRMED' }, 'CONFIRMED', planOptions);
    expect(akrosOrderEmail(baseOrder, 'CONFIRMED', planOptions)).toEqual(confirmed);
    expect(confirmed.subject).not.toBe(akrosOrderEmail(baseOrder, 'DELIVERED', planOptions).subject);
  });
});

describe('agenda notification e-mails', () => {
  const person: AgendaRecipientInput = {
    email: 'operations@najempark.demo',
    legalEntityId: '71000000-0000-4000-8000-000000000021',
    legalName: 'Nájempark',
    notifications: [
      {
        category: 'ASSIGNED',
        createdAt: '2026-10-21T09:00:00.000Z',
        href: '/ukoly?resourceId=w1',
        id: 'n1',
        source: 'work',
        title: 'Zkontrolovat osvětlení',
      },
      {
        category: 'DEADLINE',
        createdAt: '2026-10-21T09:00:00.000Z',
        dueDate: '2026-10-31',
        id: 'n2',
        source: 'agreements',
        title: 'Konec smlouvy',
      },
      {
        category: 'OVERDUE',
        createdAt: '2026-10-21T09:00:00.000Z',
        id: 'n3',
        source: 'work',
        title: 'Revize hasicích přístrojů',
      },
      {
        category: 'ASSIGNED',
        createdAt: '2026-10-21T07:00:00.000Z',
        id: 'n0',
        source: 'work',
        title: 'Před zapnutím e-mailu',
      },
    ],
    preference: {
      emailCategories: [],
      emailOptIn: true,
      emailSince: '2026-10-21T08:00:00.000Z',
      updatedAt: '2026-10-21T08:00:00.000Z',
    },
    principalId: '72000000-0000-4000-8000-000000000022',
    tenantId: '70000000-0000-4000-8000-000000000020',
  };
  const options = { appUrl: 'http://localhost:3020', enabledSince: '2026-10-21T06:00:00.000Z' };

  test('mandatory categories always, optional only when chosen, never before e-mail was switched on', () => {
    const planned = planAgendaEmails(person, options);
    expect(planned).toHaveLength(1);
    const [email] = planned;
    if (email === undefined) {
      expect.unreachable('The opted-in person must receive the mandatory notification batch');
    }
    expect(email.dedupeKey).toBe('facility-agenda:72000000-0000-4000-8000-000000000022:2026-10-21T09:00:00.000Z');
    expect(email.event).toBe('AGENDA_NOTIFICATION');
    expect(email.recipient).toBe(person.email);
    for (const notification of person.notifications) {
      const isolated = planAgendaEmails({ ...person, notifications: [notification] }, options);
      expect(isolated).toHaveLength(['n1', 'n3'].includes(notification.id) ? 1 : 0);
    }
  });

  test('optional category chosen, old preference rows get every optional category', () => {
    const notifications = person.notifications.filter(({ category }) => category === 'DEADLINE');
    const chosen = planAgendaEmails(
      { ...person, notifications, preference: { ...person.preference, emailCategories: ['DEADLINE'] } },
      options,
    );
    const legacy = planAgendaEmails(
      { ...person, notifications, preference: { emailOptIn: true, updatedAt: '2026-10-21T08:00:00.000Z' } },
      options,
    );
    for (const batch of [chosen, legacy]) {
      expect(batch).toMatchObject([
        { event: 'AGENDA_NOTIFICATION', eventAt: notifications[0]?.createdAt, recipient: person.email },
      ]);
    }
  });

  test.effect('nothing without opt-in or without an address; sender names the company', () =>
    Effect.gen(function* agendaSender() {
      expect(planAgendaEmails({ ...person, preference: { ...person.preference, emailOptIn: false } }, options)).toEqual(
        [],
      );
      expect(planAgendaEmails({ ...person, email: null }, options)).toEqual([]);
      expect(addressOf(yield* agendaSenderFor(person, {}))).toBe('provoz@najempark.demo');
    }),
  );

  test.effect('retains the legacy agenda override key and SMTP fallback with the new company name', () =>
    Effect.gen(function* agendaSenderCompatibility() {
      expect(
        yield* agendaSenderFor(person, {
          SIAMPARK_AGENDA_EMAIL_FROM: 'Nájempark <upozorneni@najempark.demo>',
          SMTP_FROM: 'noreply@ontos.example',
        }),
      ).toBe('Nájempark <upozorneni@najempark.demo>');
      expect(
        addressOf(
          yield* agendaSenderFor(person, {
            SIAMPARK_AGENDA_EMAIL_FROM: ' ',
            SMTP_FROM: 'OntOS <noreply@ontos.example>',
          }),
        ),
      ).toBe('noreply@ontos.example');
    }),
  );
});

describe('test recipients are decided by a reserved domain, never by words in the address', () => {
  test('reserved test domains and the seeded demo domains are test recipients', () => {
    for (const address of [
      'jan.novak@example.invalid',
      'Marek.Hruska@EXAMPLE.INVALID',
      'x@akros-e2e.test',
      'zakaznik@example.com',
      'a@audit.example',
      'operations@najempark.demo',
      'ucetni@demo.ontos',
      'eva.testova@example.cz',
      'demo@test.com',
      'kiosk@printer.local',
    ]) {
      expect(recipientKind(address)).toBe('test');
    }
  });
  test('real customers are real whatever their address contains', () => {
    for (const address of [
      'martin.testa@firma.cz',
      'contest@firma.cz',
      'fakturace.audit@firma.cz',
      'critic@kavarnauparku.cz',
      'reqx.fixer@techsio.cz',
      'person@demo.ontos.attacker.dev',
      'tester@notdemo.cz',
    ]) {
      expect(recipientKind(address)).toBe('real');
    }
  });
  test('a malformed address is not an address', () => {
    for (const address of ['', 'no-at-sign', 'a@b', 'a b@firma.cz']) {
      expect(recipientKind(address)).toBe('invalid');
    }
  });
  test.effect('a test sink exists only when the environment configures one', () =>
    Effect.gen(function* testCaptureConfiguration() {
      expect(Option.isNone(yield* testCaptureFromEnvironment({}))).toBe(true);
      expect(
        yield* testCaptureFromEnvironment({ EMAIL_TEST_SMTP_HOST: 'mail-test', EMAIL_TEST_SMTP_PORT: '2525' }),
      ).toEqual(Option.some({ host: 'mail-test', port: 2525 }));
    }),
  );
});

describe('storefront inquiry notification', () => {
  const task = {
    createdAt: '2026-10-23T08:00:00Z',
    ref: { resourceId: 'task-42' },
    storefrontInquiry: {
      email: 'pavel@example.com',
      kind: 'CONTACT' as const,
      message: 'Potřebuji <4> kusy & výkres.',
      name: '<Pavel>',
      requestId: '97672670-44ed-4de3-915d-e40e2cebe99c',
      subject: 'Materiál',
    },
    title: 'Kontaktní dotaz: Materiál',
  };
  const options = { ...planOptions, appUrl: 'http://localhost:3020', recipient: 'podpora@example.com' };
  test('plans one staff message from the retained contact task, never a marketing subscription', () => {
    const planned = planStorefrontInquiryEmail(task, options);
    expect(planned?.kind).toBe('SEND');
    expect(planned?.email.dedupeKey).toBe('storefront-inquiry:task-42');
    expect(planned?.email.recipient).toBe(options.recipient);
    expect(planned?.email.text).toContain('pavel@example.com');
    expect(planned?.email.text).toContain('http://localhost:3020/cs/ukoly');
    expect(planned?.email.html).toContain('&lt;Pavel&gt;');
    expect(planned?.email.html).not.toContain('<Pavel>');
    expect(planned?.email.source).toBe('storefront-inquiry');
  });
  test('without a staff inbox the inquiry is reported for the ledger, never dropped and never sent elsewhere', () => {
    for (const recipient of ['', '   ']) {
      const planned = planStorefrontInquiryEmail(task, { ...options, recipient });
      expect(planned?.kind).toBe('INBOX_MISSING');
      expect(planned?.email.recipient).toBe('');
      expect(planned?.email.dedupeKey).toBe('storefront-inquiry:task-42');
      expect(planned?.email.tenantId).toBe(options.tenantId);
      expect(planned?.email.legalEntityId).toBe(options.legalEntityId);
    }
  });
  test('ignores pre-enablement tasks', () => {
    expect(planStorefrontInquiryEmail(task, { ...options, enabledSince: '2026-10-24T00:00:00Z' })).toBeNull();
  });
  test('complaint intake is not represented as a formally opened claim', () => {
    const planned = planStorefrontInquiryEmail(
      { ...task, storefrontInquiry: { ...task.storefrontInquiry, kind: 'COMPLAINT' } },
      options,
    );
    expect(planned).toMatchObject({
      email: { event: 'INQUIRY_RECEIVED', source: 'storefront-inquiry', subjectId: task.ref.resourceId },
      kind: 'SEND',
    });
  });
});

describe('storefront withdrawal confirmation', () => {
  const withdrawal: StorefrontWithdrawalInput = {
    customerEmail: 'jana@example.cz',
    customerName: 'Jana Nováková',
    declarationText:
      'Jméno a příjmení: Jana Nováková\nČíslo objednávky: OBJ-2026-0030\nE-mail: jana@example.cz\nDatum a čas odeslání: 29. 12. 2026 10:00\n\nTímto odstupuji od kupní smlouvy vztahující se k výše uvedené objednávce.',
    id: StorefrontWithdrawalInputSchema.fields.id.make('withdrawal-1'),
    orderNumber: 'OBJ-2026-0030',
    submittedAt: '2026-12-29T10:00:00.000Z',
  };
  test('copies the exact accepted declaration into the Czech confirmation e-mail', () => {
    const planned = planStorefrontWithdrawalEmail(withdrawal, {
      legalEntityId: planOptions.legalEntityId,
      tenantId: planOptions.tenantId,
    });
    expect(planned).not.toBeNull();
    expect(planned?.dedupeKey).toBe('storefront-withdrawal:withdrawal-1');
    expect(planned?.event).toBe('WITHDRAWAL_RECEIVED');
    expect(planned?.source).toBe('storefront-withdrawal');
    expect(planned?.subject).toBe('Potvrzení přijetí odstoupení od smlouvy – objednávka č. OBJ-2026-0030');
    expect(planned?.text).toContain('Obsah přijatého prohlášení');
    expect(planned?.text).toContain(withdrawal.declarationText);
    expect(planned?.text).toContain('AKROS, s.r.o., Chřibská 2017/41, 182 00 Praha 8');
    expect(planned?.text).toContain('S pozdravem\nAKROS');
    expect(planned?.html).toContain('Jana Nováková');
    expect(planned?.recipient).toBe('jana@example.cz');
    expect(planned?.bcc).toBeUndefined();
  });
  test('keeps the customer recipient and sends the configured copy as a hidden BCC recipient', () => {
    const planned = planStorefrontWithdrawalEmail(withdrawal, {
      copyTo: '  pisezdenekpise@seznam.cz  ',
      legalEntityId: planOptions.legalEntityId,
      tenantId: planOptions.tenantId,
    });
    expect(planned).not.toBeNull();
    expect(planned?.recipient).toBe('jana@example.cz');
    expect(planned?.bcc).toBe('pisezdenekpise@seznam.cz');
    expect(planned?.dedupeKey).toBe('storefront-withdrawal:withdrawal-1');
    expect(planned?.subject).toBe('Potvrzení přijetí odstoupení od smlouvy – objednávka č. OBJ-2026-0030');
    expect(planned?.text).toContain(withdrawal.declarationText);
  });
  test('adds no copy for a blank address or the customer address itself', () => {
    for (const copyTo of ['', '   ', 'JANA@EXAMPLE.CZ']) {
      const planned = planStorefrontWithdrawalEmail(withdrawal, {
        copyTo,
        legalEntityId: planOptions.legalEntityId,
        tenantId: planOptions.tenantId,
      });
      expect(planned?.recipient).toBe('jana@example.cz');
      expect(planned?.bcc).toBeUndefined();
    }
  });
  test('escapes declaration HTML and refuses an empty recipient', () => {
    const escaped = planStorefrontWithdrawalEmail(
      { ...withdrawal, declarationText: '<b>Jana & syn</b>' },
      { legalEntityId: planOptions.legalEntityId, tenantId: planOptions.tenantId },
    );
    expect(escaped?.html).toContain('&lt;b&gt;Jana &amp; syn&lt;/b&gt;');
    expect(escaped?.html).not.toContain('<b>Jana');
    expect(
      planStorefrontWithdrawalEmail(
        { ...withdrawal, customerEmail: '   ' },
        { legalEntityId: planOptions.legalEntityId, tenantId: planOptions.tenantId },
      ),
    ).toBeNull();
  });
});
