"use client";

import Image from "next/image";
import { needsMediaSession } from "@/ontos/media-path";
import StoreLink from "@/components/store-link";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { ProductCard } from "@techsio/ui-kit/molecules/product-card";

import { AddToCartButton } from "@/features/cart/add-to-cart-button";
import { salesUnitLabel } from "@/features/cart/cart-state";
import { FavoriteButton } from "@/features/favorites/favorite-button";
import { useDictionary, useMarket, useMoney } from "@/ontos/market-context";
import { formatPrice } from "@/lib/format";
import { describeCatalogPrice, displayedAmounts } from "@/lib/product-price";
import { itemStockLabel, productStockTone, stockStatusLabel } from "@/lib/product-stock";
import type { CartItemSnapshot } from "@/features/cart/cart-state";
import type { CatalogProductCard } from "@/ontos/catalog-types";

export interface ProductGridItem extends CatalogProductCard {
  detailHref?: string;
  /** Favourite target of the card: `null` = the whole product, absent = `variantId`. */
  favoriteVariantId?: string | null;
  /** The sales unit of the price, where the card states no stock quantity. */
  priceUnit?: string;
  /** The product name when `name` describes a variant. */
  productName?: string;
  /** Search results: which variant(s) of the group the query hit. */
  searchMatchLabel?: string;
  /** The concrete variant this card stands for (a single search hit). */
  variantId?: string;
  variantLabel?: string;
}

type Dictionary = ReturnType<typeof useDictionary>;
type Money = ReturnType<typeof useMoney>;

const getFavoriteVariantId = (product: ProductGridItem) => {
  if (product.favoriteVariantId === undefined) {
    return product.variantId ?? (product.hasVariants ? undefined : null);
  }
  return product.favoriteVariantId;
};

const ProductTags = ({ cs, product }: { cs: Dictionary; product: ProductGridItem }) => {
  let promotion = null;
  if (product.isSale) {
    promotion = (
      <Badge
        severity="discount"
        size="sm"
        title={product.hasVariants ? cs.product.tags.saleVariants : undefined}
      >
        {cs.product.tags.sale}
      </Badge>
    );
  } else if (product.isAction) {
    promotion = (
      <Badge
        severity="discount"
        size="sm"
        title={product.hasVariants ? cs.product.tags.actionVariants : undefined}
      >
        {cs.product.tags.action}
      </Badge>
    );
  }
  if (!(product.isRecommended || product.isSale || product.isAction || product.isNew)) {
    return null;
  }
  return (
    <div
      className="absolute top-0 left-0 grid justify-items-start gap-1 pr-11"
      data-sf-product-tags
    >
      {product.isRecommended && (
        <Badge severity="primary" size="sm">
          {cs.product.tags.recommended}
        </Badge>
      )}
      {promotion}
      {product.isNew && (
        <Badge severity="secondary" size="sm">
          {cs.product.tags.new}
        </Badge>
      )}
    </div>
  );
};

const isBackorderCard = (channel: ReturnType<typeof useMarket>, product: ProductGridItem) =>
  channel?.brand === "akros" &&
  (product.stock.status === "out-of-stock" || product.stock.status === "below-package");

const productCardStockLabel = (
  cs: Dictionary,
  channel: ReturnType<typeof useMarket>,
  product: ProductGridItem,
) => {
  if (product.stock.kind !== "quantity") {
    return cs.product.stockStatus[product.stock.status];
  }
  if (channel?.brand === "akros" && channel.business === true) {
    return itemStockLabel(
      cs,
      {
        availabilityUnknown: product.availabilityUnknown,
        belowPackage: product.stock.belowPackage,
        stockCount: product.stock.stockCount,
        unit: product.stock.unit,
      },
      channel,
    );
  }
  return stockStatusLabel(cs, product.stock.status, product.stock.belowPackage, product.stock.unit);
};

const priceUnitOf = ({ priceUnit = "", stock }: ProductGridItem) =>
  (stock.kind === "quantity" ? stock.unit : priceUnit).trim();

