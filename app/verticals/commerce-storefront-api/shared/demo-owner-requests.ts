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
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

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

/*
 * The relay answers `200` with the owner's own body (its JSON, as the owner sent it) and states the owner's answer
 * ahead of the body: its status, its portal cookies (never `Set-Cookie`, so no browser applies them to this host), and
 * its `Location` and `Retry-After`. An answer without `ontos-owner-status` is the edge's own refusal.
 */
export const DEMO_OWNER_STATUS_HEADER = 'ontos-owner-status';
/** The portal realm's `Set-Cookie` values of the answer as a JSON array of strings; `[]` from any other owner. */
export const DEMO_OWNER_SET_COOKIES_HEADER = 'ontos-owner-set-cookies';
export const DEMO_OWNER_LOCATION_HEADER = 'ontos-owner-location';
export const DEMO_OWNER_RETRY_AFTER_HEADER = 'ontos-owner-retry-after';

/** The owner's body, relayed as it came. */
export const DemoOwnerAnswerSchema = Schema.String.pipe(HttpApiSchema.asText({ contentType: 'application/json' }));
export type DemoOwnerAnswer = typeof DemoOwnerAnswerSchema.Type;

export const DEMO_OWNER_REQUESTS_PATH = '/storefront-demo/v1/owner-requests';

/**
 * The storefront's live-changes stream: Server-Sent Events naming the owners (`owners`, comma-separated) whose data
 * changed for the storefront's company, never data. The edge admits it like every relayed request and relays the
 * Shell's stream while it lasts; a storefront reconnects when the stream ends.
 */
export const DEMO_LIVE_CHANGES_PATH = '/storefront-demo/v1/live-changes';
export const DemoLiveChangesQuerySchema = Schema.Struct({
  owners: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,99}(?:,[a-z][a-z0-9-]{0,99}){0,7}$/u)),
});
export const DemoLiveChangesSchema = Schema.String.pipe(HttpApiSchema.asText({ contentType: 'text/event-stream' }));

export const DemoOwnerRequestsApi = HttpApi.make('DemoOwnerRequestsApi').add(
  HttpApiGroup.make('demo-owner-requests')
    .add(
      HttpApiEndpoint.post('relay', DEMO_OWNER_REQUESTS_PATH, {
        error: storefrontProblemSchemas,
        payload: DemoOwnerRequestSchema,
        success: DemoOwnerAnswerSchema,
      }),
      HttpApiEndpoint.get('live-changes', DEMO_LIVE_CHANGES_PATH, {
        error: storefrontProblemSchemas,
        query: DemoLiveChangesQuerySchema,
        success: DemoLiveChangesSchema,
      }),
    )
    .middleware(StorefrontChannelBoundary),
);
