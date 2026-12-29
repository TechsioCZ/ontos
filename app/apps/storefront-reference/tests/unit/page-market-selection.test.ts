import { expect, it } from 'effect-rstest';

import { pageMarketSelection } from '../../src/bff/page-market-selection.ts';

const SELLER = '0198c000-0000-7000-8000-0000000000a1';
const OTHER_SELLER = '0198c000-0000-7000-8000-0000000000b2';
const chosen = { marketId: 'market-sk', sellingLegalEntityId: SELLER } as const;
const cookieOf = ({
  marketId,
  sellingLegalEntityId,
}: {
  readonly marketId: string;
  readonly sellingLegalEntityId: string;
}) => `ontos-market=${encodeURIComponent([marketId, sellingLegalEntityId].join(':'))}`;

// #1930/#1997: a deployment whose profile names no seller lets the visitor choose the Market; the choice must reach the owner calls
it('carries the Market the visitor chose when the profile states no seller', () => {
  expect(pageMarketSelection({}, cookieOf(chosen))).toEqual(chosen);
  expect(pageMarketSelection({ marketId: 'market-cz' }, cookieOf(chosen))).toEqual(chosen);
});

it('carries the visitor’s Market of the seller the profile states, and ignores one of another seller', () => {
  expect(pageMarketSelection({ marketId: 'market-cz', sellingLegalEntityId: SELLER }, cookieOf(chosen))).toEqual(
    chosen,
  );
  expect(pageMarketSelection({ marketId: 'market-cz', sellingLegalEntityId: OTHER_SELLER }, cookieOf(chosen))).toEqual({
    marketId: 'market-cz',
    sellingLegalEntityId: OTHER_SELLER,
  });
});

it('falls back to what the profile states, or to nothing, without a usable cookie', () => {
  expect(pageMarketSelection({ marketId: 'market-cz', sellingLegalEntityId: SELLER }, null)).toEqual({
    marketId: 'market-cz',
    sellingLegalEntityId: SELLER,
  });
  expect(pageMarketSelection({}, null)).toBeUndefined();
  expect(pageMarketSelection({}, 'ontos-market=broken')).toBeUndefined();
});
