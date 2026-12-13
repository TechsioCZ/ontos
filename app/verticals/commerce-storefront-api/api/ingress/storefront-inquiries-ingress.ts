import type { StorefrontPublicChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontInquiryReceipt,
  StorefrontInquirySubmitRequest,
} from '@app/commerce-storefront-api-contracts/storefront-inquiries';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Schema } from 'effect';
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
  taskRef: Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('WorkTaskId')) }),
});

/** Work Tasks' Action payload: the task's text and the inquiry it holds. */
const workTasksInquiryPayload = ({ description, inquiry, title }: StorefrontInquirySubmitRequest) =>
  description === undefined
    ? { storefrontInquiry: inquiry, title }
    : { description, storefrontInquiry: inquiry, title };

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
    ownerChangeCause,
  );
  if (receipt.requestId !== inquiry.requestId) {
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
