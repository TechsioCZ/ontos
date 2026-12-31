import { Schema } from 'effect';
import { describe, expect, it as test } from 'effect-rstest';
import { AkrosOrderInputSchema } from '../../src/dispatcher/contract.ts';
import type { AkrosOrderInput } from '../../src/dispatcher/contract.ts';
import type { OrderEmailLanguage } from '../../src/dispatcher/order-email-copy.ts';
import { orderEmailLanguage } from '../../src/dispatcher/order-email-copy.ts';
import { planAkrosOrderEmails } from '../../src/dispatcher/plan.ts';
import { akrosOrderEmail } from '../../src/dispatcher/templates.ts';

// A stored storefront order as demo_merchandise keeps it: the shipping and payment labels are the Czech staff and ERP
// names, which a Slovak or English shopper must never read.
const stored: AkrosOrderInput = Schema.decodeUnknownSync(Schema.toEncoded(AkrosOrderInputSchema))({
  channel: 'STOREFRONT',
  contact: { email: 'jana@zakaznik.example', name: 'Jana Nováková' },
  createdAt: '2026-12-10T08:00:00.000Z',
  deliveryAddress: { city: 'Bratislava', country: 'SK', postalCode: '811 01', street: 'Obchodná 12' },
  history: [
    { at: '2026-12-10T08:00:00.000Z', kind: 'CREATED' },
    { after: 'Zpracovává se', at: '2026-12-10T08:01:00.000Z', kind: 'STATUS' },
    { after: 'Předáno dopravci (simulace)', at: '2026-12-10T08:02:00.000Z', kind: 'STATUS' },
    { after: 'Dokončená', at: '2026-12-10T08:03:00.000Z', kind: 'STATUS' },
  ],
  id: 'a7e1d4f0-0a5b-4c3e-9f51-6b8d2c1e0a77',
  lines: [{ productName: 'Skrutka M6', quantity: 1200, sku: 'SK-M6', unitPriceMinor: 12, vatRate: 23 }],
  market: { currency: 'EUR', marketCode: 'AKROS-SK', marketId: 'b1c2d3e4-0000-4000-8000-000000000001' },
  number: 'OBJ-2026-0101',
  payment: { label: 'Bankovní převod', method: 'BANK_TRANSFER_ADVANCE', priceMinor: 0, status: 'UNPAID' },
  pricesIncludeVat: false,
  shipping: { label: 'PPL – doručení na adresu (simulace)', method: 'PPL', priceMinor: 590, vatRate: 23 },
  status: 'DELIVERED',
  totalMinor: 2361,
  totalVatMinor: 441,
  updatedAt: '2026-12-10T08:04:00.000Z',
});

const planOptions = {
  enabledSince: '2026-12-01T00:00:00.000Z',
  legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
  storefrontName: 'AKROS' as const,
  storefrontUrl: 'https://akros.example.test',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
};

const renderCreated = (order: AkrosOrderInput, language: OrderEmailLanguage) =>
  akrosOrderEmail(order, 'ORDER_CREATED', { language, storefrontUrl: 'x' }).text;

describe('order e-mails in the language of the order Market', () => {
  test('the language is the subtag of the Market primary locale; no Market is Czech, a language without wording English', () => {
    expect(orderEmailLanguage(null)).toBe('cs');
    expect(orderEmailLanguage('cs-CZ')).toBe('cs');
    expect(orderEmailLanguage('sk')).toBe('sk');
    expect(orderEmailLanguage('sk-SK')).toBe('sk');
    expect(orderEmailLanguage('en-GB')).toBe('en');
    expect(orderEmailLanguage('pl')).toBe('en');
  });

  for (const language of ['cs', 'sk', 'en'] as const) {
    test(`every ${language} e-mail names shipping and payment by method code and carries no stored Czech label`, () => {
      const emails = planAkrosOrderEmails(stored, { ...planOptions, language });
      expect(emails.map((email) => email.event)).toEqual(['ORDER_CREATED', 'CONFIRMED']);
      const relabelled = {
        ...stored,
        payment: { label: 'internal-payment', method: 'BANK_TRANSFER_ADVANCE', priceMinor: 0, status: 'UNPAID' },
        shipping: { label: 'internal-shipping', method: 'PPL', priceMinor: 590, vatRate: 23 },
      } as const;
      expect(planAkrosOrderEmails(relabelled, { ...planOptions, language })).toEqual(emails);
      for (const email of emails) {
        expect(email.subject).toContain(stored.number);
        expect(email.html).toContain(`<html lang="${language}">`);
        expect(email.text).toContain('PPL');
        expect(email.text).toContain('Skrutka M6');
      }
    });

    test(`shipping and payment codes independently select distinct ${language} renderings`, () => {
      const shipping = ['PPL', 'DPD', 'TOPTRANS', 'OSOBNI_ODBER'] as const;
      const payment = ['BANK_TRANSFER_ADVANCE', 'CASH_ON_DELIVERY', 'ONLINE_GATEWAY', 'CASH_AT_STORE'] as const;
      const variants = shipping.map((method) => ({ ...stored, shipping: { method, priceMinor: 0, vatRate: 21 } }));
      expect(new Set(variants.map((order) => renderCreated(order, language))).size).toBe(shipping.length);
      expect(new Set(payment.map((method) => renderCreated({ ...stored, payment: { method } }, language))).size).toBe(
        payment.length,
      );
      const subjects = variants.map((order) => akrosOrderEmail(order, 'SHIPPED', { ...planOptions, language }).subject);
      expect(new Set(subjects.slice(0, 3)).size).toBe(1);
      expect(subjects[3]).not.toBe(subjects[0]);
    });
  }
});

