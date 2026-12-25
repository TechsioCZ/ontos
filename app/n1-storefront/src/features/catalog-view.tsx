"use client";

import NextLink from "next/link";
import NextImage from "next/image";
import { ProductCard } from "@techsio/ui-kit/molecules/product-card";
import { AvailabilityStatus } from "@techsio/ui-kit/molecules/availability-status";
import { PriceBlock } from "@techsio/ui-kit/molecules/price-block";
import { CatalogLink, Link } from "@/features/plain-link";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import type { Dictionary } from "@/i18n";
import type { CatalogModel } from "@/ontos/catalog-model";
import { priceProps } from "./price-props";
import { CardVariants } from "./card-variants";
import { CardPurchase } from "./card-purchase";
import { ProductLabels } from "./product-labels";

const stockStatus = {
  available: "in-stock",
  limited: "limited-stock",
  unavailable: "out-of-stock",
} as const;

interface CatalogViewProps {
  catalog: Omit<CatalogModel, "categories">;
  dictionary: Dictionary;
  locale: string;
  presentation?: "featured" | "listing" | "related";
  title: string;
}

/** Kit composition over the owner's projected price and availability. */
export const CatalogView = ({
  catalog,
  dictionary: d,
  locale,
  presentation = "featured",
  title,
}: CatalogViewProps) => {
  if (!catalog.configured || catalog.products.length === 0) {
    return (
      <section
        className={presentation === "featured" ? "mx-auto max-w-n1-content px-4 py-12" : "py-6"}
      >
        {presentation === "featured" && <h1 className="mb-6 text-lg font-bold">{title}</h1>}
        <output>{catalog.configured ? d.empty : d.offerMissing}</output>
        {presentation === "listing" && (
          <div className="mt-6">
            <LinkButton
              appearance="outline"
              as={NextLink}
              href={`/${locale}`}
              severity="secondary"
              size="md"
            >
              {d.backHome}
            </LinkButton>
          </div>
        )}
      </section>
    );
  }
  return (
    <section
      aria-label={title}
      className={
        presentation === "featured"
          ? "n1-catalog-cards n1-featured-cards mx-auto max-w-n1-content py-n1-section"
          : "n1-catalog-cards n1-listing-cards"
      }
    >
      {presentation === "featured" && (
        <div className="mb-6 flex items-center gap-4">
          <div className="h-px flex-1 bg-border-primary" />
          <h1
            className="w-46.5 shrink-0 text-center text-lg leading-n1-copy font-bold md:w-60"
            id="catalog-title"
          >
            {title}
          </h1>
          <div className="h-px flex-1 bg-border-primary" />
        </div>
      )}
      <div
        className={
          presentation === "featured"
            ? "grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4"
            : "grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4"
        }
      >
        {catalog.products.map((product, index) => (
          <ProductCard key={product.id} layout="column" presentation="featured" shadow={false}>
            <ProductLabels className="justify-center" dictionary={d} labels={product.labels} />
            <div className="text-center md:h-n1-card-name">
              <ProductCard.Name>
                <Link
                  as={CatalogLink}
                  href={`/${locale}/produkt/${encodeURIComponent(product.slug)}`}
                >
                  {product.name}
                </Link>
              </ProductCard.Name>
            </div>
            {product.description !== "" && (
              <p className="line-clamp-2 text-center text-sm text-fg-secondary">
                {product.description}
              </p>
            )}
            <div className="mx-auto aspect-square w-full max-w-n1-product-image">
              <Link
                aria-hidden="true"
                as={CatalogLink}
                href={`/${locale}/produkt/${encodeURIComponent(product.slug)}`}
                tabIndex={-1}
              >
                {product.image === null ? (
                  <div className="flex aspect-square items-center justify-center bg-fill-surface p-4 text-center text-sm text-fg-secondary">
                    {d.imageUnavailable}
                  </div>
                ) : (
                  <ProductCard.Image
                    alt={product.name}
                    as={NextImage}
                    height={256}
                    loading={presentation === "listing" && index === 0 ? "eager" : "lazy"}
                    objectFit="contain"
                    src={product.image}
                    width={256}
                  />
                )}
              </Link>
            </div>
            <div
              className={(product.variantPreview?.length ?? 0) > 0 ? undefined : "hidden md:block"}
            >
              <CardVariants
                key={`${locale}:${product.id}:${product.slug}`}
                locale={locale}
                product={product}
              />
            </div>
            <div className="flex justify-center">
              {product.stock === "unknown" ? (
                <AvailabilityStatus
                  label={d.stock[product.stock]}
                  showIcon={false}
                  status={product.stock}
                />
              ) : (
                <ProductCard.Stock status={stockStatus[product.stock]}>
                  {d.stock[product.stock]}
                </ProductCard.Stock>
              )}
            </div>
            <div className="flex flex-col items-center justify-center gap-0 md:flex-row md:flex-wrap md:gap-4">
              <PriceBlock {...priceProps(product, d, locale)} />
              {(product.variantCount ?? 0) > 0 ? (
                <LinkButton
                  appearance="solid"
                  as={CatalogLink}
                  density="compact"
                  href={`/${locale}/produkt/${encodeURIComponent(product.slug)}`}
                  severity="secondary"
                  size="sm"
                  uppercase
                >
                  {d.detail}
                </LinkButton>
              ) : (
                <CardPurchase dictionary={d} product={product} />
              )}
            </div>
          </ProductCard>
        ))}
      </div>
    </section>
  );
};
