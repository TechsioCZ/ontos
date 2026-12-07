"use client";

import { useState } from "react";
import StoreLink from "@/components/store-link";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Link } from "@techsio/ui-kit/atoms/link";
import { FormInput } from "@/components/form-controls";
import { Select } from "@techsio/ui-kit/molecules/select";
import { currencySymbol } from "@/lib/format";
import type { CategoryFilters as Filters } from "@/ontos/category-filters";
import { useDictionary, useMoney, useStoreHref } from "@/ontos/market-context";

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
  const symbol = currencySymbol(useMoney());
  const href = useStoreHref();
  const availabilityOptions = [
    { label: cs.filters.availabilityAll, value: "all" },
    { label: cs.filters.availabilityInStock, value: "in-stock" },
    { label: cs.filters.availabilityOutOfStock, value: "out-of-stock" },
  ];
  const sortOptions = [
    { label: cs.filters.sortName, value: "name" },
    { label: cs.filters.sortPriceAsc, value: "price-asc" },
    { label: cs.filters.sortPriceDesc, value: "price-desc" },
  ];
  const [chosenAvailability, setChosenAvailability] = useState<string | null>(null);
  const [chosenSort, setChosenSort] = useState<string | null>(null);
  const availability =
    chosenAvailability ?? (filters.availability === "" ? "all" : filters.availability);
  const sort = chosenSort ?? filters.sort;
  const invalidRange =
    filters.minMinor !== undefined &&
    filters.maxMinor !== undefined &&
    filters.minMinor > filters.maxMinor;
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
        <fieldset className="grid min-w-0 grid-cols-2 gap-3">
          <legend className="sr-only">{cs.filters.priceLegend}</legend>
          <FormInput
            defaultValue={filters.min}
            id="category-min"
            inputMode="decimal"
            label={cs.filters.priceFrom(symbol)}
            name="min"
            pattern="[0-9]+([.,][0-9]{1,2})?"
            placeholder={cs.filters.pricePlaceholder}
            size="sm"
          />
          <FormInput
            defaultValue={filters.max}
            id="category-max"
            inputMode="decimal"
            label={cs.filters.priceTo(symbol)}
            name="max"
            pattern="[0-9]+([.,][0-9]{1,2})?"
            placeholder={cs.filters.pricePlaceholder}
            size="sm"
          />
        </fieldset>
        <div className="grid min-w-0 grid-cols-1 gap-4 sm:col-span-2 sm:grid-cols-2">
          <Select
            id="category-availability"
            items={availabilityOptions}
            onValueChange={({ value }) => setChosenAvailability(value[0] ?? "all")}
            size="sm"
            value={[availability]}
          >
            <Select.Label>{cs.filters.availability}</Select.Label>
            <Select.Control>
              <Select.Trigger>
                <Select.ValueText />
              </Select.Trigger>
            </Select.Control>
            <Select.Positioner>
              <Select.Content>
                {availabilityOptions.map((item) => (
                  <Select.Item item={item} key={item.value}>
                    <Select.ItemText>{item.label}</Select.ItemText>
                    <Select.ItemIndicator />
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Positioner>
          </Select>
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
      </div>
      <input name="availability" type="hidden" value={availability === "all" ? "" : availability} />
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
      {invalidRange && (
        <p className="text-sm text-(--color-danger)" role="alert">
          {cs.filters.invalidRange}
        </p>
      )}
    </form>
  );
};
