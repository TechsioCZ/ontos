import { expect, it } from 'effect-rstest';

import {
  b2bRequestStatus,
  isPendingB2bRequest,
  parseB2bRequest,
} from '../../src/routes/[lang]/prodej/b2b-zadosti/b2b-requests-model.ts';

const task = {
  description: [
    'B2B registrace z webu AKROS – ověřte firmu a přidělte B2B přístup.',
    '',
    'Firma: AKROS Test s.r.o.',
    'IČO: 12345678',
    'DIČ: CZ12345678',
    'Kontaktní osoba: Jan Novák',
    'E-mail: jan@example.cz',
    'Telefon: +420 777 123 456',
  ].join('\n'),
  storefrontInquiry: {
    email: 'jan@example.cz',
    kind: 'CONTACT' as const,
    message: [
      'Firma: AKROS Test s.r.o.',
      'IČO: 12345678',
      'DIČ: CZ12345678',
      'Kontaktní osoba: Jan Novák',
      'E-mail: jan@example.cz',
      'Telefon: +420 777 123 456',
    ].join('\n'),
    name: 'Jan Novák',
    // SAFETY: the parser only reads the message; the test fixture uses a syntactically valid UUID for the inquiry id.
    requestId: '00000000-0000-4000-8000-000000000001' as never,
    subject: 'B2B registrace: AKROS Test s.r.o.',
  },
  title: 'Žádost o B2B účet: AKROS Test s.r.o.',
} as const;

it('parses a B2B registration lead from the inquiry message', () => {
  expect(parseB2bRequest(task)).toEqual({
    companyName: 'AKROS Test s.r.o.',
    contactName: 'Jan Novák',
    dic: 'CZ12345678',
    email: 'jan@example.cz',
    ico: '12345678',
    phone: '+420 777 123 456',
  });
});

it('treats neuvedeno as an omitted optional value', () => {
  const partial = {
    ...task,
    storefrontInquiry: {
      ...task.storefrontInquiry,
      message:
        'Firma: Firma bez DIČ\nIČO: 12345678\nDIČ: neuvedeno\nKontaktní osoba: Jan\nE-mail: jan@example.cz\nTelefon: neuvedeno',
    },
  };
  expect(parseB2bRequest(partial)).toEqual({
    companyName: 'Firma bez DIČ',
    contactName: 'Jan',
    email: 'jan@example.cz',
    ico: '12345678',
  });
});

it('ignores tasks that are not B2B registration leads', () => {
  expect(parseB2bRequest({ ...task, title: 'Jiný úkol' })).toBeNull();
});

it('maps task states to request statuses', () => {
  expect(b2bRequestStatus('NEW')).toBe('PENDING');
  expect(b2bRequestStatus('WAITING')).toBe('PENDING');
  expect(b2bRequestStatus('DONE')).toBe('APPROVED');
  expect(b2bRequestStatus('CANCELLED')).toBe('REJECTED');
  expect(isPendingB2bRequest('IN_PROGRESS')).toBe(true);
  expect(isPendingB2bRequest('DONE')).toBe(false);
});
