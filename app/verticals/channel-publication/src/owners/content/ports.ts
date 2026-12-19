import type { ContentChangesRequest, ContentChangesResponse } from '@app/content-contracts/content-changes';
import { PublishedContentRequestSchema } from '@app/content-contracts/published-content';
import type { PublishedContentRequest, PublishedContentResponse } from '@app/content-contracts/published-content';
import type {
  PublishedContentSetRequest,
  PublishedContentSetResponse,
} from '@app/content-contracts/published-content-set';
import { DateTime, Effect, Layer, Match, Option, Predicate, Result, Schema } from 'effect';

import type { ApplicationRef } from '../../domain/context.ts';
import type { Channel, LanguageTag } from '../../domain/identifiers.ts';
import type { RouteTarget } from '../../domain/items.ts';
import type { ChangeRead, ChangeSignalsPort } from '../../ports/change-signals.ts';
import { ContentSelectionPort } from '../../ports/content-selection.ts';
import type { OfferFactRequest } from '../../ports/offer-fact.ts';
import { OfferTextPort } from '../../ports/offer-text.ts';
import type { OpaqueCursor, Unverifiable } from '../../ports/outcomes.ts';
import { SitemapContentReadPort } from '../../sitemap/content-read.ts';
import { OwnerReadAuthority, isDelivery } from '../authority.ts';
import { translateChangesFailure, translateContentChanges, contentChangesRequestOf } from './content-changes.ts';
import { decodeChangesPosition, decodeSetCursor } from './cursor.ts';
import { FEED_TEXT_USE_KEY, translateOfferText } from './offer-text.ts';
import {
  foreignSetCursor,
  publishedContentSetRequestOf,
  translateSetFailure,
  translateSetPage,
} from './published-content-set.ts';
import {
  publishedContentRequestOf,
  translatePublishedContent,
  translatePublishedContentFailure,
} from './published-content.ts';
import type { ContentReadScope } from './scope.ts';

/*
 * The Content ports over Content's governed Reads (#1722, D23, #2230). Content admits them to the builder of a
 * publication only, so `ask` fails closed outside a claimed delivery. Each port asks exactly one Read and hands its
 * answer, or the status of its failure, to the one translation of that Read.
 */

/** A read that was not answered: the status Content stated, if any, and why nothing was asked or learned. */
export interface ContentAskFailure {
  readonly reason: 'NOT_ADMITTED' | 'OWNER_UNAVAILABLE';
  readonly status?: number | undefined;
}

export interface ContentReadsAsk {
  readonly changes: (request: ContentChangesRequest) => Effect.Effect<ContentChangesResponse, ContentAskFailure>;
  readonly published: (request: PublishedContentRequest) => Effect.Effect<PublishedContentResponse, ContentAskFailure>;
  readonly set: (request: PublishedContentSetRequest) => Effect.Effect<PublishedContentSetResponse, ContentAskFailure>;
}

/** A call that was never delegated is answered as a refused credential is: not admitted. */
const statusOf = ({ reason, status }: ContentAskFailure): number | undefined =>
  status ?? (reason === 'NOT_ADMITTED' ? 401 : undefined);

const refusedContext: Unverifiable = {
  _tag: 'Unverifiable',
  detail: 'Content does not accept the Storefront key or application identifier of this context',
  reason: 'INDETERMINATE',
};

const contentSelectionWith = (ask: ContentReadsAsk): (typeof ContentSelectionPort)['Service'] => ({
  publishedContent: Effect.fn('ContentOwner.publishedContent')(function* publishedContent(
    application: ApplicationRef,
    channel: Channel,
    cursor?: OpaqueCursor,
  ) {
    const now = yield* DateTime.now;
    const state = decodeSetCursor(cursor, application, channel);
    if (Result.isFailure(state)) {
      return foreignSetCursor(now);
    }
    const request = publishedContentSetRequestOf(state.success, application, channel);
    if (Result.isFailure(request)) {
      return refusedContext;
    }
    return yield* ask.set(request.success).pipe(
      Effect.map((response) => translateSetPage({ application, channel, now, response, state: state.success })),
      Effect.catch((error) =>
        Effect.succeed(translateSetFailure({ now, state: state.success, status: statusOf(error) })),
      ),
    );
  }),
});

type ContentRoute = Extract<RouteTarget, { readonly _tag: 'ContentRoute' }>;

/** The Content scope a route is labelled with, only when it is a scope of this very application and Channel. */
const scopeOfRoute = (
  route: ContentRoute,
  application: ApplicationRef,
  channel: Channel,
): Option.Option<ContentReadScope> =>
  Match.value(route.scope).pipe(
    Match.withReturnType<Option.Option<ContentReadScope>>(),
    Match.tagsExhaustive({
      ChannelContentScope: (scope) => (scope.channel === channel ? Option.some('CHANNEL') : Option.none()),
      StorefrontContentScope: (scope) =>
        scope.channel === channel && scope.storefrontAppId === application.storefrontAppId
          ? Option.some('STOREFRONT')
          : Option.none(),
      TenantContentScope: () => Option.some('TENANT'),
    }),
  );

const asPublishedAsk = Schema.decodeUnknownResult(
  Schema.Struct({
    expectedContentRef: PublishedContentRequestSchema.fields.expectedContentRef,
    language: PublishedContentRequestSchema.fields.language,
    use: PublishedContentRequestSchema.fields.use,
  }),
);

