import { randomUUID } from 'node:crypto';
import { ConfigProvider, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  AKROS_LEGAL_ENTITY_ID,
  AKROS_PLAYGROUND_LEGAL_ENTITY_ID,
  ESHOP_LEGAL_ENTITY_ID,
} from '../../shared/actions/command-guard.ts';
import { productHref } from '../../shared/storefront-urls.ts';
import { storefrontKindOf, productStorefrontOf } from '../../src/services/product-storefront.ts';

const origins = { akros: 'https://akros.example.test/', shop: 'https://shop.example.test' };
const resolve = (id: string, env: Record<string, string>) =>
  productStorefrontOf(id, origins).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
  );

it.effect('routes deployed companies to the matching product page and visibility filter with N1 enabled', () =>
  Effect.gen(function* deployedStorefronts() {
    const akros = randomUUID();
    const shop = randomUUID();
    const env = {
      ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: akros,
      ONTOS_N1_STOREFRONT_ORIGIN: 'https://n1.example.test/',
      ONTOS_SHOP_STOREFRONT_LEGAL_ENTITY_ID: shop,
    };
    for (const [id, app, host] of [
      [akros, 'akros-storefront', 'akros'],
      [shop, 'sroubshop-storefront', 'shop'],
      [randomUUID(), 'n1-storefront', 'n1'],
    ] as const) {
      const { shop: target, showCatalogTranslations } = yield* resolve(id, env);
      expect(showCatalogTranslations).toBe(id !== akros);
      const kind = yield* storefrontKindOf(id).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
      );
      expect(kind === 'akros').toBe(id === akros);
      expect(target?.storefrontAppId).toBe(app);
      expect(productHref(target?.origin, 'din-933')).toBe(`https://${host}.example.test/cs/produkt/din-933`);
      expect(productHref(target?.origin, null)).toBeUndefined();
    }
    const demo = yield* resolve(ESHOP_LEGAL_ENTITY_ID, env);
    expect(demo.shop).toBeUndefined();
    expect(demo.showCatalogTranslations).toBe(true);
  }),
);

it.effect('only the configured AKROS hides translations even without a public URL', () =>
  Effect.gen(function* withoutOrigin() {
    const akros = randomUUID();
    const shop = randomUUID();
    const config = ConfigProvider.fromUnknown({
      ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: akros,
      ONTOS_SHOP_STOREFRONT_LEGAL_ENTITY_ID: shop,
    });
    for (const id of [akros, shop, AKROS_PLAYGROUND_LEGAL_ENTITY_ID]) {
      const presentation = yield* productStorefrontOf(id, { akros: '', shop: '' }).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, config),
      );
      expect(presentation.shop).toBeUndefined();
      expect(presentation.showCatalogTranslations).toBe(id !== akros);
    }
  }),
);

it.effect('keeps the local storefront fixtures without deployment mappings', () =>
  Effect.gen(function* fixtureStorefronts() {
    expect(yield* resolve(AKROS_PLAYGROUND_LEGAL_ENTITY_ID, {})).toEqual({
      kind: 'akros',
      shop: { origin: 'https://akros.example.test/cs', storefrontAppId: 'akros-storefront' },
      showCatalogTranslations: false,
    });
    for (const env of [{}, { ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: AKROS_LEGAL_ENTITY_ID }]) {
      expect(
        yield* storefrontKindOf(AKROS_LEGAL_ENTITY_ID).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
        ),
      ).toBe('sroubshop');
      expect(yield* resolve(AKROS_LEGAL_ENTITY_ID, env)).toEqual({
        kind: 'sroubshop',
        shop: { origin: 'https://shop.example.test/cs', storefrontAppId: 'sroubshop-storefront' },
        showCatalogTranslations: true,
      });
    }
    const other = yield* resolve(randomUUID(), {});
    expect(other.shop).toBeUndefined();
    expect(other.showCatalogTranslations).toBe(true);
  }),
);
