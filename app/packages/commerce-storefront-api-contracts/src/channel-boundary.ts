import { HttpApiMiddleware } from 'effect/http-api';

import type { StorefrontChannelRequest } from './channel-request.ts';
import { storefrontProblemSchemas } from './problems.ts';

/** Admission of one published channel route: it runs before anything of the request is decoded. */
export class StorefrontChannelBoundary extends HttpApiMiddleware.Service<
  StorefrontChannelBoundary,
  { provides: StorefrontChannelRequest }
>()('@app/commerce-storefront-api-contracts/channel-boundary/StorefrontChannelBoundary', {
  error: storefrontProblemSchemas,
}) {}
