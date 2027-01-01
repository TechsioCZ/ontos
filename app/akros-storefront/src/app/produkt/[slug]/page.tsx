import { readSearchQuery } from "@app/merchandise-storefront-contracts/search-text";
import { AKROS_CUT_PILOT } from "@app/merchandise-storefront-contracts/merchandise-model";
import { getConfig } from "@/ontos/config";
import type { Metadata } from "next";
import Image from "next/image";
import { notFound } from "next/navigation";
import { cache, Suspense } from "react";
import type { CSSProperties } from "react";
import { Badge } from "@techsio/ui-kit/atoms/badge";

import { getBrand } from "@/brand";
import { RefusedSession } from "@/components/refused-session";
import { ContentLink } from "@/components/content-link";
import { ProductDetailActions } from "@/components/product-detail-actions";
import { ProductDocuments } from "@/components/product-documents";
import { OfferSlot, ProductOffers, RefusedOffer } from "@/components/product-offers";
import type { ProductSections } from "@/components/product-offers";
import { ProductGallery } from "@/components/product-gallery";
import { ProductGrid } from "@/components/product-grid";
import { ProductVariantDetail } from "@/components/product-variant-detail";
import { StockLocations } from "@/components/stock-locations";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { StructuredData } from "@/components/structured-data";
import { akrosProductDescription } from "@/lib/akros-product-description";
import { isImagePlaceholder, needsMediaSession } from "@/ontos/media-path";
import { CategoryBranch } from "@/ontos/category-branch";
import { ProductPurchaseForm } from "@/features/cart/product-purchase-form";
import { ProductVariantsProvider } from "@/features/cart/product-variants-context";
import { FavoriteButton } from "@/features/favorites/favorite-button";
import { formatPrice, formatWeight, priceUnavailableText } from "@/lib/format";
import { getProductDescriptionParagraphs } from "@/lib/product-description";
import { requestChannel } from "@/ontos/channel";
import { displayedAmounts } from "@/lib/product-price";
import { getProductStockStatus, itemStockLabel, showsWarehouseDetails } from "@/lib/product-stock";
import { productStructuredOffers } from "@/lib/product-structured-offers";
import { getVariantRangeFilters } from "@/lib/product-variant-filters";
import { parseVariantIds, resolveVariantSelection } from "@/lib/product-variant-links";
import { matchesProductVariantSearch } from "@/lib/product-variant-search";
import { compareVariants, toFilterBounds, VARIANT_PAGE_SIZE } from "@/lib/product-variant-table";
import type { VariantTablePage } from "@/lib/product-variant-table";
import { getDictionary, getMoney, marketHref } from "@/ontos/active-market";
import { headers } from "next/headers";
import { portalCookie } from "@/ontos/account";
import { createCatalog } from "@/ontos/catalog-model";
import {
  getCategoryTree,
  readProducts,
  getRecommendations,
  priceProductSelection,
  startRecommendations,
} from "@/ontos/catalog-server";
import { purchaseProductOf, purchaseVariantOf, sentVariantOf } from "@/ontos/catalog-projection";
import { renderOperation } from "@/ontos/render-operation";
import { pendingWarehouseStock } from "@/ontos/warehouse-stock";
import type { CatalogProduct, CatalogPurchaseVariant } from "@/ontos/catalog-types";
import {
  absolutePageUrl,
  localizedAlternates,
  redirectToShownSlug,
  searchOf,
} from "@/ontos/localized-pages";

const productUrlPath = (slug: string) => `/produkt/${slug}`;

interface ProductPageProps {
  params: Promise<{ slug: string }>;
  /** `variant`: a search term that narrows the variant table; `variantIds`: a shared/exact variant selection. */
  searchParams: Promise<{
    variant?: string | string[];
    /** The variant detail dialog (opened by the variant table's links). */
    variantDetail?: string | string[];
    variantIds?: string | string[];
  }>;
}

/** The one `full` read: this product with its variants, parameters and description (metadata and page share it). */
const getProductDetail = cache(async (slug: string) => {
  const page = await readProducts({ pageSize: 1, slug }, "full", false, { shared: true });
  return { page, product: createCatalog(page, { categories: [] }).getProductBySlug(slug) };
});

type Dictionary = Awaited<ReturnType<typeof getDictionary>>;
const retailDescription = (product: CatalogProduct, cs: Dictionary) => {
  const [summary] = akrosProductDescription(product);
  return (
    product.seoDescription ??
    [product.name, summary ?? cs.productPage.printSku(product.sku)].join(". ")
  );
};
const descriptionForPage = (
  product: CatalogProduct,
  channel: { brand: string; business: boolean },
) =>
  channel.brand === "akros" && !channel.business
    ? akrosProductDescription(product)
    : getProductDescriptionParagraphs(product.detail.descriptionParagraphs);

