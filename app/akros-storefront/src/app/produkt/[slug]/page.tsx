import { AKROS_CUT_PILOT } from "@app/merchandise-storefront-contracts/merchandise-model";
import { getConfig } from "@/ontos/config";
import type { Metadata } from "next";
import Image from "next/image";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";
import { Badge } from "@techsio/ui-kit/atoms/badge";

import { getBrand } from "@/brand";
import { ContentLink } from "@/components/content-link";
import { ProductDetailActions } from "@/components/product-detail-actions";
import { ProductDocuments } from "@/components/product-documents";
import { ProductGrid } from "@/components/product-grid";
import { ProductVariantDetail } from "@/components/product-variant-detail";
import { StockLocations } from "@/components/stock-locations";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { CategoryBranch } from "@/ontos/category-branch";
import { ProductPurchaseForm } from "@/features/cart/product-purchase-form";
import { ProductVariantsProvider } from "@/features/cart/product-variants-context";
import { FavoriteButton } from "@/features/favorites/favorite-button";
import { formatPrice, formatWeight, priceUnavailableText } from "@/lib/format";
import { getProductDescriptionParagraphs } from "@/lib/product-description";
import { getProductStockStatus, stockStatusLabel } from "@/lib/product-stock";
import { getVariantRangeFilters } from "@/lib/product-variant-filters";
import { parseVariantIds, resolveVariantSelection } from "@/lib/product-variant-links";
import {
  matchesProductVariantSearch,
  normalizeCatalogSearchTerm,
} from "@/lib/product-variant-search";
import { compareVariants, toFilterBounds, VARIANT_PAGE_SIZE } from "@/lib/product-variant-table";
import type { VariantTablePage } from "@/lib/product-variant-table";
import { getDictionary, getMoney, marketHref } from "@/ontos/active-market";
import { getCatalog, getCatalogPage } from "@/ontos/catalog-server";
import { purchaseProductOf, purchaseVariantOf } from "@/ontos/catalog-projection";
import { renderOperation } from "@/ontos/render-operation";
import { pendingWarehouseStock } from "@/ontos/warehouse-stock";
import type { CatalogProduct } from "@/ontos/catalog-types";
import { isImagePlaceholder } from "@/ontos/media-path";
import { localizedAlternates, redirectToShownSlug, searchOf } from "@/ontos/localized-pages";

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
  const page = await getCatalogPage({ pageSize: 1, slug }, { fields: "full" });
  return { ...page.model, warehouseDisplay: page.warehouseDisplay };
});

