import { CallLimits, D24Reader, StorefrontTokenProvider, d24PageLayer } from '@app/storefront-foundation/d24';
import type { StorefrontPageResponse } from '@app/commerce-storefront-api-contracts/host-bindings';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import {
  MarketFacts,
  registryPageLayer,
  StorefrontMarketAnswerSchema,
  StorefrontUrlResolution,
} from '@app/storefront-foundation/resolution';
import type {
  MarketFactsQuery,
  OwnerFactsError,
  PublicUrlRequest,
  StorefrontMarketAnswer,
} from '@app/storefront-foundation/resolution';
import { fakeNetwork, json, referenceTokenIssued } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { routeTargetEquivalence, StorefrontMarketChoicesSchema } from '@app/storefront-url-contracts';
import type { StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { Context, Effect, Layer, Match, Schema } from 'effect';
import { deploymentLayer } from '../../support/deployment.ts';
import { multilingualProfile } from './host-fixtures.ts';
import { content, detail, open, recordedOwners } from './routing-fixtures.ts';

export const profile = multilingualProfile({ contentUses: { homepage: [], product: [] } });
export const czechHost = 'obchod.example.test';
export const slovakHost = 'obchod.example.sk';

interface Place {
  readonly path: string;
  readonly revision?: number;
  readonly target: StorefrontRouteTarget;
}
export const canonicalRow = ({ path, revision = 1, target }: Place) => ({ path, revision, target });
export const aliasRow = ({ path, target }: Place) => ({ path, revision: null, target });

export const choices = Schema.decodeUnknownSync(StorefrontMarketChoicesSchema)([
  { marketId: '0198c000-0000-7000-8000-0000000000a2', sellingLegalEntityId: '0198c000-0000-7000-8000-0000000000a1' },
]);
export const resolvedMarket: StorefrontMarketAnswer = Schema.decodeUnknownSync(StorefrontMarketAnswerSchema)({
  market: { ...choices[0], selectionSource: 'BOOTSTRAP_DEFAULT' },
  status: 'RESOLVED',
});

type Replies = NonNullable<Parameters<typeof recordedOwners>[0]>;

type MarketAnswered =
  | { readonly facts: StorefrontMarketAnswer; readonly outcome: 'DISCLOSED' }
  | { readonly outcome: 'INVALID_SELECTION' }
  | { readonly outcome: 'NOT_DISCLOSED' };

/** What the Market owner says: one answer for every ask, or an answer that depends on what was asked. */
type MarketReply =
  | Effect.Effect<MarketAnswered, OwnerFactsError>
  | ((query: MarketFactsQuery) => Effect.Effect<MarketAnswered, OwnerFactsError>);

interface WorldOptions extends Replies {
  readonly addresses?: readonly (ReturnType<typeof canonicalRow> | ReturnType<typeof aliasRow>)[];
  readonly deployment?: StorefrontDeploymentProfile;
  readonly gone?: string;
  readonly hidden?: boolean;
  readonly market?: MarketReply;
  readonly response?: StorefrontPageResponse;
  readonly unavailable?: boolean;
}

const resourceReply = (resource: Readonly<Record<string, Schema.Json>>) =>
  json(200, {
    context: { channel: 'B2C', choices: [], ...resolvedMarket },
    hostRevision: 1,
    indexable: true,
    ...resource,
  });
/** Script only the authenticated D24 wire. The deployed resolver makes and decodes each request. */
export const world = (options: WorldOptions = {}) => {
  const deployment = options.deployment ?? profile;
  const owners = recordedOwners({ gate: open, ...options });
  const marketQueries: MarketFactsQuery[] = [];
  const addresses: SeenRequest[] = [];
  const network = fakeNetwork([
    [(seen) => seen.url.pathname.endsWith('/token'), referenceTokenIssued('test-token')],
    [
      (seen) => /\/storefront\/v1\/(?:products\/%2F[^/]+|contents(?:\/%2F[^/]+)?)$/u.test(seen.url.pathname),
      (seen: SeenRequest) => {
        addresses.push(seen);
        if (options.unavailable === true) {
          return new Response(null, { status: 503 });
        }
        const path = seen.url.searchParams.get('path') ?? decodeURIComponent(seen.url.pathname.split('/').at(-1) ?? '');
        if (path === options.gone) {
          return resourceReply({ _tag: 'GONE' });
        }
        const matched = options.addresses?.find((address) => address.path === path);
        if (options.hidden === true || matched === undefined) {
          return resourceReply({ _tag: 'UNKNOWN' });
        }
        const current =
          matched.revision === null
            ? options.addresses?.find(
                (entry) => entry.revision !== null && routeTargetEquivalence(entry.target, matched.target),
              )
            : matched;
        if (current === undefined || current.revision === null || current.target.kind === 'PRODUCT_CATEGORY') {
          return resourceReply({ _tag: 'UNKNOWN' });
        }
        const payload = Match.value(current.target).pipe(
          Match.discriminatorsExhaustive('kind')({
            CONTENT: ({ contentRef, pageUse, scope }) => {
              const article = {
                content: content(10, { contentId: contentRef.resourceId, useKey: pageUse.useKey }),
                contentScope: scope.kind,
              };
              return pageUse.subject === undefined ? article : { ...article, productId: pageUse.subject.resourceId };
            },
            HOMEPAGE: () => ({ entries: [] }),
            PRODUCT: ({ productRef }) => ({ product: detail(10, [], { productId: productRef.resourceId }) }),
          }),
        );
        return resourceReply({
          ...payload,
          _tag: 'FOUND',
          alternates: { entries: [], revision: current.revision, status: 'COMPLETE' },
          canonicalUrl: `https://${czechHost}${current.path}`,
          disposition: matched === current ? 'CANONICAL' : 'PERMANENT',
          host: czechHost,
          language: 'cs',
          path: current.path,
          revision: current.revision,
        });
      },
    ],
  ]);
  const base = Layer.merge(network.layer, deploymentLayer(deployment, options.response));
  const tokens = StorefrontTokenProvider.layer.pipe(Layer.provide(base));
  const reader = D24Reader.layer.pipe(Layer.provideMerge(Layer.mergeAll(base, tokens, CallLimits.layer)));
  const markets = Layer.succeed(MarketFacts, {
    read: (query) => {
      marketQueries.push(query);
      const reply = options.market ?? Effect.succeed({ facts: resolvedMarket, outcome: 'DISCLOSED' as const });
      return Effect.isEffect(reply) ? reply : reply(query);
    },
  });
  const layer = Layer.merge(
    registryPageLayer.pipe(Layer.provide(Layer.mergeAll(owners.layer, markets, reader)), Layer.orDie),
    d24PageLayer(8, 'test-page'),
  );
  return {
    calls: {
      ...owners.calls,
      addresses,
      get market() {
        return marketQueries.length;
      },
      marketQueries,
    },
    layer,
    resolve: ({
      rawHost = czechHost,
      rawQuery = '',
      ...request
    }: Partial<PublicUrlRequest> & { readonly rawPath: string }) =>
      Effect.scoped(
        Effect.flatMap(Layer.build(layer), (context) =>
          Context.get(context, StorefrontUrlResolution)
            .resolve({ rawHost, rawQuery, ...request })
            .pipe(Effect.provideContext(context)),
        ),
      ),
  };
};
export type World = ReturnType<typeof world>;
