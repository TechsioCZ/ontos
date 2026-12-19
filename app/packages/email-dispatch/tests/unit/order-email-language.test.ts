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

interface ExpectedEmail {
  /** Czech words that must not reach a shopper of another language. */
  readonly czechOnly: readonly string[];
  readonly payment: string;
  readonly shippedLead: string;
  readonly shipping: string;
  readonly subject: string;
}

const renderCreated = (order: AkrosOrderInput, language: OrderEmailLanguage) =>
  akrosOrderEmail(order, 'ORDER_CREATED', { language, storefrontUrl: 'x' }).text;

const expected = {
  cs: {
    czechOnly: [],
    payment: 'Platba: Bankovní převod',
    shippedLead: 'Objednávku č. OBJ-2026-0101 jsme předali dopravci (PPL – doručení na adresu).',
    shipping: 'Doprava – PPL – doručení na adresu:',
    subject: 'AKROS – přijali jsme vaši objednávku OBJ-2026-0101',
  },
  en: {
    czechOnly: [
      'Bankovní',
      'doručení',
      'Dobrý',
      'Celkem',
      'Množství',
      'Doručovací',
      'pozdravem',
      'Ukázkové',
      'objednávk',
    ],
    payment: 'Payment: Bank transfer',
    shippedLead: 'We have handed order no. OBJ-2026-0101 to the carrier (PPL – delivery to address).',
    shipping: 'Shipping – PPL – delivery to address:',
    subject: 'AKROS – we have received your order OBJ-2026-0101',
  },
  sk: {
    czechOnly: [
      'Bankovní',
      'doručení',
      'Dobrý den',
      'Celkem',
      'Množství',
      'Doručovací',
      'pozdravem\n',
      'Ukázkové',
      'přijali',
    ],
    payment: 'Platba: Bankový prevod',
    shippedLead: 'Objednávku č. OBJ-2026-0101 sme odovzdali dopravcovi (PPL – doručenie na adresu).',
    shipping: 'Doprava – PPL – doručenie na adresu:',
    subject: 'AKROS – prijali sme vašu objednávku OBJ-2026-0101',
  },
} satisfies Readonly<Record<OrderEmailLanguage, ExpectedEmail>>;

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
      expect(emails.map((email) => email.event)).toEqual(['ORDER_CREATED', 'CONFIRMED', 'SHIPPED', 'DELIVERED']);
      const want = expected[language];
      expect(emails[0]?.subject).toBe(want.subject);
      expect(emails.find((email) => email.event === 'SHIPPED')?.text).toContain(want.shippedLead);
      for (const email of emails) {
        expect(email.text).toContain(want.shipping);
        expect(email.text).toContain(want.payment);
        expect(email.html).toContain(`<html lang="${language}">`);
        expect(`${email.text}${email.html}`).not.toContain('simulace');
        for (const czech of want.czechOnly) {
          expect(`${email.subject}\n${email.text}`).not.toContain(czech);
        }
      }
    });
  }

  test('a pickup order names the e-shop pickup point in the shopper language', () => {
    const pickup: AkrosOrderInput = { ...stored, shipping: { method: 'OSOBNI_ODBER', priceMinor: 0, vatRate: 21 } };
    const sk = akrosOrderEmail(pickup, 'SHIPPED', { language: 'sk', storefrontName: 'AKROS', storefrontUrl: 'x' });
    expect(sk.subject).toBe('AKROS – objednávka OBJ-2026-0101 je pripravená na vyzdvihnutie');
    expect(sk.text).toContain('je pripravená na vyzdvihnutie (Osobný odber – AKROS).');
    const en = akrosOrderEmail(pickup, 'SHIPPED', { language: 'en', storefrontName: 'AKROS', storefrontUrl: 'x' });
    expect(en.text).toContain('Current status: Ready for pickup');
    expect(en.text).toContain('is ready for pickup (Personal pickup – AKROS).');
  });

  test('DPD and Toptrans are named in the shopper language', () => {
    const dpd: AkrosOrderInput = { ...stored, shipping: { method: 'DPD', priceMinor: 0, vatRate: 21 } };
    const toptrans: AkrosOrderInput = { ...stored, shipping: { method: 'TOPTRANS', priceMinor: 0, vatRate: 21 } };
    expect(renderCreated(dpd, 'sk')).toContain('Doprava – DPD – doručenie na adresu:');
    expect(renderCreated(toptrans, 'cs')).toContain(
      'Doprava – Toptrans – doručení na adresu (paletová a nadrozměrná zásilka):',
    );
    expect(renderCreated(toptrans, 'en')).toContain(
      'Shipping – Toptrans – delivery to address (pallet and oversized freight):',
    );
  });

  test('cash on delivery and card payment are named in Slovak and English', () => {
    const cod: AkrosOrderInput = { ...stored, payment: { method: 'CASH_ON_DELIVERY' } };
    const card: AkrosOrderInput = { ...stored, payment: { method: 'ONLINE_GATEWAY' } };
    expect(renderCreated(cod, 'sk')).toContain('Platba: Dobierka (platba pri prevzatí)');
    expect(renderCreated(cod, 'en')).toContain('Payment: Cash on delivery (pay on receipt)');
    expect(renderCreated(card, 'en')).toContain('Payment: Card payment (demo)');
    const store: AkrosOrderInput = { ...stored, payment: { method: 'CASH_AT_STORE' } };
    expect(renderCreated(store, 'cs')).toContain('Platba: Platba v prodejně při převzetí');
    expect(renderCreated(store, 'sk')).toContain('Platba: Platba v predajni pri prevzatí');
    expect(renderCreated(store, 'en')).toContain('Payment: Cash at the store on pickup');
  });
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