const ProductPriceContent = ({
  cs,
  money,
  price,
  product,
}: {
  cs: Dictionary;
  money: Money;
  price: ReturnType<typeof describeCatalogPrice>;
  product: ProductGridItem;
}) => {
  const channel = useMarket();
  if (price.kind !== "unavailable" && isBackorderCard(channel, product)) {
    return cs.product.onOrder;
  }
  const amounts =
    channel?.brand === "akros"
      ? displayedAmounts(product.priceMinor, product.priceExcludingVatMinor, channel, cs, money)
      : undefined;
  const unit = amounts ? priceUnitOf(product) : "";
  const perUnit = unit === "" ? "" : ` /\u00A0${salesUnitLabel(unit)}`;
  const currentPrice = amounts ? (
    <span className="grid gap-1">
      <span>
        {product.priceIsFrom && `${cs.product.from} `}
        {amounts.primary}
        {perUnit}
      </span>
      {amounts.secondary !== null && (
        <small className="font-normal text-fg-secondary">
          {amounts.secondary}
          {perUnit}
        </small>
      )}
    </span>
  ) : (
    price.label
  );
  const comparisonPrice = product.originalPriceMinor;
  const hasDiscount =
    !product.priceIsFrom &&
    Number.isSafeInteger(product.priceMinor) &&
    product.priceMinor > 0 &&
    comparisonPrice !== undefined &&
    Number.isSafeInteger(comparisonPrice) &&
    comparisonPrice > product.priceMinor;
  if (hasDiscount) {
    const discountPercentage = Math.round((1 - product.priceMinor / comparisonPrice) * 100);
    return (
      <>
        <span className="sf-product-card__discount">
          {discountPercentage === 0 ? "<1%" : `-${discountPercentage}%`}
        </span>
        <span className="flex flex-wrap items-baseline justify-center gap-1">
          <span>{currentPrice}</span>
          <del className="sf-product-card__original-price">
            <span className="sr-only">{cs.product.originalPrice}: </span>
            {formatPrice(comparisonPrice, money)}
            {amounts && ` ${cs.product.includingVat}`}
            {perUnit}
          </del>
        </span>
      </>
    );
  }
  if (price.kind === "unavailable") {
    return (
      <span className="sf-product-card__price-unavailable grid gap-1">
        {price.label}
        <small className="font-normal text-fg-secondary">{price.reason}</small>
      </span>
    );
  }
  return currentPrice;
};

const renderProductAction = ({
  action,
  cs,
  detailHref,
  product,
}: {
  action: "purchase" | "detail";
  cs: Dictionary;
  detailHref: string;
  product: ProductGridItem;
}) => {
  const canAddToCart =
    action === "purchase" &&
    !product.hasVariants &&
    (product.priceUnavailableReason === undefined || product.priceUnavailableReason === "") &&
    product.priceMinor > 0 &&
    product.stock.kind === "quantity" &&
    product.stock.status === "in-stock";
  if (canAddToCart && product.stock.kind === "quantity") {
    const item: CartItemSnapshot = {
      imageAlt: product.imageAlt,
      imageSrc: product.imageSrc,
      minimumQuantity: product.stock.minimumQuantity,
      name: product.productName ?? product.name,
      priceExcludingVatMinor: product.priceExcludingVatMinor,
      priceMinor: product.priceMinor,
      productId: product.id,
      quantityStep: product.stock.quantityStep,
      sku: product.sku,
      slug: product.slug,
      stockCount: product.stock.stockCount,
      unit: product.stock.unit,
    };
    if (product.variantId !== undefined && product.variantId !== "") {
      item.variantId = product.variantId;
    }
    if (product.customerPrice) {
      item.yourPrice = true;
    }
    if (product.variantLabel !== undefined && product.variantLabel !== "") {
      item.variantLabel = product.variantLabel;
    }
    return <AddToCartButton item={item} quantity={product.stock.minimumQuantity} />;
  }
  return (
    <LinkButton as={StoreLink} block href={detailHref} severity="primary" size="sm" uppercase>
      {product.hasVariants ? cs.product.chooseVariant : cs.actions.viewDetail}
    </LinkButton>
  );
};

