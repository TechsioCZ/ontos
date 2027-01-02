// Merchandise storage: one row per product, variant, price tier, category, stock movement and order, each keyed by
// tenant + legal entity and guarded by row-level security. `catalog_heads` holds the per-company revision every
// write bumps (optimistic concurrency + write serialization), the homepage selection and the AI approval slice.
// Products and variants keep their full encoded document in `document`; the columns beside it are the queryable
// projection (filters, sort, paging, indicators) written from the same value in the same statement.
import { tenantLegalEntityRlsPolicies } from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const merchandiseSchema = pgSchema('demo_merchandise');

const scopeColumns = {
  legalEntityId: uuid('legal_entity_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
};
const minor = (name: string) => bigint(name, { mode: 'number' });
const ordinal = () => bigint('ordinal', { mode: 'number' }).generatedByDefaultAsIdentity();

export const catalogHeads = merchandiseSchema.table.withRLS(
  'catalog_heads',
  {
    ...scopeColumns,
    aiChanges: jsonb('ai_changes'),
    storefrontCatalogSettings: jsonb('storefront_catalog_settings')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    /** Durable task import checkpoint; unfinished catalogs are not published through ordinary reads/writes. */
    bootstrapCheckpoint: jsonb('bootstrap_checkpoint'),
    homepageFeaturedProductIds: text('homepage_featured_product_ids')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    /**
     * By order series (`OBJ-2027-`): no number up to this one is given out, because ABRA already holds it from before a
     * restore or from another copy of this database. Written by `scripts/zerops/order-number-floor.mts`; a trigger lets
     * a floor only rise.
     */
    orderNumberFloors: jsonb('order_number_floors')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    revision: integer('revision').default(0).notNull(),
    /**
     * The company's VAT rates as last read from Tax (`CompanyTaxRates`): the book with its effective periods and the
     * rates the stored gross prices were computed with. Null until the first sync; then nothing is sellable.
     */
    taxRates: jsonb('tax_rates'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId] }),
    check('demo_merchandise_head_revision_nonnegative', sql`${table.revision} >= 0`),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_head_scope', table.tenantId, table.legalEntityId),
  ],
);

