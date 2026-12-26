import { PublicationDisclosureResponseSchema } from '@app/assortment-contracts/publication-disclosure';
import { PublicationAvailabilityResponseSchema } from '@app/availability-contracts/publication-availability';
import { CatalogPublicationSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import type {
  CatalogPublicationSourceRequest,
  CatalogPublicationSourceResponse,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import { CatalogTaxCategoryResponseSchema } from '@app/catalog-selection-contracts/catalog-tax-category';
import { PublicMinimumQuantityResponseSchema } from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import { ResolveCommerceMarketResponseSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { PublicOfferPriceResponseSchema } from '@app/pricing-contracts/public-offer-price';
import { RetentionClassificationResponseSchema } from '@app/privacy-contracts/retention-classification';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { StorefrontDispatchTimeResponseSchema } from '@app/storefront-registry-contracts/storefront-dispatch-time';
import { PublicGrossPriceResponseSchema } from '@app/tax-contracts/public-gross-price';
import { ConfigProvider, Context, DateTime, Effect, Layer, Match, Option, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';

import type { FeedContext, SitemapContext } from '../../src/domain/context.ts';
import {
  LanguageTagSchema,
  PublicationTenantIdSchema,
  PublicHttpsUrlSchema,
  canonicalKey,
} from '../../src/domain/identifiers.ts';
import { RouteTargetSchema, itemIdentityKey } from '../../src/domain/items.ts';
import type { RouteTarget } from '../../src/domain/items.ts';
import { feedOutputBuilder } from '../../src/feeds/build.ts';
import { FeedStatePort } from '../../src/feeds/configuration.ts';
import type { ConfigurationEntryRow } from '../../src/feeds/configuration.ts';
import { RetentionEvaluatedBuildersLive } from '../../src/refresh/retention-evaluation.ts';
import { disclosurePortWith } from '../../src/owners/assortment/disclosure.ts';
import { OwnerReadAuthority } from '../../src/owners/authority.ts';
import { availabilityPortWith } from '../../src/owners/availability/availability.ts';
import { catalogPublicMediaWith } from '../../src/owners/catalog/media.ts';
import { catalogOwnerPortsWith } from '../../src/owners/catalog/ports.ts';
import type { CatalogSourceAsk } from '../../src/owners/catalog/source.ts';
import type { OwnerCallAcquirer } from '../../src/owners/clients.ts';
import { minimumQuantityPortWith } from '../../src/owners/customer-context/minimum-quantity.ts';
import { publicPricePortWith } from '../../src/owners/pricing/public-price.ts';
import { retentionRulesPortWith } from '../../src/owners/privacy/retention-rules.ts';
import { dispatchPortWith } from '../../src/owners/storefront/dispatch.ts';
import { storefrontContextPortWith } from '../../src/owners/storefront/storefront-context.ts';
import { ContentSelectionPort } from '../../src/ports/content-selection.ts';
import { DisclosurePrefetch } from '../../src/ports/disclosure.ts';
import { OfferTextPort } from '../../src/ports/offer-text.ts';
import { OutputBuilders, outputBuildersByContext } from '../../src/ports/output-builder.ts';
import type { BuildOutcome } from '../../src/ports/output-builder.ts';
import { outputBuildersOver } from '../../src/ports/output-builders-live.ts';
import type { OwnerEvidence } from '../../src/ports/outcomes.ts';
import { OpaqueCursorSchema } from '../../src/ports/outcomes.ts';
import { SiteScopesPort } from '../../src/ports/site-scopes.ts';
import { RetentionRulesPort } from '../../src/ports/retention-rules.ts';
import type { StorefrontContextPort } from '../../src/ports/storefront-context.ts';
import { RECORD_CONTROLLERS_VARIABLE } from '../../src/refresh/record-controller.ts';
import { SitemapChangePort } from '../../src/sitemap/change-evidence.ts';
import { SitemapContentReadPort } from '../../src/sitemap/content-read.ts';
import { sitemapOutputBuilder } from '../../src/sitemap/build.ts';
import { feedContext, sitemapContext } from '../unit/domain/fixtures.ts';
import { buildRequestFor, feedConfigurationOf } from './feed-world.fixture.ts';
import { testEvidence } from './owner-ports.fixture.ts';
import { sitemapChangePort, sitemapLocationPort } from './sitemap-world.fixture.ts';

/*
 * TEST-ONLY owners that count what they are asked (#2244 section 7 task 2, bullet 3). The real owner adapters
 * (`src/owners`) run over doubles of the owners' wire Reads: every Read the adapters make reaches `fetch` or the Catalog
 * `ask` double and is counted by the Read's name, so the numbers are what the owners would be asked, call by call. Two
 * layers have no adapter and are counted at their D27 port: the address owner (`SiteScopesPort`, a service interface
 * with no production adapter until the OntOS Registry Reads exist) and Content, whose port methods each make exactly
 * one Read of `published-content` or `published-content-set`. Every answer is written by this file; nothing here is an
 * integrated result with an owner.
 */

const id = (digit: number) =>
  `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const uuidOf = (prefix: string, n: number): string => `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const productIdOf = (n: number) => uuidOf('aaaaaaaa', n);
const variantIdOf = (n: number) => uuidOf('bbbbbbbb', n);
const categoryIdOf = (n: number) => uuidOf('cccccccc', n);
const contentIdOf = (n: number) => uuidOf('dddddddd', n);

const tenantId = id(6);
const marketId = id(7);
const seller = '33333333-3333-4333-8333-333333333333';
const unitId = id(8);
const at = '2026-12-15T10:00:00.000Z';
/** The instant of every measured build, after the instant every owner double observed at. */
const NOW = '2026-12-15T12:00:00.000Z';
/** Far enough that no clock of the test run reaches it; the owners' bounds are only ever read, never waited for. */
const BOUND = '2031-01-01T00:00:00.000Z';

const FEED_APPLICATION = {
  storefrontAppId: 'shop-cz',
  storefrontApplicationId: '11111111-1111-4111-8111-111111111111',
};

const unbranded = Schema.decodeUnknownSync(Schema.Any);

export const delivery: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: id(1),
  compositionRevision: 'composition',
  deliveryId: id(3),
  domainEventId: id(5),
  messageId: id(4),
  producerModuleKey: 'commerce.channel-publication',
  tenantId: Schema.decodeUnknownSync(PublicationTenantIdSchema)(tenantId),
  tenantSequenceNo: 1n,
  topic: 'commerce.channel-publication.refresh-admitted.v1',
  workerKey: 'commerce.channel-publication.build-revision',
};

/** What is asked of every owner: a count by the name of the Read. */
export class Tally {
  readonly counts = new Map<string, number>();

  add(read: string, by = 1): void {
    this.counts.set(read, (this.counts.get(read) ?? 0) + by);
  }

  get(read: string): number {
    return this.counts.get(read) ?? 0;
  }

  /** Counts of one owner, by the Reads whose name starts with `owner.`. */
  of(owner: string): number {
    let sum = 0;
    for (const [read, count] of this.counts) {
      if (read.startsWith(`${owner}.`)) {
        sum += count;
      }
    }
    return sum;
  }

  snapshot(): Readonly<Record<string, number>> {
    return Object.fromEntries([...this.counts].toSorted(([left], [right]) => left.localeCompare(right)));
  }
}

const basis = {
  discoveryEpoch: '7',
  discoveryIncarnation: id(6),
  publicationEpoch: '9',
  tenantId,
};
const observation = { basis, observedAt: '2026-12-15T10:00:00.000000Z', validUntil: '2031-01-01T00:00:00.000000Z' };

export interface WorldSize {
  /** Product detail routes of the sitemap, each in every language. */
  readonly categories: number;
  readonly content: number;
  readonly languages: readonly string[];
  /** Offers of the Catalog (one Variant of one Product each). */
  readonly offers: number;
  readonly products: number;
}

export const REPRESENTATIVE: WorldSize = {
  categories: 20,
  content: 30,
  languages: ['cs', 'en'],
  offers: 200,
  products: 200,
};

const selectionOf = (n: number) => ({
  productId: productIdOf(n),
  quantity: { amount: '1', unit: 'ks' },
  variantId: variantIdOf(n),
});
const indexOf = (variantId: string) => Number.parseInt(variantId.slice(-12), 16);
const decodeCatalog = Schema.decodeUnknownSync(CatalogPublicationSourceResponseSchema);

/** The answer of one Read of the Catalog: what its schema accepts and what the harness knows. */
const catalogAnswer = (size: WorldSize, request: CatalogPublicationSourceRequest) =>
  Match.value(request).pipe(
    Match.withReturnType<CatalogPublicationSourceResponse | null>(),
    Match.discriminators('kind')({
      category: () => decodeCatalog({ ...observation, kind: 'category_known' }),
      classify: () =>
        decodeCatalog({
          ...observation,
          assignments: [{ categoryId: categoryIdOf(1), kind: 'DIRECT' }],
          kind: 'classified',
        }),
      describe: ({ language, selection }) => {
        const n = indexOf(selection.variantId);
        return decodeCatalog({
          ...observation,
          facts: {
            brandName: 'Acme',
            description: `Product ${String(n)} of the representative batch.`,
            language,
            name: `Product ${String(n)} (${language})`,
          },
          kind: 'described',
          selection: selectionOf(n),
        });
      },
      list: ({ cursor, limit }) => {
        const after = cursor === undefined ? 0 : indexOf(cursor.afterVariantId);
        const entries = Array.from({ length: Math.min(limit, size.offers - after) }, (_unused, index) =>
          selectionOf(after + index + 1),
        );
        const last = after + entries.length;
        const page = { ...observation, configurable: [], entries, kind: 'page', unconfirmed: [] };
        return decodeCatalog(
          last < size.offers
            ? {
                ...page,
                next: { ...observation, afterProductId: productIdOf(last), afterVariantId: variantIdOf(last) },
              }
            : page,
        );
      },
      media: () => decodeCatalog({ ...observation, kind: 'media' }),
      quantity: ({ selection }) =>
        decodeCatalog({
          ...observation,
          kind: 'quantified',
          quantityBasis: { divisible: false, step: '1', unitId, unitRuleRevision: 3 },
          selection: selectionOf(indexOf(selection.variantId)),
        }),
    }),
    Match.orElse(() => null),
  );

const MARKET_CATALOG = 'commerce.market-catalog' as const;

const marketTuple = (sellingLegalEntityId: string) => ({
  associationRef: {
    moduleId: MARKET_CATALOG,
    resourceId: 'association-1',
    resourceType: 'commerce.market-catalog.storefront-association' as const,
    tenantId,
  },
  associationRevision: 2,
  channel: 'B2C' as const,
  marketDefinitionRevisionRef: {
    moduleId: MARKET_CATALOG,
    resourceId: 'revision-1',
    resourceType: 'commerce.market-catalog.market-definition-revision' as const,
    tenantId,
  },
  marketRef: {
    moduleId: MARKET_CATALOG,
    resourceId: marketId,
    resourceType: 'commerce.market-catalog.market' as const,
    tenantId,
  },
  sellingLegalEntityRef: {
    moduleId: 'core.identity' as const,
    resourceId: sellingLegalEntityId,
    resourceType: 'core.identity.legal-entity' as const,
    tenantId,
  },
  supportedLocales: ['cs'],
});

const completenessEvidence = {
  observedAt: at,
  ownerRevision: 'markets:1',
  scope: { kind: 'EXACT_PREDICATE', predicateRef: 'market-resolution' },
};

/** What a Read of the wire asked, by field; only the fields the answers depend on are ever read. */
type WireBody = Readonly<Record<string, Schema.Json>>;
const decodeWireBody = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
const textOf = (body: WireBody, field: string): string =>
  Schema.decodeUnknownOption(Schema.String)(body[field]).pipe(Option.getOrElse(() => ''));
const textsOf = (body: WireBody, field: string): readonly string[] =>
  Schema.decodeUnknownOption(Schema.Array(Schema.String))(body[field]).pipe(Option.getOrElse(() => []));

/** The answer of a Read: it has to be what the owner's own response schema accepts, and nothing else is returned. */
const valid =
  (schema: Schema.Decoder<unknown>) =>
  (answer: Schema.Json): Schema.Json => {
    Schema.decodeUnknownSync(schema)(answer);
    return answer;
  };

const marketAnswer = (body: WireBody): Schema.Json =>
  valid(ResolveCommerceMarketResponseSchema)(
    body['explicitSelection'] === undefined
      ? {
          choices: [marketTuple(seller), marketTuple(id(8))],
          completenessEvidence,
          effectiveAt: at,
          evaluatedAt: at,
          nextApplicabilityBoundary: BOUND,
          outcome: 'MARKET_SELECTION_REQUIRED',
        }
      : {
          associationRevision: 2,
          completenessEvidence,
          effectiveAt: at,
          evaluatedAt: at,
          marketDefinitionRevisionRef: marketTuple(seller).marketDefinitionRevisionRef,
          nextApplicabilityBoundary: BOUND,
          outcome: 'MARKET_RESOLVED',
          selectedTuple: marketTuple(seller),
          selectionSource: 'EXPLICIT',
        },
  );

/** Assortment keeps one Product or Category in sixteen out of public use, so the equivalence has both answers to keep. */
const disclosedOutcome = (subject: string) => (subject.endsWith('0') ? 'NOT_DISCLOSED' : 'DISCLOSED');

const disclosureAnswer = (body: WireBody): Schema.Json => {
  const position = { generation: id(5), tenantId, validUntil: BOUND };
  const categoryId = textOf(body, 'categoryId');
  return valid(PublicationDisclosureResponseSchema)(
    textOf(body, 'kind') === 'category'
      ? { categoryId, kind: 'category', observedAt: at, outcome: disclosedOutcome(categoryId), position }
      : {
          kind: 'products',
          observedAt: at,
          position,
          products: textsOf(body, 'productIds').map((productId) => ({
            outcome: disclosedOutcome(productId),
            productId,
          })),
        },
  );
};

const registryAnswer = (body: WireBody): Schema.Json =>
  valid(CurrentStorefrontApplicationResponseSchema)({
    allowedChannels: ['B2C', 'B2B'],
    allowedOrigins: [],
    effectiveAt: textOf(body, 'effectiveAt'),
    effectiveInterval: { effectiveFrom: '2026-01-01T00:00:00.000Z' },
    lifecycle: 'ACTIVE',
    nextApplicabilityBoundary: BOUND,
    observedAt: at,
    outcome: 'CURRENT',
    ownerRevision: 'storefront-application:1',
    publicPublicationChannels: ['B2C'],
    requestedChannel: textOf(body, 'requestedChannel'),
    storefrontAppId: FEED_APPLICATION.storefrontAppId,
    storefrontApplicationId: FEED_APPLICATION.storefrontApplicationId,
    tenantId: textOf(body, 'tenantId'),
  });

const retentionAnswer = (body: WireBody): Schema.Json =>
  valid(RetentionClassificationResponseSchema)({
    observedAt: at,
    outcome: 'ANSWERED',
    scopes: textsOf(body, 'contentScopeRefs').map((contentScopeRef) => ({
      contentScopeRef,
      rule: {
        businessStartRef: 'record-created',
        controllerRef: seller,
        dispositionOutcome: 'RETAIN',
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        policyRef: 'policy',
        policyVersion: 1,
        retentionWindow: { durationDays: 365, kind: 'DURATION' },
        ruleRef: 'rule',
        ruleVersion: 1,
      },
      status: 'RULE_APPROVED',
    })),
  });

const DISCLOSURE_READ = 'publication-disclosure';
const PUBLIC_VALIDITY = { observedAt: at, validUntil: BOUND };

interface WireRead {
  readonly answer: (body: WireBody) => Schema.Json;
  readonly owner: string;
}

/** Every Read of the wire the builders make: its owner for the count, and the answer of its own schema. */
const WIRE_READS = {
  'catalog-tax-category': {
    answer: (body) => {
      const [question] = Schema.decodeUnknownSync(Schema.Tuple([Schema.Record(Schema.String, Schema.Json)]))(
        body['items'],
      );
      return valid(CatalogTaxCategoryResponseSchema)({
        items: [
          {
            category: 'STANDARD',
            factRef: 'commerce.catalog.attribute-value:tax:variant',
            factRevisionRef: 'commerce.catalog.attribute-value:tax:variant@2',
            observedAt: at,
            outcome: 'STATED',
            productId: textOf(question, 'productId'),
            variantId: textOf(question, 'variantId'),
          },
        ],
      });
    },
    owner: 'Catalog',
  },
  'current-storefront-application': { answer: registryAnswer, owner: 'Registry' },
  [DISCLOSURE_READ]: { answer: disclosureAnswer, owner: 'Assortment' },
  'public-gross-price': {
    answer: () =>
      valid(PublicGrossPriceResponseSchema)({
        items: [
          {
            ...PUBLIC_VALIDITY,
            currencyCode: 'CZK',
            grossAmount: '121.00',
            outcome: 'GROSS',
            ownerRevision: 'seller-vat-regime:2',
            vatRatePercent: '21',
          },
        ],
      }),
    owner: 'Tax',
  },
  'public-minimum-quantity': {
    answer: () =>
      valid(PublicMinimumQuantityResponseSchema)({
        ...PUBLIC_VALIDITY,
        amount: '1',
        outcome: 'PERMITTED',
        ownerRevision: 'quantity-rules:3',
      }),
    owner: 'CustomerContext',
  },
  'public-offer-price': {
    answer: () =>
      valid(PublicOfferPriceResponseSchema)({
        items: [
          {
            ...PUBLIC_VALIDITY,
            currencyCode: 'CZK',
            monetaryBoundary: 'PRE_TAX',
            netAmount: '100.00',
            outcome: 'PRICED',
            ownerRevision: 'price:4',
          },
        ],
      }),
    owner: 'Pricing',
  },
  'publication-availability': {
    answer: () =>
      valid(PublicationAvailabilityResponseSchema)({
        ...PUBLIC_VALIDITY,
        outcome: 'AVAILABLE',
        reason: 'STOCK_COVERS_QUANTITY',
      }),
    owner: 'Availability',
  },
  'resolve-commerce-market': { answer: marketAnswer, owner: 'Market' },
  'retention-classification': { answer: retentionAnswer, owner: 'Privacy' },
  'storefront-dispatch-time': {
    answer: () =>
      valid(StorefrontDispatchTimeResponseSchema)({ dispatchDays: 1, outcome: 'STATED', statedFor: 'STOREFRONT' }),
    owner: 'Registry',
  },
} satisfies Readonly<Record<string, WireRead>>;

const wireReadOf = (path: string): WireRead | undefined =>
  Object.entries(WIRE_READS).find(([name]) => name === path)?.[1];

export interface Owners {
  readonly acquire: OwnerCallAcquirer;
  readonly catalogAsk: CatalogSourceAsk;
  readonly fetch: typeof globalThis.fetch;
  readonly tally: Tally;
}

const acquireOwnerCall: OwnerCallAcquirer = () =>
  Effect.succeed({
    apiBaseUrl: 'https://owner.test/api',
    authorization: 'Bearer test' as const,
    compositionRevision: 'composition',
    expiresAt: 0,
  });

/** Counting doubles of the wire Reads and of the Catalog's one governed Read. */
const wireDouble =
  (tally: Tally): typeof globalThis.fetch =>
  async (input, init) => {
    const request = new Request(input, init);
    const body = decodeWireBody(await request.json());
    const path = new URL(request.url).pathname.split('/').at(-1) ?? '';
    const read = wireReadOf(path);
    if (read === undefined) {
      throw new Error(`the harness has no answer for the Read ${path}`);
    }
    const kind = textOf(body, 'kind');
    const disclosure = path === DISCLOSURE_READ;
    tally.add(disclosure ? `${read.owner}.${path}.${kind}` : `${read.owner}.${path}`);
    if (disclosure && kind === 'products') {
      tally.add('Assortment.products-asked', textsOf(body, 'productIds').length);
    }
    return Response.json(read.answer(body));
  };

export const countingOwners = (size: WorldSize, tally = new Tally()): Owners => {
  const catalogAsk: CatalogSourceAsk = (request) =>
    Effect.sync(() => {
      tally.add(`Catalog.${request.kind}`);
      const answer = catalogAnswer(size, request);
      if (answer === null) {
        throw new Error(`the harness has no Catalog answer for ${request.kind}`);
      }
      return answer;
    });
  return { acquire: acquireOwnerCall, catalogAsk, fetch: wireDouble(tally), tally };
};

const language = (tag: string) => LanguageTagSchema.make(tag);
const route = Schema.decodeUnknownSync(RouteTargetSchema);
const evidenceOf = (owner: OwnerEvidence['owner'], reference: string): OwnerEvidence => ({
  ...testEvidence(owner),
  reference,
  validUntil: DateTime.makeUnsafe(BOUND),
});

export interface SitemapRoute {
  readonly language: string;
  readonly route: RouteTarget;
  readonly url: string;
}

/** Every route of the sitemap in every language, with the public address the address owner states for it. */
export const sitemapRoutes = (size: WorldSize): readonly SitemapRoute[] =>
  size.languages.flatMap((tag) => {
    const prefix = tag === 'cs' ? '' : `/${tag}`;
    return [
      ...Array.from({ length: size.products }, (_unused, index) => ({
        language: tag,
        route: route({ _tag: 'ProductRoute', productId: productIdOf(index + 1) }),
        url: `https://obchod.cz${prefix}/p/${String(index + 1)}`,
      })),
      ...Array.from({ length: size.categories }, (_unused, index) => ({
        language: tag,
        route: route({ _tag: 'ProductCategoryRoute', categoryId: categoryIdOf(index + 1) }),
        url: `https://obchod.cz${prefix}/k/${String(index + 1)}`,
      })),
      ...Array.from({ length: size.content }, (_unused, index) => ({
        language: tag,
        route: route({
          _tag: 'ContentRoute',
          contentId: contentIdOf(index + 1),
          pageUse: 'terms',
          scope: { _tag: 'TenantContentScope' },
        }),
        url: `https://obchod.cz${prefix}/c/${String(index + 1)}`,
      })),
    ];
  });

const addressValue = (item: SitemapRoute) => ({
  language: language(item.language),
  revision: unbranded(1),
  route: item.route,
  url: PublicHttpsUrlSchema.make(item.url),
});

/** The owner of every address statement of the harness. */
const ADDRESSES = 'STOREFRONT_ADDRESSES';

const keyOf = (item: { readonly language: string; readonly route: RouteTarget }) =>
  itemIdentityKey({ _tag: 'RouteItem', language: language(item.language), route: item.route });

/**
 * The address owner as a D27 service-interface double: the OntOS Registry address Reads do not exist yet, so nothing
 * here is an owner adapter. It states every address it is asked for and counts each question.
 */
const addressOwner = (size: WorldSize, tally: Tally) => {
  const routes = sitemapRoutes(size);
  const byKey = new Map(routes.map((item) => [keyOf(item), item]));
  const PAGE = 100;
  return Layer.succeed(SiteScopesPort, {
    addressInventory: (_application, _scope, cursor) =>
      Effect.sync(() => {
        tally.add('Address.addressInventory');
        const from = cursor === undefined ? 0 : Number(cursor.slice('page-'.length));
        const items = routes.slice(from, from + PAGE).map(addressValue);
        const evidence = evidenceOf(ADDRESSES, `inventory-${String(from)}`);
        return from + PAGE < routes.length
          ? ({
              _tag: 'MorePages',
              evidence,
              items,
              next: OpaqueCursorSchema.make(`page-${String(from + PAGE)}`),
            } as const)
          : ({
              _tag: 'FinalPage',
              completeness: { _tag: 'SetComplete', evidence: evidenceOf(ADDRESSES, 'inventory-complete') },
              evidence,
              items,
            } as const);
      }),
    canonicalAddress: (_application, target, tag) =>
      Effect.sync(() => {
        tally.add('Address.canonicalAddress');
        const found = byKey.get(keyOf({ language: tag, route: target }));
        return found === undefined
          ? ({
              _tag: 'Absent',
              evidence: evidenceOf(ADDRESSES, 'absent'),
              reason: 'NOT_FOUND',
            } as const)
          : ({
              _tag: 'Usable',
              evidence: evidenceOf(ADDRESSES, `resolve-${keyOf(found)}`),
              value: addressValue(found),
            } as const);
      }),
    confirmLanguage: (_application, tag) =>
      Effect.sync(() => {
        tally.add('Address.confirmLanguage');
        return {
          _tag: 'Usable',
          evidence: evidenceOf(ADDRESSES, 'language'),
          value: { dimension: 'LANGUAGE', verifiedValue: tag },
        } as const;
      }),
    confirmSiteScope: (_application, siteArea) =>
      Effect.sync(() => {
        tally.add('Address.confirmSiteScope');
        return {
          _tag: 'Usable',
          evidence: evidenceOf(ADDRESSES, 'scope'),
          value: { dimension: 'SITE_SCOPE', verifiedValue: canonicalKey(siteArea.host, siteArea.pathPrefix) },
        } as const;
      }),
    offerAddress: (request, tag) =>
      Effect.sync(() => {
        tally.add('Address.offerAddress');
        return {
          _tag: 'Usable',
          evidence: evidenceOf(ADDRESSES, `offer-${request.selection.variantId}`),
          value: {
            answeredFor: request,
            fact: {
              language: tag,
              revision: unbranded(1),
              url: PublicHttpsUrlSchema.make(`https://obchod.cz/p/${request.selection.variantId}`),
            },
          },
        } as const;
      }),
    siteScopes: () =>
      Effect.sync(() => {
        tally.add('Address.siteScopes');
        return {
          _tag: 'Usable',
          evidence: evidenceOf(ADDRESSES, 'scopes'),
          value: [
            {
              host: unbranded('obchod.cz'),
              languages: unbranded(size.languages),
              pathPrefix: unbranded('/'),
            },
          ],
        } as const;
      }),
  });
};

/** Content: each port method is exactly one Read of the owner, so the port is the counting point. */
const contentOwner = (size: WorldSize, tally: Tally) => {
  const pages = size.languages.flatMap((tag) =>
    Array.from({ length: size.content }, (_unused, index) => ({
      language: language(tag),
      route: route({
        _tag: 'ContentRoute',
        contentId: contentIdOf(index + 1),
        pageUse: 'terms',
        scope: { _tag: 'TenantContentScope' },
      }),
    })),
  );
  return Layer.mergeAll(
    Layer.succeed(ContentSelectionPort, {
      publishedContent: () =>
        Effect.sync(() => {
          tally.add('Content.published-content-set');
          return {
            _tag: 'FinalPage',
            completeness: { _tag: 'SetComplete', evidence: evidenceOf('CONTENT', 'set-complete') },
            evidence: evidenceOf('CONTENT', 'set'),
            items: pages,
          } as const;
        }),
    }),
    Layer.succeed(SitemapContentReadPort, {
      publishedRead: (_application, _channel, target, tag) =>
        Effect.sync(() => {
          tally.add('Content.published-content');
          return {
            _tag: 'Usable',
            evidence: evidenceOf('CONTENT', `read-${keyOf({ language: tag, route: target })}`),
            value: 'READABLE',
          } as const;
        }),
    }),
    Layer.succeed(OfferTextPort, {
      approvedText: () =>
        Effect.sync(() => {
          tally.add('Content.published-content');
          return {
            _tag: 'Absent',
            evidence: evidenceOf('CONTENT', 'no-feed-text'),
            reason: 'NOT_FOUND',
          } as const;
        }),
    }),
  );
};

/** Counts what the unbound owner dates are asked; no owner states one. */
const countingChangePort = (tally: Tally) =>
  Layer.effect(
    SitemapChangePort,
    Effect.gen(function* counting() {
      const quiet = yield* SitemapChangePort.pipe(Effect.provide(sitemapChangePort()));
      return {
        lastSignificantChange: (...args: Parameters<typeof quiet.lastSignificantChange>) =>
          Effect.suspend(() => {
            tally.add('ChangeDates.lastSignificantChange');
            return quiet.lastSignificantChange(...args);
          }),
      };
    }),
  );

const feedEntries: readonly ConfigurationEntryRow[] = [
  {
    kind: 'CATEGORY_MAPPING',
    subjectKey: categoryIdOf(1),
    value: { appliesTo: 'DIRECT', recipientCategory: 'Heureka.cz | Elektronika' },
  },
  {
    kind: 'CATEGORY_LIST',
    subjectKey: 'RECIPIENT',
    value: { asOf: '2026-12-01', categories: ['Heureka.cz | Elektronika'], source: 'test recipient list' },
  },
];

/** What the operator states: the Tenant's record Controller and where the public media is served. */
const statedConfiguration = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    ONTOS_CORE_MEDIA_PUBLIC_BASE_URL: 'https://obchod.cz/api',
    [RECORD_CONTROLLERS_VARIABLE]: JSON.stringify([{ legalEntityId: seller, tenantId }]),
  }),
);