export const generateMetadata = async ({ params }: ProductPageProps): Promise<Metadata> => {
  const { slug } = await params;
  const [product, cs] = await Promise.all([
    getProductDetail(slug).then((detail) => detail.product),
    getDictionary(),
  ]);

  if (!product) {
    return { title: cs.product.title };
  }
  const absolute = await absolutePageUrl();
  const title =
    product.seoTitle !== undefined && product.seoTitle !== "" ? product.seoTitle : product.name;
  const retail = getBrand().id === "akros" && (await requestChannel()) === "B2C";
  const description = retail
    ? retailDescription(product, cs)
    : ([product.seoDescription, product.detail.descriptionParagraphs[0]].find(
        (text) => text !== undefined && text !== "",
      ) ?? product.description);
  const canonical = absolute(await marketHref(productUrlPath(product.slug)));
  const alternates = await localizedAlternates(productUrlPath, product.alternateSlugs);
  return {
    alternates:
      alternates === undefined
        ? { canonical }
        : {
            canonical,
            languages: Object.fromEntries(
              Object.entries(alternates.languages).map(([locale, href]) => [
                locale,
                absolute(href),
              ]),
            ),
          },
    description,
    openGraph: {
      description,
      images: [absolute(product.imageSrc)],
      title,
      url: canonical,
    },
    title,
  };
};

