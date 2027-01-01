import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { mapSubmitStorefrontInquiryActionProblem } from '../../api/submit-storefront-inquiry-action-problems.ts';
import { TaskSchema } from '../../shared/apis/records.ts';
import { SubmitStorefrontInquiryActionAlreadyCommittedProblemSchema } from '../../shared/apis/submit-storefront-inquiry-action.ts';
import { B2bRequestAlreadyPending } from '../../shared/errors/b2b-request-already-pending.ts';
import { pendingB2bRequest } from '../../src/services/b2b-request.ts';
import { ref, tenantId } from './fixtures.ts';

const taskOf = (fields: {
  readonly email?: string;
  readonly ico?: string;
  readonly state?: 'CANCELLED' | 'DONE' | 'IN_PROGRESS' | 'NEW' | 'WAITING';
  readonly title?: string;
}) =>
  Schema.decodeSync(TaskSchema)({
    collectionRef: {
      moduleId: 'work.tasks',
      resourceId: 'default',
      resourceType: 'work.tasks.task-collection',
      tenantId,
    },
    contextRefs: [],
    createdAt: '2027-01-01T08:00:00Z',
    priority: 'NORMAL',
    ref,
    state: fields.state ?? 'NEW',
    storefrontInquiry: {
      email: fields.email ?? 'zakaznik@example.cz',
      kind: 'CONTACT',
      message: `Firma: Testing\nIČO: ${fields.ico ?? '12345678'}\nDIČ: neuvedeno`,
      name: 'Jana Nováková',
      requestId: '40000000-0000-4000-8000-000000000001',
      subject: 'B2B registrace: Testing',
    },
    title: fields.title ?? 'Žádost o B2B účet: Testing',
    updatedAt: '2027-01-01T08:00:00Z',
  });

it('finds a pending request only for the same e-mail and the same IČO', () => {
  const original = taskOf({});
  expect(pendingB2bRequest([original], taskOf({ email: 'ZAKAZNIK@example.cz' }))).toBe(original);
  expect(pendingB2bRequest([original], taskOf({ ico: '55888888' }))).toBeUndefined();
  expect(pendingB2bRequest([original], taskOf({ email: 'jiny@example.cz' }))).toBeUndefined();
  expect(pendingB2bRequest([original], taskOf({ email: 'jiny@example.cz', ico: '55888888' }))).toBeUndefined();
});

it('treats every unresolved state as pending and a resolved request as no obstacle', () => {
  const states = ['NEW', 'IN_PROGRESS', 'WAITING', 'DONE', 'CANCELLED'] as const;
  const pending = states.filter((state) => pendingB2bRequest([taskOf({ state })], taskOf({})) !== undefined);
  expect(pending).toEqual(['NEW', 'IN_PROGRESS', 'WAITING']);
});

it('never applies to another inquiry of the same person', () => {
  const contact = taskOf({ title: 'Kontaktní dotaz: Testing' });
  expect(pendingB2bRequest([taskOf({})], contact)).toBeUndefined();
  expect(pendingB2bRequest([contact], taskOf({}))).toBeUndefined();
});

it('answers the refusal as the already committed submission that filed the request', () => {
  const problem = mapSubmitStorefrontInquiryActionProblem(
    new B2bRequestAlreadyPending({ code: 'b2b_request_already_pending', reason: 'pending', taskRef: ref }),
  );
  expect(Schema.is(SubmitStorefrontInquiryActionAlreadyCommittedProblemSchema)(problem)).toBe(true);
  expect(problem).toMatchObject({ invocationId: ref.resourceId, retryCommand: false, status: 409 });
});
