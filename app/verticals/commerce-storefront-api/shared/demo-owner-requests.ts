/**
 * Demo divergence (demo/sales-crm only): the relay the demo storefronts (AKROS, ŠroubShop, N1) reach their demo-only
 * owners through. Their owners (`merchandise`, `work-tasks`, the demo Commerce Portal realm routes) do not exist on
 * main, so main's Storefront API cannot name them; this group lives outside `/storefront/` and therefore outside the
 * Storefront API definition, its OpenAPI document and its route table. Every request passes the same channel boundary
 * as a Storefront API route (access token, module state, Channel, Current application, allowed origin) and the edge
 * then calls the owner as itself, relaying the Storefront client (`accessActor`). Only the owner requests of
 * `demo-owner-requests-ingress.ts` are relayed.
 */
import { StorefrontChannelBoundary } from '@app/commerce-storefront-api-contracts/channel-boundary';
import { storefrontProblemSchemas } from '@app/commerce-storefront-api-contracts/problems';
import { StorefrontIdempotencyKeySchema } from '@app/commerce-storefront-api-contracts/request-headers';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

export const DemoOwnerSchema = Schema.Literals([
  'catalog',
  'commerce-customer-context',
  'commerce-market-catalog',
  'merchandise',
  'work-tasks',
]);
export type DemoOwner = typeof DemoOwnerSchema.Type;

/** One owner request of a storefront, as the storefront would have sent it to the owner itself. */
export const DemoOwnerRequestSchema = Schema.Struct({
  body: Schema.optionalKey(Schema.Json),
  /** The owner's idempotency key of a change; the owner answers a repeat itself. */
  idempotencyKey: Schema.optionalKey(StorefrontIdempotencyKeySchema),
  method: Schema.Literals(['GET', 'POST']),
  owner: DemoOwnerSchema,
  /** The owner path below its API base, with an optional query. */
  path: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(2048), Schema.isPattern(/^\/[^\s#\\]*$/u)),
});
export type DemoOwnerRequest = typeof DemoOwnerRequestSchema.Type;

/** The owner's answer as it was given: its status and JSON body. */
export const DemoOwnerAnswerSchema = Schema.Struct({
  /** Absent when the owner answered no JSON. */
  body: Schema.optionalKey(Schema.Json),
  location: Schema.optionalKey(Schema.String),
  retryAfter: Schema.optionalKey(Schema.String),
  status: Schema.Int,
});

/** The owner's status, also stated ahead of the body. */
export const DEMO_OWNER_STATUS_HEADER = 'ontos-owner-status';
/** The portal realm's `Set-Cookie` values of the answer as a JSON array of strings; `[]` from any other owner. */
export const DEMO_OWNER_SET_COOKIES_HEADER = 'ontos-owner-set-cookies';
export type DemoOwnerAnswer = typeof DemoOwnerAnswerSchema.Type;

export const DEMO_OWNER_REQUESTS_PATH = '/storefront-demo/v1/owner-requests';

export const DemoOwnerRequestsApi = HttpApi.make('DemoOwnerRequestsApi').add(
  HttpApiGroup.make('demo-owner-requests')
    .add(
      HttpApiEndpoint.post('relay', DEMO_OWNER_REQUESTS_PATH, {
        error: storefrontProblemSchemas,
        payload: DemoOwnerRequestSchema,
        success: DemoOwnerAnswerSchema,
      }),
    )
    .middleware(StorefrontChannelBoundary),
);
