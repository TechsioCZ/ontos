import { StorefrontPageResponseSchema } from '@app/commerce-storefront-api-contracts/host-bindings';
import { Option, Predicate, Schema } from 'effect';
import type { RelayedCall } from '../owner-relay.ts';

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontPageResponseSchema));

export const pageAnswer = (call: RelayedCall | undefined) => {
  if (call?.request.method !== 'GET' || call.response.status !== 200) {
    return null;
  }
  const url = new URL(call.request.path, 'https://edge.invalid');
  if (!url.pathname.endsWith('/storefront/v1/pages')) {
    return null;
  }
  const page = Option.getOrUndefined(decode(call.response.body))?.page;
  return Predicate.isTagged(page, 'FOUND') ? { page, query: url.searchParams } : null;
};