export const generateMetadata = async ({ params }: ProductPageProps): Promise<Metadata> => {
  const { slug } = await params;
  const [product, cs] = await Promise.all([
    getProductDetail(slug).then((catalog) => catalog.getProductBySlug(slug)),
    getDictionary(),
  ]);

  if (!product) {
    return { title: cs.product.title };
  }
  const requestHeaders = await headers();
  const host = requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host");
  const origin =
    host !== null && host !== ""
      ? `${requestHeaders.get("x-forwarded-proto") ?? "https"}://${host}`
      : undefined;
  const absolute = (path: string) =>
    origin === undefined ? path : new URL(path, origin).toString();
  const title =
    product.seoTitle !== undefined && product.seoTitle !== "" ? product.seoTitle : product.name;
  const description =
    [product.seoDescription, product.detail.descriptionParagraphs[0]].find(
      (text) => text !== undefined && text !== "",
    ) ?? product.description;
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

type Dictionary = Awaited<ReturnType<typeof getDictionary>>;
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
const getPurchaseState = (product: CatalogProduct, cs: Dictionary, money: Money) => {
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
  const basePriceTier =
    purchasePriceTiers.find((tier) => tier.minimumQuantity === purchaseItem.minimumQuantity) ??
    purchasePriceTiers[0];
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
  const simpleStockLabel = stockStatusLabel(
    cs,
    purchaseStock,
    purchaseItem.belowPackage,
    purchaseItem.unit,
  );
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
  const normalizedVariantSearch = normalizeCatalogSearchTerm(variantSearch ?? "");
  const initialVariantSearch =
    !sharedIds.length &&
    normalizedVariantSearch !== "" &&
    detail.variants.some((variant) => matchesProductVariantSearch(variant, normalizedVariantSearch))
      ? variantSearch?.trim()
      : undefined;
  // A long table ships only its first page (searched and sorted as the browser would); the browser reads
  // every variant once the shopper filters or pages. A shared selection is short and ships whole.
  const pagedTable = !sharedIds.length && purchaseVariants.length > VARIANT_PAGE_SIZE;
  const tableSearch = normalizeCatalogSearchTerm(initialVariantSearch ?? "");
  const matchingVariants = tableSearch
    ? purchaseVariants.filter((variant) => matchesProductVariantSearch(variant, tableSearch))
    : purchaseVariants;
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
const getRecommendations = async (
  product: CatalogProduct,
  featuredCatalog: Awaited<ReturnType<typeof getCatalog>>,
) => {
  const materialMarkers = product.name.match(/\bA[1-5]\b|\b1\.\d{4}\b/giu) ?? [];
  const recommendationScore = (candidateName: string) =>
    materialMarkers.filter((marker) =>
      candidateName.toLocaleUpperCase("cs-CZ").includes(marker.toLocaleUpperCase("cs-CZ")),
    ).length;
  const relatedIds = (product.relatedProductIds ?? []).filter((id) => id !== product.id);
  const relatedProducts = relatedIds.length
    ? await getCatalogPage(
        { pageSize: relatedIds.length, productIds: relatedIds },
        { fields: "card" },
      )
        .then(({ products }) =>
          relatedIds.flatMap((id) => products.find((candidate) => candidate.id === id) ?? []),
        )
        .catch(() => [])
    : [];
  const recommendations = relatedProducts.length
    ? relatedProducts
    : featuredCatalog
        .getHomepageFeaturedProducts()
        .filter(
          (candidate) =>
            candidate.id !== product.id &&
            candidate.name.trim().toLocaleUpperCase("cs-CZ") !== "AKCE" &&
            candidate.priceMinor > 0 &&
            !isImagePlaceholder(candidate.imageSrc),
        )
        .toSorted(
          (left, right) =>
            recommendationScore(right.name) - recommendationScore(left.name) ||
            left.name.localeCompare(right.name, "cs"),
        )
        .slice(0, 3);

  return { recommendations, relatedProducts };
};
const loadProductPage = async ({ params, searchParams }: ProductPageProps) => {
  const { slug } = await params;
  // Recommendations come from the homepage selection (cards), read alongside the product detail.
  const [
    featuredCatalog,
    { getCategoryById, getCategoryTrail, getProductBySlug, toProductSummary, warehouseDisplay },
    cs,
    money,
  ] = await Promise.all([getCatalog(), getProductDetail(slug), getDictionary(), getMoney()]);
  const search = await searchParams;
  const product = getProductBySlug(slug);
  if (!product) {
    notFound();
  }
  await redirectToShownSlug(slug, product.slug, productUrlPath, searchOf(search));

  const category = getCategoryById(product.categoryId);
  const categoryTrail = category ? getCategoryTrail(category) : [];
  const purchase = getPurchaseState(product, cs, money);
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
  const withStock = pendingWarehouseStock(
    [purchase.purchaseItem, ...shownVariants],
    renderOperation(),
    warehouseDisplay,
  );
  const related = await getRecommendations(product, featuredCatalog);
  const productDescriptionParagraphs = getProductDescriptionParagraphs(
    product.detail.descriptionParagraphs,
  );
  const productPath = await marketHref(`/produkt/${product.slug}`);
  return {
    ...purchase,
    ...table,
    ...related,
    allowConfiguredCutting,
    brand: getBrand(),
    category,
    categoryTrail,
    cs,
    cuttingSettings,
    detailVariant: table.detailVariant && withStock(table.detailVariant),
    money,
    product,
    productDescriptionParagraphs,
    productPath,
    purchaseItem: withStock(purchase.purchaseItem),
    tableVariants: table.tableVariants.map(withStock),
    toProductSummary,
  };
};
type ProductPageData = Awaited<ReturnType<typeof loadProductPage>>;
const getVariantStockLabel = (data: ProductPageData) => {
  const { availableVariantCount, belowPackageVariantCount, cs, detail, unknownVariantCount } = data;
  if (availableVariantCount > 0) {
    return cs.product.variantsInStock(availableVariantCount, detail.variants.length);
  }
  if (unknownVariantCount > 0) {
    return cs.product.variantsUnknown;
  }
  if (belowPackageVariantCount > 0) {
    return cs.product.stockStatus["below-package"];
  }
  return cs.product.variantsOutOfStock;
};
const ProductGallery = ({ data }: { data: ProductPageData }) => {
  const { cs, product } = data;
  return (
    <div className="sf-product-detail__gallery">
      <Image
        alt={product.imageAlt}
        className="sf-product-detail__image sf-product-detail__image--primary"
        height={824}
        priority
        sizes="(max-width: 760px) 100vw, 50vw"
        src={product.imageSrc}
        width={1000}
      />
      {(product.additionalImageSrcs?.length ?? 0) > 0 ? (
        <div className="sf-product-detail__thumbnails">
          {product.additionalImageSrcs?.map((src, index) => (
            <Image
              alt={`${product.name} – ${cs.product.imageNumber(index + 2)}`}
              className="sf-product-detail__image sf-product-detail__image--thumbnail"
              height={244}
              key={src}
              loading="lazy"
              sizes="148px"
              src={src}
              width={296}
            />
          ))}
        </div>
      ) : (
        product.secondaryImageSrc !== undefined &&
        product.secondaryImageSrc !== "" && (
          <div className="sf-product-detail__thumbnails">
            <Image
              alt={cs.product.technicalDrawing(product.name)}
              className="sf-product-detail__image sf-product-detail__image--thumbnail"
              height={244}
              loading="lazy"
              sizes="148px"
              src={product.secondaryImageSrc}
              width={296}
            />
          </div>
        )
      )}
    </div>
  );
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

const ProductBuying = ({ data }: { data: ProductPageData }) => {
  const {
    BaseCustomerPrice,
    basePriceTier,
    cs,
    customerPrice,
    money,
    number,
    originalPriceMinor,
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
            {purchasePriceTiers.map((tier) => (
              <div key={tier.minimumQuantity}>
                <dt>
                  {cs.product.from} {number(tier.minimumQuantity)} {purchaseItem.unit}
                </dt>
                <dd>
                  {formatPrice(tier.priceMinor, money)}
                  <span className="sf-price-tiers__net">
                    {formatPrice(tier.priceExcludingVatMinor, money)} {cs.product.excludingVat}
                  </span>
                </dd>
              </div>
            ))}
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
        <>
          {customerPrice ? (
            <>
              {/* The signed-in customer's own Price Group price, next to the price everyone else pays. */}
              <p className="sf-product-detail__price-row" data-sf-your-price="">
                <span>{cs.product.yourPrice}</span>
                <strong>
                  {formatPrice(customerPrice.netMinor, money)} {cs.product.excludingVat}
                </strong>
              </p>
              {customerPrice.basePriceExcludingVatMinor !== undefined && (
                <p className="sf-product-detail__price-row" data-sf-base-price="">
                  <span>{cs.product.basePrice}</span>
                  <BaseCustomerPrice>
                    {formatPrice(customerPrice.basePriceExcludingVatMinor, money)}{" "}
                    {cs.product.excludingVat}
                  </BaseCustomerPrice>
                </p>
              )}
            </>
          ) : (
            basePriceTier !== undefined && (
              <p className="sf-product-detail__price-row">
                <span>{cs.product.priceExcludingVat}</span>
                <strong>{formatPrice(basePriceTier.priceExcludingVatMinor, money)}</strong>
              </p>
            )
          )}
          {!customerPrice &&
            originalPriceMinor !== undefined &&
            originalPriceMinor > purchaseItem.priceMinor && (
              <p className="sf-product-detail__price-row">
                <span>{cs.product.originalPrice}</span>
                <s>{formatPrice(originalPriceMinor, money)}</s>
              </p>
            )}
          <p className="sf-product-detail__price-row sf-product-detail__price-row--total">
            <span>{cs.product.priceIncludingVat}</span>
            <strong>{formatPrice(purchaseItem.priceMinor, money)}</strong>
          </p>
        </>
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

const ProductStock = ({ data }: { data: ProductPageData }) => {
  const {
    availableVariantCount,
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
      />

      {!invalidSingleSelection && <ProductBuying data={data} />}
    </>
  );
};

const ProductSummary = ({ data }: { data: ProductPageData }) => {
  const { cs, hasMultipleVariants, product } = data;
  return (
    <div className="sf-product-detail__summary">
      <ProductHeading data={data} />

      <ProductFacts data={data} />

      <ProductStock data={data} />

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
  return (
    <section aria-labelledby="description-title" className="sf-product-detail__surface">
      <h2 id="description-title">{cs.product.details}</h2>
      {productDescriptionParagraphs.length > 0 ? (
        productDescriptionParagraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)
      ) : (
        <p>{cs.productPage.descriptionUnavailable}</p>
      )}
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

const ProductVariantTable = ({ data }: { data: ProductPageData }) => {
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

const ProductRecommendations = ({ data }: { data: ProductPageData }) => {
  const { cs, recommendations, relatedProducts, toProductSummary } = data;
  return (
    recommendations.length > 0 && (
      <section
        aria-labelledby="product-recommendations-title"
        className="sf-product-detail__surface sf-section sf-section--product-recommendations"
      >
        <h2 id="product-recommendations-title">
          {relatedProducts.length ? cs.productPage.related : cs.catalog.recommendations}
        </h2>
        <ProductGrid
          action="detail"
          columns="related"
          products={recommendations.map(toProductSummary)}
        />
      </section>
    )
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
      <h1>{product.name}</h1>
      <Image
        alt={product.imageAlt}
        height={824}
        loading="eager"
        sizes="(max-width: 760px) 100vw, 50vw"
        src={product.imageSrc}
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

const ProductPage = async (props: ProductPageProps) => {
  const data = await loadProductPage(props);
  const {
    category,
    categoryTrail,
    cs,
    detailVariant,
    hasMultipleVariants,
    invalidSingleSelection,
    product,
    productDescriptionParagraphs,
    purchaseProduct,
    tableVariants,
  } = data;
  const page = (
    <StorefrontShell activeCategorySlug={category?.slug}>
      <StorefrontBreadcrumbs
        className="sf-product-detail-breadcrumb"
        items={[
          { href: "/", label: cs.header.home },
          ...categoryTrail.map((item) => ({
            href: `/kategorie/${item.slug}`,
            label: item.name,
          })),
          { label: product.name },
        ]}
      />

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
          <ProductGallery data={data} />

          <ProductSummary data={data} />
        </section>

        <ProductDescription data={data} />

        <ProductVariantTable data={data} />

        <ProductRecommendations data={data} />
      </article>

      {hasMultipleVariants && (
        <ProductVariantDetail
          allowConfiguredCutting={data.allowConfiguredCutting}
          descriptionParagraphs={productDescriptionParagraphs}
          detailVariant={detailVariant}
          product={purchaseProduct}
          variants={tableVariants}
        />
      )}

      {/* Printed by the print action only (display: none on screen); hidden from assistive technology. */}

      <ProductPrintSheet data={data} />
    </StorefrontShell>
  );
  // The browser navigation gets only this category branch, not the whole tree. The variant table and the
  // variant detail dialog share one on-demand read of every variant.
  return (
    <CategoryBranch activeSlug={category?.slug}>
      <ProductVariantsProvider slug={product.slug}>{page}</ProductVariantsProvider>
    </CategoryBranch>
  );
};

export default ProductPage;
