import { Schema } from 'effect';
import { EmployeeIdSchema, EmployeeSchema } from '../../shared/apis/records.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const companyId = '20000000-0000-4000-8000-000000000001';
export const employeeId = Schema.decodeSync(EmployeeIdSchema)('50000000-0000-4000-8000-000000000001');
export const otherEmployeeId = Schema.decodeSync(EmployeeIdSchema)('50000000-0000-4000-8000-000000000002');
export const scope = {
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:workforce-test',
  authMethod: 'session',
  correlationId: 'workforce-test',
  legalEntityId: companyId,
  principalId: '30000000-0000-4000-8000-000000000001',
  tenantId,
} as const;

export const employee = Schema.decodeSync(EmployeeSchema)({
  active: true,
  createdAt: '2026-11-04T00:00:00.000Z',
  department: 'Účetní oddělení',
  email: 'private-employee@example.test',
  fullName: 'Jiří Novotný',
  id: employeeId,
  phone: '+420777111222',
  principalRef: { principalId: scope.principalId, tenantId },
  role: 'ACCOUNTANT',
  updatedAt: '2026-11-04T00:00:00.000Z',
});
