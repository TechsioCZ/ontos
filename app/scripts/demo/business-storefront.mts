import { isDeepStrictEqual } from 'node:util';
import { DateTime, Effect, Schema } from 'effect';
import { DemoSeedError } from './seed-client.mts';
import {
  RegisterStorefrontApplicationPayloadSchema,
  RegisterStorefrontApplicationResultSchema,
} from '../../verticals/storefront-registry/shared/actions/register-storefront-application.ts';
import {
  AssociateStorefrontPayloadSchema,
  CreateMarketPayloadSchema,
  CreateMarketResultSchema,
  StorefrontAssociationResultSchema,
} from '../../verticals/commerce-market-catalog/shared/action-contracts.ts';
import {
  CurrentMarketCatalogRequestSchema,
  CurrentMarketCatalogResponseSchema,
} from '../../verticals/commerce-market-catalog/shared/apis/current-market-catalog.ts';
import {
  ReviseStorefrontApplicationPayloadSchema,
  ReviseStorefrontApplicationResultSchema,
} from '../../verticals/storefront-registry/shared/actions/revise-storefront-application.ts';
import {
  StorefrontApplicationsRequestSchema,
  StorefrontApplicationsResponseSchema,
  STOREFRONT_APPLICATIONS_LIMIT,
} from '../../verticals/storefront-registry/shared/apis/storefront-applications.ts';
import { demoId } from './fixture-ids.mts';
import type { SeedClient } from './seed-client.mts';

const namespace = 'dev-order-buyer-v1';
const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const storefrontAppId = 'ontos-demo-b2b';
const marketCode = 'ONTOS-DEMO-B2B-CZ';
const marketId = demoId(namespace, 'market-b2b-cz');
const associationId = demoId(namespace, 'market-storefront');
const origin = 'https://ontos-shop.web-revolution.cz';
const startsAt = '2026-12-01T00:00:00.000Z';
const reason = 'DEV OntOS Demo B2B shop';
const registry = 'storefront-registry';
const markets = 'commerce-market-catalog';
const seller = {
  moduleId: 'core.identity',
  resourceId: legalEntityId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
} as const;
const refuse = (owner: string) => new DemoSeedError({ reason: `Missing or conflicting Demo B2B ${owner}` });
const instant = (text: string) =>
  Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString)(text).pipe(Effect.map(DateTime.toEpochMillis));
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
type Client = Pick<SeedClient, 'call'>;

const readApp = (company: Client) =>
  Effect.gen(function* readApplication() {
    const view = yield* company.call(
      registry,
      '/reads/storefront-applications',
      Schema.toEncoded(StorefrontApplicationsRequestSchema),
      { at: yield* now },
      Schema.toEncoded(StorefrontApplicationsResponseSchema),
    );
    const rows = view.applications.filter((row) => row.storefrontAppId === storefrontAppId);
    const [app] = rows;
    if (view.applications.length >= STOREFRONT_APPLICATIONS_LIMIT || rows.length > 1) {
      return yield* refuse('Registry ownership');
    }
    if (
      app !== undefined &&
      (app.storefrontApplicationRef.tenantId !== tenantId ||
        app.lifecycle !== 'ACTIVE' ||
        app.publicPublicationChannels !== undefined ||
        !isDeepStrictEqual(app.allowedChannels, ['B2B']) ||
        app.effectiveInterval.effectiveTo !== undefined ||
        (yield* instant(app.effectiveInterval.effectiveFrom)) > (yield* instant(view.observedAt)) ||
        (app.allowedOrigins.length !== 0 && !isDeepStrictEqual(app.allowedOrigins, [origin])))
    ) {
      return yield* refuse('application');
    }
    return app;
  });

const marketDrifted = (market: (typeof CurrentMarketCatalogResponseSchema.Encoded)['markets'][number]) =>
  market.marketCode !== marketCode ||
  market.marketRef.resourceId !== marketId ||
  market.marketRef.tenantId !== tenantId ||
  market.lifecycle !== 'ACTIVE' ||
  !isDeepStrictEqual(market.sellingLegalEntityRef, seller) ||
  !isDeepStrictEqual(market.channels, ['B2B']) ||
  !isDeepStrictEqual(market.supportedLocales, ['cs']) ||
  !isDeepStrictEqual(market.jurisdictions, [{ code: 'CZ', kind: 'COUNTRY' }]);