type Money = Awaited<ReturnType<typeof getMoney>>;
type PurchaseItem = CatalogProduct | CatalogProduct["detail"]["variants"][number];
const getPriceUnavailableReason = (item: PurchaseItem, cs: Dictionary, money: Money) => {
  if (item.priceUnavailableReason !== undefined && item.priceUnavailableReason !== "") {
    return priceUnavailableText(item.priceUnavailableReason, cs, money);
  }
  return item.priceMinor > 0 ? undefined : cs.product.noValidPrice;
};
const getStockState = (status: ReturnType<typeof getProductStockStatus>) => {
  if (status === "unknown") {
    return "limited";
  }
  return status === "in-stock" ? "available" : "unavailable";
};
const getPurchaseState = (
  product: CatalogProduct,
  cs: Dictionary,
  money: Money,
  channel: NonNullable<Parameters<typeof itemStockLabel>[2]>,
) => {
  const { detail } = product;
  const purchaseProduct = purchaseProductOf(product);
  // One array for the table and the variant modal, so the RSC payload carries the variants once.
  const purchaseVariants = detail.variants.map(purchaseVariantOf);
  const singleVariant = detail.variants.length === 1 ? detail.variants[0] : undefined;
  const hasMultipleVariants = detail.variants.length > 1;
  const purchaseItem = singleVariant ?? product;
  const productWeight = formatWeight(
    singleVariant ? singleVariant.sourceNetWeight : product.netWeight,
    money.locale,
  );
  const purchasePriceTiers =
    singleVariant !== undefined && singleVariant.priceTiers.length > 0
      ? singleVariant.priceTiers
      : detail.priceTiers;
  const basePriceTier = purchasePriceTiers.find(
    (tier) => tier.priceMinor === purchaseItem.priceMinor,
  );
  // A product with several variants has no one package (the projection carries its cheapest variant's):
  // each variant row and variant detail shows its own.
  const packageQuantity = hasMultipleVariants ? undefined : purchaseItem.packageQuantity;
  const { customerPrice } = purchaseItem;
  // The base is struck through only when the customer's own price is below it: a group price above it is no discount.
  const BaseCustomerPrice: "s" | "span" =
    customerPrice?.basePriceExcludingVatMinor !== undefined &&
    customerPrice.basePriceExcludingVatMinor > customerPrice.netMinor
      ? "s"
      : "span";
  // A single-variant product shows the variant's struck price, else the product's own (Historie cen › Původní cena).
  const originalPriceMinor = purchaseItem.originalPriceMinor ?? product.originalPriceMinor;
  const variantStock = detail.variants.map(getProductStockStatus);
  const availableVariantCount = variantStock.filter((status) => status === "in-stock").length;
  const unknownVariantCount = variantStock.filter((status) => status === "unknown").length;
  const belowPackageVariantCount = variantStock.filter(
    (status) => status === "below-package",
  ).length;
  const number = (value: number, maximumFractionDigits = 0) =>
    value.toLocaleString(money.locale, { maximumFractionDigits });
  const priceUnavailableReason = getPriceUnavailableReason(purchaseItem, cs, money);
  const purchaseStock = getProductStockStatus(purchaseItem);
  const simpleStockLabel = itemStockLabel(cs, purchaseItem, channel);
  const stockState = getStockState(purchaseStock);

  return {
    availableVariantCount,
    BaseCustomerPrice,
    basePriceTier,
    belowPackageVariantCount,
    customerPrice,
    detail,
    hasMultipleVariants,
    number,
    originalPriceMinor,
    packageQuantity,
    priceUnavailableReason,
    productWeight,
    purchaseItem,
    purchasePriceTiers,
    purchaseProduct,
    purchaseVariants,
    simpleStockLabel,
    singleVariant,
    stockState,
    unknownVariantCount,
  };
};
const getVariantTableState = (
  search: Awaited<ProductPageProps["searchParams"]>,
  purchase: ReturnType<typeof getPurchaseState>,
) => {
  const {
    variant: requestedVariantSearch,
    variantDetail: requestedVariantDetail,
    variantIds: requestedVariantIds,
  } = search;
  const { detail, hasMultipleVariants, purchaseProduct, purchaseVariants } = purchase;
  const sharedIds = parseVariantIds(requestedVariantIds);
  const sharedVariantIds = new Set(
    resolveVariantSelection(detail.variants, requestedVariantIds).map((variant) => variant.id),
  );
  const sharedVariants = purchaseVariants.filter((variant) => sharedVariantIds.has(variant.id));
  const variantSearch = Array.isArray(requestedVariantSearch)
    ? requestedVariantSearch[0]
    : requestedVariantSearch;
  const requestedSearch = readSearchQuery(variantSearch ?? "");
  const initialVariantSearch =
    !sharedIds.length &&
    requestedSearch.words.length > 0 &&
    detail.variants.some((variant) => matchesProductVariantSearch(variant, requestedSearch))
      ? variantSearch?.trim()
      : undefined;
  // A long table ships only its first page (searched and sorted as the browser would); the browser reads
  // every variant once the shopper filters or pages. A shared selection is short and ships whole.
  const pagedTable = !sharedIds.length && purchaseVariants.length > VARIANT_PAGE_SIZE;
  const matchingVariants =
    initialVariantSearch === undefined
      ? purchaseVariants
      : purchaseVariants.filter((variant) => matchesProductVariantSearch(variant, requestedSearch));
  let tableVariants = purchaseVariants;
  if (sharedIds.length > 0) {
    tableVariants = sharedVariants;
  } else if (pagedTable) {
    tableVariants = matchingVariants.toSorted(compareVariants).slice(0, VARIANT_PAGE_SIZE);
  }
  const variantPage: VariantTablePage | undefined = pagedTable
    ? {
        filters: getVariantRangeFilters(purchaseProduct, purchaseVariants).map(toFilterBounds),
        matching: matchingVariants.length,
        total: purchaseVariants.length,
      }
    : undefined;
  const detailVariantId = Array.isArray(requestedVariantDetail)
    ? requestedVariantDetail[0]
    : requestedVariantDetail;
  const detailVariant =
    detailVariantId !== undefined &&
    detailVariantId !== "" &&
    !tableVariants.some((variant) => variant.id === detailVariantId)
      ? purchaseVariants.find((variant) => variant.id === detailVariantId)
      : undefined;
  const invalidSingleSelection =
    sharedIds.length > 0 && !hasMultipleVariants && !sharedVariants.length;
  return {
    detailVariant,
    initialVariantSearch,
    invalidSingleSelection,
    sharedIds,
    sharedVariants,
    tableVariants,
    variantPage,
  };
};
/** Cards already refused by now speak for the product at once; those still on the way do it when they arrive. */
const shownOffer = (
  product: CatalogProduct,
  pricing: Awaited<ReturnType<typeof priceProductSelection>> | undefined,
  cardsRefused: boolean,
) => {
  if (pricing === undefined) {
    return { product, sessionRefused: false };
  }
  const sessionRefused = pricing.sessionRefused || cardsRefused;
  return { product: sessionRefused ? product : pricing.product, sessionRefused };
};
const loadProductPage = async ({ params, searchParams }: ProductPageProps, offers = false) => {
  const { slug } = await params;
  const [{ page, product }, categories, cs, money, search, requestHeaders, businessChannel] =
    await Promise.all([
      getProductDetail(slug),
      getCategoryTree(),
      getDictionary(),
      getMoney(),
      searchParams,
      headers(),
      requestChannel(),
    ]);
  const { getCategoryById, getCategoryTrail } = createCatalog(page, { categories });
  if (!product) {
    notFound();
  }
  await redirectToShownSlug(slug, product.slug, productUrlPath, searchOf(search));

  const category = getCategoryById(product.categoryId);
  const categoryTrail = category ? getCategoryTrail(category) : [];
  const brand = getBrand();
  const channel = {
    brand: brand.id,
    business: businessChannel === "B2B",
    formatLocale: money.locale,
  };
  const purchase = getPurchaseState(product, cs, money, channel);
  const { cutPilotEnabled, cutToLengthEnabled } = getConfig();
  const allowConfiguredCutting = cutToLengthEnabled && money.currency === "CZK";
  const cuttingSettings =
    cutPilotEnabled && purchase.singleVariant?.sku === AKROS_CUT_PILOT.sku
      ? AKROS_CUT_PILOT
      : undefined;
  const table = getVariantTableState(search, purchase);
  // Only the shown units' warehouses, and nothing below waits for them: they stream into the page.
  const shownVariants = [
    ...table.tableVariants,
    ...(table.detailVariant ? [table.detailVariant] : []),
  ];
  const pending = !offers && portalCookie(requestHeaders.get("cookie")) !== "";
  if (pending) {
    void startRecommendations(product);
  }
  const operation = renderOperation();
  // The document owns simple stock; the table owns variant locations, alongside its prices.
  const units = purchase.hasMultipleVariants ? shownVariants : [purchase.purchaseItem];
  const needsStock = purchase.hasMultipleVariants ? !pending : !offers;
  const withStock = pendingWarehouseStock(
    needsStock ? units : [],
    operation,
    page.warehouseDisplay,
  );
  // Beside the product's own prices, which never wait for the cards: these stream in behind them.
  const cards = { refused: false };
  const readCards = async () => {
    const read = await getRecommendations({ operation, source: product });
    cards.refused = read.sessionRefused;
    return read;
  };
  const recommendations = pending ? undefined : Promise.allSettled([readCards()]);
  const pricing = offers
    ? await priceProductSelection(
        page,
        product,
        operation,
        new Set(shownVariants.map(({ id }) => id)),
      )
    : undefined;
  const productDescriptionParagraphs = descriptionForPage(product, channel);
  const productPath = await marketHref(`/produkt/${product.slug}`);
  const build = (item: CatalogProduct) => {
    const state = item === product ? purchase : getPurchaseState(item, cs, money, channel);
    const selection = item === product ? table : getVariantTableState(search, state);
    return {
      ...state,
      ...selection,
      allowConfiguredCutting,
      brand,
      category,
      categoryTrail,
      channel,
      cs,
      cuttingSettings,
      detailVariant: selection.detailVariant && withStock(selection.detailVariant),
      money,
      product: item,
      productDescriptionParagraphs,
      productPath,
      purchaseItem: withStock(state.purchaseItem),
      recommendations,
      tableVariants: selection.tableVariants.map(withStock),
    };
  };
  const shown = shownOffer(product, pricing, cards.refused);
  return {
    data: build(shown.product),
    /** The page as a guest sees it: no customer's price. */
    guest: build(product),
    pending,
    sessionRefused: shown.sessionRefused,
  };
};
type ProductPageData = Awaited<ReturnType<typeof loadProductPage>>["data"];