// OBJ-2026-0084, the AKROS e2e guest order: 3 × 2,55 Kč net and PPL 129 Kč, total 138,25 Kč. Line 9,25 + shipping 129,00
// = 138,25: the shopper adds up what the e-mail lists (a line at its own half-up VAT would read 9,26 and 138,26).
test('the lines, the shipping and the total in an order e-mail add up', () => {
  const guest: AkrosOrderInput = {
    ...stored,
    lines: [{ productName: 'Šroub', quantity: 3, sku: '10093300020005', unitPriceMinor: 255, vatRate: 21 }],
    market: { currency: 'CZK', marketCode: 'AKROS-CZ', marketId: 'b1c2d3e4-0000-4000-8000-000000000002' },
    shipping: { method: 'PPL', priceMinor: 12_900, vatRate: 21 },
    totalMinor: 13_825,
    totalVatMinor: 2399,
  };
  const text = renderCreated(guest, 'cs');
  expect(text).toContain('9,25 Kč');
  expect(text).not.toContain('9,26 Kč');
  expect(text).toContain('129,00 Kč');
  expect(text).toContain('138,25 Kč');
});

test('receipt keeps the stored COD surcharge and the chosen pickup instead of quoting the current tariff', () => {
  const decode = Schema.decodeUnknownSync(Schema.toEncoded(AkrosOrderInputSchema));
  const order = decode({
    ...stored,
    lines: [{ productName: 'Šroub', quantity: 1, sku: 'A', unitPriceMinor: 10_000, vatRate: 21 }],
    market: { ...stored.market, currency: 'CZK', marketCode: 'AKROS-CZ' },
    payment: { method: 'CASH_ON_DELIVERY', priceMinor: 4000, status: 'UNPAID' },
    shipping: { method: 'PPL', priceMinor: 13_000, vatRate: 21 },
    totalMinor: 29_100,
    totalVatMinor: 4356,
  });
  const options = { ...planOptions, language: 'cs' as const };
  const receipt = akrosOrderEmail(order, 'ORDER_CREATED', options);
  for (const body of [receipt.html, receipt.text]) {
    expect(body).toContain('130,00 Kč');
    expect(body.match(/40,00 Kč/gu)).toHaveLength(1);
    expect(body).toContain('291,00 Kč');
  }
  const pickup = decode({
    ...order,
    payment: { method: 'CASH_AT_STORE', priceMinor: 0 },
    shipping: {
      label: 'Osobní odběr – Údlice',
      method: 'OSOBNI_ODBER',
      pickupBranch: '006',
      priceMinor: 0,
      vatRate: 21,
    },
    totalMinor: 12_100,
    totalVatMinor: 2100,
  });
  const confirmation = akrosOrderEmail(pickup, 'ORDER_CREATED', options);
  expect(confirmation.text).toContain('Údlice');
  expect(confirmation.html).toContain('Údlice');
  expect(confirmation.text).not.toContain('40,00 Kč');
});

