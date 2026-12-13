import type { StorefrontPublicChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontInquiryReceipt,
  StorefrontInquirySubmitRequest,
} from '@app/commerce-storefront-api-contracts/storefront-inquiries';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Option, Predicate, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { forwardCustomerChange, publicAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { ownerChangeCause, ownerJson } from './owner-json.ts';

/*
 * Demo divergence (demo/sales-crm only), see the contract `storefront-inquiries.ts`: the edge files the inquiry with
 * Work Tasks' storefront inquiry Action, once, as itself relaying the Storefront client.
 */

export const storefrontInquiriesChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.storefront-inquiries',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** Work Tasks' acknowledgement; the task itself is never read. */
const WorkTasksInquiryReceiptSchema = Schema.Struct({
  requestId: Schema.String.pipe(Schema.brand('StorefrontInquiryRequestId')),
  taskRef: Schema.Struct({
    resourceId: Schema.String.pipe(Schema.brand('WorkTaskId')),
    tenantId: Schema.String.pipe(Schema.brand('TenantId')),
  }),
});

/** Work Tasks' Action payload: the task's text and the inquiry it holds. */
const workTasksInquiryPayload = ({ description, inquiry, title }: StorefrontInquirySubmitRequest) =>
  description === undefined
    ? { storefrontInquiry: inquiry, title }
    : { description, storefrontInquiry: inquiry, title };

/** Work Tasks' conflict of a `requestId` that holds another inquiry: nothing to file again, and nothing confirmed. */
const InquiryOwnerConflictSchema = Schema.Struct({
  _tag: Schema.TemplateLiteral([Schema.String, 'ConflictProblem']),
  code: Schema.optionalKey(Schema.String),
});

/** Work Tasks' answer as the public problem; a conflict other than a stale revision leaves the filing unconfirmed. */
const inquiryCause = (failure: Parameters<typeof ownerChangeCause>[0]) =>
  Option.match(
    Schema.decodeUnknownOption(InquiryOwnerConflictSchema)(
      Predicate.hasProperty(failure, 'problem') ? failure.problem : undefined,
    ),
    {
      onNone: () => ownerChangeCause(failure),
      onSome: ({ code }) =>
        code === 'work_revision_conflict'
          ? ownerChangeCause(failure)
          : ({ code: 'ACTION_COMMIT_UNCONFIRMED' } as const),
    },
  );

const submitInquiry = Effect.fn('StorefrontInquiriesIngress.submit')(function* submitInquiry(
  { payload }: { readonly payload: StorefrontInquirySubmitRequest },
  channel: StorefrontPublicChangeChannelContext,
) {
  const { inquiry } = payload;
  const receipt = yield* forwardCustomerChange(
    channel,
    ownerJson(channel, {
      answer: WorkTasksInquiryReceiptSchema,
      body: workTasksInquiryPayload(payload),
      idempotencyKey: channel.change.idempotencyKey,
      method: 'POST',
      owner: 'work-tasks',
      path: '/work-tasks/actions/submit-storefront-inquiry',
    }),
    inquiryCause,
  );
  // Only a task of this inquiry, in the storefront's own Tenant, confirms the filing.
  if (receipt.requestId !== inquiry.requestId || receipt.taskRef.tenantId !== channel.tenantId) {
    return yield* channel.refuse({ code: 'ACTION_COMMIT_UNCONFIRMED' });
  }
  const answer: StorefrontInquiryReceipt = {
    requestId: inquiry.requestId,
    taskId: String(receipt.taskRef.resourceId),
  };
  return answer;
});

export const storefrontInquiriesChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'storefront-inquiries',
  (handlers) =>
    handlers.handle(
      'submit',
      publicAction({ channels: ['B2C', 'B2B'], routeKey: 'storefront-inquiries.submit' }, submitInquiry),
    ),
).pipe(
  Layer.provide(storefrontChannelBoundaryLive(storefrontInquiriesChannelEntrypoint)),
  Layer.provide(FetchHttpClient.layer),
);