export const ProductGrid = ({
  action = "purchase",
  belowFold = false,
  columns = "catalog",
  products,
}: {
  action?: "purchase" | "detail";
  /** The page opens above this grid: its photos wait, so they do not slow down the ones in view. */
  belowFold?: boolean;
  columns?: "catalog" | "checkout" | "featured" | "related";
  products: ProductGridItem[];
}) => {
  const cs = useDictionary();
  const money = useMoney();
  const channel = useMarket();
  const isListing = columns === "catalog" || columns === "featured";
  const imageSizes = isListing
    ? "(max-width: 359px) 100vw, (max-width: 1100px) 50vw, 234px"
    : "(max-width: 430px) 100vw, (max-width: 1100px) 50vw, 234px";
  // Related products always follow the whole product detail.
  const eagerImages = belowFold || columns === "related" ? 0 : 4;
  let gridClassName = "sf-product-grid";
  if (columns === "featured") {
    gridClassName =
      "grid grid-cols-1 gap-x-5 gap-y-12 px-4 min-[431px]:grid-cols-2 min-[1101px]:grid-cols-4 max-md:gap-x-3 max-md:gap-y-6 max-md:px-2";
  } else if (columns === "checkout") {
    gridClassName = "grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3";
  }

  return (
    <div className={gridClassName} data-sf-product-listing={isListing ? columns : undefined}>
      {products.map((product, index) => {
        const detailHref = product.detailHref ?? `/produkt/${product.slug}`;
        // Groups show the owner-provided lower bound; a concrete item shows its exact price.
        const price = describeCatalogPrice(product, cs, money);
        const priceUnavailable = price.kind === "unavailable";
        const onOrder = !priceUnavailable && isBackorderCard(channel, product);
        const supportingText = product.description.trim() || `${cs.product.sku}: ${product.sku}`;

        return (
          <article className="min-w-0" key={product.variantId ?? product.id}>
            <ProductCard
              className="sf-product-card sf-catalog-product-card shadow-(--shadow-sm)"
              layout="column"
            >
              <div className="relative">
                <StoreLink
                  aria-label={product.name}
                  className="sf-catalog-product-card__image-link"
                  href={detailHref}
                >
                  <Image
                    alt={product.imageAlt}
                    className="sf-catalog-product-card__image block h-full object-contain"
                    fetchPriority={eagerImages === 0 ? "low" : undefined}
                    height={480}
                    loading={index < eagerImages ? "eager" : "lazy"}
                    sizes={imageSizes}
                    src={product.imageSrc}
                    unoptimized={needsMediaSession(product.imageSrc, channel?.business)}
                    width={480}
                  />
                  <ProductTags cs={cs} product={product} />
                </StoreLink>
                <FavoriteButton
                  placement="card"
                  productId={product.id}
                  productName={product.productName ?? product.name}
                  productSlug={product.slug}
                  variantId={getFavoriteVariantId(product)}
                />
              </div>

              <ProductCard.Name className="sf-catalog-product-card__name m-0 text-center">
                <StoreLink className="sf-product-card__name-link" href={detailHref}>
                  {product.name}
                </StoreLink>
              </ProductCard.Name>

              <div className="sf-product-card__stock-row flex flex-wrap items-center justify-between gap-2 py-1">
                {!onOrder && (
                  <ProductCard.Stock
                    className="sf-catalog-product-card__stock m-0 uppercase"
                    status={productStockTone(product.stock.status)}
                  >
                    {productCardStockLabel(cs, channel, product)}
                  </ProductCard.Stock>
                )}
                {product.hasVariants && product.priceIsFrom && (
                  <Badge className="whitespace-nowrap" severity="secondary" size="sm">
                    {cs.product.moreVariants}
                  </Badge>
                )}
              </div>

              <p className="sf-product-card__description m-0 line-clamp-2 min-h-[2.8em] text-sm leading-normal text-(--color-fg-secondary)">
                {supportingText}
              </p>
              {product.searchMatchLabel !== undefined && product.searchMatchLabel !== "" && (
                <p className="sf-product-card__search-match m-0 text-xs leading-[1.4] text-(--color-fg-secondary)">
                  {product.searchMatchLabel}
                </p>
              )}

              <ProductCard.Price
                className={`mt-auto mb-0 text-center ${columns === "checkout" ? "leading-(--sf-checkout-heading-leading)" : ""}`}
                data-sf-product-price
              >
                <ProductPriceContent cs={cs} money={money} price={price} product={product} />
              </ProductCard.Price>
              {product.customerPrice && !priceUnavailable && !onOrder && (
                <p
                  className="m-0 text-center text-xs leading-[1.4] text-(--color-fg-secondary)"
                  data-sf-your-price=""
                >
                  {cs.product.yourPrice}{" "}
                  {channel?.brand !== "akros" &&
                    `${formatPrice(product.customerPrice.netMinor, money)} ${cs.product.excludingVat}`}
                </p>
              )}

              <ProductCard.Actions className="mt-auto block [&>*]:w-full" data-sf-product-actions>
                {renderProductAction({ action, cs, detailHref, product })}
              </ProductCard.Actions>
            </ProductCard>
          </article>
        );
      })}
    </div>
  );
};
