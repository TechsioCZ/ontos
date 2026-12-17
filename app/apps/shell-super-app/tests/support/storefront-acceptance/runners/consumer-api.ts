import { resourceAnswer } from './page-answer.ts';
import { Effect, Match, Predicate, Schema } from 'effect';
import { StorefrontAddressesResponseSchema } from '../../../../../../packages/storefront-url-contracts/src/apis/storefront-addresses.ts';
import { commandScopeOf } from '../addresses.ts';
import { registryRead } from '../consumers.ts';
import { timed } from '../recorder.ts';
import type { RunContext } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { recordEdge, tokenOf } from './harness.ts';

export interface Lookup {
  readonly alternates?: { readonly alternates: readonly { readonly language: string; readonly url: string }[] };
  readonly navigationHint?: string | undefined;
  readonly outcome: string;
  readonly reason?: string;
  readonly url?: string;
}

const targetOf = (route: string, query: Readonly<Record<string, string>>) => {
  const [, kind, id] = route.split('/');
  return Match.value(kind).pipe(
    Match.when('products', () => ({ endpoint: 'product-details', resource: `product:${id}` })),
    Match.when('contents', () => ({
      endpoint: 'articles',
      resource: `content:${id}/${query['useKey']}/${query['scope']}`,
    })),
    Match.when('homepage', () => ({ endpoint: 'homepage', resource: 'homepage' })),
    Match.orElse(() => ({ endpoint: 'product-details', resource: '' })),
  );
};

/** Public eligibility comes from the deployment's D24 credential. Only the independent
 * publication identity below can read reservations or unpublished targets. */
export const openConsumer = Effect.fn('Acceptance.openConsumer')(function* openConsumer(
  context: RunContext,
  row: string,
  deploymentId: string,
) {
  const deployment = yield* deploymentOfRun(context, deploymentId);
  const bearer = yield* tokenOf(context, deploymentId);
  const { world } = context.acceptance;
  const lookup = Effect.fn('Acceptance.lookup')(function* lookup(
    route: string,
    query: Readonly<Record<string, string>>,
    note: string,
  ) {
    const { endpoint, resource } = targetOf(route, query);
    const variant = route.split('/').at(4);
    const language = query['language'] ?? '';
    const params = new URLSearchParams({
      host: deployment.fixture.hosts[0] ?? '',
      marketId: deployment.client.marketId,
      ...(query['path'] === undefined ? { language, resource } : { path: query['path'] }),
      sellingLegalEntityId: deployment.client.sellingLegalEntityId,
    });
    if (variant !== undefined) {
      params.set('variantId', variant);
    }
    if (query['hint'] !== undefined) {
      params.set('hintVariantId', query['hint'].slice('variant:'.length));
    }
    const path = `${endpoint}?${params.toString()}`;
    const response = yield* timed(world.storefrontCall({ bearer, path }));
    const artifact = yield* recordEdge(context, row, deploymentId, path, note, response);
    if (response.status !== 200) {
      return yield* Effect.fail(`D24 address returned ${response.status} for ${note}`);
    }
    const answer = resourceAnswer(endpoint, response.text);
    if (answer === null) {
      return yield* Effect.fail(`Invalid D24 ${endpoint} response`);
    }
    const { page: result } = answer;
    if (!Predicate.isTagged(result, 'FOUND')) {
      return { answer: { outcome: 'NOT_RESOLVED', reason: result._tag } satisfies Lookup, artifact };
    }
    if (result.variantId !== variant || result.language !== language) {
      return yield* Effect.fail('Mismatched exact selection or language');
    }
    if (result.canonicalUrl === undefined) {
      return yield* Effect.fail('Missing canonical URL');
    }
    const link = new URL(result.canonicalUrl);
    if (result.variantId !== undefined) {
      link.searchParams.set('variant', result.variantId);
    }
    const alternates =
      query['alternates'] === 'true' && result.alternates?.status === 'COMPLETE'
        ? result.alternates.entries.map((entry) => ({
            language: entry.language,
            url: entry.url ?? '',
          }))
        : [];
    return {
      answer: {
        alternates: { alternates },
        navigationHint: result.navigationHint,
        outcome: 'RESOLVED',
        url: link.href,
      } satisfies Lookup,
      artifact,
    };
  });
  const read = Effect.fn('Acceptance.inventory')(function* read(
    host: string,
    identity = commandScopeOf(deployment).application,
  ) {
    const reader = deployment.client.publication;
    if (reader === undefined) {
      return yield* Effect.fail('No publication credential');
    }
    return yield* registryRead(
      world,
      reader.secret,
      { _tag: 'INVENTORY', area: { host, pathPrefix: '/' }, limit: 200 },
      identity,
    );
  });
  const inventory = Effect.fnUntraced(function* inventory(host: string) {
    const response = yield* read(host);
    if (response.status !== 200) {
      return yield* Effect.fail(`Inventory refused: ${response.status}`);
    }
    const page = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontAddressesResponseSchema))(
      response.text,
    ).pipe(Effect.mapError(() => 'Invalid inventory'));
    if (!Predicate.isTagged(page, 'COMPLETE')) {
      return yield* Effect.fail('Fixture inventory was incomplete');
    }
    return page.addresses;
  });
  return { deployment, inventory, lookup, read };
});
export type Consumer = Effect.Success<ReturnType<typeof openConsumer>>;
