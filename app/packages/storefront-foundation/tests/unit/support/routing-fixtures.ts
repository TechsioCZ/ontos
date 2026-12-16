import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import type { StorefrontProductsDetailResponse } from '@app/commerce-storefront-api-contracts/products';
import { StorefrontContentSchema } from '@app/commerce-storefront-api-contracts/product-content';
import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import type { ContentRef } from '@app/content-contracts/resources/content';
import type { ContentScope } from '@app/content-contracts/scope';
import type { ProductCategoryRef } from '@app/content-contracts/subject';
import type { ContentUse } from '@app/content-contracts/use';
import { ContentFacts, DisclosureGate, CategoryFacts, ProductFacts } from '@app/storefront-foundation/resolution';
import type {
  ContentFactsAnswer,
  ContentFactsQuery,
  CategoryFactsQuery,
  DisclosureQuery,
  OwnerAnswer,
  OwnerFactsError,
  OwnerVerdict,
  ProductFactsQuery,
  PublicProductCategory,
} from '@app/storefront-foundation/resolution';
import { StorefrontApplicationIdentitySchema, StorefrontRequestContextSchema } from '@app/storefront-url-contracts';
import type { StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { honestContentAnswer } from '@app/storefront-foundation/testing';
import { Effect, Layer, Schema } from 'effect';

export const tenantId = '0198c000-0000-7000-8000-000000000001';
export const otherTenantId = '0198c000-0000-7000-8000-0000000000ff';
export const uuid = (n: number): string => `0198c000-0000-7000-8000-${String(n).padStart(12, '0')}`;

export const application = Schema.decodeUnknownSync(StorefrontApplicationIdentitySchema)({
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: uuid(3),
  tenantId,
});
/** A second application of the same Tenant. */
export const secondApplication = Schema.decodeUnknownSync(StorefrontApplicationIdentitySchema)({
  storefrontAppId: 'second-shop',
  storefrontApplicationId: uuid(4),
  tenantId,
});

export const requestContext = (
  over: {
    readonly app?: typeof application;
    readonly language?: string;
    readonly market?: typeof StorefrontRequestContextSchema.Encoded.market;
  } = {},
) => {
  const base = {
    application: over.app ?? application,
    channel: 'B2C',
    host: 'shop.example.test',
    language: over.language ?? 'cs',
  };
  return Schema.decodeUnknownSync(StorefrontRequestContextSchema)(
    over.market === undefined ? base : { ...base, market: over.market },
  );
};

const catalogModule = 'commerce.catalog';

export const productRef = (n: number, tenant = tenantId): ProductRef => ({
  moduleId: catalogModule,
  resourceId: uuid(n),
  resourceType: 'commerce.catalog.product',
  tenantId: tenant,
});
export const variantRef = (n: number, tenant = tenantId): VariantRef => ({
  moduleId: catalogModule,
  resourceId: uuid(n),
  resourceType: 'commerce.catalog.variant',
  tenantId: tenant,
});
export const categoryRef = (n: number, tenant = tenantId): ProductCategoryRef => ({
  moduleId: catalogModule,
  resourceId: uuid(n),
  resourceType: 'commerce.catalog.product-category',
  tenantId: tenant,
});
export const contentRef = (n: number, tenant = tenantId): ContentRef => ({
  moduleId: 'commerce.content',
  resourceId: uuid(n),
  resourceType: 'commerce.content.content',
  tenantId: tenant,
});

export const tenantScope: ContentScope = { kind: 'TENANT' };
export const channelScope: ContentScope = { channel: 'B2C', kind: 'CHANNEL' };
export const storefrontScope = (storefrontAppId = application.storefrontAppId): ContentScope => ({
  channel: 'B2C',
  kind: 'STOREFRONT',
  storefrontAppId,
});

export const productTarget = (n: number): Extract<StorefrontRouteTarget, { kind: 'PRODUCT' }> => ({
  kind: 'PRODUCT',
  productRef: productRef(n),
});
export const categoryTarget = (n: number): Extract<StorefrontRouteTarget, { kind: 'PRODUCT_CATEGORY' }> => ({
  categoryRef: categoryRef(n),
  kind: 'PRODUCT_CATEGORY',
});
export const aboutUs: ContentUse = { useKey: 'about-us' };
export const contentTarget = (
  n: number,
  pageUse: ContentUse = aboutUs,
  scope: ContentScope = tenantScope,
): Extract<StorefrontRouteTarget, { kind: 'CONTENT' }> => ({
  contentRef: contentRef(n),
  kind: 'CONTENT',
  pageUse,
  scope,
});
export const homepageTarget = { kind: 'HOMEPAGE' } as const;

const provenance = {
  product: 'commerce.catalog.api.customer-product-detail',
  visibility: 'commerce.assortment.api.storefront-product-visibility',
} as const;

/** What D24 answers for a Product: its own id and the ids of its active Variants. */
export const detail = (
  n: number,
  variants: readonly number[],
  over: Partial<StorefrontProductsDetailResponse> = {},
): StorefrontProductsDetailResponse => ({
  channel: 'B2C',
  locale: 'cs-CZ',
  name: 'Aku vrtačka',
  notices: [],
  productId: uuid(n),
  provenance,
  variants: variants.map((variant) => ({ variantId: uuid(variant) })),
  visibilityContext: 'PUBLIC',
  ...over,
});

export const content = (n: number, over: Partial<StorefrontContent> = {}): StorefrontContent =>
  Schema.decodeUnknownSync(StorefrontContentSchema)({
    blocks: [],
    changePosition: 7,
    contentId: uuid(n),
    dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
    kind: 'PAGE',
    language: 'cs',
    revisionId: uuid(500 + n),
    title: 'O nás',
    useKey: aboutUs.useKey,
    variantId: uuid(600 + n),
    ...over,
  });

export const disclosed = <Facts>(facts: Facts): OwnerAnswer<Facts> => ({ facts, outcome: 'DISCLOSED' });

/** What a Category owner discloses: its own id, the language of the name, and the name. */
export const categoryAnswer = (n: number, over: Partial<PublicProductCategory> = {}) =>
  disclosed<PublicProductCategory>({ categoryId: uuid(n), language: 'cs', name: 'Nářadí', ...over });

/** What a Content owner discloses, naming the scope it answered for. An honest owner names the scope it was asked for. */
export const servedFrom = (facts: StorefrontContent, servedScope: ContentScope): ContentFactsAnswer => ({
  facts,
  outcome: 'DISCLOSED',
  servedScope,
});

export const refused = <Outcome extends string>(outcome: Outcome) => ({ outcome }) as const;

/** The owner ports with every ask recorded; each answers by the function it is given. */
export interface RecordedOwners {
  readonly calls: {
    readonly category: CategoryFactsQuery[];
    /** One entry per ask whether a public Category read exists at all. */
    readonly categoryPublicRead: string[];
    readonly content: ContentFactsQuery[];
    readonly gate: DisclosureQuery[];
    readonly product: ProductFactsQuery[];
  };
  readonly layer: Layer.Layer<ContentFacts | CategoryFacts | DisclosureGate | ProductFacts>;
}

type Reply<Value, Query> =
  | Effect.Effect<Value, OwnerFactsError>
  | ((query: Query) => Effect.Effect<Value, OwnerFactsError>);

const answer = <Value, Query>(reply: Reply<Value, Query> | undefined, query: Query, otherwise: Value) => {
  if (reply === undefined) {
    return Effect.succeed(otherwise);
  }
  return Effect.isEffect(reply) ? reply : reply(query);
};

export const recordedOwners = (
  replies: {
    readonly category?: Reply<OwnerAnswer<PublicProductCategory>, CategoryFactsQuery>;
    /** Whether a public Category read exists; it does unless this fails. */
    readonly categoryPublicRead?: Effect.Effect<void, OwnerFactsError>;
    /** A plain answer is made by an honest owner that names the scope it was asked for; a lying one names its own. */
    readonly content?: Reply<ContentFactsAnswer | OwnerAnswer<StorefrontContent>, ContentFactsQuery>;
    readonly gate?: Reply<OwnerVerdict, DisclosureQuery>;
    readonly product?: Reply<OwnerAnswer<StorefrontProductsDetailResponse>, ProductFactsQuery>;
  } = {},
): RecordedOwners => {
  const calls: RecordedOwners['calls'] = { category: [], categoryPublicRead: [], content: [], gate: [], product: [] };
  const hidden = { outcome: 'NOT_DISCLOSED' } as const;
  const layer = Layer.mergeAll(
    Layer.succeed(DisclosureGate, {
      check: (query) => {
        calls.gate.push(query);
        return answer(replies.gate, query, hidden);
      },
    }),
    Layer.succeed(ProductFacts, {
      read: (query) => {
        calls.product.push(query);
        return answer(replies.product, query, hidden);
      },
    }),
    Layer.succeed(ContentFacts, {
      read: (query) => {
        calls.content.push(query);
        return answer(replies.content, query, hidden).pipe(
          Effect.map((reply) => honestContentAnswer(reply, query.scope)),
        );
      },
    }),
    Layer.succeed(CategoryFacts, {
      publicRead: Effect.suspend(() => {
        calls.categoryPublicRead.push('asked');
        return replies.categoryPublicRead ?? Effect.void;
      }),
      read: (query) => {
        calls.category.push(query);
        return answer(replies.category, query, hidden);
      },
    }),
  );
  return { calls, layer };
};

export const open = Effect.succeed({ outcome: 'DISCLOSED' } as const);
