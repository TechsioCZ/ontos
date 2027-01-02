// The concrete variants staff choose from: each real variant of a product, or the product itself where it has none.
import type { HomepageSectionVariantRef } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import { HomepageSectionVariantSummarySchema } from '@app/merchandise-storefront-contracts/homepage-sections/management';
import type {
  HomepageSectionVariantSummary,
  HomepageSectionVariantsRequest,
} from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { readSearchQuery } from '@app/merchandise-storefront-contracts/search-text';
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { products, productVariants } from '../../../database/schema.ts';
import { containsAll } from '../../merchandise-queries.ts';
import { query, whereScope } from '../../merchandise-store.ts';
import type { MerchandiseDb, MerchandiseStoreFailure, StoreScope } from '../../merchandise-store.ts';
import { present } from './sections.ts';

const DEFAULT_LIMIT = 20;
const decodeSummaries = Schema.decodeUnknownEffect(Schema.Array(HomepageSectionVariantSummarySchema));

/** The document fields of a variant and of its product have no columns. */
const imageSrc = sql<string | null>`coalesce(nullif(${productVariants.document}->>'imageSrc', ''),
  nullif(${products.document}->'images'->>0, ''), nullif(${products.document}->>'imageSrc', ''))`;
const parameters = sql<unknown>`coalesce(
  case when ${productVariants.variantId} is null then ${products.document}->'parameters'
    else ${productVariants.document}->'parameters' end, '[]'::jsonb)`;
const variantCode = sql<string>`coalesce(${productVariants.sku}, ${products.sku})`;

interface Selected {
  readonly limit?: number;
  readonly order: readonly SQL[];
  readonly where: SQL | undefined;
}

const summaries = Effect.fn('HomepageSectionStore.variantSummaries')(function* summaries(
  db: MerchandiseDb,
  scope: StoreScope,
  { limit, order, where }: Selected,
): Effect.fn.Return<readonly HomepageSectionVariantSummary[], MerchandiseStoreFailure> {
  const selected = db
    .select({
      imageSrc,
      parameters,
      productId: products.id,
      productName: products.name,
      variantCode,
      variantId: productVariants.variantId,
      variantName: productVariants.name,
    })
    .from(products)
    .leftJoin(
      productVariants,
      and(
        eq(productVariants.tenantId, products.tenantId),
        eq(productVariants.legalEntityId, products.legalEntityId),
        eq(productVariants.productId, products.id),
        isNotNull(productVariants.variantId),
      ),
    )
    .where(and(whereScope(products, scope), eq(products.archived, false), where))
    .orderBy(...order, asc(products.nameKey), asc(products.id), asc(productVariants.position));
  const rows = yield* query(limit === undefined ? selected : selected.limit(limit), 'Variants could not be read');
  return yield* query(
    decodeSummaries(
      rows.map(({ productId, variantId, ...row }) =>
        present({ ...row, variant: { productId, variantId: variantId ?? productId } }),
      ),
    ),
    'Stored variants do not decode',
  );
});

const keyOf = ({ productId, variantId }: HomepageSectionVariantRef) => `${productId}\n${variantId}`;

/** What staff tell these variants apart by; a variant no longer in the catalogue is left out. */
export const loadHomepageSectionVariants = Effect.fn('HomepageSectionStore.loadVariants')(
  function* loadHomepageSectionVariants(
    db: MerchandiseDb,
    scope: StoreScope,
    variants: readonly HomepageSectionVariantRef[],
  ): Effect.fn.Return<readonly HomepageSectionVariantSummary[], MerchandiseStoreFailure> {
    if (variants.length === 0) {
      return [];
    }
    const asked = new Set(variants.map(keyOf));
    const found = yield* summaries(db, scope, {
      order: [],
      where: inArray(products.id, [...new Set(variants.map(({ productId }) => productId))]),
    });
    return found.filter(({ variant }) => asked.has(keyOf(variant)));
  },
);

/** Variants whose texts hold every word of the query, as the shop's own search reads them; an exact code comes first. */
export const findHomepageSectionVariants = Effect.fn('HomepageSectionStore.findVariants')(
  function* findHomepageSectionVariants(
    db: MerchandiseDb,
    scope: StoreScope,
    { limit = DEFAULT_LIMIT, query: typed }: HomepageSectionVariantsRequest,
  ): Effect.fn.Return<readonly HomepageSectionVariantSummary[], MerchandiseStoreFailure> {
    const { literal, words } = readSearchQuery(typed);
    if (words.length === 0) {
      return [];
    }
    const text = sql`(${products.storefrontText} || ' ' || coalesce(${productVariants.storefrontText}, ''))`;
    return yield* summaries(db, scope, {
      limit,
      order: [sql`lower(trim(${variantCode})) <> ${literal}`],
      where: and(...containsAll(text, words)),
    });
  },
);