/** Every input of both builders, over the real owner adapters and the counting doubles. */
const builderInputs = (owners: Owners, size: WorldSize) =>
  Layer.unwrap(
    Effect.gen(function* inputs() {
      const configuration = yield* feedConfigurationOf('HEUREKA', feedEntries).pipe(Effect.orDie);
      return Layer.mergeAll(
        catalogOwnerPortsWith(owners.catalogAsk),
        catalogPublicMediaWith(owners.catalogAsk),
        availabilityPortWith(owners.acquire),
        minimumQuantityPortWith(owners.catalogAsk, owners.acquire),
        publicPricePortWith(owners.catalogAsk, owners.acquire),
        dispatchPortWith(owners.acquire),
        disclosurePortWith(owners.acquire),
        storefrontContextPortWith(owners.acquire),
        retentionRulesPortWith(owners.acquire),
        addressOwner(size, owners.tally),
        contentOwner(size, owners.tally),
        countingChangePort(owners.tally),
        sitemapLocationPort(),
        Digest.layerWebCrypto,
        Layer.succeed(FeedStatePort, {
          configuration: () => Effect.succeed(configuration),
          heldOfferKeys: () => Effect.succeed([]),
          heldOfferKeysOutside: () => Effect.succeed([]),
        }),
      );
    }),
  ).pipe(Layer.provide(statedConfiguration));