const PriceBoundary = ({
  children,
  data,
  pending,
  table = false,
}: {
  children: (data: ProductPageData) => React.ReactElement;
  data: ProductPageData;
  pending: boolean;
  table?: boolean;
}) => {
  const rows: CSSProperties & { "--rows": number } = { "--rows": data.tableVariants.length };
  return pending ? (
    <OfferSlot failed={data.cs.product.priceUnavailable} name={table ? "variants" : "buying"}>
      <output aria-busy="true" className="@container/sf-variants block">
        {/* Below the table's own container widths a row is a card, several times taller than a table row. */}
        <span
          className={
            table
              ? "block min-h-[calc(8rem+var(--rows)*(var(--sf-variant-table-row-height)+var(--sf-variant-table-row-gap)))] @max-sf-variant-table/sf-variants:min-h-[calc(8rem+var(--rows)*12.5rem)] @max-sf-variant-list/sf-variants:min-h-[calc(8rem+var(--rows)*17rem)]"
              : "block min-h-56"
          }
          style={rows}
        >
          {data.cs.product.priceLoading}
        </span>
      </output>
    </OfferSlot>
  ) : (
    children(data)
  );
};
const getVariantStockLabel = (data: ProductPageData) => {
  const { availableVariantCount, belowPackageVariantCount, cs, detail, unknownVariantCount } = data;
  if (availableVariantCount > 0) {
    return cs.product.variantsInStock(availableVariantCount, detail.variants.length);
  }
  if (unknownVariantCount > 0) {
    return cs.product.variantsUnknown;
  }
  if (data.brand.id === "akros") {
    return cs.product.onOrder;
  }
  if (belowPackageVariantCount > 0) {
    return cs.product.stockStatus["below-package"];
  }
  return cs.product.variantsOutOfStock;
};
const ProductHeading = ({ data }: { data: ProductPageData }) => {
  const { cs, hasMultipleVariants, product, singleVariant } = data;
  return (
    <header className="sf-product-detail__heading">
      <h1 id="product-title">{product.name}</h1>
      <div className="flex w-full min-w-0 flex-wrap items-center gap-(--dimension-8) empty:hidden">
        {product.isRecommended && (
          <Badge severity="primary" size="md">
            {cs.product.tags.recommended}
          </Badge>
        )}
        {product.isSale && (
          <Badge severity="discount" size="md">
            {cs.product.tags.sale}
          </Badge>
        )}
        {product.isAction && (
          <Badge severity="discount" size="md">
            {cs.product.tags.action}
          </Badge>
        )}
        {product.isNew && (
          <Badge severity="secondary" size="md">
            {cs.product.tags.new}
          </Badge>
        )}
        {hasMultipleVariants && (
          <Badge className="sf-product-detail__variant-badge" severity="secondary" size="md">
            {cs.product.moreVariants}
          </Badge>
        )}
        {singleVariant && (
          <Badge className="sf-product-detail__variant-badge" severity="secondary" size="md">
            {cs.product.oneVariant}
          </Badge>
        )}
      </div>
    </header>
  );
};