const readMarket = (company: Client) =>
  Effect.gen(function* readCatalog() {
    const view = yield* company.call(
      markets,
      '/reads/current-market-catalog',
      Schema.toEncoded(CurrentMarketCatalogRequestSchema),
      { at: yield* now },
      Schema.toEncoded(CurrentMarketCatalogResponseSchema),
    );
    const at = yield* instant(view.observedAt);
    const current = (period: { endsAt?: string; startsAt: string }) =>
      Effect.gen(function* checkPeriod() {
        return (
          (yield* instant(period.startsAt)) <= at &&
          (period.endsAt === undefined || at < (yield* instant(period.endsAt)))
        );
      });
    const rows = view.markets.filter((row) => row.marketCode === marketCode || row.marketRef.resourceId === marketId);
    const [market] = rows;
    if (
      rows.length > 1 ||
      (market !== undefined && (marketDrifted(market) || !(yield* current(market.effectivePeriod))))
    ) {
      return yield* refuse('market');
    }
    const links = view.associations.filter(
      (row) =>
        row.storefrontRef.appId === storefrontAppId ||
        row.marketRef.resourceId === marketId ||
        row.associationRef.resourceId === associationId,
    );
    const [link] = links;
    if (
      links.length > 1 ||
      (link !== undefined &&
        (market === undefined ||
          link.storefrontRef.appId !== storefrontAppId ||
          link.storefrontRef.tenantId !== tenantId ||
          link.channel !== 'B2B' ||
          !isDeepStrictEqual(link.sellingLegalEntityRef, seller) ||
          !isDeepStrictEqual(link.marketRef, market.marketRef) ||
          !isDeepStrictEqual(link.marketDefinitionRevisionRef, market.definitionRevisionRef) ||
          !(yield* current(link.effectivePeriod))))
    ) {
      return yield* refuse('assignment');
    }
    return { link, market };
  });

export const provisionBusinessStorefront = (company: Client, tenant: Client) =>
  Effect.gen(function* provision() {
    const before = yield* readApp(company);
    let catalog = yield* readMarket(company);
    // Browser admission belongs to the application, not the exclusive host/routing owner.
    const admission = { allowedChannels: ['B2B'], allowedOrigins: [origin], lifecycle: 'ACTIVE', reason } as const;
    let expected = before?.storefrontApplicationRef;
    if (before === undefined) {
      expected = (yield* tenant.call(
        registry,
        '/storefront-registry/actions/register-storefront-application',
        Schema.toEncoded(RegisterStorefrontApplicationPayloadSchema),
        { ...admission, effectiveInterval: { effectiveFrom: startsAt }, storefrontAppId },
        Schema.toEncoded(RegisterStorefrontApplicationResultSchema),
        true,
      )).storefrontApplicationRef;
    } else if (before.allowedOrigins.length === 0) {
      yield* tenant.call(
        registry,
        '/storefront-registry/actions/revise-storefront-application',
        Schema.toEncoded(ReviseStorefrontApplicationPayloadSchema),
        {
          ...admission,
          effectiveInterval: before.effectiveInterval,
          expectedRevision: before.revision,
          storefrontApplicationRef: before.storefrontApplicationRef,
        },
        Schema.toEncoded(ReviseStorefrontApplicationResultSchema),
        true,
      );
    }
    const app = yield* readApp(company);
    if (
      app === undefined ||
      app.allowedOrigins.length !== 1 ||
      !isDeepStrictEqual(app.storefrontApplicationRef, expected)
    ) {
      return yield* refuse('Registry readback');
    }
    if (catalog.market === undefined) {
      yield* company.call(
        markets,
        '/commerce-market-catalog/actions/create-market',
        Schema.toEncoded(CreateMarketPayloadSchema),
        {
          channels: ['B2B'],
          effectivePeriod: { startsAt },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode,
          marketId,
          purpose: reason,
          reason,
          sellingLegalEntityRef: seller,
          supportedLocales: ['cs'],
        },
        Schema.toEncoded(CreateMarketResultSchema),
        true,
      );
      catalog = yield* readMarket(company);
    }
    const { link, market } = catalog;
    if (market === undefined) {
      return yield* refuse('market readback');
    }
    if (link === undefined) {
      yield* company.call(
        markets,
        '/commerce-market-catalog/actions/associate-storefront',
        Schema.toEncoded(AssociateStorefrontPayloadSchema),
        {
          associationId,
          channel: 'B2B',
          effectivePeriod: market.effectivePeriod,
          expectedMarketDefinitionRevisionRef: market.definitionRevisionRef,
          marketRef: market.marketRef,
          provenance: { kind: 'CONFIGURATION_ACTION', reference: namespace },
          reason,
          sellingLegalEntityRef: seller,
          storefrontRef: { appId: storefrontAppId, tenantId },
        },
        Schema.toEncoded(StorefrontAssociationResultSchema),
        true,
      );
    }
    if ((yield* readMarket(company)).link === undefined) {
      return yield* refuse('assignment readback');
    }
    return {
      channel: 'B2B',
      legalEntityId,
      locale: 'cs',
      marketCode,
      marketId,
      origin,
      storefrontAppId,
      storefrontApplicationId: app.storefrontApplicationRef.resourceId,
      tenantId,
    } as const;
  });
