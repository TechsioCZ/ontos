import { EmailDeliveryService } from '@app/email-delivery/server';
import { DateTime, Effect, Redacted, Schema } from 'effect';
import { akrosActivationPreview } from '../../src/akros-activation.ts';
import { AkrosOrderDocumentKindSchema, emailDeliveryEvents } from '../../src/dispatcher/contract.ts';
import type { AkrosOrderInput } from '../../src/dispatcher/contract.ts';
import { B2bRejectedRequestRowSchema, planB2bRejectionEmail } from '../../src/dispatcher/b2b-requests.ts';
import { PersonInvitationEmailInputSchema, planPersonInvitationEmail } from '../../src/dispatcher/person-invitation.ts';
import { planStorefrontInquiryEmail } from '../../src/dispatcher/plan.ts';
import {
  agendaNotificationEmail,
  AkrosOrderEmailEventSchema,
  akrosOrderDocumentEmail,
  akrosOrderEmail,
  rentReminderEmail,
  storefrontWithdrawalEmail,
} from '../../src/dispatcher/templates.ts';
import type { RenderedEmail } from '../../src/dispatcher/templates.ts';
import { emailLayout, paragraphs } from '../../src/email-layout.ts';

const appUrl = 'https://ukazka.invalid';
const email = 'ukazka@example.invalid';
const customerName = 'Testovací zákazník';
const legalName = 'Ukázková společnost';
const scope = {
  language: 'cs',
  legalEntityId: '22222222-2222-4222-8222-222222222222',
  storefrontName: 'AKROS',
  storefrontUrl: appUrl,
  tenantId: '11111111-1111-4111-8111-111111111111',
} as const;
const productName = 'Nerezový šroub DIN 912 A2';
const note = 'Pouze ukázka – žádná akce není potřeba.';
const stripLinks = (value: string) =>
  value.replaceAll(/ href="[^"]*"/gu, '').replaceAll(/https:\/\/ukazka\.invalid[^\s<]*/gu, '[Neaktivní ukázka]');

interface SampleCopy {
  readonly body: string;
  readonly language: string;
  readonly subject: string;
}
const communication = ({ body, subject }: SampleCopy): RenderedEmail => {
  const text = body
    .replace('{{inviting_company_name}}', 'AKROS')
    .replace('{{otp_code}}', '[Neplatný ukázkový kód]')
    .replaceAll(/\{\{\w+_link\}\}/gu, '[Neaktivní ukázka odkazu]');
  return {
    html: emailLayout({ bodyHtml: paragraphs(text), heading: subject, preview: true, theme: 'OntOS' }),
    subject,
    text,
  };
};

