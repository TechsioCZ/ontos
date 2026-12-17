"use client";

import { useState } from "react";
import StoreLink from "@/components/store-link";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Link } from "@techsio/ui-kit/atoms/link";
import { FormInput } from "@/components/form-controls";
import { Select } from "@techsio/ui-kit/molecules/select";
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
  const sortOptions = [
    { label: cs.filters.sortName, value: "name" },
    { label: cs.filters.sortPriceAsc, value: "price-asc" },
    { label: cs.filters.sortPriceDesc, value: "price-desc" },
  ];
  const [chosenSort, setChosenSort] = useState<string | null>(null);
  const sort = chosenSort ?? filters.sort;
  return (
    <form
      action={href(pathname)}
      aria-label={cs.filters.formLabel}
      className="mb-6 grid min-w-0 gap-4 rounded-sm border-(length:--border-sm) border-base-dark bg-base p-4"
      method="get"
    >
      <div className="grid min-w-0 items-end gap-4 sm:grid-cols-2">
        <FormInput
          defaultValue={filters.q}
          id="category-query"
          label={cs.filters.query}
          name="q"
          placeholder={cs.filters.queryPlaceholder}
          size="sm"
        />
        <Select
          id="category-sort"
          items={sortOptions}
          onValueChange={({ value }) => setChosenSort(value[0] ?? "name")}
          size="sm"
          value={[sort]}
        >
          <Select.Label>{cs.filters.sort}</Select.Label>
          <Select.Control>
            <Select.Trigger>
              <Select.ValueText />
            </Select.Trigger>
          </Select.Control>
          <Select.Positioner>
            <Select.Content>
              {sortOptions.map((item) => (
                <Select.Item item={item} key={item.value}>
                  <Select.ItemText>{item.label}</Select.ItemText>
                  <Select.ItemIndicator />
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Positioner>
        </Select>
      </div>
      <input name="sort" type="hidden" value={sort} />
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
