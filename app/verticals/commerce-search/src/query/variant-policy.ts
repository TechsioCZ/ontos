import type {
  CoreSearchStructuredCodeCompatibility,
  CoreSearchStructuredMetricMembers,
} from '@app/core-runtime/search/structured/contracts';

import type { SearchOptions } from '../configuration/policy/schema.ts';

type VariantOptions = Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'>;

/** Code attribution and the metric cohort are independent; Core computes both witnesses. */
export const memberPolicy = (options: VariantOptions) =>
  ({
    compatibility: options.variantPolicy === 'STRICT_COMPATIBILITY' ? 'strict' : 'broad',
    members: options.priceAvailabilityPolicy === 'MATCHING_SELECTIONS' ? 'matching' : 'all',
  }) satisfies { compatibility: CoreSearchStructuredCodeCompatibility; members: CoreSearchStructuredMetricMembers };
