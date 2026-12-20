import { isDeepStrictEqual } from 'node:util';
import { DateTime, Effect, Schema } from 'effect';
import { provisionReferenceStock } from './reference-stock.mts';
import { seedReferenceOffer } from './reference-offer.mts';
import type { RecordsResponseSchema } from '../../verticals/merchandise/shared/apis/records.ts';
import {
  CreateRulePayloadSchema,
  CreateRuleResultSchema,
  CreateApplicabilityBindingPayloadSchema,
  CreateApplicabilityBindingResultSchema,
} from '../../verticals/assortment/shared/actions/policy-administration.ts';
import {
  ChangeStorefrontAddressPayloadSchema,
  ChangeStorefrontAddressResultSchema,
} from '../../verticals/storefront-registry/shared/actions/change-storefront-address.ts';
import { DemoSeedError } from './seed-client.mts';
import type { SeedClient, SeedTarget } from './seed-client.mts';
import type { provisionReferenceSite } from './reference-site.mts';

const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const marketId = '567de350-9c42-8454-a484-8a8a609e30e3';
const storefrontAppId = 'ontos-demo-reference';
const reason = 'DEV OntOS Demo reference shop';
const host = 'ontos-shop.web-revolution.cz';
const uuid = Schema.is(Schema.String.check(Schema.isUUID()));
type Site = Effect.Success<ReturnType<typeof provisionReferenceSite>>;
type Offer = (typeof RecordsResponseSchema.Encoded)['products'][number];
const available = (row: Pick<Offer, 'availability' | 'stockOnHand' | 'grossPriceMinor'>) =>
  row.stockOnHand > 0 &&
  (row.grossPriceMinor ?? 0) > 0 &&
  (row.availability === 'IN_STOCK' || row.availability === 'LOW_STOCK');
type Variant = NonNullable<Offer['variantRecords']>[number];
type PublicOffer = Pick<
  Offer,
  | 'active'
  | 'published'
  | 'stockTracked'
  | 'catalogProductId'
  | 'catalogVariantId'
  | 'currentPriceMinor'
  | 'availability'
  | 'stockOnHand'
  | 'grossPriceMinor'
> & {
  readonly variantRecords?: readonly Pick<
    Variant,
    'active' | 'availability' | 'catalogVariantId' | 'grossPriceMinor' | 'priceMinor' | 'stockOnHand'
  >[];
};
export const referenceSelection = (row: PublicOffer) => {
  if (!row.active || row.published === false || row.stockTracked === false || !uuid(row.catalogProductId)) {
    return null;
  }
  const variants = row.variantRecords ?? [];
  const single = available(row) && row.currentPriceMinor > 0 ? row.catalogVariantId : undefined;
  const variantId =
    variants.length === 0
      ? single
      : variants.find((v) => v.active && available(v) && v.priceMinor > 0 && uuid(v.catalogVariantId))
          ?.catalogVariantId;
  return uuid(variantId) ? { productId: row.catalogProductId, variantId } : null;
};
const refuse = (reasonText: string) => new DemoSeedError({ reason: reasonText });
const instant = (text: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(text));
const applicationFor = (
  input: SeedTarget & { marketId: string; storefrontAppId: string },
  registry: Site['registry'],
) =>
  Effect.gen(function* application() {
    const apps = registry.applications.filter((a) => a.storefrontAppId === storefrontAppId);
    const [app] = apps;
    if (
      input.shellUrl !== 'https://ontos.web-revolution.cz' ||
      input.tenantId !== tenantId ||
      input.legalEntityId !== legalEntityId ||
      input.storefrontAppId !== storefrontAppId ||
      input.marketId !== marketId ||
      apps.length !== 1 ||
      app === undefined ||
      app.lifecycle !== 'ACTIVE' ||
      app.storefrontApplicationRef.tenantId !== tenantId ||
      !uuid(app.storefrontApplicationRef.resourceId) ||
      !isDeepStrictEqual(app.allowedChannels, ['B2C']) ||
      !isDeepStrictEqual(app.allowedOrigins, [`https://${host}`])
    ) {
      return yield* refuse('Not the DEV reference application');
    }
    return app;
  });
