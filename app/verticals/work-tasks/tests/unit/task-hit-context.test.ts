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

  expect(hitOf(first).title).toBe(first.title);
  expect(hitOf(second).title).toBe(second.title);
  expect(hitOf(first).context).not.toBe(hitOf(second).context);
  expect(hitOf(first).context).not.toBe(hitOf({ ...first, dueDate: '2026-11-19' }).context);
  expect(hitOf(first).context).not.toBe(hitOf({ ...first, state: second.state }).context);
});

it('indexes only the first description line in context', () => {
  const task = taskOf('task-4', { description: 'First line', state: 'DONE' });
  expect(taskHitContext({ ...task, description: 'First line\nSecond line' })).toBe(taskHitContext(task));
  expect(taskHitContext({ ...task, description: 'Different' })).not.toBe(taskHitContext(task));
});

it('keeps context out of the searchable title', () => {
  const task = taskOf('task-5', { dueDate: '2026-11-03' });
  const entry = taskStaffIndexEntry(task, company, 1);
  expect(entry.fields.title.value).toBe(task.title);
  expect(splitCoreSearchHitTitle(entry.title)).toEqual({ context: taskHitContext(task), title: task.title });
});
