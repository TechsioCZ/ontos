import { Config, Effect } from 'effect';
import {
  AKROS_LEGAL_ENTITY_ID,
  AKROS_PLAYGROUND_LEGAL_ENTITY_ID,
  ESHOP_LEGAL_ENTITY_ID,
} from '../../shared/actions/command-guard.ts';

const company = (key: string, fixture: string) =>
  Config.String(key).pipe(
    Config.map((id) => id.trim() || fixture),
    Effect.orElseSucceed(() => fixture),
  );

const shopCompany = company('ONTOS_SHOP_STOREFRONT_LEGAL_ENTITY_ID', AKROS_LEGAL_ENTITY_ID);
const akrosCompany = company('ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID', AKROS_PLAYGROUND_LEGAL_ENTITY_ID);
const n1Origin = Config.String('ONTOS_N1_STOREFRONT_ORIGIN').pipe(Effect.orElseSucceed(() => ''));

/** The admitted company selects the shop. The local demo also exports ŠroubShop under the historical AKROS key. */
export const storefrontKindOf = Effect.fn('Merchandise.storefrontKindOf')(function* storefrontKindOf(
  legalEntityId: string,
) {
  if (legalEntityId === (yield* shopCompany)) {
    return 'sroubshop' as const;
  }
  return legalEntityId === (yield* akrosCompany) ? ('akros' as const) : ('other' as const);
});

const storefront = (storefrontAppId: string, origin: string | undefined) => {
  const url = URL.parse(origin ?? '');
  return url !== null && (url.protocol === 'https:' || url.protocol === 'http:')
    ? { origin: `${url.origin}/cs`, storefrontAppId }
    : undefined;
};

/** Staff catalog presentation follows the admitted company's storefront, even without a public URL. */
export const productStorefrontOf = Effect.fn('Merchandise.productStorefrontOf')(function* productStorefrontOf(
  legalEntityId: string,
  origins: { readonly akros: string | undefined; readonly shop: string | undefined },
) {
  const kind = yield* storefrontKindOf(legalEntityId);
  if (kind === 'akros') {
    return { kind, shop: storefront('akros-storefront', origins.akros), showCatalogTranslations: false };
  }
  if (kind === 'sroubshop') {
    return { kind, shop: storefront('sroubshop-storefront', origins.shop), showCatalogTranslations: true };
  }
  const shop = legalEntityId === ESHOP_LEGAL_ENTITY_ID ? undefined : storefront('n1-storefront', yield* n1Origin);
  return { kind, shop, showCatalogTranslations: true };
});
