import { DateTime } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  approvalReason,
  b2bRequestStatus,
  isPendingB2bRequest,
  parseB2bRequest,
  searchB2bRequests,
  selectedPendingRequests,
} from '../../src/routes/[lang]/prodej/b2b-zadosti/b2b-requests-model.ts';
import type { B2bRequestRow, B2bRequestStatus } from '../../src/routes/[lang]/prodej/b2b-zadosti/b2b-requests-model.ts';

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

const row = (id: string, status: B2bRequestStatus, lead: Partial<B2bRequestRow> = {}): B2bRequestRow => ({
  approvalStarted: false,
  claim: undefined,
  comments: [],
  companyName: id,
  contactName: 'Jan',
  createdAt: DateTime.makeUnsafe('2026-12-30T08:00:00.000Z'),
  email: `${id}@example.cz`,
  holder: 'NOBODY',
  ico: '12345678',
  // SAFETY: the model only compares ids; the fixture uses readable ones.
  id: id as B2bRequestRow['id'],
  status,
  ...lead,
});

it('searches by company, IČO, e-mail and phone', () => {
  const rows = [
    row('a', 'PENDING', { companyName: 'Šrouby Plzeň', ico: '27082440' }),
    row('b', 'PENDING', { email: 'nakup@beta.cz', phone: '+420 777 123 456' }),
  ];
  const found = (query: string) => searchB2bRequests(rows, query).map(({ id }) => id);
  expect(found('srouby plzen')).toEqual(['a']);
  expect(found('270 82 440')).toEqual(['a']);
  expect(found('NAKUP@')).toEqual(['b']);
  expect(found('777123456')).toEqual(['b']);
  expect(found(' ')).toEqual(['a', 'b']);
  expect(found('nic')).toEqual([]);
});

it('a bulk decision covers only selected pending requests nobody else is processing', () => {
  const rows = [
    row('a', 'PENDING', { holder: 'ME' }),
    row('b', 'PENDING'),
    row('c', 'APPROVED'),
    row('d', 'REJECTED'),
    row('e', 'PENDING', { holder: 'OTHER' }),
  ];
  expect(selectedPendingRequests(rows, { a: true, c: true, d: true, e: true }).map(({ id }) => id)).toEqual(['a']);
  expect(selectedPendingRequests(rows, {})).toEqual([]);
});

it('explains a refused approval by what the owner answered, and an open outcome as unknown', () => {
  const reasons = [
    { status: 403 },
    { status: 422 },
    { code: 'invitation_revision_conflict', status: 409 },
    { code: 'counterparty_access_unavailable', status: 503 },
    // the commit may have happened
    { code: 'action_transaction_failed', status: 503 },
    { status: 503 },
    { code: 'action_invocation_state_invalid', status: 409 },
    { status: 500 },
    new Error('offline'),
  ].map(approvalReason);
  expect(reasons).toEqual([
    'approvalForbidden',
    'invitationContact',
    'invitationConflict',
    'invitationUnavailable',
    'invitation',
    'invitation',
    'invitation',
    'invitation',
    'invitation',
  ]);
});
