import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { SearchChannelApi } from '@app/commerce-storefront-api-contracts/search';
import { Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { ask, idle, receive } from '../../apps/storefront-reference/src/search/search-panel.ts';
import type { SearchIdentity } from '../../apps/storefront-reference/src/search/search-wire.ts';

it('declares the suggestion refusals and shows a refusal of the current ask, never of an older one', () => {
  const { endpoints, gaps } = readStorefrontEndpoints(SearchChannelApi);
  expect(gaps).toStrictEqual([]);
  const suggestion = endpoints.find(({ operationId }) => operationId === 'search.suggestions');
  expect(suggestion?.annotations.errorCodes).toEqual(
    expect.arrayContaining(['SEARCH_UNAVAILABLE', 'PROFILE_ACCESS_DENIED', 'REQUEST_INVALID', 'REQUEST_TOO_LARGE']),
  );
  const identity: SearchIdentity = {
    audience: { company: Option.none(), market: Option.none(), signedIn: false },
    question: { kind: 'suggestions', language: 'cs-CZ', query: 'šroub' },
  };
  const refused = { identity, outcome: 'REFUSED', reason: 'SEARCH_UNAVAILABLE' } as const;
  const pending = ask(idle, identity, 2);
  expect(receive(pending, 1, refused)).toBe(pending);
  expect(receive(pending, 2, refused)).toStrictEqual({ answer: refused, identity, phase: 'SHOWN', request: 2 });
});