const target = (input: SeedTarget & { marketId: string; storefrontAppId: string }, site: Site) =>
  Effect.gen(function* validate() {
    const { catalog, registry } = site;
    const app = yield* applicationFor(input, registry);
    const markets = catalog.markets.filter((m) => m.marketRef.resourceId === marketId);
    const links = catalog.associations.filter((a) => a.storefrontRef.appId === storefrontAppId && a.channel === 'B2C');
    const [market] = markets;
    const [link] = links;
    const at = instant(catalog.observedAt);
    const current = ({ endsAt, startsAt }: Site['catalog']['markets'][number]['effectivePeriod']) =>
      instant(startsAt) <= at && (endsAt === undefined || at < instant(endsAt));
    if (
      markets.length !== 1 ||
      market === undefined ||
      market.marketCode !== 'ONTOSDEMO-CZ' ||
      market.lifecycle !== 'ACTIVE' ||
      !market.channels.includes('B2C') ||
      market.supportedLocales[0] !== 'cs' ||
      !current(market.effectivePeriod) ||
      market.marketRef.tenantId !== tenantId ||
      market.sellingLegalEntityRef.tenantId !== tenantId ||
      market.sellingLegalEntityRef.resourceId !== legalEntityId ||
      links.length !== 1 ||
      link === undefined ||
      link.associationRef.resourceId !== '583ef395-8195-8fad-9f4e-f5b3fcb0a995' ||
      link.associationRef.tenantId !== tenantId ||
      !current(link.effectivePeriod) ||
      link.storefrontRef.tenantId !== tenantId ||
      !isDeepStrictEqual(link.marketRef, market.marketRef) ||
      !isDeepStrictEqual(link.sellingLegalEntityRef, market.sellingLegalEntityRef) ||
      !isDeepStrictEqual(link.marketDefinitionRevisionRef, market.definitionRevisionRef)
    ) {
      return yield* refuse('Not the current DEV Demo reference B2C site');
    }
    return { app, link, market };
  });
export const provisionReferenceProduct = (
  input: SeedTarget & { customerConfigurationId: string; marketId: string; storefrontAppId: string },
  client: Pick<SeedClient, 'call'>,
  site: Site,
) =>
  Effect.gen(function* provision() {
    const { app, link, market } = yield* target(input, site);
    if (!uuid(input.customerConfigurationId)) {
      return yield* refuse('Invalid Inventory customer configuration');
    }
    const offer = yield* seedReferenceOffer(client, marketId, legalEntityId);
    yield* provisionReferenceStock(input, client, {
      productRef: offer.productRef,
      unitRef: offer.unitRef,
      variantRef: offer.variantRef,
    });
    const { productRef, query } = offer;
    const productId = productRef.resourceId;
    const application = { storefrontAppId, storefrontApplicationId: app.storefrontApplicationRef.resourceId, tenantId };
    // A fixed address and a dedicated stable action key pin the selection before granting visibility.
    yield* client.call(
      'storefront-registry',
      '/storefront-registry/actions/change-storefront-address',
      Schema.toEncoded(ChangeStorefrontAddressPayloadSchema),
      {
        application,
        disposition: 'CANONICAL',
        expectedRevision: 0,
        host,
        language: 'cs',
        path: '/cs/cs-product/reference',
        reason,
        target: { kind: 'PRODUCT', productRef },
      },
      Schema.toEncoded(ChangeStorefrontAddressResultSchema),
      true,
    );
    const provenanceRef = `${storefrontAppId}:${productId}`;
    const rule = yield* client.call(
      'assortment',
      '/assortment/actions/create-rule',
      Schema.toEncoded(CreateRulePayloadSchema),
      {
        effect: 'ALLOW',
        provenanceRef,
        purpose: 'VISIBILITY',
        reason,
        selector: { kind: 'PRODUCT', productRef },
        stableCode: `${storefrontAppId}-${productId}`,
      },
      Schema.toEncoded(CreateRuleResultSchema),
      true,
    );
    yield* client.call(
      'assortment',
      '/assortment/actions/create-applicability-binding',
      Schema.toEncoded(CreateApplicabilityBindingPayloadSchema),
      {
        audience: { kind: 'SHARED' },
        commercialScope: {
          channelRef: {
            moduleId: 'commerce.channel',
            resourceId: 'B2C',
            resourceType: 'commerce.channel.channel',
            tenantId,
          },
          commerceMarketRef: market.marketRef,
          sellingLegalEntityRef: market.sellingLegalEntityRef,
          storefrontRef: app.storefrontApplicationRef,
        },
        effectiveFrom: link.effectivePeriod.startsAt,
        provenanceRef,
        reason,
        ruleRevisionRef: rule.initialRuleRevisionRef,
      },
      Schema.toEncoded(CreateApplicabilityBindingResultSchema),
      true,
    );
    return { productId, query };
  });
