import { Schema } from 'effect';
import { describe, expect, test } from 'effect-rstest';

import { B2bRejectedRequestRowSchema, planB2bRejectionEmail } from '../../src/dispatcher/b2b-requests.ts';

describe('B2B request rejection e-mail', () => {
  const request = Schema.decodeUnknownSync(B2bRejectedRequestRowSchema)({
    email: 'jan@example.cz',
    message: [
      'Firma: AKROS Test s.r.o.',
      'IČO: 12345678',
      'DIČ: CZ12345678',
      'Kontaktní osoba: Jan Novák',
      'E-mail: jan@example.cz',
      'Telefon: +420 777 123 456',
    ].join('\n'),
    rejectionReason: 'B2B účet zamítnut: Firma nesplňuje podmínky.',
    taskId: 'task-1',
    title: 'Žádost o B2B účet: AKROS Test s.r.o.',
    updatedAt: '2026-12-30T12:00:00.000Z',
  });
  const options = {
    legalEntityId: '71000000-0000-4000-8000-000000000024',
    storefrontName: 'AKROS',
    tenantId: '70000000-0000-4000-8000-000000000020',
  } as const;
  test('informs the applicant that the request was rejected and the B2C account remains', () => {
    const planned = planB2bRejectionEmail(request, options);
    expect(planned).not.toBeNull();
    expect(planned?.dedupeKey).toBe('b2b-request:task-1');
    expect(planned?.source).toBe('b2b-request');
    expect(planned?.event).toBe('B2B_REQUEST_REJECTED');
    expect(planned?.recipient).toBe('jan@example.cz');
    expect(planned?.subject).toBe('Žádost o B2B účet byla zamítnuta – AKROS');
    expect(planned?.text).toContain('Dobrý den, Jan Novák,');
    expect(planned?.text).toContain('AKROS Test s.r.o.');
    expect(planned?.text).toContain('Firma nesplňuje podmínky.');
    expect(planned?.text).toContain('B2C zákaznický účet zůstává založený');
    expect(planned?.html).toContain('AKROS Test s.r.o.');
    expect(planned?.html).not.toContain('AKROS Test s.r.o.\n');
  });
  test('never invents a recipient address', () => {
    expect(planB2bRejectionEmail({ ...request, email: '   ' }, options)).toBeNull();
  });
});
