import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { SearchChannelApi } from '@app/commerce-storefront-api-contracts/search';
import { expect, it } from 'effect-rstest';

it('declares unavailable search, denied access and invalid request outcomes for suggestions', () => {
  const { endpoints, gaps } = readStorefrontEndpoints(SearchChannelApi);
  expect(gaps).toEqual([]);
  const suggestion = endpoints.find(({ operationId }) => operationId === 'search.suggestions');
  expect(suggestion?.annotations.errorCodes).toEqual(
    expect.arrayContaining(['SEARCH_UNAVAILABLE', 'PROFILE_ACCESS_DENIED', 'REQUEST_INVALID', 'REQUEST_TOO_LARGE']),
  );
});
