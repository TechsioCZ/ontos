import './server-only.ts';
import type { StorefrontPageQuery, StorefrontPageResponse } from '@app/commerce-storefront-api-contracts/host-bindings';
import type {
  StorefrontContentReadResult,
  StorefrontContentListResult,
} from '@app/commerce-storefront-api-contracts/contents';
import type { StorefrontProductDetailResult } from '@app/commerce-storefront-api-contracts/products';
import type { StorefrontMarketContext } from '@app/storefront-url-contracts';
import { Effect } from 'effect';
import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { withOptional } from '../optional-key.ts';
import type { OwnerFactsError } from '../resolution/owner-answer.ts';
import { OwnerResponseMismatchError } from '../resolution/owner-response-mismatch-error.ts';
import { D24Reader } from './d24-reader.ts';
import type { D24Result } from './d24-reader.ts';

/** Select the presentation template. Only the API decides what this address actually serves. */
export const resourceOperation = (profile: StorefrontDeploymentProfile, path: string) => {
  const [, first, second] = path.split('/');
  const prefixed = profile.languages.find(({ language, urlSegment }) => (urlSegment ?? language) === first);
  const namespace = prefixed === undefined ? first : second;
  const routes = prefixed === undefined ? profile.languages : [prefixed];
  if (routes.some((route) => route.namespaces.product === namespace)) {
    return 'products.detail';
  }
  if (routes.some((route) => route.namespaces.content === namespace)) {
    return 'contents.read';
  }
  return 'contents.list';
};

type ReadAnswer = StorefrontProductDetailResult | StorefrontContentReadResult | StorefrontContentListResult;

type PathRead = Omit<StorefrontPageQuery, 'resource'> & { readonly path: string };
type LocalizedRead = (
  profile: StorefrontDeploymentProfile,
  input: PathRead,
  market?: StorefrontMarketContext,
) => Effect.Effect<D24Result<StorefrontPageResponse>, OwnerFactsError, D24Reader>;

/** A public path is an alternate key on the same resource. HttpApiClient encodes it as one path segment. */
export const readLocalizedResource: LocalizedRead = Effect.fn('Storefront.readLocalizedResource')(
  function* readResource(
    profile: StorefrontDeploymentProfile,
    input: PathRead,
    market?: StorefrontMarketContext,
  ): Effect.fn.Return<D24Result<StorefrontPageResponse>, OwnerFactsError, D24Reader> {
    const reader = yield* D24Reader;
    const { path, ...query } = input;
    const operation = resourceOperation(profile, path);
    const result = yield* reader.read<ReadAnswer>({
      call: (client) => {
        if (operation === 'products.detail') {
          return client.products.detail({ params: { productId: path }, query });
        }
        if (operation === 'contents.read') {
          return client.contents.read({ params: { useKey: path }, query });
        }
        const { homepageUses, ...collection } = query;
        return client.contents.list({ query: withOptional({ ...collection, path }, 'uses', homepageUses) });
      },
      context: withOptional({ application: profile.application, channel: profile.d24.channel }, 'market', market),
      operation,
    });
    if (result.outcome !== 'ANSWER') {
      return result;
    }
    if (!('page' in result.value)) {
      return yield* new OwnerResponseMismatchError({ reason: 'The API returned an identifier read for a public path' });
    }
    return { outcome: 'ANSWER', value: result.value };
  },
);
