import { Config, Effect } from 'effect';
import {
  AKROS_LEGAL_ENTITY_ID,
  AKROS_PLAYGROUND_LEGAL_ENTITY_ID,
  ESHOP_LEGAL_ENTITY_ID,
} from '../../shared/actions/command-guard.ts';

const company = (key: string, fixture: string) =>
  Config.String(key).pipe(Config.map((id) => id.trim() || fixture), Effect.orElseSucceed(() => fixture));

const shopCompany = company('ONTOS_SHOP_STOREFRONT_LEGAL_ENTITY_ID', AKROS_LEGAL_ENTITY_ID);
const akrosCompany = company('ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID', AKROS_PLAYGROUND_LEGAL_ENTITY_ID);
const n1Origin = Config.String('ONTOS_N1_STOREFRONT_ORIGIN').pipe(Effect.orElseSucceed(() => ''));

const storefront = (storefrontAppId: string, origin: string | undefined) => {
  const url = URL.parse(origin ?? '');
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    return undefined;
  }
  return { origin: `${url.origin}/cs`, storefrontAppId };
};

/** Staff product links and listing filters only. Deployment routing does not grant access to a company. */
export const productStorefrontOf = Effect.fn('Merchandise.productStorefrontOf')(function* productStorefrontOf(
  legalEntityId: string,
  origins: { readonly akros: string | undefined; readonly shop: string | undefined },
) {
  // The local demo also exports the ŠroubShop fixture under the historical AKROS key.
  if (legalEntityId === (yield* shopCompany)) {
    return storefront('sroubshop-storefront', origins.shop);
  }
  if (legalEntityId === (yield* akrosCompany)) {
    return storefront('akros-storefront', origins.akros);
  }
  if (legalEntityId === ESHOP_LEGAL_ENTITY_ID) {
    return undefined;
  }
  return storefront('n1-storefront', yield* n1Origin);
});
