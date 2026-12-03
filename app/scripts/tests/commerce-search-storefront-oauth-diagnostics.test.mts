import { expect, it } from 'effect-rstest';

import { extractStorefrontReadFailureStages } from '../integration/support/commerce-search-storefront-oauth-diagnostics.mts';

it('extracts only finite owner diagnostics for the selected request', () => {
  const request = '00000000-0000-4000-8000-000000000001';
  const other = '00000000-0000-4000-8000-000000000002';
  const tail = [
    `{"message":"storefront-read-failure ${request} GuestInvalidAnswer"}`,
    `storefront-read-failure ${other} ReadPermissionUnavailable`,
    `storefront-read-failure ${request} GuestInvalidAnswer`,
    `storefront-read-failure ${request} CccMarketPolicyUnavailable`,
    `storefront-read-failure ${request} PRIVATE`,
    `storefront-read-failure ${request} GuestInvalidAnswer-PRIVATE`,
    'PRIVATE query, bearer and response detail',
  ].join('\n');
  expect(extractStorefrontReadFailureStages(tail, request)).toEqual([
    'GuestInvalidAnswer',
    'CccMarketPolicyUnavailable',
  ]);
  expect(extractStorefrontReadFailureStages(tail, other)).toEqual(['ReadPermissionUnavailable']);
});
