import { splitCoreSearchHitTitle } from '@app/core-runtime/search/structured/contracts';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TaskSchema } from '../../shared/apis/records.ts';
import { taskHitContext, taskStaffIndexEntry } from '../../src/services/task-staff-index.service.ts';

const tenantId = '20000000-0000-4000-8000-000000000001';
const company = '30000000-0000-4000-8000-000000000001';

const taskOf = (resourceId: string, extra: Partial<typeof TaskSchema.Encoded>) =>
  Schema.decodeUnknownSync(TaskSchema)({
    collectionRef: {
      moduleId: 'work.tasks',
      resourceId: 'default',
      resourceType: 'work.tasks.task-collection',
      tenantId,
    },
    contextRefs: [],
    createdAt: '2026-10-05T10:00:00Z',
    priority: 'NORMAL',
    ref: { moduleId: 'work.tasks', resourceId, resourceType: 'work.tasks.task', tenantId },
    state: 'NEW',
    title: 'Odeslat zálohovou fakturu',
    updatedAt: '2026-10-05T10:00:00Z',
    ...extra,
  });

it('tasks of one title are told apart by their record, due date and state in the hit', () => {
  const first = taskOf('task-1', {
    description: 'Faktura FV-2026-0003 · Strojírny Vysočina s.r.o.',
    dueDate: '2026-11-03',
  });
  const second = taskOf('task-2', {
    description: 'Faktura FV-2026-0009 · Pekárny Morava a.s.',
    dueDate: '2026-11-19',
    state: 'IN_PROGRESS',
  });
  const hitOf = (task: typeof first) => splitCoreSearchHitTitle(taskStaffIndexEntry(task, company, 1).title);

  expect(hitOf(first)).toEqual({
    context: 'Faktura FV-2026-0003 · Strojírny Vysočina s.r.o. · Termín 3. 11. 2026 · Nový',
    title: 'Odeslat zálohovou fakturu',
  });
  expect(hitOf(second)).toEqual({
    context: 'Faktura FV-2026-0009 · Pekárny Morava a.s. · Termín 19. 11. 2026 · Rozpracovaný',
    title: 'Odeslat zálohovou fakturu',
  });
  expect(hitOf(first).context).not.toBe(hitOf(second).context);
});

it('a task without a description or due date still names its state, and only its first description line is shown', () => {
  expect(taskHitContext(taskOf('task-3', {}))).toBe('Nový');
  expect(taskHitContext(taskOf('task-4', { description: 'First line\nSecond line', state: 'DONE' }))).toBe(
    'First line · Dokončený',
  );
});

it('the searched title stays the task title alone; only the hit title carries the context', () => {
  const entry = taskStaffIndexEntry(taskOf('task-5', { dueDate: '2026-11-03' }), company, 1);
  expect(entry.fields.title.value).toBe('Odeslat zálohovou fakturu');
  expect(entry.title).toBe('Odeslat zálohovou fakturu\nTermín 3. 11. 2026 · Nový');
});
