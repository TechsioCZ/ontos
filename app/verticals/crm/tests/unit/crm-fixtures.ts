import { Schema } from 'effect';
import { CrmStateSchema, withDefaultSlices } from '../../shared/domain/state.ts';

export const tenantId = '10000000-0000-4000-8000-000000000001';
export const companyId = '20000000-0000-4000-8000-000000000001';
export const otherCompanyId = '20000000-0000-4000-8000-000000000002';
export const scope = {
  authContextRef: 'job:crm:test',
  authMethod: 'system',
  correlationId: 'crm-test',
  legalEntityId: companyId,
  principalId: '30000000-0000-4000-8000-000000000001',
  tenantId,
} as const;
const timestamps = {
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'person',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
export const state = Schema.decodeUnknownSync(CrmStateSchema)(
  withDefaultSlices({
    clients: {
      assignmentHistory: [],
      contacts: [
        {
          ...timestamps,
          clientId: 'client-1',
          email: 'Jiri.Novotny@example.test',
          id: 'contact-1',
          name: 'Jiří Novotný',
          note: 'private contact note: note-contact@example.test +420 999 888 777',
          phone: '606 333 444',
          status: 'active',
        },
      ],
      items: [
        {
          ...timestamps,
          email: 'Info@Pekarna.example.test',
          id: 'client-1',
          kind: 'organization',
          name: 'Železárny Hanák',
          note: 'private account note: note-client@example.test +420 999 888 666',
          phone: '+420 (777) 111-222',
          regNo: '12345678',
          status: 'active',
        },
      ],
    },
  }),
);