/** The Tenant of the claimed delivery, the only caller Content admits. */
const deliveringTenant = OwnerReadAuthority.pipe(
  Effect.map((caller) =>
    caller.pipe(
      Option.filter(isDelivery),
      Option.map(({ context }) => context.tenantId),
    ),
  ),
);

/** One published Read of exactly the Content, use, language and scope a route names (#1726 rule 12). */
const sitemapContentReadWith = (ask: ContentReadsAsk): (typeof SitemapContentReadPort)['Service'] => ({
  publishedRead: Effect.fn('ContentOwner.publishedRead')(function* publishedRead(
    application: ApplicationRef,
    channel: Channel,
    route: ContentRoute,
    language: LanguageTag,
  ) {
    const tenantId = yield* deliveringTenant;
    if (Option.isNone(tenantId)) {
      return { _tag: 'Unverifiable' as const, reason: 'NOT_ADMITTED' as const };
    }
    const scope = scopeOfRoute(route, application, channel);
    if (Option.isNone(scope)) {
      return {
        _tag: 'Unverifiable' as const,
        detail: 'The route names a Content scope of another application or Channel',
        reason: 'OWNER_CONFLICT' as const,
      };
    }
    const request = asPublishedAsk({
      expectedContentRef: {
        moduleId: 'commerce.content',
        resourceId: route.contentId,
        resourceType: 'commerce.content.content',
        tenantId: tenantId.value,
      },
      language,
      use: { useKey: route.pageUse },
    }).pipe(Result.flatMap((asked) => publishedContentRequestOf(scope.value, application, channel, asked)));
    if (Result.isFailure(request)) {
      return refusedContext;
    }
    const now = yield* DateTime.now;
    const outcome = yield* ask.published(request.success).pipe(
      Effect.map((response) => translatePublishedContent({ expectedContent: true, now, response, scope: scope.value })),
      Effect.catch((error) => Effect.succeed(translatePublishedContentFailure({ now, status: statusOf(error) }))),
    );
    if (!Predicate.isTagged(outcome, 'Usable')) {
      return outcome;
    }
    return String(outcome.value.contentId) === String(route.contentId) && outcome.value.language === language
      ? { _tag: 'Usable' as const, evidence: outcome.evidence, value: 'READABLE' as const }
      : {
          _tag: 'Unverifiable' as const,
          detail: 'Content answered for another page than the one asked',
          reason: 'OWNER_CONFLICT' as const,
        };
  }),
});

/** One published Read of the feed description of exactly one Variant, for the Storefront of the offer's application. */
const offerTextWith = (ask: ContentReadsAsk): (typeof OfferTextPort)['Service'] => ({
  approvedText: Effect.fn('ContentOwner.approvedText')(function* approvedText(
    { scope, selection }: OfferFactRequest,
    language: LanguageTag,
  ) {
    const tenantId = yield* deliveringTenant;
    if (Option.isNone(tenantId)) {
      return { _tag: 'Unverifiable' as const, reason: 'NOT_ADMITTED' as const };
    }
    const request = asPublishedAsk({
      language,
      use: {
        subject: {
          moduleId: 'commerce.catalog',
          resourceId: selection.variantId,
          resourceType: 'commerce.catalog.variant',
          tenantId: tenantId.value,
        },
        useKey: FEED_TEXT_USE_KEY,
      },
    }).pipe(
      Result.flatMap((asked) => publishedContentRequestOf('STOREFRONT', scope.application, scope.channel, asked)),
    );
    if (Result.isFailure(request)) {
      return refusedContext;
    }
    const now = yield* DateTime.now;
    return yield* ask.published(request.success).pipe(
      Effect.map((response) => translateOfferText({ language, now, response, variantId: selection.variantId })),
      Effect.catch((error) => Effect.succeed(translatePublishedContentFailure({ now, status: statusOf(error) }))),
    );
  }),
});

export const contentOwnerPortsWith = (ask: ContentReadsAsk) =>
  Layer.mergeAll(
    Layer.succeed(OfferTextPort, offerTextWith(ask)),
    Layer.succeed(ContentSelectionPort, contentSelectionWith(ask)),
    Layer.succeed(SitemapContentReadPort, sitemapContentReadWith(ask)),
  );

/** The change feed of one context. A kept position that is not this read's is lost, never read from another history. */
export const contentChangesSinceWith = (ask: ContentReadsAsk): (typeof ChangeSignalsPort.Service)['changesSince'] =>
  Effect.fn('ContentOwner.changesSince')(function* changesSince(read: ChangeRead, position?: OpaqueCursor) {
    const { application, channel, scope } = read;
    const now = yield* DateTime.now;
    const after = decodeChangesPosition(position, application, channel, scope);
    if (Result.isFailure(after)) {
      return {
        _tag: 'SignalPositionLost' as const,
        evidence: {
          contractVersion: '1',
          observedAt: now,
          owner: 'CONTENT' as const,
          reference: 'commerce.content.api.content-changes:position-not-for-this-read',
        },
      };
    }
    const request = contentChangesRequestOf(scope, application, channel, after.success);
    if (Result.isFailure(request)) {
      return refusedContext;
    }
    return yield* ask.changes(request.success).pipe(
      Effect.map((response) => translateContentChanges({ application, channel, now, response, scope })),
      Effect.catch((error) => Effect.succeed(translateChangesFailure({ now, status: statusOf(error) }))),
    );
  });
