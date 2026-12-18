import { Match, Result, Schema } from 'effect';
import { ContentPublicationSchema, RequestContextSchema } from '@app/content-contracts/scope';
import type { ContentPublication, RequestContext } from '@app/content-contracts/scope';

import type { ApplicationRef } from '../../domain/context.ts';
import type { Channel } from '../../domain/identifiers.ts';
import type { RouteTarget } from '../../domain/items.ts';

/*
 * Where Content is read from (#1722, D23). Content answers the exact target of a context and nothing broader: a Tenant
 * context never stands in for a Channel or a Storefront, and Content never derives the context from a host, a Market or a
 * language. Channel Publication therefore reads the three scopes of an application one by one, labels every route with
 * the scope it was read for, and never relabels a Tenant answer as the selection of a Storefront.
 */

/** The three exact targets of one application, in the order they are read. */
export const CONTENT_READ_SCOPES = ['TENANT', 'CHANNEL', 'STOREFRONT'] as const;
export type ContentReadScope = (typeof CONTENT_READ_SCOPES)[number];

/** The scope a Content route of Channel Publication names. Derived: the item schema does not export it. */
export type ContentRouteScope = Extract<RouteTarget, { readonly _tag: 'ContentRoute' }>['scope'];

/**
 * Content's own spelling of the context, decoded by its schema: the Storefront key has the same rule in both modules, so
 * decoding changes only the brand and refuses a value Content would refuse.
 */
const asContentContext = Schema.decodeUnknownResult(RequestContextSchema);
const asPublication = Schema.decodeUnknownResult(ContentPublicationSchema);

/** The only way a context can be refused: the Storefront key is not one Content accepts. */
const ContextRefusalSchema = Schema.Literal('CONTEXT_REFUSED');
type ContextRefusal = typeof ContextRefusalSchema.Type;

/** The context a caller states to Content for one scope: `{}`, `{ channel }` or `{ channel, storefrontAppId }`. */
export const requestContextOf = (
  scope: ContentReadScope,
  application: ApplicationRef,
  channel: Channel,
): Result.Result<RequestContext, ContextRefusal> =>
  Match.value(scope).pipe(
    Match.withReturnType<Result.Result<RequestContext, ContextRefusal>>(),
    Match.when('TENANT', () => Result.succeed({})),
    Match.when('CHANNEL', () => Result.succeed({ channel })),
    Match.when('STOREFRONT', () =>
      Result.mapError(
        asContentContext({ channel, storefrontAppId: application.storefrontAppId }),
        () => 'CONTEXT_REFUSED' as const,
      ),
    ),
    Match.exhaustive,
  );

/** What every Content read of a publication build states: the context of the scope and the publication it builds. */
export const readTargetOf = (
  scope: ContentReadScope,
  application: ApplicationRef,
  channel: Channel,
): Result.Result<{ readonly context: RequestContext; readonly publication: ContentPublication }, ContextRefusal> =>
  Result.flatMap(requestContextOf(scope, application, channel), (context) =>
    Result.mapError(
      Result.map(
        asPublication({
          channel,
          storefrontAppId: application.storefrontAppId,
          storefrontApplicationId: application.storefrontApplicationId,
        }),
        (publication) => ({ context, publication }),
      ),
      () => 'CONTEXT_REFUSED' as const,
    ),
  );

/** The scope a route read for `scope` carries, so a route is always labelled with the target it was read from. */
export const routeScopeOf = (
  scope: ContentReadScope,
  application: ApplicationRef,
  channel: Channel,
): ContentRouteScope =>
  Match.value(scope).pipe(
    Match.withReturnType<ContentRouteScope>(),
    Match.when('TENANT', () => ({ _tag: 'TenantContentScope' })),
    Match.when('CHANNEL', () => ({ _tag: 'ChannelContentScope', channel })),
    Match.when('STOREFRONT', () => ({
      _tag: 'StorefrontContentScope',
      channel,
      storefrontAppId: application.storefrontAppId,
    })),
    Match.exhaustive,
  );
