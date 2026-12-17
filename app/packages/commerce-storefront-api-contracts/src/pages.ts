import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { StorefrontPageQuerySchema, StorefrontPageResponseSchema } from './host-bindings.ts';
import { subjectOperations, subjectTextCodes } from './contents.ts';
import {
  STOREFRONT_APPLICATION_HOSTS,
  CATALOG_PRODUCT_PAGE,
  PRODUCT_LISTING,
  edgeTest,
  composed,
  publicRead,
} from './endpoint-facts.ts';
import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { storefrontProblemSchemas } from './problems.ts';

const pageEndpoints = [
  HttpApiEndpoint.get('read', '/storefront/v1/pages', {
    error: storefrontProblemSchemas,
    query: StorefrontPageQuerySchema,
    success: StorefrontPageResponseSchema,
  }),
] as const;

export const PagesChannelApi = HttpApi.make('PagesChannelApi').add(
  HttpApiGroup.make('pages')
    .add(...pageEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(pageEndpoints, {
        read: publicRead({
          audience: { actors: ['guest'], channels: ['B2C'] },
          errorCodes: subjectTextCodes,
          ownerOperations: [
            'commerce.customer-context.api.market-bootstrap-resolution',
            STOREFRONT_APPLICATION_HOSTS,

            ...subjectOperations,
            PRODUCT_LISTING,
            CATALOG_PRODUCT_PAGE,
          ],
          positive: [edgeTest('pages', 'RD-07'), composed('host-bindings', 'ID-02', 'ID-03')],
          purpose:
            'Read a localized page by public host and path, or by host, language and stable resource (homepage, product:UUID or content:UUID/useKey/scope). Returns the visible representation, canonical destination and verified translations, a redirect, withdrawal or unknown page. Select a market and seller together when needed. For a homepage, request up to 14 required texts with homepageUses (comma-separated TENANT:key, CHANNEL:key or STOREFRONT:key). Missing texts hide the page. For optional product texts use productUses with the same syntax (up to 8). Only verified texts appear in texts. Request includeHomepage=true for an optional breadcrumb destination verified in the same language and routing revision against the required homepage uses. Unverified alternates are omitted.',
        }),
      }),
    ),
);
