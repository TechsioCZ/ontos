import { PublicDocumentKeySchema } from '@app/channel-publication-contracts/public-document';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';

import { canonicalKey } from '../../src/domain/identifiers.ts';
import { CatalogCategoryConfirmationPort } from '../../src/operations/category-confirmation.ts';
import { PublicKeyPort } from '../../src/operations/public-key.ts';
import type { SiteScopesPort } from '../../src/ports/site-scopes.ts';
import { testEvidence, testOwnerPorts } from './owner-ports.fixture.ts';
import { uuid } from './schema-world.fixture.ts';

/*
 * TEST-ONLY owners of the operator operations: each confirms exactly what it is asked about. They say nothing about
 * whether a real owner can; production binds only ports that fail closed.
 */

/** Context owners that state how long their confirmation holds. */
const confirmed = <const Dimension extends string>(
  owner: Parameters<typeof testEvidence>[0],
  dimension: Dimension,
  verifiedValue: string,
) =>
  Effect.succeed({
    _tag: 'Usable' as const,
    evidence: { ...testEvidence(owner), validUntil: DateTime.makeUnsafe('2099-01-01T00:00:00Z') },
    value: { dimension, verifiedValue },
  });

type LanguageConfirmation = (typeof SiteScopesPort.Service)['confirmLanguage'];

/** The state of the language of a feed as the address owner confirms it: serving it, or not. */
const confirmedLanguage: LanguageConfirmation = (_application, language) =>
  confirmed('STOREFRONT_ADDRESSES', 'LANGUAGE', language);

const contextOwnersOf = (confirmLanguage: LanguageConfirmation) =>
  testOwnerPorts({
    catalog: {
      describeSelection: (selection, language) =>
        Effect.succeed({
          _tag: 'Usable' as const,
          evidence: testEvidence('CATALOG'),
          value: { language, name: 'Test offer', selection },
        }),
    },
    siteScopes: {
      confirmLanguage,
      confirmSiteScope: (_application, area) =>
        confirmed('STOREFRONT_ADDRESSES', 'SITE_SCOPE', canonicalKey(area.host, area.pathPrefix)),
    },
    storefront: {
      confirmApplication: (asked) =>
        confirmed(
          'STOREFRONT_REGISTRY',
          'STOREFRONT_APPLICATION',
          canonicalKey(asked.storefrontApplicationId, asked.storefrontAppId),
        ),
      confirmAudience: () => confirmed('STOREFRONT_REGISTRY', 'AUDIENCE', 'PUBLIC'),
      confirmChannel: (_application, asked) => confirmed('STOREFRONT_REGISTRY', 'CHANNEL', asked),
      confirmCommercialScope: (_application, channel, commercial) =>
        confirmed(
          'COMMERCE_MARKET_CATALOG',
          'COMMERCIAL_SCOPE',
          canonicalKey(commercial.sellingLegalEntityId, channel, commercial.marketId, commercial.currency),
        ),
    },
  });

/** A derivation a test deployment could hold: the same key for the same target, built from its ids alone. */
export const testPublicKeyOf = (tenantId: string, targetId: string) =>
  Schema.decodeUnknownSync(PublicDocumentKeySchema)(`${tenantId}${targetId}`.replaceAll('-', ''));

export const testPublicKeys = Layer.succeed(PublicKeyPort, {
  keyFor: (tenantId, targetId) => Effect.succeed(Option.some(testPublicKeyOf(tenantId, targetId))),
});

export const knownCategories = Layer.succeed(CatalogCategoryConfirmationPort, {
  confirmCategory: () =>
    Effect.succeed({ _tag: 'Usable' as const, evidence: testEvidence('CATALOG'), value: 'KNOWN' as const }),
});

/** Every owner input of the operator operations; the address owner confirms the language as `confirmLanguage` says. */
export const operatorOwnersOver = (confirmLanguage: LanguageConfirmation) =>
  Layer.mergeAll(contextOwnersOf(confirmLanguage), testPublicKeys, knownCategories);

/** Every owner input of the operator operations, confirming. */
export const operatorOwners = operatorOwnersOver(confirmedLanguage);

/** One complete Product Configuration a test names. */
export const testSelection = {
  productId: '00000000-0000-4000-8000-000000000001',
  quantity: { amount: '1', unit: 'piece' },
  variantId: '00000000-0000-4000-8000-000000000011',
};

const testApplication = Effect.gen(function* applicationRef() {
  return { storefrontAppId: 'shop-cz', storefrontApplicationId: yield* uuid };
});

/** The wire payload of a new sitemap target of its own host. */
export const sitemapContextPayload = Effect.gen(function* sitemap() {
  return {
    context: {
      _tag: 'SitemapContext',
      application: yield* testApplication,
      audience: 'PUBLIC',
      channel: 'B2C',
      siteArea: { host: `${yield* uuid}.obchod.cz`, pathPrefix: '/' },
    },
  };
});

/** The wire payload of a new Heureka feed target of its own selling company. */
export const feedContextPayload = Effect.gen(function* feed() {
  return {
    context: {
      _tag: 'FeedContext',
      application: yield* testApplication,
      audience: 'PUBLIC',
      channel: 'B2C',
      commercial: { currency: 'CZK', marketId: 'cz-market', sellingLegalEntityId: yield* uuid },
      language: 'cs',
      output: 'HEUREKA',
    },
  };
});
