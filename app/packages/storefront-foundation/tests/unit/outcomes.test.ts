import { expect, it } from 'effect-rstest';

import { storefrontProblemCatalogue } from '@app/commerce-storefront-api-contracts/error-catalogue';
import { D24_OPERATIONS, DECLARED_CODES, DISPOSITION_OF_CODE, dispositionOf } from '@app/storefront-foundation/d24';

it('decides every public code of the catalogue, and nothing beyond it', () => {
  expect(Object.keys(DISPOSITION_OF_CODE).toSorted()).toEqual(Object.keys(storefrontProblemCatalogue).toSorted());
});

it('knows every code that any operation of the published document declares', () => {
  const declared = new Set([...DECLARED_CODES.values()].flatMap((codes) => [...codes]));
  expect(declared.size).toBeGreaterThan(30);
  for (const code of declared) {
    expect(DISPOSITION_OF_CODE).toHaveProperty([code]);
  }
});

it('finds every operation this application reads in the published document', () => {
  for (const operation of D24_OPERATIONS) {
    expect(DECLARED_CODES.has(operation)).toBe(true);
  }
});

it('never turns a refusal of the application’s own client into something a visitor could fix or be shown', () => {
  for (const code of [
    'STOREFRONT_AUTHENTICATION_FAILED',
    'STOREFRONT_CHANNEL_FORBIDDEN',
    'STOREFRONT_CONFIGURATION_UNAVAILABLE',
    'STOREFRONT_NOT_CURRENT',
    'STOREFRONT_NOT_PERMITTED',
  ] as const) {
    expect(DISPOSITION_OF_CODE[code]).toEqual({ failure: 'CONFIGURATION', kind: 'FAILURE' });
  }
});

it('keeps a missing Product, an owner that cannot verify and an owner that is down apart', () => {
  expect(DISPOSITION_OF_CODE.PRODUCT_NOT_FOUND_OR_VISIBLE).toEqual({ kind: 'REFUSAL', outcome: 'NOT_DISCLOSED' });
  expect(DISPOSITION_OF_CODE.ASSORTMENT_VERIFICATION_UNAVAILABLE).toEqual({
    failure: 'INDETERMINATE',
    kind: 'FAILURE',
  });
  expect(DISPOSITION_OF_CODE.PRODUCT_DATA_UNAVAILABLE).toEqual({ failure: 'UNAVAILABLE', kind: 'FAILURE' });
});

it('treats the two Search codes as the contract states them: a stale cursor is no answer and not worth repeating, an outage is', () => {
  // `409` with retry `no` (start again from the first page), and `503` with retry `yes`, in the Storefront problem catalogue.
  expect(storefrontProblemCatalogue.SEARCH_RESTART_REQUIRED).toMatchObject({ retry: 'no', statuses: [409] });
  expect(storefrontProblemCatalogue.SEARCH_UNAVAILABLE).toMatchObject({ retry: 'yes', statuses: [503] });
  expect(DISPOSITION_OF_CODE.SEARCH_RESTART_REQUIRED).toEqual({ failure: 'MISMATCH', kind: 'FAILURE' });
  expect(DISPOSITION_OF_CODE.SEARCH_UNAVAILABLE).toEqual({ failure: 'UNAVAILABLE', kind: 'FAILURE' });
});

it('distrusts a code the contract does not declare for the operation', () => {
  expect(dispositionOf('products.price', 'CONTENT_NOT_FOUND')).toEqual({ failure: 'MISMATCH', kind: 'FAILURE' });
  expect(dispositionOf('products.detail', 'CONTENT_NOT_FOUND')).toEqual({
    kind: 'REFUSAL',
    outcome: 'CONTENT_NOT_PUBLISHED',
  });
  expect(dispositionOf('products.detail', 'PRODUCT_NOT_FOUND_OR_VISIBLE')).toEqual({
    kind: 'REFUSAL',
    outcome: 'NOT_DISCLOSED',
  });
});

it('allows a customer session refusal exactly where the contract declares it', () => {
  for (const operation of D24_OPERATIONS) {
    for (const code of ['CUSTOMER_SESSION_EXPIRED', 'CUSTOMER_SESSION_INVALID', 'CUSTOMER_SESSION_REQUIRED'] as const) {
      expect(dispositionOf(operation, code).kind === 'SESSION_REFUSED').toBe(
        DECLARED_CODES.get(operation)?.has(code) === true,
      );
    }
  }
  expect(dispositionOf('me.read', 'CUSTOMER_SESSION_EXPIRED')).toEqual({ kind: 'SESSION_REFUSED' });
  expect(dispositionOf('retail-product-price.read', 'CUSTOMER_SESSION_INVALID')).toEqual({ kind: 'SESSION_REFUSED' });
  expect(dispositionOf('search.suggestions', 'CUSTOMER_SESSION_REQUIRED')).toEqual({ kind: 'SESSION_REFUSED' });
  expect(dispositionOf('products.detail', 'CUSTOMER_SESSION_REQUIRED').kind).not.toBe('SESSION_REFUSED');
});

it('reads the three Search questions of the published document', () => {
  for (const id of ['search.full', 'search.list', 'search.suggestions'] as const) {
    expect(DECLARED_CODES.has(id)).toBe(true);
  }
  const declaredForFull = DECLARED_CODES.get('search.full');
  expect(declaredForFull?.has('SEARCH_UNAVAILABLE')).toBe(true);
  expect(declaredForFull?.has('REQUEST_INVALID')).toBe(true);
  expect(declaredForFull?.has('SEARCH_RESTART_REQUIRED')).toBe(true);
});