const ProductFacts = ({ data }: { data: ProductPageData }) => {
  const {
    cs,
    detail,
    hasMultipleVariants,
    number,
    packageQuantity,
    product,
    productWeight,
    purchaseItem,
  } = data;
  return (
    <dl className="sf-product-detail__facts">
      {packageQuantity !== undefined && packageQuantity > 1 && (
        <div>
          <dt>{cs.product.packageQuantity}</dt>
          <dd>
            {number(packageQuantity)} {purchaseItem.unit}
          </dd>
        </div>
      )}
      <div>
        <dt>{cs.product.sku}</dt>
        <dd>{purchaseItem.sku}</dd>
      </div>
      {product.brand !== undefined && product.brand !== "" && (
        <div>
          <dt>{cs.productPage.manufacturer}</dt>
          <dd>{product.brand}</dd>
        </div>
      )}
      {!hasMultipleVariants && productWeight !== undefined && productWeight !== "" && (
        <div>
          <dt>{cs.productPage.weight}</dt>
          <dd>{productWeight}</dd>
        </div>
      )}
      {product.dimensionsText !== undefined && product.dimensionsText !== "" && (
        <div>
          <dt>{cs.productPage.dimensions}</dt>
          <dd>{product.dimensionsText}</dd>
        </div>
      )}
      <div>
        <dt>{cs.product.measurementUnit}</dt>
        <dd>{purchaseItem.unit}</dd>
      </div>
      {purchaseItem.minimumQuantity > 1 && (
        <div>
          <dt>{cs.product.minimumOrder}</dt>
          <dd>
            {hasMultipleVariants && product.quantityStep !== undefined && product.quantityStep !== 0
              ? cs.product.minimumOrderByVariant
              : `${number(purchaseItem.minimumQuantity)} ${purchaseItem.unit}`}
          </dd>
        </div>
      )}
      {hasMultipleVariants && (
        <div>
          <dt>{cs.product.variantCount}</dt>
          <dd>{number(detail.variants.length)}</dd>
        </div>
      )}
    </dl>
  );
};

const ComparisonPrice = ({ data }: { data: ProductPageData }) => {
  const { BaseCustomerPrice, cs, customerPrice, money, originalPriceMinor, purchaseItem } = data;
  if (customerPrice?.basePriceExcludingVatMinor !== undefined) {
    return (
      <p className="sf-product-detail__price-row" data-sf-base-price="">
        <span>{cs.product.basePrice}</span>
        <BaseCustomerPrice>
          {formatPrice(customerPrice.basePriceExcludingVatMinor, money)} {cs.product.excludingVat}
        </BaseCustomerPrice>
      </p>
    );
  }
  if (
    customerPrice ||
    originalPriceMinor === undefined ||
    originalPriceMinor <= purchaseItem.priceMinor
  ) {
    return null;
  }
  return (
    <p className="sf-product-detail__price-row">
      <span>{cs.product.originalPrice}</span>
      <s>
        {formatPrice(originalPriceMinor, money)}
        {data.channel.brand === "akros" && ` ${cs.product.includingVat}`}
      </s>
    </p>
  );
};

const unitPriceLabels = (cs: Dictionary, netFirst: boolean) => ({
  primaryLabel: netFirst ? cs.product.priceExcludingVat : cs.product.priceIncludingVat,
  primaryTax: netFirst ? cs.product.excludingVat : cs.product.includingVat,
  secondaryLabel: netFirst ? cs.product.priceIncludingVat : cs.product.priceExcludingVat,
});

const ProductPriceRows = ({ data }: { data: ProductPageData }) => {
  const { basePriceTier, cs, customerPrice, money, purchaseItem } = data;
  const akros = data.channel.brand === "akros";
  const net = customerPrice?.netMinor ?? basePriceTier?.priceExcludingVatMinor;
  const netFirst = akros && data.channel.business && net !== undefined;
  const { primaryLabel, primaryTax, secondaryLabel } = unitPriceLabels(cs, netFirst);
  const primaryCustomer = akros && customerPrice !== undefined;
  const secondaryCustomer = !akros && customerPrice !== undefined;
  const headline = (
    <p
      className="sf-product-detail__price-row sf-product-detail__price-row--total"
      data-sf-your-price={primaryCustomer ? "" : undefined}
    >
      <span>{primaryCustomer ? `${cs.product.yourPrice} ${primaryTax}` : primaryLabel}</span>
      <strong>{formatPrice(netFirst ? net : purchaseItem.priceMinor, money)}</strong>
    </p>
  );
  return (
    <>
      {akros && headline}
      {net !== undefined && (
        <p
          className="sf-product-detail__price-row"
          data-sf-your-price={secondaryCustomer ? "" : undefined}
        >
          <span>{secondaryCustomer ? cs.product.yourPrice : secondaryLabel}</span>
          <strong>
            {formatPrice(netFirst ? purchaseItem.priceMinor : net, money)}
            {secondaryCustomer && ` ${cs.product.excludingVat}`}
          </strong>
        </p>
      )}
      <ComparisonPrice data={data} />
      {!akros && headline}
    </>
  );
};