export const products = merchandiseSchema.table.withRLS(
  'products',
  {
    ...scopeColumns,
    active: boolean('active').notNull(),
    archived: boolean('archived').notNull(),
    availability: text('availability').notNull(),
    category: text('category').notNull(),
    categoryId: text('category_id'),
    categoryPathIds: text('category_path_ids')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    currentPriceMinor: minor('current_price_minor').notNull(),
    document: jsonb('document').notNull(),
    featuredPosition: doublePrecision('featured_position'),
    grossPriceMinor: minor('gross_price_minor'),
    hasPhoto: boolean('has_photo').notNull(),
    id: text('id').notNull(),
    isAction: boolean('is_action').notNull(),
    isNew: boolean('is_new').notNull(),
    isRecommended: boolean('is_recommended').notNull(),
    isSale: boolean('is_sale').notNull(),
    lowStock: boolean('low_stock').notNull(),
    name: text('name').notNull(),
    /** Name folded like storefront search (no diacritics, lower case) for relevance ranking. */
    nameKey: text('name_key').notNull(),
    ordinal: ordinal(),
    published: boolean('published').notNull(),
    /** Folded name, SKU, short description, parameters and variant texts; every search word must occur. */
    searchText: text('search_text').notNull(),
    sku: text('sku').notNull(),
    skuKey: text('sku_key').notNull(),
    slug: text('slug'),
    sourceGroupId: text('source_group_id'),
    stockOnHand: doublePrecision('stock_on_hand').notNull(),
    stockValueMinor: minor('stock_value_minor').notNull(),
    /** The product's own texts as the storefront search compares them; every write derives it in PostgreSQL. */
    storefrontText: text('storefront_text')
      .generatedAlwaysAs(
        sql`"demo_merchandise"."storefront_search_text"("document", "sku", "document"->>'shortDescription')`,
      )
      .notNull(),
    /** The product's VAT classification (`document.taxClassificationCode`); Tax holds its rate. */
    taxClassificationCode: text('tax_classification_code').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    check(
      'demo_merchandise_product_tax_classification',
      sql`${table.taxClassificationCode} in ('cz.vat.standard', 'cz.vat.reduced')`,
    ),
    index('demo_merchandise_products_tax_classification').on(
      table.tenantId,
      table.legalEntityId,
      table.taxClassificationCode,
    ),
    uniqueIndex('demo_merchandise_products_sku').on(table.tenantId, table.legalEntityId, table.skuKey),
    index('demo_merchandise_products_ordinal').on(table.tenantId, table.legalEntityId, table.ordinal),
    index('demo_merchandise_products_featured')
      .on(table.tenantId, table.legalEntityId, table.featuredPosition, table.ordinal, table.id)
      .where(
        sql`${table.featuredPosition} is not null and ${table.archived} = false and ${table.active} = true and ${table.published} = true`,
      ),
    index('demo_merchandise_products_slug').on(table.tenantId, table.legalEntityId, table.slug),
    index('demo_merchandise_products_category').on(table.tenantId, table.legalEntityId, table.categoryId),
    index('demo_merchandise_products_category_path').using('gin', table.categoryPathIds),
    index('demo_merchandise_products_price').on(table.tenantId, table.legalEntityId, table.grossPriceMinor),
    // Every staff read probes for prices stored without their gross (missingGrossPricesExist); there are almost never
    // any, so the probe reads this partial index instead of every product of the company.
    index('demo_merchandise_products_gross_missing')
      .on(table.tenantId, table.legalEntityId, table.id)
      .where(sql`${table.grossPriceMinor} is null`),
    // The staff list's Symmy filter reads the products the Symmy import marked (importedVia lives in the document).
    index('demo_merchandise_products_symmy_ordinal')
      .on(table.tenantId, table.legalEntityId, table.ordinal)
      .where(sql`${table.document}->>'importedVia' = 'symmy'`),
    // Storefront listings leave out the few source variants the import marks as no main product.
    index('demo_merchandise_products_orphan')
      .on(table.tenantId, table.legalEntityId, table.id)
      .where(sql`${table.document}->>'sourceBaseProduct' = 'false'`),
    check('demo_merchandise_product_document_object', sql`jsonb_typeof(${table.document}) = 'object'`),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_product_scope', table.tenantId, table.legalEntityId),
  ],
);

export const productVariants = merchandiseSchema.table.withRLS(
  'product_variants',
  {
    ...scopeColumns,
    active: boolean('active').notNull(),
    document: jsonb('document').notNull(),
    /** Gross unit price the storefront shows (first tier, else net + VAT); null for informational variants. */
    grossPriceMinor: minor('gross_price_minor'),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    priceMinor: minor('price_minor'),
    productId: text('product_id').notNull(),
    sku: text('sku'),
    stockOnHand: doublePrecision('stock_on_hand').notNull(),
    /** The variant's own texts as the storefront search compares them; without the SKU its product lends it. */
    storefrontText: text('storefront_text')
      .generatedAlwaysAs(
        sql`"demo_merchandise"."storefront_search_text"("document", "document"->>'sku', "document"->>'attributes')`,
      )
      .notNull(),
    /** Sales unit (variant unit, source unit, else the product unit). */
    unit: text('unit').notNull(),
    /** Null for informational variants (name/attributes only, not sellable). */
    variantId: text('variant_id'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.productId, table.position] }),
    // Both product imports and native lookups resolve a card SKU to its parent within this company.
    index('demo_merchandise_variants_sku').on(
      table.tenantId,
      table.legalEntityId,
      sql`lower(trim(${table.sku}))`,
      table.productId,
    ),
    index('demo_merchandise_variants_id').on(table.tenantId, table.legalEntityId, table.productId, table.variantId),
    // The staff read's missing-gross probe reads this partial index instead of every variant of the company.
    index('demo_merchandise_variants_gross_missing')
      .on(table.tenantId, table.legalEntityId, table.productId, table.position)
      .where(sql`${table.grossPriceMinor} is null and ${table.priceMinor} is not null`),
    check('demo_merchandise_variant_document_object', sql`jsonb_typeof(${table.document}) = 'object'`),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_variant_scope', table.tenantId, table.legalEntityId),
  ],
);

