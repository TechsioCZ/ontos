import { Context } from 'effect';

/**
 * Demo divergence (demo/sales-crm only): the request's own traced transport, outside the owner response budget, for
 * a route whose answer is a stream the edge relays for as long as it lasts (`storefront-live-changes.changes`). A
 * relayed stream is no owner answer: under the per-response budget a feed would be cut once its frames add up to it.
 * Every owner call of the request, the relaying route's included, keeps the bounded transport.
 */
export class ChannelRelayTransport extends Context.Service<
  ChannelRelayTransport,
  { readonly fetch: typeof globalThis.fetch }
>()('@app/commerce-storefront-api/api/ingress/channel-relay-transport/ChannelRelayTransport') {}
