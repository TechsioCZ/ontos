"use client";

import StoreLink from "@/components/store-link";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Link } from "@techsio/ui-kit/atoms/link";
import { FormInput } from "@/components/form-controls";
import type { CategoryFilters as Filters } from "@/ontos/category-filters";
import { useDictionary, useStoreHref } from "@/ontos/market-context";

export const CategoryFilters = ({
  count,
  filters,
  pathname,
}: {
  count: number;
  filters: Filters;
  pathname: string;
}) => {
  const cs = useDictionary();
  const href = useStoreHref();
  return (
    <form
      action={href(pathname)}
      aria-label={cs.filters.formLabel}
      className="mb-6 grid min-w-0 gap-4 rounded-sm border-(length:--border-sm) border-base-dark bg-base p-4"
      method="get"
    >
      <FormInput
        defaultValue={filters.q}
        id="category-query"
        label={cs.filters.query}
        name="q"
        placeholder={cs.filters.queryPlaceholder}
        size="sm"
      />
      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-base-dark pt-4">
        <p className="text-sm text-(--color-fg-secondary)">
          {cs.filters.found}: <strong>{count}</strong>. {cs.filters.unitPriceNote}
        </p>
        <div className="flex flex-wrap items-center gap-4">
          <Link as={StoreLink} href={pathname} size="current">
            {cs.filters.clear}
          </Link>
          <Button severity="primary" size="sm" type="submit" uppercase>
            {cs.filters.submit}
          </Button>
        </div>
      </div>
    </form>
  );
};
