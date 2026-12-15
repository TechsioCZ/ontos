/**
 * Demo divergence (demo/sales-crm only): the demo storefronts' (AKROS) live changes. The Shell's live-changes stream
 * names the owners whose data changed for the storefront's company, never the data; a demo storefront reads afresh
 * when an owner it shows is named. Main's Storefront API has no such stream, so the demo states it as its own group.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { edgeTest, publicRead } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';

/** The Shell's live-changes stream, which this edge opens as itself for the admitted storefront. */
export const SHELL_LIVE_CHANGES = 'shell-super-app.api.live-changes';

/** The owners to hear about, comma-separated: at most eight owner names. */
export const StorefrontLiveChangesQuerySchema = Schema.Struct({
  owners: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,99}(?:,[a-z][a-z0-9-]{0,99}){0,7}$/u)),
});
export type StorefrontLiveChangesQuery = typeof StorefrontLiveChangesQuerySchema.Type;

const ownerList = /^[a-z][a-z0-9-]{0,99}(?:,[a-z][a-z0-9-]{0,99})*$/u;
/** The Shell's event id: its change log's epoch and sequence, which a reconnecting storefront presents. */
const eventId = Schema.String.check(Schema.isPattern(/^\d+\.\d+$/u));

/**
 * One event of the stream: `change` names the changed owners (comma-separated, sorted), `reset` asks the storefront to
 * read everything it shows afresh. The Shell also writes comments (`: connected`, `: ping`) and a `retry:` hint, which
 * carry no event.
 */
export const StorefrontLiveChangeEventSchema = Schema.Union([
  Schema.Struct({
    data: Schema.String.check(Schema.isPattern(ownerList)),
    event: Schema.Literal('change'),
    id: Schema.optional(eventId),
  }),
  Schema.Struct({ data: Schema.Literal('all'), event: Schema.Literal('reset'), id: Schema.optional(eventId) }),
]);
export type StorefrontLiveChangeEvent = typeof StorefrontLiveChangeEventSchema.Type;

/** Server-Sent Events naming changed owners while the stream lasts; a storefront reconnects when it ends. */
export const StorefrontLiveChangesSchema = HttpApiSchema.StreamSse({ events: StorefrontLiveChangeEventSchema });

const TEST_FILE = 'storefront-live-changes';

const changesCodes = [
  'AUTHORIZATION_UNAVAILABLE',
  'INTERNAL_ERROR',
  'ORIGIN_NOT_ALLOWED',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

const storefrontLiveChangesEndpoints = [
  HttpApiEndpoint.get('changes', '/storefront/v1/live-changes', {
    error: storefrontProblemSchemas,
    query: StorefrontLiveChangesQuerySchema,
    success: StorefrontLiveChangesSchema,
  }),
] as const;

export const StorefrontLiveChangesChannelApi = HttpApi.make('StorefrontLiveChangesChannelApi').add(
  HttpApiGroup.make('storefront-live-changes')
    .add(...storefrontLiveChangesEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(storefrontLiveChangesEndpoints, {
        changes: publicRead({
          audience: { actors: ['guest'], channels: ['B2C', 'B2B'] },
          errorCodes: changesCodes,
          negative: [edgeTest(TEST_FILE, 'ID-03', 'RD-08')],
          ownerOperations: [SHELL_LIVE_CHANGES],
          positive: [edgeTest(TEST_FILE, 'RD-01')],
          purpose:
            'The Shell’s live-changes stream for the storefront’s company and the named `owners`, as Server-Sent Events naming changed owners, never data, relayed while it lasts. A storefront reconnects when the stream ends; `401` `STOREFRONT_AUTHENTICATION_FAILED` and `403` `STOREFRONT_NOT_PERMITTED` are the Shell’s refusals of the stream.',
        }),
      }),
    ),
);