const ProductBuying = ({ data }: { data: ProductPageData }) => {
  const {
    cs,
    money,
    number,
    priceUnavailableReason,
    product,
    purchaseItem,
    purchasePriceTiers,
    purchaseProduct,
    purchaseVariants,
    singleVariant,
  } = data;
  return (
    <div className="sf-product-detail__buying">
      {purchasePriceTiers.length > 1 &&
        (priceUnavailableReason === undefined || priceUnavailableReason === "") && (
          <dl aria-label={cs.product.quantityPricing} className="sf-price-tiers">
            {purchasePriceTiers.map((tier) => {
              const amounts = displayedAmounts(
                tier.priceMinor,
                tier.priceExcludingVatMinor,
                data.channel,
                cs,
                money,
              );
              return (
                <div key={tier.minimumQuantity}>
                  <dt>
                    {cs.product.from} {number(tier.minimumQuantity)} {purchaseItem.unit}
                  </dt>
                  <dd>
                    {amounts.primary}
                    <span className="sf-price-tiers__net">{amounts.secondary}</span>
                  </dd>
                </div>
              );
            })}
          </dl>
        )}

      {priceUnavailableReason !== undefined && priceUnavailableReason !== "" ? (
        <div className="sf-product-detail__price-unavailable" role="note">
          <p className="sf-product-detail__price-row sf-product-detail__price-row--total">
            <span>{cs.product.price}</span>
            <strong>{cs.product.priceUnavailable}</strong>
          </p>
          <p className="sf-product-detail__price-reason">
            {priceUnavailableReason} {cs.product.cannotBuyNow}
          </p>
        </div>
      ) : (
        <ProductPriceRows data={data} />
      )}
      {purchaseItem.availabilityUnknown === true &&
        (priceUnavailableReason === undefined || priceUnavailableReason === "") && (
          <p className="sf-product-detail__price-reason" role="note">
            {cs.product.availabilityCannotConfirm}
          </p>
        )}

      <div className="sf-product-detail__purchase-row lg:items-start">
        <ProductPurchaseForm
          allowConfiguredCutting={data.allowConfiguredCutting}
          cuttingSettings={data.cuttingSettings}
          product={purchaseProduct}
          variant={singleVariant ? purchaseVariants[0] : undefined}
        />
        <FavoriteButton
          productId={product.id}
          productName={product.name}
          productSlug={product.slug}
          variantId={singleVariant?.id ?? null}
        />
      </div>
    </div>
  );
};

const ProductStock = ({ data, pending }: { data: ProductPageData; pending: boolean }) => {
  const {
    availableVariantCount,
    channel,
    cs,
    hasMultipleVariants,
    invalidSingleSelection,
    money,
    purchaseItem,
    simpleStockLabel,
    stockState,
  } = data;
  return hasMultipleVariants ? (
    <p
      className={`sf-product-detail__stock${availableVariantCount > 0 ? "" : " sf-product-detail__stock--unavailable"}`}
    >
      {getVariantStockLabel(data)}
    </p>
  ) : (
    <>
      <p className={`sf-product-detail__stock sf-product-detail__stock--${stockState}`}>
        {simpleStockLabel}
      </p>
      <StockLocations
        dictionary={cs}
        locale={money.locale}
        locations={purchaseItem.stockLocations}
        mode="detail"
        pending={purchaseItem.pendingStockLocations}
        unit={purchaseItem.unit}
        visible={showsWarehouseDetails(channel)}
      />

      {!invalidSingleSelection && (
        <PriceBoundary data={data} pending={pending}>
          {(priced) => <ProductBuying data={priced} />}
        </PriceBoundary>
      )}
    </>
  );
};

const ProductSummary = ({ data, pending }: { data: ProductPageData; pending: boolean }) => {
  const { cs, hasMultipleVariants, product } = data;
  return (
    <div className="sf-product-detail__summary">
      <ProductHeading data={data} />

      <ProductFacts data={data} />

      <ProductStock data={data} pending={pending} />

      <ProductDetailActions
        productId={product.id}
        productName={product.name}
        productSlug={product.slug}
        showVariantFavorites={hasMultipleVariants}
      />
      <section aria-labelledby="product-delivery-title" className="sf-product-detail__delivery">
        <h2 id="product-delivery-title">{cs.productPage.deliveryTitle}</h2>
        <p>{cs.productPage.deliveryText}</p>
        <ContentLink
          appearance="ghost"
          className="justify-self-start"
          href="/doprava-a-platba"
          severity="secondary"
          size="current"
        >
          {cs.productPage.deliveryLink}
        </ContentLink>
      </section>
    </div>
  );
};

const ProductDescription = ({ data }: { data: ProductPageData }) => {
  const { cs, detail, product, productDescriptionParagraphs } = data;
  if (
    productDescriptionParagraphs.length === 0 &&
    !detail.parameters.length &&
    (product.documents?.length ?? 0) === 0
  ) {
    return null;
  }
  return (
    <section aria-labelledby="description-title" className="sf-product-detail__surface">
      <h2 id="description-title">{cs.product.details}</h2>
      {productDescriptionParagraphs.map((paragraph) => (
        <p key={paragraph}>{paragraph}</p>
      ))}
      {detail.parameters.length > 0 && (
        <ul className="sf-product-parameters">
          {detail.parameters.map((parameter) => (
            <li key={parameter.label}>
              {parameter.label}: {parameter.value}
              {parameter.unit && ` ${parameter.unit}`}
            </li>
          ))}
        </ul>
      )}
      <ProductDocuments documents={product.documents ?? []} title={cs.productPage.documents} />
    </section>
  );
};