describe('AKROS freight estimates and advance transfers', () => {
  const decode = Schema.decodeUnknownSync(Schema.toEncoded(AkrosOrderInputSchema));
  const pending = decode({
    ...stored,
    history: [],
    lines: [{ productName: 'M6', quantity: 1, sku: 'A', unitPriceMinor: 300_000, vatRate: 21 }],
    market: { ...stored.market, currency: 'CZK', marketCode: 'AKROS-CZ' },
    payment: { method: 'CASH_ON_DELIVERY', priceMinor: 0, status: 'UNPAID' },
    shipping: { fromMinor: 24_000, method: 'TOPTRANS', priceMinor: 0, vatRate: 21 },
    status: 'NEW',
    totalMinor: 363_000,
    totalVatMinor: 63_000,
  });
  const advance = { method: 'BANK_TRANSFER_ADVANCE', priceMinor: 0, status: 'UNPAID' } as const;

  for (const [language, estimate, later, goods, review, request] of [
    [
      'cs',
      'od 240 Kč',
      'Přesnou cenu dopravy potvrdíme dodatečně.',
      'Zboží vč. DPH',
      'po ověření ceny a dostupnosti',
      'Čekáme na platbu',
    ],
    [
      'sk',
      'od 240 CZK',
      'Presnú cenu dopravy potvrdíme dodatočne.',
      'Tovar s DPH',
      'po overení ceny a dostupnosti',
      'Čakáme na platbu',
    ],
    [
      'en',
      'from CZK 240',
      'We will confirm the exact shipping cost later.',
      'Goods incl. VAT',
      'after checking the price and availability',
      'awaiting payment',
    ],
  ] as const) {
    const options = { ...planOptions, language };
    test(`${language}: a stored minimum is neither free freight nor part of a payable total`, () => {
      const email = akrosOrderEmail(pending, 'ORDER_CREATED', options);
      for (const body of [email.text, email.html]) {
        expect(body).toContain(estimate);
        expect(body).toContain(later);
        expect(body).toContain(goods);
        expect(body).not.toMatch(/Celkem|Spolu|Total|zdarma|zadarmo|free|pay on receipt/iu);
        expect(body).not.toMatch(/: (?:0,00 (?:Kč|CZK)|CZK 0\.00)/u);
      }
    });

    test(`${language}: advance transfer waits for merchant verification, not the customer's payment`, () => {
      for (const event of ['ORDER_CREATED', 'PAYMENT_PENDING'] as const) {
        const email = akrosOrderEmail({ ...pending, payment: advance }, event, options);
        expect(email.subject).not.toContain(request);
        for (const body of [email.text, email.html]) {
          expect(body).toContain(estimate);
          expect(body).toContain(review);
          expect(body).not.toContain(request);
          expect(body).not.toMatch(
            /IBAN|variabiln[íý] symbol|payment reference|received payment|přijali jsme platbu|prijali sme platbu/iu,
          );
        }
      }
    });
  }

  test('confirmed freight replaces the estimate once, with the original goods and the stored VAT recap', () => {
    const options = { ...planOptions, language: 'cs' as const };
    const created = akrosOrderEmail(pending, 'ORDER_CREATED', options);
    for (const body of [created.text, created.html]) {
      expect(body).toContain('Zboží bez DPH: 3 000,00 Kč');
      expect(body).toContain('DPH: 630,00 Kč');
      expect(body).toContain('3 630,00 Kč');
      expect(body).not.toContain('3 870,00 Kč');
    }
    const confirmed = decode({
      ...pending,
      shipping: { method: 'TOPTRANS', priceMinor: 36_000, vatRate: 21 },
      status: 'CONFIRMED',
      totalMinor: 399_000,
      totalVatMinor: 69_248,
    });
    const email = akrosOrderEmail(confirmed, 'CONFIRMED', options);
    for (const body of [email.text, email.html]) {
      expect(body).not.toMatch(/240|dodatečně/u);
      expect(body.match(/360,00 Kč/gu)).toHaveLength(1);
      expect(body).toContain('3 630,00 Kč');
      expect(body).toContain('DPH: 692,48 Kč');
      expect(body).toContain('Celkem vč. DPH:');
      expect(body).toContain('3 990,00 Kč');
    }
  });

  test('a negotiated minimum keeps its minor units and does not change ordinary free shipping', () => {
    const options = { ...planOptions, language: 'cs' as const };
    const quote = decode({ ...pending, shipping: { ...pending.shipping, fromMinor: 25_050 } });
    expect(akrosOrderEmail(quote, 'ORDER_CREATED', options).text).toContain('od 250,50 Kč');
    const free = decode({ ...pending, shipping: { method: 'PPL', priceMinor: 0, vatRate: 21 } });
    const email = akrosOrderEmail(free, 'ORDER_CREATED', options);
    expect(email.text).toContain('PPL – doručení na adresu: 0,00 Kč');
    expect(email.text).toContain('Celkem vč. DPH: 3 630,00 Kč');
  });
});

