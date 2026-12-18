"use client";

import { Skeleton } from "@techsio/ui-kit/atoms/skeleton";

const Bar = ({
  className,
  severity,
}: {
  className?: string;
  severity?: "primary" | "secondary";
}) => (
  <Skeleton.Rectangle aria-hidden className={`rounded-sm ${className ?? ""}`} severity={severity} />
);

const BreadcrumbSkeleton = ({ className }: { className?: string }) => (
  <Bar className={`h-4 w-72 max-w-[65%] ${className ?? ""}`} />
);

const ProductCardSkeleton = () => (
  <article className="min-w-0">
    <div className="sf-product-card sf-catalog-product-card flex h-full flex-col gap-product-card-col-layout rounded-product-card bg-product-card-bg p-product-card-padding shadow-(--shadow-sm)">
      <Skeleton.Rectangle
        aria-hidden
        className="rounded-sm"
        style={{
          aspectRatio: "var(--aspect-product-card-image)",
          borderRadius: "var(--radius-product-card-image)",
        }}
      />
      <div className="grid justify-items-center gap-1.5">
        <Bar className="h-3.5 w-[88%] md:h-4" />
        <Bar className="h-3.5 w-[64%] md:h-4" />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 py-1">
        <Bar className="h-3.5 w-20 md:h-4" />
        <Bar className="h-4 w-24 rounded-full" />
      </div>
      <div className="grid gap-1.5">
        <Bar className="h-3 w-full md:h-3.5" />
        <Bar className="h-3 w-4/5 md:h-3.5" />
      </div>
      <Bar className="mt-auto mx-auto h-5 w-24 md:h-6" />
      <Bar className="h-11 w-full md:h-10" />
    </div>
  </article>
);

const CatalogProductGridSkeleton = ({ count = 8 }: { count?: number }) => (
  <div className="sf-product-grid" data-sf-product-listing="catalog">
    {Array.from({ length: count }, (_, index) => (
      <ProductCardSkeleton key={index} />
    ))}
  </div>
);

const FeaturedProductGridSkeleton = ({ count = 8 }: { count?: number }) => (
  <div
    className="grid grid-cols-1 gap-x-5 gap-y-12 px-4 min-[431px]:grid-cols-2 min-[1101px]:grid-cols-4 max-md:gap-x-3 max-md:gap-y-6 max-md:px-2"
    data-sf-product-listing="featured"
  >
    {Array.from({ length: count }, (_, index) => (
      <ProductCardSkeleton key={index} />
    ))}
  </div>
);

const PaginationSkeleton = () => (
  <div aria-hidden className="sf-pagination">
    <Bar className="h-9 w-9" />
    <Bar className="h-9 w-9" />
    <Bar className="h-9 w-9" />
    <Bar className="h-9 w-9" />
  </div>
);

const CategoryFiltersSkeleton = () => (
  <div className="mb-6 grid min-w-0 gap-4 rounded-sm border-(length:--border-sm) border-base-dark bg-base p-4">
    <div className="grid min-w-0 items-end gap-4 sm:grid-cols-2">
      <div className="grid gap-2">
        <Bar className="h-4 w-28" />
        <Bar className="h-(--dimension-44) w-full" />
      </div>
      <div className="grid gap-2">
        <Bar className="h-4 w-20" />
        <Bar className="h-(--dimension-44) w-full" />
      </div>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-4 border-t border-base-dark pt-4">
      <Bar className="h-4 w-64 max-w-[70%]" />
      <div className="flex flex-wrap items-center gap-4">
        <Bar className="h-5 w-24" />
        <Bar className="h-(--dimension-40) w-28" />
      </div>
    </div>
  </div>
);

export const HomeRouteSkeleton = () => (
  <div className="grid gap-(--sf-section-gap)">
    <Skeleton.Rectangle aria-hidden className="aspect-[933/260] w-full rounded-sm" />
    <section className="grid gap-4">
      <div className="flex min-h-(--dimension-48) items-center bg-base-dark px-(--dimension-20) py-(--dimension-8)">
        <Skeleton.Rectangle aria-hidden className="h-5 w-40 max-w-[50%] rounded-sm bg-white/25" />
      </div>
      <FeaturedProductGridSkeleton />
    </section>
    <section className="mt-20 grid gap-3 px-2 max-md:mt-8">
      <Bar className="h-4 w-full" />
      <Bar className="h-4 w-full" />
      <Bar className="h-4 max-w-[82%]" />
      <Bar className="h-4 max-w-[68%]" />
    </section>
  </div>
);

export const CategoryRouteSkeleton = () => (
  <div className="grid gap-(--sf-section-gap)">
    <BreadcrumbSkeleton />
    <section className="sf-section sf-product-listing-section">
      <div className="sf-category-heading sf-category-heading--centered justify-items-center">
        <Bar className="h-7 w-64 max-w-[70%] md:h-9" />
      </div>
    </section>
    <CategoryFiltersSkeleton />
    <section className="sf-section sf-product-listing-section">
      <CatalogProductGridSkeleton />
      <PaginationSkeleton />
    </section>
  </div>
);

