/**
 * Demo divergence (demo/sales-crm only): the demo storefronts' (AKROS, ŠroubShop, N1) live-changes stream. It does
 * not exist on main, so main's Storefront API cannot name it; this group lives outside `/storefront/` and therefore
 * outside the Storefront API definition, its OpenAPI document and its route table. Every request passes the same
 * channel boundary as a Storefront API route (access token, module state, Channel, Current application, allowed
 * origin). Every owner a demo storefront reaches has its governed Storefront API route.
 */
import { StorefrontChannelBoundary } from '@app/commerce-storefront-api-contracts/channel-boundary';
import { storefrontProblemSchemas } from '@app/commerce-storefront-api-contracts/problems';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

/**
 * The storefront's live-changes stream: Server-Sent Events naming the owners (`owners`, comma-separated) whose data
 * changed for the storefront's company, never data. The edge admits it like every Storefront API request and relays
 * the Shell's stream while it lasts; a storefront reconnects when the stream ends.
 */
export const DEMO_LIVE_CHANGES_PATH = '/storefront-demo/v1/live-changes';
export const DemoLiveChangesQuerySchema = Schema.Struct({
  owners: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,99}(?:,[a-z][a-z0-9-]{0,99}){0,7}$/u)),
});
export const DemoLiveChangesSchema = Schema.String.pipe(HttpApiSchema.asText({ contentType: 'text/event-stream' }));

export const DemoOwnerRequestsApi = HttpApi.make('DemoOwnerRequestsApi').add(
  HttpApiGroup.make('demo-owner-requests')
    .add(
      HttpApiEndpoint.get('live-changes', DEMO_LIVE_CHANGES_PATH, {
        error: storefrontProblemSchemas,
        query: DemoLiveChangesQuerySchema,
        success: DemoLiveChangesSchema,
      }),
    )
    .middleware(StorefrontChannelBoundary),
);
