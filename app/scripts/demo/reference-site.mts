import { isDeepStrictEqual } from 'node:util';
import { DateTime, Effect, Schema } from 'effect';
import { DemoSeedError } from './seed-client.mts';
import {
  RegisterStorefrontApplicationPayloadSchema,
  RegisterStorefrontApplicationResultSchema,
} from '../../verticals/storefront-registry/shared/actions/register-storefront-application.ts';
import {
  ClaimStorefrontHostPayloadSchema,
  ClaimStorefrontHostResultSchema,
} from '../../verticals/storefront-registry/shared/actions/claim-storefront-host.ts';
import {
  ChangeStorefrontLanguagePayloadSchema,
  ChangeStorefrontLanguageResultSchema,
} from '../../verticals/storefront-registry/shared/actions/change-storefront-language.ts';
import {
  ChangeStorefrontAddressPayloadSchema,
  ChangeStorefrontAddressResultSchema,
} from '../../verticals/storefront-registry/shared/actions/change-storefront-address.ts';
import {
  AssociateStorefrontPayloadSchema,
  StorefrontAssociationResultSchema,
} from '../../verticals/commerce-market-catalog/shared/action-contracts.ts';

import type { SeedClient } from './seed-client.mts';
import type { CurrentMarketCatalogResponseSchema } from '../../verticals/commerce-market-catalog/shared/apis/current-market-catalog.ts';
import type { StorefrontApplicationsResponseSchema } from '../../verticals/storefront-registry/shared/apis/storefront-applications.ts';

type Catalog = typeof CurrentMarketCatalogResponseSchema.Encoded;
type Apps = typeof StorefrontApplicationsResponseSchema.Encoded;
interface Input {
  associationId: string;
  legalEntityId: string;
  marketCode: string;
  marketId: string;
  storefrontAppId: string;
  tenantId: string;
}
const instant = (text: string) =>
  Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString)(text).pipe(Effect.map(DateTime.toEpochMillis));
const reason = 'DEV OntOS Demo reference shop';
const host = 'ontos-shop.web-revolution.cz';
const route = {
  catalogLocale: 'cs',
  language: 'cs',
  namespaces: { content: 'cs-content', product: 'cs-product', productCategory: 'cs-category' },
  preferredHost: host,
  urlSegment: 'cs',
};
const refuse = () =>
  new DemoSeedError({ reason: 'Missing or conflicting DEV reference site or current Demo B2C market' });
const current = ({ endsAt, startsAt }: Catalog['markets'][number]['effectivePeriod'], at: number) =>
  Effect.gen(function* checkPeriod() {
    return (yield* instant(startsAt)) <= at && (endsAt === undefined || at < (yield* instant(endsAt)));
  });

const validateMarket = (input: Input, view: Catalog) =>
  Effect.gen(function* checkMarket() {
    const { legalEntityId, marketId, storefrontAppId, tenantId } = input;
    const at = yield* instant(view.observedAt);
    const matches = (row: Catalog['markets'][number] | Catalog['associations'][number]) =>
      row.marketRef.tenantId === tenantId &&
      row.sellingLegalEntityRef.tenantId === tenantId &&
      row.sellingLegalEntityRef.resourceId === legalEntityId;
    const markets = view.markets.filter((row) => row.marketRef.resourceId === marketId);
    const [market] = markets;
    if (
      market === undefined ||
      markets.length !== 1 ||
      !(yield* current(market.effectivePeriod, at)) ||
      !matches(market) ||
      market.lifecycle !== 'ACTIVE' ||
      market.marketCode !== input.marketCode ||
      !market.channels.includes('B2C') ||
      market.supportedLocales[0] !== 'cs'
    ) {
      return yield* refuse();
    }
    const links = view.associations.filter(
      (row) => row.storefrontRef.appId === storefrontAppId && row.channel === 'B2C',
    );
    if (
      links.length > 0 &&
      (links[0] === undefined ||
        links.length !== 1 ||
        !(yield* current(links[0].effectivePeriod, at)) ||
        !matches(links[0]) ||
        links[0].storefrontRef.tenantId !== tenantId ||
        links[0].marketRef.resourceId !== marketId ||
        !isDeepStrictEqual(links[0].marketDefinitionRevisionRef, market.definitionRevisionRef))
    ) {
      return yield* refuse();
    }
    return { at, links, market };
  });