// Synthetic inputs only. Project to three content fields so even a future template adding a BCC cannot address anyone.
export const emailSamples = Effect.fn('EmailSamples.render')(function* emailSamples(copy: readonly SampleCopy[]) {
  const stamp = yield* DateTime.now;
  const now = DateTime.toEpochMillis(stamp);
  const createdAt = DateTime.formatIso(stamp);
  const order: AkrosOrderInput = {
    channel: 'STOREFRONT',
    contact: { email, name: customerName },
    createdAt,
    deliveryAddress: { city: 'Praha', country: 'CZ', postalCode: '100 00', street: 'Ukázková 1' },
    id: 'test',
    lines: [
      { productName, quantity: 100, sku: 'TEST-01', unitPriceMinor: 605, variantName: 'M6 × 30 mm', vatRate: 21 },
    ],
    number: 'TEST-001',
    payment: { method: 'ONLINE_GATEWAY', status: 'PAID' },
    pricesIncludeVat: true,
    shipping: { method: 'PPL', priceMinor: 12_100, vatRate: 21 },
    status: 'CONFIRMED',
    totalMinor: 72_600,
    totalVatMinor: 12_600,
    updatedAt: createdAt,
  };
  const samples: RenderedEmail[] = [];
  const events = new Set<string>();
  const add = (event: string, message: RenderedEmail | null | undefined) => {
    if (message === undefined || message === null) {
      return;
    }
    events.add(event);
    const n = String(samples.length + 1).padStart(2, '0');
    const subject = `[TEST Cloudflare ${n}/24] ${message.subject}`;
    const html = stripLinks(message.html).replace(
      /<body[^>]*>/iu,
      `$&<div style="font:13px Arial,sans-serif;padding:8px;text-align:center;color:#555">${note}</div>`,
    );
    samples.push({ html, subject, text: `${note}\n\n${stripLinks(message.text)}` });
  };
  for (const event of AkrosOrderEmailEventSchema.literals) {
    const pending = event === 'ORDER_CREATED' || event === 'PAYMENT_PENDING';
    add(
      event,
      akrosOrderEmail(
        pending ? { ...order, payment: { method: 'ONLINE_GATEWAY', status: 'PENDING' }, status: 'NEW' } : order,
        event,
        { ...scope, reason: 'Na žádost zákazníka.' },
      ),
    );
  }
  add(
    'PAYMENT_PENDING',
    akrosOrderEmail(
      { ...order, payment: { method: 'BANK_TRANSFER_ADVANCE', status: 'PENDING' }, status: 'NEW' },
      'PAYMENT_PENDING',
      scope,
    ),
  );
  const { deliveryAddress: _address, ...pickup } = order;
  add(
    'SHIPPED',
    akrosOrderEmail(
      {
        ...pickup,
        shipping: { method: 'OSOBNI_ODBER', priceMinor: 0, vatRate: 21 },
        totalMinor: 60_500,
        totalVatMinor: 10_500,
      },
      'SHIPPED',
      scope,
    ),
  );
  for (const [i, kind] of AkrosOrderDocumentKindSchema.literals.entries()) {
    add(
      'ERP_DOCUMENT',
      akrosOrderDocumentEmail(
        order,
        { kind, number: `TEST-0${i + 1}` },
        { ...scope, downloadUrl: `${appUrl}/ukazka.pdf` },
      ),
    );
  }
  add(
    'WITHDRAWAL_RECEIVED',
    storefrontWithdrawalEmail({
      customerEmail: email,
      customerName,
      declarationText: 'Zkušební odstoupení od smlouvy pro objednávku TEST-001. Nejde o skutečnou objednávku.',
      id: 'test',
      orderNumber: order.number,
      submittedAt: createdAt,
    }),
  );
  const b2b = yield* Schema.decodeUnknownEffect(B2bRejectedRequestRowSchema)({
    email,
    message: 'Firma: Ukázková společnost\nKontaktní osoba: Jan Novák',
    rejectionReason: 'Pouze testovací žádost.',
    taskId: 'test',
    title: 'Žádost o B2B účet',
    updatedAt: createdAt,
  });
  add('B2B_REQUEST_REJECTED', planB2bRejectionEmail(b2b, scope));
  add(
    'INQUIRY_RECEIVED',
    planStorefrontInquiryEmail(
      {
        createdAt,
        ref: { resourceId: 'test' },
        storefrontInquiry: {
          email,
          kind: 'PRODUCT_QUESTION',
          message: 'Dobrý den, je možné objednat balení po 100 kusech?',
          name: customerName,
          productId: 'TEST-01',
          productName,
          requestId: 'test',
          subject: 'Dostupnost šroubů DIN 912',
        },
        title: 'Dotaz z e-shopu',
      },
      { ...scope, appUrl, enabledSince: createdAt, recipient: email },
    )?.email,
  );
  add(
    'PAYMENT_REMINDER',
    rentReminderEmail({
      ...scope,
      invoiceDirection: 'OUTGOING',
      invoiceNumber: 'TEST-001',
      legalName,
      reminder: {
        createdAt,
        deliveryMode: 'EMAIL',
        id: 'test',
        invoiceResourceId: 'test',
        recipient: email,
        text: 'Dobrý den,\n\njde o testovací upomínku k ukázkové faktuře TEST-001. Nic neplaťte.',
      },
    }),
  );
  add(
    'AGENDA_NOTIFICATION',
    agendaNotificationEmail({
      appUrl,
      legalName,
      notifications: [
        {
          category: 'ASSIGNED',
          createdAt,
          detail: 'Zkušební úkol pro ukázku oznámení z agendy.',
          id: 'test',
          source: 'test',
          title: 'Kontrola skladu',
        },
      ],
    }),
  );
  const invitation = yield* Schema.decodeUnknownEffect(PersonInvitationEmailInputSchema)({
    ...scope,
    createdAt,
    displayName: 'testovací uživateli',
    email,
    expiresAt: stamp.pipe(DateTime.add({ days: 1 }), DateTime.formatIso),
    invitationId: '33333333-3333-4333-8333-333333333333',
    legalName,
    token: 'NEPLATNA-UKAZKA',
  });
  add('PERSON_INVITED', planPersonInvitationEmail(invitation, appUrl));
  add('activation', akrosActivationPreview(now));
  for (const item of copy.filter((entry) => entry.language === 'cs')) {
    add('communication', communication(item));
  }
  if (
    samples.length !== 24 ||
    emailDeliveryEvents.some((event) => !events.has(event)) ||
    samples.some(
      ({ html, subject, text }) =>
        /undefined|NaN|\{\{|token=|NEPLATNA-UKAZKA| href=/u.test(subject + text + html) || !html.includes(note),
    )
  ) {
    return yield* Effect.fail('Neúplná nebo nebezpečná sada ukázek.');
  }
  return samples;
});

export const submitSamples = Effect.fn('EmailSamples.submit')(function* submitSamples(
  samples: readonly RenderedEmail[],
  to: string,
) {
  const service = yield* EmailDeliveryService;
  for (const [index, sample] of samples.entries()) {
    yield* service
      .send({ html: Redacted.make(sample.html), subject: sample.subject, text: Redacted.make(sample.text), to })
      .pipe(Effect.mapError((error) => `Zpráva ${index + 1}/24: ${error._tag}`));
    yield* Effect.logInfo(`Cloudflare přijal ${index + 1}/24`);
    if (index < samples.length - 1) {
      yield* Effect.sleep('1500 millis');
    }
  }
});
