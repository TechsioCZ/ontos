import type { CoreSearchStructuredOrder } from '@app/core-runtime/search/structured/contracts';
import { Effect } from 'effect';

import type { SearchOptions, SearchSort } from '../configuration/policy/schema.ts';
import type { GuestRefusal } from './guest-timing.ts';
import { noteGuestRefusal } from './guest-timing.ts';
import { QueryUnavailable } from './outcome.ts';
import { QueryInvalid } from './request.ts';
import { memberPolicy } from './variant-policy.ts';

export const RELEVANCE = 'RELEVANCE';
export const invalidCoreQuery = () => new QueryInvalid({ code: 'commerce_search_invalid' });
export const unavailableCoreQuery = () =>
  new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
/** Name the refusal site on the Guest timing record, then fail without exposing any detail. */
export const refuseCoreQuery = (tag: GuestRefusal) =>
  noteGuestRefusal(tag).pipe(Effect.andThen(Effect.fail(unavailableCoreQuery())));

/** A metric key can only come from the admitted lane with a ready owner capability. */
export interface DiscoveryMetricBindings {
  readonly availability?: string;
  readonly price?: string;
}

type OrderOptions = Pick<SearchOptions, 'allowedSorts' | 'defaultSort' | 'priceAvailabilityPolicy' | 'variantPolicy'>;
interface ResolveDiscoveryOrderInput {
  readonly browseWithoutRanking?: boolean;
  readonly explicitSort?: string;
  readonly hasTextEvidence: boolean;
  readonly metrics: DiscoveryMetricBindings;
  readonly options: Omit<OrderOptions, 'defaultSort'> & Partial<Pick<OrderOptions, 'defaultSort'>>;
}

type DiscoveryOrder =
  | { readonly sort: typeof RELEVANCE }
  | { readonly order: Exclude<CoreSearchStructuredOrder, { readonly kind: 'relevance' }>; readonly sort: SearchSort };

const ascending = 'asc';
const descending = 'desc';

export const resolveDiscoveryOrder = Effect.fn('CommerceSearch.resolveDiscoveryOrder')(function* resolveDiscoveryOrder({
  browseWithoutRanking,
  explicitSort,
  hasTextEvidence,
  metrics,
  options,
}: ResolveDiscoveryOrderInput): Effect.fn.Return<DiscoveryOrder, QueryInvalid | InstanceType<typeof QueryUnavailable>> {
  const sort = explicitSort ?? options.defaultSort ?? RELEVANCE;
  if (
    (explicitSort !== undefined || options.defaultSort !== undefined) &&
    !options.allowedSorts.some((value) => value === sort)
  ) {
    return yield* invalidCoreQuery();
  }
  switch (sort) {
    case RELEVANCE: {
      if (hasTextEvidence) {
        return { sort };
      }
      // Core name order already breaks ties by stable owner identity.
      return browseWithoutRanking === true
        ? { order: { direction: ascending, kind: 'name' }, sort }
        : yield* invalidCoreQuery();
    }
    case 'TITLE_ASC':
    case 'TITLE_DESC': {
      return { order: { direction: sort === 'TITLE_ASC' ? ascending : descending, kind: 'name' }, sort };
    }
    case 'AVAILABLE_FIRST': {
      // A scalar minimum is not an existential availability witness.
      return yield* refuseCoreQuery('AvailabilitySortUnsupported');
    }
    case 'PRICE_ASC':
    case 'PRICE_DESC': {
      const metric = metrics.price;
      if (metric === undefined) {
        return yield* refuseCoreQuery('PriceSortUnbound');
      }
      return {
        order: {
          direction: sort === 'PRICE_ASC' ? ascending : descending,
          kind: 'metric',
          members: memberPolicy(options).members,
          metric,
        },
        sort,
      };
    }
    default: {
      return yield* invalidCoreQuery();
    }
  }
});