export const FEED_COMMERCIAL = { currency: 'CZK', marketId, sellingLegalEntityId: seller } as const;

/** The Heureka feed takes Czech only; a feed is one language, so a second language is a second build of equal counts. */
export const feedOf = (tag: string) =>
  feedContext({ application: FEED_APPLICATION, commercial: FEED_COMMERCIAL, language: tag });
export const sitemapOf = () => sitemapContext({ application: FEED_APPLICATION });

export interface Measured {
  readonly outcome: BuildOutcome;
  readonly tally: Tally;
}

/** How the build is run: as the worker runs it (`outputBuildersOver`), or on the builders as they were before #2244. */
const ModeSchema = Schema.Literals(['bare', 'worker']);
export type Mode = typeof ModeSchema.Type;

type Services = Parameters<typeof outputBuildersOver>[0];

/** The builders as they were: no scope of the build keeps an answer, and nothing is asked ahead. */
const bareBuilders = (services: Services) => {
  const unprepared = Context.add(services, DisclosurePrefetch, () => Effect.void);
  return outputBuildersByContext({
    FeedContext: feedOutputBuilder(unprepared),
    SitemapContext: sitemapOutputBuilder(unprepared),
  });
};

/**
 * One build of one target, in the delivery of the revision builder, over the real owner adapters; the result is what was
 * built and what every owner was asked, call by call.
 */
