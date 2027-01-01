import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { CATALOG_PAGE_PRICES_USE_HEADER } from '@app/pricing-contracts/catalog-page-prices';
import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { fromInput } from 'effect/http/Headers';

import { catalogPagePricesUseOf } from '../../api/portal-auth/session/http.ts';

const context = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '44444444-4444-4444-8444-444444444444',
  authContextRef: 'api_key:catalog-page-prices-use',
  authMethod: 'api_key',
  legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  principalId: '55555555-5555-4555-8555-555555555555',
  tenantId: '11111111-1111-4111-8111-111111111111',
});
const calledBy = (appId?: string) =>
  trustVerifiedGatewayPrincipalContext(
    { ...context },
    'c'.repeat(64),
    undefined,
    appId === undefined
      ? undefined
      : { appId, buildMarker: 'caller-build', principalId: '66666666-6666-4666-8666-666666666666' },
  );
const stating = (use?: string) => ({
  headers: fromInput(use === undefined ? {} : { [CATALOG_PAGE_PRICES_USE_HEADER]: use }),
});

it('takes what a page of prices is used for only from the storefront API, never from a storefront itself', () => {
  expect(catalogPagePricesUseOf(stating('amounts'), calledBy('commerce-storefront-api'))).toEqual(
    Option.some('amounts'),
  );
  expect(catalogPagePricesUseOf(stating(), calledBy('commerce-storefront-api'))).toEqual(Option.none());
  expect(catalogPagePricesUseOf(stating('everything'), calledBy('commerce-storefront-api'))).toEqual(Option.none());
  expect(catalogPagePricesUseOf(stating('amounts'), calledBy())).toEqual(Option.none());
  expect(catalogPagePricesUseOf(stating('amounts'), calledBy('merchandise'))).toEqual(Option.none());
});
