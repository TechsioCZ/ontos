"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ActionIcon } from "@techsio/ui-kit/atoms/action-icon";
import { Button } from "@techsio/ui-kit/atoms/button";
import { AvailabilityStatus } from "@techsio/ui-kit/molecules/availability-status";
import { Dialog } from "@techsio/ui-kit/molecules/dialog";
import { ProductPurchaseForm } from "@/features/cart/product-purchase-form";
import { useProductVariants } from "@/features/cart/product-variants-context";
import { FavoriteButton } from "@/features/favorites/favorite-button";
import { buildVariantDetailHref } from "@/lib/product-variant-links";
import { formatWeight, priceUnavailableText } from "@/lib/format";
import { getProductDescriptionParagraphs } from "@app/merchandise-storefront-contracts/storefront-seo";
import { displayedAmounts } from "@/lib/product-price";
import { showsWarehouseDetails } from "@/lib/product-stock";
import { describeVariantAvailability } from "@/lib/variant-availability";
import type { CatalogPurchaseProduct, CatalogPurchaseVariant } from "@/ontos/catalog-types";
import {
  useDictionary,
  useFormatPrice,
  useMarket,
  useMoney,
  useStoreHref,
} from "@/ontos/market-context";
import { ProductShare } from "./product-share";
import { ProductVariantActions } from "./product-variant-actions";
import { ProductVariantImage } from "./product-variant-image";
import { StockLocations } from "./stock-locations";

const variantAmounts = (
  variant: CatalogPurchaseVariant,
  channel: ReturnType<typeof useMarket>,
  cs: ReturnType<typeof useDictionary>,
  money: ReturnType<typeof useMoney>,
) => {
  const base = variant.priceTiers.find((entry) => entry.priceMinor === variant.priceMinor);
  return displayedAmounts(variant.priceMinor, base?.priceExcludingVatMinor, channel, cs, money);
};

const subscribeToMount = () => () => {
  // The mount snapshot is constant, so there is no subscription to clean up.
};
const clientMounted = () => true;
const serverMounted = () => false;

const UnavailableVariantDetail = ({
  load,
  pending,
  status,
}: {
  load: ReturnType<typeof useProductVariants>["load"];
  pending: boolean;
  status: ReturnType<typeof useProductVariants>["list"]["status"];
}) => {
  const cs = useDictionary();
  if (pending) {
    return <output>{cs.variants.loading}</output>;
  }
  if (status === "failed") {
    return (
      <p role="alert">
        {cs.variants.loadFailed}{" "}
        <Button appearance="outline" onClick={load} severity="secondary" size="sm">
          {cs.variants.retry}
        </Button>
      </p>
    );
  }
  return <p role="alert">{cs.variants.notInCatalog}</p>;
};

