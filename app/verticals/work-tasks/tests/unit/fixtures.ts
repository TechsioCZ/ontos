import { Schema } from 'effect';
import { TaskRefSchema } from '../../shared/resources/task.ts';

const moduleId = 'work.tasks';
export const tenantId = '10000000-0000-4000-8000-000000000001';
export const company = '20000000-0000-4000-8000-000000000001';
export const otherCompany = '20000000-0000-4000-8000-000000000002';
export const scope = {
  authContextRef: 'job:work-tasks:test',
  authMethod: 'system',
  correlationId: 'work-tasks-test',
  legalEntityId: company,
  principalId: '30000000-0000-4000-8000-000000000001',
  tenantId,
} as const;
export const ref = Schema.decodeSync(TaskRefSchema)({
  moduleId,
  resourceId: '40000000-0000-4000-8000-000000000001',
  resourceType: 'work.tasks.task',
  tenantId,
});