test('the AKROS order confirmation writes its section labels in the language of the order', () => {
  for (const [language, labels] of [
    [
      'cs',
      [
        'Přehled objednávky',
        'Dodavatel',
        'Nakupující – fakturační adresa',
        'Nakupující – doručovací adresa',
        'Bližší informace o objednávce',
        'Položky objednávky',
        'Poznámka k objednávce',
      ],
    ],
    [
      'sk',
      [
        'Prehľad objednávky',
        'Dodávateľ',
        'Nakupujúci – fakturačná adresa',
        'Nakupujúci – dodacia adresa',
        'Bližšie informácie o objednávke',
        'Položky objednávky',
        'Poznámka k objednávke',
      ],
    ],
    [
      'en',
      [
        'Order overview',
        'Supplier',
        'Customer – billing address',
        'Customer – delivery address',
        'Order details',
        'Order items',
        'Order note',
      ],
    ],
  ] as const) {
    const [created] = planAkrosOrderEmails({ ...stored, note: 'Note' }, { ...planOptions, language });
    expect(created?.html).toContain(`<html lang="${language}">`);
    for (const label of labels) {
      expect(created?.html).toContain(label);
      expect(created?.text).toContain(label);
    }
    expect(created?.text).toContain('AKROS, s.r.o.');
    expect(created?.text).toContain('akros@akros.cz');
  }
});

test('AKROS separates acceptance, waiting and actual settlement and leaves fulfilment to ERP', () => {
  const options = { ...planOptions, language: 'en' as const, paymentsSince: stored.createdAt };
  const order = { ...stored, history: [], status: 'CONFIRMED' };
  const plan = (payment: AkrosOrderInput['payment']) =>
    planAkrosOrderEmails(payment === undefined ? order : { ...order, payment }, options);
  const card = { method: 'ONLINE_GATEWAY' as const, provider: 'COMGATE', providerRef: 'CG-1' };
  for (const status of ['PENDING', 'PAID'] as const) {
    for (const selection of [
      { method: card.method },
      { ...card, provider: 'MOCK_HOSTED' },
      { ...card, providerRef: ' ' },
    ]) {
      expect(plan({ ...selection, status }).map((mail) => mail.event)).toEqual(['ORDER_CREATED', 'CONFIRMED']);
    }
    const decoded = Schema.decodeUnknownSync(Schema.toEncoded(AkrosOrderInputSchema))({
      ...order,
      payment: { ...card, status },
    });
    expect(decoded.payment).toEqual({ ...card, status });
    for (const paymentsSince of [null, order.updatedAt]) {
      expect(planAkrosOrderEmails(decoded, { ...options, paymentsSince }).map((mail) => mail.event)).toEqual([
        'ORDER_CREATED',
        'CONFIRMED',
      ]);
    }
  }
  const waiting = plan({ ...card, status: 'PENDING' });
  expect(waiting.map((mail) => mail.event)).toEqual(['ORDER_CREATED', 'CONFIRMED', 'PAYMENT_PENDING']);
  expect(waiting[2]?.text).toContain('awaiting payment');
  for (const status of ['UNPAID', 'FAILED', 'CANCELLED'] as const) {
    expect(plan({ method: 'CASH_ON_DELIVERY', status }).map((mail) => mail.event)).toEqual([
      'ORDER_CREATED',
      'CONFIRMED',
    ]);
  }
  const transfer = plan({ method: 'BANK_TRANSFER_ADVANCE', status: 'UNPAID' });
  expect(transfer[2]?.event).toBe('PAYMENT_PENDING');
  expect(transfer[2]?.eventLabel).not.toContain('Čekáme na platbu');
  for (const mail of transfer) {
    expect(mail.subject).not.toContain('awaiting payment');
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain('The merchant will send payment instructions after checking the price and availability');
      expect(body).not.toMatch(/awaiting payment|received payment|payment reference|IBAN/iu);
    }
  }
  const settledTransfer = plan({ method: 'BANK_TRANSFER_ADVANCE', status: 'PAID' });
  expect(settledTransfer[2]?.text).toContain('received payment');
  expect(settledTransfer[2]?.text).not.toContain('will send payment instructions');
  const paid = plan({ ...card, status: 'PAID' });
  expect(paid.map((mail) => mail.event)).toEqual(['ORDER_CREATED', 'CONFIRMED', 'PAYMENT_CONFIRMED']);
  expect(paid[2]?.dedupeKey).toBe(`akros-order:${order.id}:PAYMENT_CONFIRMED`);
  expect(paid[2]?.text).toContain('received payment');
  expect(paid[0]?.text).toBe(waiting[0]?.text);
  expect(paid[1]?.text).toBe(waiting[1]?.text);
  expect(planAkrosOrderEmails({ ...order, status: 'CANCELLED' }, options).map((mail) => mail.event)).toEqual([
    'ORDER_CREATED',
  ]);
});