const VariantDetailBody = ({
  allowConfiguredCutting,
  descriptionParagraphs,
  product,
  variant,
}: {
  allowConfiguredCutting?: boolean;
  descriptionParagraphs: readonly string[];
  product: CatalogPurchaseProduct;
  variant: CatalogPurchaseVariant;
}) => {
  const cs = useDictionary();
  const money = useMoney();
  const formatPrice = useFormatPrice();
  const channel = useMarket();
  const amounts = variantAmounts(variant, channel, cs, money);
  const common = { productId: product.id, productName: product.name, productSlug: product.slug };
  const variantDescription = getProductDescriptionParagraphs(
    variant.description !== undefined && variant.description !== "" ? [variant.description] : [],
  );
  const description =
    variantDescription.length > 0
      ? variantDescription
      : getProductDescriptionParagraphs(descriptionParagraphs);
  return (
    <div className="sf-variant-detail__body">
      <ProductVariantImage
        alt={variant.label}
        fallback={product.imageSrc}
        key={variant.id}
        src={variant.imageSrc}
      />
      <div className="sf-variant-detail__info">
        <p>{product.name}</p>
        <dl className="sf-variant-detail__parameters">
          <div>
            <dt>{cs.variants.variantSku}</dt>
            <dd data-variant-detail-sku>{variant.sku}</dd>
          </div>
          <div>
            <dt>{cs.product.measurementUnit}</dt>
            <dd>{variant.unit}</dd>
          </div>
          <div>
            <dt>{cs.product.minimumOrder}</dt>
            <dd>
              {variant.minimumQuantity.toLocaleString(money.locale)} {variant.unit}
            </dd>
          </div>
          {variant.packageQuantity === 0
            ? 0
            : variant.packageQuantity !== undefined && (
                <div>
                  <dt>{cs.variants.packaging}</dt>
                  <dd>
                    {variant.packageQuantity.toLocaleString(money.locale)} {variant.unit}
                  </dd>
                </div>
              )}
          <div>
            <dt>{cs.productPage.weight}</dt>
            <dd>
              {formatWeight(variant.sourceNetWeight, money.locale) ?? cs.variants.weightUnknown}
            </dd>
          </div>
          {variant.parameters.map((parameter) => (
            <div key={`${parameter.label}-${parameter.value}`}>
              <dt>{parameter.label}</dt>
              <dd>
                {parameter.value} {parameter.unit}
              </dd>
            </div>
          ))}
        </dl>
        <AvailabilityStatus {...describeVariantAvailability(cs, variant, channel)} />
        <StockLocations
          dictionary={cs}
          locale={money.locale}
          locations={variant.stockLocations}
          mode="detail"
          pending={variant.pendingStockLocations}
          unit={variant.unit}
          visible={showsWarehouseDetails(channel)}
        />
        <div className="sf-variant-detail__price">
          {(variant.priceUnavailableReason !== undefined &&
            variant.priceUnavailableReason !== "") ||
          variant.priceMinor <= 0 ? (
            <>
              <strong>{cs.product.priceUnavailable}</strong>
              <span>
                {variant.priceUnavailableReason !== undefined &&
                variant.priceUnavailableReason !== ""
                  ? priceUnavailableText(variant.priceUnavailableReason, cs, money)
                  : cs.product.noValidPrice}
              </span>
            </>
          ) : (
            <>
              {variant.originalPriceMinor !== undefined &&
                variant.originalPriceMinor > variant.priceMinor && (
                  <s className="text-xs text-fg-secondary">
                    {formatPrice(variant.originalPriceMinor)}
                  </s>
                )}
              <strong>
                {amounts.primary} / {variant.unit}
              </strong>
              {amounts.secondary !== null && <span>{amounts.secondary}</span>}
            </>
          )}
        </div>
        {variant.priceTiers.length > 1 &&
          (variant.priceUnavailableReason === undefined ||
            variant.priceUnavailableReason === "") && (
            <dl aria-label={cs.product.quantityPricing} className="sf-price-tiers">
              {variant.priceTiers.map((tier) => {
                const prices = displayedAmounts(
                  tier.priceMinor,
                  tier.priceExcludingVatMinor,
                  channel,
                  cs,
                  money,
                );
                return (
                  <div key={tier.minimumQuantity}>
                    <dt>
                      {cs.product.from} {tier.minimumQuantity.toLocaleString(money.locale)}{" "}
                      {variant.unit}
                    </dt>
                    <dd>
                      {prices.primary}
                      <span className="sf-price-tiers__net">{prices.secondary}</span>
                    </dd>
                  </div>
                );
              })}
            </dl>
          )}
        <ProductPurchaseForm
          allowConfiguredCutting={allowConfiguredCutting}
          key={variant.id}
          product={product}
          variant={variant}
        />
        <section
          aria-label={cs.variants.actions}
          className="sf-product-actions flex flex-wrap gap-x-(--sf-product-actions-column-gap) gap-y-(--dimension-8)"
        >
          <FavoriteButton {...common} placement="action" variantId={variant.id} />
          <ProductVariantActions {...common} variantId={variant.id} />
          <ProductShare {...common} productName={variant.label} variantId={variant.id} />
        </section>
        <p className="sf-variant-detail__note">{cs.variants.browserOnlyNote}</p>
      </div>
      <section
        aria-label={cs.variants.variantDescription}
        className="sf-variant-detail__description"
      >
        <h3>
          {variantDescription.length > 0
            ? cs.variants.variantDescription
            : cs.variants.sharedDescription}
        </h3>
        {description.length > 0 ? (
          description.map((paragraph) => <p key={paragraph}>{paragraph}</p>)
        ) : (
          <p>{cs.productPage.descriptionUnavailable}</p>
        )}
      </section>
    </div>
  );
};

