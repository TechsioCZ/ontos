/**
 * Demo divergence (demo/sales-crm only): a visitor's inquiry from a demo storefront (AKROS, N1), filed by Work Tasks
 * as one new task. Work Tasks exists only on demo, so main's Storefront API cannot name it. The storefront sends the
 * inquiry's text and, for a product question, the product it resolved itself; it never chooses an assignee, a project,
 * a customer or a Tenant: the storefront's own registration decides the company. The answer names the task that holds
 * the inquiry and nothing of the task itself.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { edgeTest, publicAction } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';

/** Work Tasks' storefront inquiry Action. */
export const SUBMIT_STOREFRONT_INQUIRY = 'work.tasks.submit-storefront-inquiry';

const requestId = Schema.toEncoded(
  Schema.String.check(Schema.isUUID()).pipe(Schema.brand('StorefrontInquiryRequestId')),
);
const taskId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('WorkTaskId')),
);
const PERMISSION_RELAY = 'the commerce.storefront-client workload relayed by this edge (accessActor)';
const TEST_FILE = 'storefront-inquiries';
const text = (maximum: number) =>
  Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(maximum));

/** The inquiry as the visitor filed it: Work Tasks keeps it on the task. */
export const StorefrontInquirySchema = Schema.Struct({
  email: Schema.String.check(
    Schema.isTrimmed(),
    Schema.isMaxLength(254),
    Schema.isPattern(/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u),
  ),
  kind: Schema.Literals(['CONTACT', 'PRODUCT_QUESTION', 'COMPLAINT']),
  message: text(1500),
  name: text(120),
  /** The product a product question is about, as the storefront resolved it: never a caller-supplied label. */
  productId: Schema.optionalKey(text(300)),
  productName: Schema.optionalKey(text(300)),
  productSlug: Schema.optionalKey(text(300)),
  /** The storefront's own id of this inquiry: Work Tasks files one task per id. */
  requestId,
  subject: text(160),
});
export type StorefrontInquiry = typeof StorefrontInquirySchema.Type;

/** The new task's title and description, and the inquiry it holds. */
export const StorefrontInquirySubmitRequestSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.String.check(Schema.isTrimmed(), Schema.isMaxLength(2000))),
  inquiry: StorefrontInquirySchema,
  title: text(200),
});
export type StorefrontInquirySubmitRequest = typeof StorefrontInquirySubmitRequestSchema.Type;

/** The acknowledgement: which task holds the inquiry, never the task. */
export const StorefrontInquiryReceiptSchema = Schema.Struct({
  requestId,
  taskId,
});
export type StorefrontInquiryReceipt = typeof StorefrontInquiryReceiptSchema.Type;

const submitCodes = [
  'ACTION_ALREADY_COMMITTED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_SERVICE_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'INTERNAL_ERROR',
  'ORIGIN_NOT_ALLOWED',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

const storefrontInquiriesEndpoints = [
  HttpApiEndpoint.post('submit', '/storefront/v1/inquiries', {
    error: storefrontProblemSchemas,
    payload: StorefrontInquirySubmitRequestSchema,
    success: StorefrontInquiryReceiptSchema.pipe(HttpApiSchema.status(201)),
  }),
] as const;

export const StorefrontInquiriesChannelApi = HttpApi.make('StorefrontInquiriesChannelApi').add(
  HttpApiGroup.make('storefront-inquiries')
    .add(...storefrontInquiriesEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(storefrontInquiriesEndpoints, {
        submit: publicAction({
          audience: { actors: ['guest'], channels: ['B2C', 'B2B'] },
          errorCodes: submitCodes,
          negative: [edgeTest(TEST_FILE, 'ID-03', 'RD-08')],
          ownerOperations: [SUBMIT_STOREFRONT_INQUIRY],
          permission: `${SUBMIT_STOREFRONT_INQUIRY}; ${PERMISSION_RELAY}`,
          positive: [edgeTest(TEST_FILE, 'ACT-01')],
          purpose:
            'Files a visitor’s inquiry with Work Tasks as one new task of the storefront’s company and answers `201` with the task that holds it. Work Tasks files one task per `requestId`: a repeat with the same Idempotency-Key, or another key with the same inquiry, answers the same task; a `requestId` that already holds another inquiry is `ACTION_COMMIT_UNCONFIRMED`, never filed again. A B2B account request whose e-mail and IČO already have one pending, whatever its `requestId`, is `ACTION_ALREADY_COMMITTED`: nothing new is filed and the pending one stays as it was. The storefront never chooses an assignee, a project or a customer.',
        }),
      }),
    ),
);
