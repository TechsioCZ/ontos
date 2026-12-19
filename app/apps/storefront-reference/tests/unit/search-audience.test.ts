import { expect, it } from 'effect-rstest';

import { audienceOf } from '../../src/bff/search-audience.ts';

const headersOf = (cookie: string): Headers => new Headers({ cookie });

it('a request without a cookie has no signed-in state, company or Market', () => {
  expect(audienceOf(new Headers())).toEqual({ company: null, market: null, signedIn: false });
});

it('a valid session cookie makes the request signed in', () => {
  expect(audienceOf(headersOf('__Host-ontos-session=abcdefgh')).signedIn).toBe(true);
});

it('a company cookie holding a lower-case UUID names the company', () => {
  const company = '3f7a2e4c-1b2d-4c3e-8a9f-0b1c2d3e4f5a';
  expect(audienceOf(headersOf(`ontos-company=${company}`)).company).toBe(company);
});

it('a company cookie that is not a lower-case UUID names no company', () => {
  const upper = '3F7A2E4C-1B2D-4C3E-8A9F-0B1C2D3E4F5A';
  expect(audienceOf(headersOf(`ontos-company=${upper}`)).company).toBeNull();
  expect(audienceOf(headersOf('ontos-company=not-a-uuid')).company).toBeNull();
});

it('a Market cookie of both ids gives its Market', () => {
  const sellingLegalEntityId = '5c8e1d2f-3a4b-4c5d-9e6f-1a2b3c4d5e6f';
  const audience = audienceOf(headersOf(`ontos-market=cs-CZ:${sellingLegalEntityId}`));
  expect(audience.market).toBe('cs-CZ');
});