/**
 * The `?variantDetail=<id>` modal of a product with several variants. `variants` is the same array the
 * variant table renders (one RSC payload copy); a long table sends only its first page, so the server adds the
 * requested variant as `detailVariant` and any other comes from the page's one variant read.
 * OntOS has no variant description, so the product's is shown.
 */
export const ProductVariantDetail = ({
  allowConfiguredCutting,
  descriptionParagraphs,
  detailVariant,
  product,
  variants,
}: {
  allowConfiguredCutting?: boolean;
  descriptionParagraphs: readonly string[];
  detailVariant?: CatalogPurchaseVariant;
  product: CatalogPurchaseProduct;
  variants: readonly CatalogPurchaseVariant[];
}) => {
  const cs = useDictionary();
  const storeHref = useStoreHref();
  const router = useRouter();
  const search = useSearchParams();
  // The kit's portalled Dialog assigns different useId positions during SSR.
  const mounted = useSyncExternalStore(subscribeToMount, clientMounted, serverMounted);
  const id = search.get("variantDetail");
  const hasId = id !== null && id !== "";
  // A direct URL/reload has no prior list entry to return to.
  const fromList = useRef(!hasId);
  const heading = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!hasId) {
      fromList.current = true;
    }
  }, [hasId]);
  const { list, load } = useProductVariants();
  const variant =
    (hasId ? variants.find((item) => item.id === id) : undefined) ??
    (detailVariant?.id === id ? detailVariant : undefined) ??
    (list.status === "ready" ? list.variants.find((item) => item.id === id) : undefined);
  const missing = mounted && hasId && variant === undefined;
  useEffect(() => {
    if (missing && list.status === "idle") {
      load();
    }
  }, [missing, list.status, load]);
  if (!mounted || id === null || id === "") {
    return null;
  }
  const pending = variant === undefined && (list.status === "idle" || list.status === "loading");
  const close = () => {
    if (fromList.current) {
      router.back();
    } else {
      window.history.replaceState(
        null,
        "",
        storeHref(buildVariantDetailHref(product.slug, null, search.toString())),
      );
    }
  };
  return (
    <Dialog
      actions={
        <Button appearance="outline" onClick={close} severity="secondary" size="md">
          {cs.variants.close}
        </Button>
      }
      className="sf-variant-detail"
      closeOnInteractOutside={false}
      customTrigger
      finalFocusEl={() =>
        document.querySelector<HTMLElement>(`[data-variant-detail-link="${CSS.escape(id)}"]`) ??
        document.querySelector<HTMLElement>("#product-variants")
      }
      hideCloseButton
      initialFocusEl={() => heading.current}
      onOpenChange={({ open }) => {
        if (!open) {
          close();
        }
      }}
      open
      placement="center"
      size="xl"
      title={
        <span className="sf-variant-detail__title" ref={heading} tabIndex={-1}>
          {variant?.label ?? (pending ? cs.variants.loading : cs.variants.detailUnavailable)}
        </span>
      }
    >
      <ActionIcon
        aria-label={cs.variants.closeDetail}
        className="sf-variant-detail__close"
        icon="token-icon-close"
        onClick={close}
        size="md"
      />
      {variant ? (
        <VariantDetailBody
          allowConfiguredCutting={allowConfiguredCutting}
          descriptionParagraphs={descriptionParagraphs}
          product={product}
          variant={variant}
        />
      ) : (
        <UnavailableVariantDetail load={load} pending={pending} status={list.status} />
      )}
    </Dialog>
  );
};