/** Quantity price breaks; `variant_position` -1 = the product's own tiers. Ordered by `position`. */
export const priceTiers = merchandiseSchema.table.withRLS(
  'price_tiers',
  {
    ...scopeColumns,
    minimumQuantity: doublePrecision('minimum_quantity').notNull(),
    position: smallint('position').notNull(),
    priceExcludingVatMinor: minor('price_excluding_vat_minor').notNull(),
    priceMinor: minor('price_minor').notNull(),
    productId: text('product_id').notNull(),
    variantPosition: integer('variant_position').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.productId, table.variantPosition, table.position],
    }),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_tier_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * What the shop last took as the source price and sales terms of a Catalog variant: which price of Pricing, under which
 * key, of which revision, and when Pricing said so. Two copies can run at once, and the one that read earlier can write
 * later: what it says is then left out. A price ends in the shop only when this very one ended.
 */
export const sourcePriceObservations = merchandiseSchema.table.withRLS(
  'source_price_observations',
  {
    ...scopeColumns,
    catalogVariantId: text('catalog_variant_id').notNull(),
    /**
     * When Pricing said the last thing the shop knows of the price: it took one, or heard that one ended which it could
     * not tie to the price it stores. Alone, no price was taken yet. What was said before it is left out.
     */
    observedAt: timestamp('observed_at', { withTimezone: true }),
    priceId: uuid('price_id'),
    priceKey: text('price_key'),
    priceMinor: minor('price_minor'),
    /** Pricing said that it ended; the row is off sale and still stores it. */
    removed: boolean('removed').default(false).notNull(),
    revision: integer('revision'),
    /** When the ERP stated the terms and quantity prices, as the integration recorded them. */
    termsStatedAt: timestamp('terms_stated_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.catalogVariantId] }),
    check(
      'demo_merchandise_source_price_whole_ck',
      sql`num_nonnulls(${table.priceId}, ${table.priceKey}, ${table.priceMinor}, ${table.revision}) in (0, 4)
        and (${table.priceId} is null or ${table.observedAt} is not null)`,
    ),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_source_price_scope', table.tenantId, table.legalEntityId),
  ],
);

export const categories = merchandiseSchema.table.withRLS(
  'categories',
  {
    ...scopeColumns,
    description: text('description').notNull(),
    hasChildren: boolean('has_children').notNull(),
    heading: text('heading').notNull(),
    /** The other-language slugs it answered to before (`FormerSlugsSchema`); null when none. */
    formerSlugs: jsonb('former_slugs'),
    history: jsonb('history'),
    id: text('id').notNull(),
    imageAlt: text('image_alt').notNull(),
    imageSrc: text('image_src').notNull(),
    /** Name and slug in the other shop languages (`LocalizedNamesSchema`); null when the source names none. */
    localized: jsonb('localized'),
    longDescription: text('long_description').notNull(),
    name: text('name').notNull(),
    ordinal: ordinal(),
    parentId: text('parent_id'),
    position: doublePrecision('position').notNull(),
    published: boolean('published'),
    /** Manual SEO; null or '' means automatic. */
    seoDescription: text('seo_description'),
    seoTitle: text('seo_title'),
    slug: text('slug').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    index('demo_merchandise_categories_slug').on(table.tenantId, table.legalEntityId, table.slug),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_category_scope', table.tenantId, table.legalEntityId),
  ],
);

/** Append-only stock ledger; `products.stock_on_hand` / `product_variants.stock_on_hand` are its sums. */
export const stockMovements = merchandiseSchema.table.withRLS(
  'stock_movements',
  {
    ...scopeColumns,
    at: timestamp('at', { withTimezone: true }).notNull(),
    delta: doublePrecision('delta').notNull(),
    id: text('id').notNull(),
    note: text('note'),
    ordinal: ordinal(),
    productId: text('product_id').notNull(),
    reason: text('reason').notNull(),
    reference: text('reference'),
    variantId: text('variant_id'),
    wholeBarCount: integer('whole_bar_count'),
    wholeBarLengthMm: integer('whole_bar_length_mm'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    index('demo_merchandise_movements_product').on(table.tenantId, table.legalEntityId, table.productId, table.ordinal),
    index('demo_merchandise_movements_reference').on(table.tenantId, table.legalEntityId, table.reference),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_movement_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * A storefront submission settled without an order (AbandonStorefrontSubmission): a later PlaceStorefrontOrder with
 * this `client_request_id` is refused, so a send whose answer was lost can never place a second order.
 */
export const abandonedSubmissions = merchandiseSchema.table.withRLS(
  'abandoned_submissions',
  {
    ...scopeColumns,
    abandonedAt: timestamp('abandoned_at', { withTimezone: true }).notNull(),
    clientRequestId: text('client_request_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.clientRequestId] }),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_abandoned_submission_scope', table.tenantId, table.legalEntityId),
  ],
);

/** One versioned set of drafts per shopper and market. Not a catalog revision or an order. */
export const customerCarts = merchandiseSchema.table.withRLS(
  'customer_carts',
  {
    ...scopeColumns,
    collection: jsonb('collection').notNull(),
    customerAccountId: text('customer_account_id').notNull(),
    marketId: uuid('market_id').notNull(),
    revision: integer('revision').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.customerAccountId, table.marketId] }),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_cart_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * One product feed of a storefront in one market: staff write `settings` (null: the defaults) and the run request, the
 * storefront its last run. A row per feed, so the feeds never wait for each other nor for the catalog revision.
 */
export const storefrontFeeds = merchandiseSchema.table.withRLS(
  'storefront_feeds',
  {
    ...scopeColumns,
    feed: text('feed').notNull(),
    lastRun: jsonb('last_run'),
    lastRunStartedAt: timestamp('last_run_started_at', { withTimezone: true }),
    marketId: uuid('market_id').notNull(),
    revision: integer('revision').default(0).notNull(),
    runRequestedAt: timestamp('run_requested_at', { withTimezone: true }),
    settings: jsonb('settings'),
    storefrontAppId: text('storefront_app_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.storefrontAppId, table.marketId, table.feed],
    }),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_feed_scope', table.tenantId, table.legalEntityId),
  ],
);

/** One order; `document` is the full encoded order (lines are immutable snapshots, history is bounded). */
export const orders = merchandiseSchema.table.withRLS(
  'orders',
  {
    ...scopeColumns,
    channel: text('channel'),
    clientRequestId: text('client_request_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    document: jsonb('document').notNull(),
    id: text('id').notNull(),
    number: text('number').notNull(),
    opportunityId: text('opportunity_id'),
    ordinal: ordinal(),
    partyId: text('party_id').notNull(),
    /** DEMO cleanup: hidden from staff lists, kept for audit and replay. */
    removed: boolean('removed').notNull(),
    searchText: text('search_text').notNull(),
    status: text('status').notNull(),
    totalMinor: minor('total_minor').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    uniqueIndex('demo_merchandise_orders_number').on(table.tenantId, table.legalEntityId, table.number),
    index('demo_merchandise_orders_client_request').on(table.tenantId, table.legalEntityId, table.clientRequestId),
    index('demo_merchandise_orders_created').on(table.tenantId, table.legalEntityId, table.createdAt),
    index('demo_merchandise_orders_opportunity').on(table.tenantId, table.legalEntityId, table.opportunityId),
    check('demo_merchandise_order_document_object', sql`jsonb_typeof(${table.document}) = 'object'`),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_order_scope', table.tenantId, table.legalEntityId),
  ],
);

/** One guest's persisted withdrawal statement, kept separately from complaints and linked to one order. */
export const withdrawals = merchandiseSchema.table.withRLS(
  'withdrawals',
  {
    ...scopeColumns,
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    customerEmail: text('customer_email').notNull(),
    customerName: text('customer_name').notNull(),
    deadlineAt: text('deadline_at'),
    deadlineReason: text('deadline_reason'),
    deadlineState: text('deadline_state').notNull(),
    declarationText: text('declaration_text').notNull(),
    deliveryDate: text('delivery_date'),
    id: text('id').notNull(),
    orderId: text('order_id').notNull(),
    orderNumber: text('order_number').notNull(),
    requestId: text('request_id').notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    uniqueIndex('demo_merchandise_withdrawals_order').on(table.tenantId, table.legalEntityId, table.orderId),
    uniqueIndex('demo_merchandise_withdrawals_request').on(table.tenantId, table.legalEntityId, table.requestId),
    index('demo_merchandise_withdrawals_submitted').on(table.tenantId, table.legalEntityId, table.submittedAt),
    check(
      'demo_merchandise_withdrawal_deadline_state',
      sql`${table.deadlineState} in ('TIMELY', 'UNKNOWN_DELIVERY_DATE', 'EXPIRED', 'LEGAL_EXCEPTION')`,
    ),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_withdrawal_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * Offer and price list of one commerce market (`market_id` = opaque commerce.market-catalog market reference, the code
 * a snapshot). Market prices are the CZK gross price × `exchange_rate`, rounded half-up to `rounding_minor`.
 */
export const marketSettings = merchandiseSchema.table.withRLS(
  'market_settings',
  {
    ...scopeColumns,
    currency: text('currency').notNull(),
    exchangeRate: numeric('exchange_rate').notNull(),
    marketCode: text('market_code').notNull(),
    marketId: uuid('market_id').notNull(),
    offerMode: text('offer_mode').notNull(),
    revision: integer('revision').default(1).notNull(),
    roundingMinor: integer('rounding_minor').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.marketId] }),
    check('demo_merchandise_market_offer_mode', sql`${table.offerMode} in ('WHOLE_CATALOGUE', 'SELECTED_PRODUCTS')`),
    check('demo_merchandise_market_currency', sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check('demo_merchandise_market_rate_positive', sql`${table.exchangeRate} > 0`),
    check('demo_merchandise_market_rounding_positive', sql`${table.roundingMinor} >= 1`),
    check('demo_merchandise_market_revision_positive', sql`${table.revision} >= 1`),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_market_scope', table.tenantId, table.legalEntityId),
  ],
);

/** Product exceptions of a market: stored only where `offered` differs from the market's offer-mode default. */
export const marketProductOffers = merchandiseSchema.table.withRLS(
  'market_product_offers',
  {
    ...scopeColumns,
    marketId: uuid('market_id').notNull(),
    offered: boolean('offered').notNull(),
    productId: text('product_id').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.marketId, table.productId] }),
    index('demo_merchandise_market_offers_product').on(table.tenantId, table.legalEntityId, table.productId),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_market_offer_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * Homepage product sections (#2466), in `position` order per company. Every company gets the default „Nejprodávanější“
 * once, with its catalog head (trigger `catalog_heads_homepage_section`); a deleted or changed one never comes back.
 */
export const homepageSections = merchandiseSchema.table.withRLS(
  'homepage_sections',
  {
    ...scopeColumns,
    active: boolean('active').notNull(),
    /** Filters and order of the automatic selection (`HomepageSectionAutomaticRulesSchema`); null in manual mode. */
    automatic: jsonb('automatic'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    id: uuid('id').notNull(),
    maximumCards: integer('maximum_cards').notNull(),
    minimumStock: doublePrecision('minimum_stock'),
    mode: text('mode').notNull(),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    revision: integer('revision').default(1).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    /** Included. */
    validFrom: timestamp('valid_from', { withTimezone: true }),
    /** The first moment outside. */
    validUntil: timestamp('valid_until', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    check(
      'demo_merchandise_homepage_section_mode',
      sql`${table.mode} in ('manual', 'automatic', 'combined') and (${table.mode} = 'manual') = (${table.automatic} is null)`,
    ),
    check('demo_merchandise_homepage_section_position', sql`${table.position} >= 1`),
    check('demo_merchandise_homepage_section_revision', sql`${table.revision} >= 1`),
    check('demo_merchandise_homepage_section_validity', sql`${table.validFrom} < ${table.validUntil}`),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_homepage_section_scope', table.tenantId, table.legalEntityId),
  ],
);

/** The registered storefront applications a section is shown on. */
export const homepageSectionDomains = merchandiseSchema.table.withRLS(
  'homepage_section_domains',
  {
    ...scopeColumns,
    domain: text('domain').notNull(),
    sectionId: uuid('section_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.sectionId, table.domain] }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.sectionId],
      foreignColumns: [homepageSections.tenantId, homepageSections.legalEntityId, homepageSections.id],
      name: 'demo_merchandise_homepage_domain_section',
    }).onDelete('cascade'),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_homepage_domain_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * The manually selected variants of a section. `position` is their order, and in combined mode the pinned card.
 * No reference to the catalog rows: an import rewrites them, and a missing variant keeps its place.
 */
export const homepageSectionItems = merchandiseSchema.table.withRLS(
  'homepage_section_items',
  {
    ...scopeColumns,
    position: integer('position').notNull(),
    productId: text('product_id').notNull(),
    sectionId: uuid('section_id').notNull(),
    /** The product's id for a product sold without variants. */
    variantId: text('variant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.sectionId, table.position] }),
    uniqueIndex('demo_merchandise_homepage_items_variant').on(
      table.tenantId,
      table.legalEntityId,
      table.sectionId,
      table.variantId,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.sectionId],
      foreignColumns: [homepageSections.tenantId, homepageSections.legalEntityId, homepageSections.id],
      name: 'demo_merchandise_homepage_item_section',
    }).onDelete('cascade'),
    check('demo_merchandise_homepage_item_position', sql`${table.position} >= 1`),
    ...tenantLegalEntityRlsPolicies('demo_merchandise_homepage_item_scope', table.tenantId, table.legalEntityId),
  ],
);

export const gatewayAssertionRedemptions = merchandiseSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: text('jti').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.issuer, table.audience, table.jti] }),
    index('demo_merchandise_redemption_expiry').on(table.expiresAt),
  ],
);

/**
 * Which release with the VAT classification serves now: the composition revision of the release whose catalogue write
 * came last (written by `demo_merchandise.record_tax_classification_live()` on each release's first write). The
 * contract step refuses unless it is the revision serving when it runs, then drops the table.
 */
export const taxClassificationLive = merchandiseSchema.table(
  'tax_classification_live',
  {
    compositionRevision: text('composition_revision').notNull(),
    firstServedAt: timestamp('first_served_at', { withTimezone: true }).defaultNow().notNull(),
    singleton: boolean('singleton').default(true).primaryKey(),
  },
  (table) => [check('demo_merchandise_tax_classification_live_singleton', sql`${table.singleton}`)],
);

export const merchandiseRelations = defineRelations({
  abandonedSubmissions,
  catalogHeads,
  categories,
  customerCarts,
  gatewayAssertionRedemptions,
  homepageSectionDomains,
  homepageSectionItems,
  homepageSections,
  marketProductOffers,
  marketSettings,
  orders,
  priceTiers,
  products,
  productVariants,
  stockMovements,
  storefrontFeeds,
  withdrawals,
});