/** The page's data with its variant rows as the browser may get them. */
type VariantsData = Omit<ProductPageData, "detailVariant" | "tableVariants"> & {
  detailVariant: CatalogPurchaseVariant | undefined;
  tableVariants: CatalogPurchaseVariant[];
};
const ProductVariantTable = ({ data }: { data: VariantsData }) => {
  const {
    cs,
    hasMultipleVariants,
    initialVariantSearch,
    product,
    purchaseProduct,
    sharedIds,
    sharedVariants,
    tableVariants,
    variantPage,
  } = data;
  return (
    hasMultipleVariants && (
      <section
        aria-label={cs.product.variantsTitle}
        className="group/variant-section outline-hidden"
        id="product-variants"
        tabIndex={-1}
      >
        {sharedIds.length > 0 && (
          <div className="sf-shared-selection" data-shared-variant-selection>
            <p>
              {sharedVariants.length
                ? cs.productPage.sharedSelection(sharedVariants.length)
                : cs.productPage.sharedSelectionGone}
              {sharedVariants.length > 0 &&
                sharedVariants.length < sharedIds.length &&
                ` ${cs.productPage.sharedSelectionPartial}`}
            </p>
            <ContentLink href={`/produkt/${product.slug}#product-variants`}>
              {cs.productPage.showAllVariants}
            </ContentLink>
          </div>
        )}
        {(!sharedIds.length || sharedVariants.length > 0) && (
          <ProductPurchaseForm
            allowConfiguredCutting={data.allowConfiguredCutting}
            initialVariantSearch={initialVariantSearch}
            key={sharedIds.join(",") || "all"}
            product={purchaseProduct}
            variantPage={variantPage}
            variants={tableVariants}
          />
        )}
      </section>
    )
  );
};

const RecommendationsPending = ({ cs }: Pick<ProductPageData, "cs">) => (
  <div aria-busy="true" className="block min-h-96">
    {cs.catalog.recommendations}
  </div>
);

/**
 * The product and its cards are priced by two questions, and the portal may refuse the session between them. One refusal
 * speaks for the whole page: the cards then show a guest's prices, and so does the product (`guest`) already on it.
 */
const ProductRecommendations = async ({
  data,
  guest,
  refused = false,
}: {
  data: ProductPageData;
  guest?: ProductSections;
  refused?: boolean;
}) => {
  const { cs } = data;
  if (!data.recommendations) {
    return null;
  }
  const [read] = await data.recommendations;
  if (read.status === "rejected") {
    return null;
  }
  const { guestCards, related, sessionRefused } = read.value;
  const cards = refused ? guestCards : read.value.cards;
  return (
    <>
      <RefusedSession refused={sessionRefused} />
      {sessionRefused && !refused && guest && <RefusedOffer {...guest} />}
      {cards.length > 0 && (
        <section
          aria-labelledby="product-recommendations-title"
          className="sf-product-detail__surface sf-section sf-section--product-recommendations"
        >
          <h2 id="product-recommendations-title">
            {related ? cs.productPage.related : cs.catalog.recommendations}
          </h2>
          <ProductGrid action="detail" columns="related" products={cards} />
        </section>
      )}
    </>
  );
};

const ProductPrintSheet = ({ data }: { data: ProductPageData }) => {
  const {
    brand,
    cs,
    detail,
    hasMultipleVariants,
    money,
    priceUnavailableReason,
    product,
    productDescriptionParagraphs,
    productPath,
    purchaseItem,
  } = data;
  return (
    <section aria-hidden="true" className="sf-print-sheet">
      <p>{cs.productPage.printHeading(brand.name)}</p>
      <h2>{product.name}</h2>
      <Image
        alt={product.imageAlt}
        height={824}
        loading="eager"
        sizes="(max-width: 760px) 100vw, 50vw"
        src={product.imageSrc}
        unoptimized={needsMediaSession(product.imageSrc, data.channel.business)}
        width={1000}
      />
      <p>{cs.productPage.printSku(purchaseItem.sku)}</p>
      {product.brand !== undefined && product.brand !== "" && (
        <p>
          {cs.productPage.manufacturer}: {product.brand}
        </p>
      )}
      {!hasMultipleVariants && (
        <p>
          {cs.productPage.printPrice(
            priceUnavailableReason !== undefined && priceUnavailableReason !== ""
              ? cs.product.priceUnavailable
              : `${formatPrice(purchaseItem.priceMinor, money)} / ${purchaseItem.unit}`,
          )}
        </p>
      )}
      {hasMultipleVariants && <p>{cs.productPage.printVariants(detail.variants.length)}</p>}
      {productDescriptionParagraphs.map((paragraph) => (
        <p key={paragraph}>{paragraph}</p>
      ))}
      <dl>
        {detail.parameters.map((parameter) => (
          <div key={parameter.label}>
            <dt>{parameter.label}</dt>
            <dd>
              {parameter.value} {parameter.unit}
            </dd>
          </div>
        ))}
      </dl>
      <p>{cs.productPage.printLink(productPath)}</p>
    </section>
  );
};

const Variants = ({ data: priced }: { data: VariantsData }) => (
  <>
    <ProductVariantTable data={priced} />
    <ProductVariantDetail
      allowConfiguredCutting={priced.allowConfiguredCutting}
      descriptionParagraphs={priced.productDescriptionParagraphs}
      detailVariant={priced.detailVariant}
      product={priced.purchaseProduct}
      variants={priced.tableVariants}
    />
  </>
);