export const measureBuild = (size: WorldSize, context: FeedContext | SitemapContext, mode: Mode = 'worker') =>
  Effect.gen(function* measure() {
    yield* TestClock.setTime(Date.parse(NOW));
    const owners = countingOwners(size);
    const services = yield* Layer.build(builderInputs(owners, size));
    const retention = yield* Effect.service(RetentionRulesPort).pipe(Effect.provideContext(services));
    const worker = yield* Layer.build(
      RetentionEvaluatedBuildersLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(OutputBuilders, mode === 'bare' ? bareBuilders(services) : outputBuildersOver(services)),
            Layer.succeed(RetentionRulesPort, retention),
          ),
        ),
      ),
    );
    const builders = Context.get(worker, OutputBuilders);
    const outcome = yield* builders
      .build({ ...buildRequestFor(context), tenantId: PublicationTenantIdSchema.make(delivery.tenantId) })
      .pipe(
        Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
        Effect.provide(statedConfiguration),
        Effect.provideService(FetchHttpClient.Fetch, owners.fetch),
      );
    return { outcome, tally: owners.tally } satisfies Measured;
  }).pipe(Effect.scoped);

/**
 * What the owners are asked to confirm the declared context once, as the worker does before and after a build. `confirm`
 * is the one verification the worker runs, so the count is the worker's.
 */
export const measureVerification = (
  size: WorldSize,
  context: FeedContext | SitemapContext,
  confirm: (
    context: FeedContext | SitemapContext,
  ) => Effect.Effect<unknown, unknown, StorefrontContextPort | SiteScopesPort>,
  times = 2,
) =>
  Effect.gen(function* verify() {
    yield* TestClock.setTime(Date.parse(NOW));
    const owners = countingOwners(size);
    const services = yield* Layer.build(builderInputs(owners, size));
    yield* Effect.forEach(Array.from({ length: times }), () => confirm(context), { discard: true }).pipe(
      Effect.provideContext(services),
      Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
      Effect.provideService(FetchHttpClient.Fetch, owners.fetch),
    );
    return owners.tally;
  }).pipe(Effect.scoped);