const registryAction =
  (client: SeedClient) =>
  <P extends Schema.Top, R extends Schema.Top>(slug: string, payload: P, body: P['Encoded'], result: R) =>
    client.call(
      'storefront-registry',
      `/storefront-registry/actions/${slug}`,
      Schema.toEncoded(payload),
      body,
      Schema.toEncoded(result),
      true,
    );
export const provisionReferenceSite = (
  input: Input,
  client: SeedClient,
  applications: () => Effect.Effect<Apps, unknown>,
  catalog: () => Effect.Effect<Catalog, unknown>,
) =>
  Effect.gen(function* setupSite() {
    const { storefrontAppId, tenantId } = input;
    const action = registryAction(client);
    const view = yield* catalog();
    const { at, links, market } = yield* validateMarket(input, view);
    const find = (rows: Apps) => rows.applications.filter((row) => row.storefrontAppId === storefrontAppId);
    let apps = find(yield* applications());
    if (apps.length === 0) {
      yield* action(
        'register-storefront-application',
        RegisterStorefrontApplicationPayloadSchema,
        {
          allowedChannels: ['B2C'],
          allowedOrigins: [`https://${host}`],
          effectiveInterval: { effectiveFrom: view.observedAt },
          lifecycle: 'ACTIVE',
          reason,
          storefrontAppId,
        },
        RegisterStorefrontApplicationResultSchema,
      );
      apps = find(yield* applications());
    }
    const [app] = apps;
    if (
      app === undefined ||
      apps.length !== 1 ||
      app.storefrontApplicationRef.tenantId !== tenantId ||
      app.lifecycle !== 'ACTIVE' ||
      !isDeepStrictEqual(app.allowedOrigins, [`https://${host}`]) ||
      !isDeepStrictEqual(app.allowedChannels, ['B2C']) ||
      app.revision > 3 ||
      app.effectiveInterval.effectiveTo !== undefined ||
      (yield* instant(app.effectiveInterval.effectiveFrom)) > at
    ) {
      return yield* refuse();
    }
    const application = { storefrontAppId, storefrontApplicationId: app.storefrontApplicationRef.resourceId, tenantId };
    yield* action(
      'claim-storefront-host',
      ClaimStorefrontHostPayloadSchema,
      { host, reason, storefrontAppId, storefrontApplicationId: application.storefrontApplicationId },
      ClaimStorefrontHostResultSchema,
    );
    for (let { revision } = app; revision <= 2; revision += 1) {
      yield* action(
        'change-storefront-language',
        ChangeStorefrontLanguagePayloadSchema,
        {
          defaultLanguage: 'cs',
          expectedRevision: revision,
          language: 'cs',
          languages: [{ ...route, enabled: revision === 2 }],
          operation: revision === 1 ? 'CREATE' : 'ENABLE',
          reason,
          storefrontApplicationRef: app.storefrontApplicationRef,
        },
        ChangeStorefrontLanguageResultSchema,
      );
    }
    yield* action(
      'change-storefront-address',
      ChangeStorefrontAddressPayloadSchema,
      {
        application,
        disposition: 'CANONICAL',
        expectedRevision: 0,
        host,
        language: 'cs',
        path: '/cs',
        reason,
        target: { kind: 'HOMEPAGE' },
      },
      ChangeStorefrontAddressResultSchema,
    );
    if (links.length === 0) {
      yield* client.call(
        'commerce-market-catalog',
        '/commerce-market-catalog/actions/associate-storefront',
        Schema.toEncoded(AssociateStorefrontPayloadSchema),
        {
          associationId: input.associationId,
          channel: 'B2C',
          effectivePeriod: { startsAt: view.observedAt },
          expectedMarketDefinitionRevisionRef: market.definitionRevisionRef,
          marketRef: market.marketRef,
          provenance: { kind: 'CONFIGURATION_ACTION', reference: `${storefrontAppId}:v1` },
          reason,
          sellingLegalEntityRef: market.sellingLegalEntityRef,
          storefrontRef: { appId: storefrontAppId, tenantId },
        },
        Schema.toEncoded(StorefrontAssociationResultSchema),
        true,
      );
    }
    return { catalog: yield* catalog(), registry: yield* applications() };
  });