const productSchema = async (
  data: ProductPageData,
  breadcrumbs: { href?: string; label: string }[],
) => {
  const { cs, initialVariantSearch, product, productPath, sharedIds } = data;
  const absolute = await absolutePageUrl();
  const url = absolute(productPath);
  const itemListElement = await Promise.all(
    breadcrumbs.map(async ({ href, label }, index) => ({
      "@type": "ListItem",
      item: href === undefined ? url : absolute(await marketHref(href)),
      name: label,
      position: index + 1,
    })),
  );
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Product",
        brand: product.brand === undefined ? undefined : { "@type": "Brand", name: product.brand },
        description: retailDescription(product, cs),
        image: isImagePlaceholder(product.imageSrc) ? undefined : absolute(product.imageSrc),
        name: product.name,
        // A shared selection or a variant search shows only some of the prices (or none); the canonical page shows them all.
        offers:
          sharedIds.length > 0 || initialVariantSearch !== undefined
            ? undefined
            : productStructuredOffers(product),
        sku: product.sku,
        url,
      },
      { "@type": "BreadcrumbList", itemListElement },
    ],
  };
};

const productSections = (data: ProductPageData): ProductSections => ({
  buying:
    !data.hasMultipleVariants && !data.invalidSingleSelection ? (
      <ProductBuying data={data} />
    ) : null,
  print: <ProductPrintSheet data={data} />,
  variants: data.hasMultipleVariants ? (
    <Variants
      data={{
        ...data,
        detailVariant: data.detailVariant && sentVariantOf(data.detailVariant),
        // One array for the table and the variant modal, as in the document.
        tableVariants: data.tableVariants.map(sentVariantOf),
      }}
    />
  ) : null,
});

const ProductPage = async (props: ProductPageProps) => {
  const { data, pending } = await loadProductPage(props);
  // Bind only public selection inputs. The action re-reads the live request's own session and market.
  const { slug } = await props.params;
  const { variant, variantDetail, variantIds } = await props.searchParams;
  const loadOffers = async () => {
    "use server";
    const {
      data: priced,
      guest,
      sessionRefused,
    } = await loadProductPage(
      {
        params: Promise.resolve({ slug }),
        searchParams: Promise.resolve({ variant, variantDetail, variantIds }),
      },
      true,
    );
    return {
      ...productSections(priced),
      recommendations: (
        <>
          <RefusedSession refused={sessionRefused} />
          <Suspense fallback={<RecommendationsPending cs={priced.cs} />}>
            <ProductRecommendations
              data={priced}
              guest={productSections(guest)}
              refused={sessionRefused}
            />
          </Suspense>
        </>
      ),
      sessionRefused,
    };
  };
  const { category, categoryTrail, cs, hasMultipleVariants, invalidSingleSelection, product } =
    data;
  const breadcrumbs = [
    { href: "/", label: cs.header.home },
    ...categoryTrail.map((item) => ({ href: `/kategorie/${item.slug}`, label: item.name })),
    { label: product.name },
  ];
  const retail = data.brand.id === "akros" && !data.channel.business;
  const page = (
    <StorefrontShell activeCategorySlug={category?.slug}>
      {retail && <meta content="product" property="og:type" />}
      {retail && !pending && <StructuredData data={await productSchema(data, breadcrumbs)} />}
      <StorefrontBreadcrumbs className="sf-product-detail-breadcrumb" items={breadcrumbs} />

      <article className="sf-product-detail">
        {invalidSingleSelection && (
          <div data-shared-variant-selection>
            <p>{cs.productPage.sharedSelectionGone}</p>
            <ContentLink href={`/produkt/${product.slug}`}>
              {cs.productPage.showCurrentProduct}
            </ContentLink>
          </div>
        )}
        <section aria-labelledby="product-title" className="sf-product-detail__overview">
          <ProductGallery
            additionalImageSrcs={product.additionalImageSrcs}
            business={data.channel.business}
            imageAlt={product.imageAlt}
            imageSrc={product.imageSrc}
            key={product.id}
            name={product.name}
            secondaryImageSrc={product.secondaryImageSrc}
          />

          <ProductSummary data={data} pending={pending} />
        </section>

        <ProductDescription data={data} />

        {hasMultipleVariants && (
          <PriceBoundary data={data} pending={pending} table>
            {(priced) => <Variants data={priced} />}
          </PriceBoundary>
        )}

        {pending ? (
          <OfferSlot name="recommendations">
            <RecommendationsPending cs={cs} />
          </OfferSlot>
        ) : (
          <Suspense fallback={<RecommendationsPending cs={cs} />}>
            <ProductRecommendations data={data} />
          </Suspense>
        )}
      </article>
      {pending ? <OfferSlot name="print" /> : <ProductPrintSheet data={data} />}
    </StorefrontShell>
  );
  // The browser navigation gets only this category branch, not the whole tree. The variant table and the
  // variant detail dialog share one on-demand read of every variant.
  return (
    <ProductOffers loadAction={pending ? loadOffers : undefined}>
      <CategoryBranch activeSlug={category?.slug}>
        <ProductVariantsProvider slug={product.slug}>{page}</ProductVariantsProvider>
      </CategoryBranch>
    </ProductOffers>
  );
};

export default ProductPage;
