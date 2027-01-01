import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { STOREFRONT_ORIGIN, client, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners, Sent } from './storefront-wire-edge.ts';

/*
 * Demo divergence (demo/sales-crm only): a visitor's inquiry through the governed `storefront-inquiries` route, filed
 * once with Work Tasks' storefront inquiry Action (contract `storefront-inquiries.ts`).
 */

const requestId = '33333333-3333-4333-8333-333333333333';
const taskId = '44444444-4444-4444-8444-444444444444';
const ACTION_PATH = '/work-tasks/actions/submit-storefront-inquiry';

const inquiry = {
  email: 'jana@example.cz',
  kind: 'PRODUCT_QUESTION',
  message: 'Je šroub M8 nerezový?',
  name: 'Jana',
  productId: 'product-1',
  productName: 'Šroub M8',
  productSlug: 'sroub-m8',
  requestId,
  subject: 'Dotaz k produktu',
} as const;

const submit = (headers: Readonly<Record<string, string | null>>): Sent => ({
  body: { description: 'Dotaz z e-shopu', inquiry, title: 'Dotaz: Šroub M8' },
  channel: 'B2C',
  headers,
  method: 'POST',
  path: '/inquiries',
});

const owners: Owners = ({ pathname }) =>
  pathname.endsWith(ACTION_PATH)
    ? json(200, {
        requestId,
        taskRef: {
          moduleId: 'work.tasks',
          resourceId: taskId,
          resourceType: 'work.tasks.task',
          tenantId: client.tenantId,
        },
      })
    : undefined;

describe('Storefront inquiries (demo)', () => {
  it.live('ACT-01 files the inquiry once with Work Tasks and answers 201 with the task that holds it', () =>
    Effect.gen(function* fileInquiry() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send(submit({ 'idempotency-key': 'inquiry-1', origin: STOREFRONT_ORIGIN }));
      expect(answer.status).toBe(201);
      expect(decodeJson(answer.text)).toStrictEqual({ requestId, taskId });
      const sent = wire.calls.filter(({ pathname }) => pathname.endsWith(ACTION_PATH));
      expect(sent).toHaveLength(1);
      expect(sent[0]?.headers).toMatchObject({ 'idempotency-key': 'inquiry-1' });
      expect(sent[0]?.body).toStrictEqual({
        description: 'Dotaz z e-shopu',
        storefrontInquiry: inquiry,
        title: 'Dotaz: Šroub M8',
      });
    }),
  );

  it.live('ID-03 RD-08 refuses an inquiry without a token, from an unlisted origin or without a key', () =>
    Effect.gen(function* refusedInquiry() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const missing = yield* wire.send(submit({ authorization: null, 'idempotency-key': 'inquiry-2' }));
      const foreign = yield* wire.send(submit({ 'idempotency-key': 'inquiry-2', origin: 'https://evil.example' }));
      const withoutKey = yield* wire.send(submit({ origin: STOREFRONT_ORIGIN }));
      expect([missing.status, foreign.status, withoutKey.status]).toStrictEqual([401, 403, 428]);
      expect(wire.calls).toStrictEqual([]);
    }),
  );

  it.live('never confirms a receipt of another inquiry or another Tenant', () =>
    Effect.gen(function* foreignReceipt() {
      for (const receipt of [
        {
          requestId: '55555555-5555-4555-8555-555555555555',
          taskRef: { resourceId: taskId, tenantId: client.tenantId },
        },
        { requestId, taskRef: { resourceId: taskId, tenantId: '66666666-6666-4666-8666-666666666666' } },
      ]) {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
          pathname.endsWith(ACTION_PATH) ? json(200, receipt) : undefined,
        );
        const answer = yield* wire.send(submit({ 'idempotency-key': 'inquiry-4', origin: STOREFRONT_ORIGIN }));
        expect(answer.status).toBe(503);
        expect(decodeJson(answer.text)).toMatchObject({ code: 'ACTION_COMMIT_UNCONFIRMED' });
      }
    }),
  );

  it.live('answers a B2B request the owner already holds pending as already committed, never as filed', () =>
    Effect.gen(function* alreadyPending() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname.endsWith(ACTION_PATH)
          ? json(409, {
              _tag: 'SubmitStorefrontInquiryActionAlreadyCommittedProblem',
              code: 'action_already_committed',
              detail: 'This Action is already committed. Refresh governed reads.',
              invocationId: taskId,
              resolution: 'REFRESH_GOVERNED_READS',
              retryCommand: false,
              status: 409,
              title: 'Action already committed',
              type: 'https://ontos.dev/problems/action-already-committed',
            })
          : undefined,
      );
      const answer = yield* wire.send(submit({ 'idempotency-key': 'inquiry-5', origin: STOREFRONT_ORIGIN }));
      expect(answer.status).toBe(409);
      expect(decodeJson(answer.text)).toMatchObject({ code: 'ACTION_ALREADY_COMMITTED', retryCommand: false });
    }),
  );

  it.live('answers the owner refusing the inquiry as its declared Action problem, never as filed', () =>
    Effect.gen(function* refusedByOwner() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname.endsWith(ACTION_PATH)
          ? json(403, {
              _tag: 'SubmitStorefrontInquiryActionForbiddenProblem',
              detail: 'refused',
              status: 403,
              title: 'Forbidden',
            })
          : undefined,
      );
      const answer = yield* wire.send(submit({ 'idempotency-key': 'inquiry-3', origin: STOREFRONT_ORIGIN }));
      expect(answer.status).toBe(403);
      expect(decodeJson(answer.text)).toMatchObject({ code: 'ACTION_PERMISSION_DENIED' });
    }),
  );
});