export const SearchRouteSkeleton = () => (
  <div className="grid gap-(--sf-section-gap)">
    <BreadcrumbSkeleton />
    <section className="sf-section sf-product-listing-section">
      <div className="sf-category-heading">
        <Bar className="h-7 w-64 max-w-[70%] md:h-9" />
        <Bar className="h-4 w-48 max-w-[55%]" />
      </div>
      <CatalogProductGridSkeleton />
      <PaginationSkeleton />
    </section>
  </div>
);

const VariantRowsSkeleton = () => (
  <div className="overflow-hidden rounded-data-table border-(length:--border-table-width) border-table-border bg-base">
    <div className="hidden bg-base-dark px-4 py-3 md:grid md:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)_64px_110px_110px_minmax(0,1.5fr)] md:gap-4">
      <Bar className="h-4 w-2/3 bg-white/25" />
      <Bar className="h-4 w-3/4 bg-white/25" />
      <Bar className="h-4 w-8 bg-white/25" />
      <Bar className="h-4 w-20 bg-white/25" />
      <Bar className="h-4 w-16 bg-white/25" />
      <Bar className="h-4 w-3/4 bg-white/25" />
    </div>
    <div aria-hidden>
      {Array.from({ length: 6 }, (_, index) => (
        <div
          className="grid gap-3 border-t border-table-border p-4 md:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)_64px_110px_110px_minmax(0,1.5fr)] md:items-center md:gap-4"
          key={index}
        >
          <div className="grid gap-1.5">
            <Bar className="h-4 w-3/4" />
            <Bar className="h-3 w-1/2" />
          </div>
          <Bar className="h-4 w-32 max-w-full" />
          <Bar className="h-4 w-8" />
          <Bar className="h-4 w-20" />
          <Bar className="h-5 w-24" />
          <div className="flex flex-wrap gap-2">
            <Bar className="h-10 w-24" />
            <Bar className="h-10 w-24" />
            <Bar className="h-10 w-32" />
          </div>
        </div>
      ))}
    </div>
  </div>
);

export const ProductRouteSkeleton = () => (
  <div className="grid gap-(--sf-section-gap)">
    <BreadcrumbSkeleton className="sf-product-detail-breadcrumb" />
    <article className="sf-product-detail">
      <section className="sf-product-detail__overview">
        <div className="sf-product-detail__gallery">
          <Skeleton.Rectangle
            aria-hidden
            className="w-full rounded-sm"
            style={{
              aspectRatio: "var(--sf-product-detail-image-aspect-ratio)",
              borderRadius: "var(--sf-product-detail-image-radius)",
            }}
          />
        </div>
        <div className="sf-product-detail__summary">
          <div className="sf-product-detail__heading">
            <Bar className="h-7 w-[92%] md:h-8" />
            <Bar className="h-7 w-[62%] md:h-8" />
            <div className="flex flex-wrap gap-2">
              <Bar className="h-5 w-14 rounded-full" />
              <Bar className="h-5 w-16 rounded-full" />
              <Bar className="h-5 w-24 rounded-full" />
            </div>
          </div>
          <div className="grid gap-2">
            {Array.from({ length: 4 }, (_, index) => (
              <div className="flex items-baseline justify-between gap-4" key={index}>
                <Bar className="h-4 w-28" />
                <Bar className="h-4 w-24" />
              </div>
            ))}
          </div>
          <Bar className="h-5 w-40" />
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <Bar className="h-5 w-32" />
            <Bar className="h-5 w-28" />
            <Bar className="h-5 w-24" />
            <Bar className="h-5 w-28" />
          </div>
          <div className="grid gap-2 border-t border-(--sf-product-detail-divider-color) pt-4">
            <Bar className="h-5 w-36" />
            <Bar className="h-4 w-full" />
            <Bar className="h-4 max-w-[78%]" />
            <Bar className="h-4 w-32" />
          </div>
        </div>
      </section>
      <section className="sf-product-detail__surface">
        <Bar className="h-7 w-48 max-w-[60%]" />
        <Bar className="h-4 w-full" />
        <Bar className="h-4 max-w-[78%]" />
      </section>
      <section aria-label="Varianty produktu" className="sf-variant-purchase">
        <div className="grid gap-3 rounded-sm border border-base-dark p-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] md:items-end">
          <div className="grid gap-2">
            <Bar className="mx-auto h-3.5 w-24" />
            <Bar className="h-3 w-full rounded-full" />
          </div>
          <div className="grid gap-2">
            <Bar className="mx-auto h-3.5 w-24" />
            <Bar className="h-3 w-full rounded-full" />
          </div>
          <Bar className="h-9 w-36 max-w-full" />
        </div>
        <Bar className="h-4 w-40" />
        <VariantRowsSkeleton />
        <div aria-hidden className="flex justify-center gap-2">
          <Bar className="h-9 w-9" />
          <Bar className="h-9 w-9" />
          <Bar className="h-9 w-9" />
          <Bar className="h-9 w-9" />
        </div>
      </section>
    </article>
  </div>
);
