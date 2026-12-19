"use client";

import { Icon } from "@techsio/ui-kit/atoms/icon";
import { Link } from "@techsio/ui-kit/atoms/link";
import { SearchForm } from "@techsio/ui-kit/molecules/search-form";
import { useRouter } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, useTransition } from "react";
import type { MouseEvent, ReactNode } from "react";

import { categoryFilterHref, createCategoryFilterSync } from "@/lib/category-filter-sync";
import type { CategoryFilters as Filters } from "@/ontos/category-filters";
import { useDictionary, useStoreHref } from "@/ontos/market-context";

/**
 * The category search and the list it filters. Typing updates the list as you go: the URL is kept in step with
 * `router.replace` and the server renders the answer, so the first load, back/forward and shared links all
 * show the same list. `children` is that server-rendered list; it stays on screen, dimmed, while the next one loads.
 */
export const CategoryFilters = ({
  children,
  count,
  filters,
  pathname,
}: {
  children?: ReactNode;
  count: number;
  filters: Filters;
  pathname: string;
}) => {
  const cs = useDictionary();
  const href = useStoreHref();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const target = href(pathname);
  const createSync = () =>
    createCategoryFilterSync({
      initialQuery: filters.q,
      navigate: (query) =>
        startTransition(() => router.replace(categoryFilterHref(target, query), { scroll: false })),
      pathname: target,
    });
  const [sync, setSync] = useState(createSync);
  if (sync.pathname !== target) {
    // Another category (or market path): a new box, seeded from its own URL.
    setSync(createSync());
  }
  const draft = useSyncExternalStore(sync.subscribe, sync.getDraft, () => filters.q);
  useEffect(() => sync.dispose, [sync]);
  useEffect(() => sync.received(filters.q), [sync, filters.q]);

  const active = draft.trim() !== "";
  const handleSubmit = () => sync.flush();
  const clear = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    sync.clear();
  };

  return (
    <>
      <div className="sf-category-filters" data-testid="category-filters">
        <SearchForm
          action={target}
          aria-label={cs.filters.formLabel}
          method="get"
          onSubmit={handleSubmit}
          onValueChange={(value) => (value === "" ? sync.clear() : sync.input(value))}
          size="md"
          value={draft}
        >
          <SearchForm.Label className="sr-only">{cs.filters.query}</SearchForm.Label>
          <SearchForm.Control className="sf-category-filters__control">
            <Icon
              aria-hidden
              className="sf-category-filters__icon"
              icon="token-icon-search"
              size="md"
            />
            <SearchForm.Input
              autoComplete="off"
              data-testid="category-search-input"
              enterKeyHint="search"
              hideSearchClear
              name="q"
              placeholder={cs.filters.queryPlaceholder}
            />
            <SearchForm.ClearButton />
          </SearchForm.Control>
        </SearchForm>
        <div className="sf-category-filters__meta">
          <p
            aria-atomic="true"
            aria-live="polite"
            className="sf-category-filters__count"
            data-count={count}
            data-pending={pending ? "" : undefined}
            data-testid="category-result-count"
          >
            {cs.filters.found}: <strong>{count}</strong>
          </p>
          <p className="sf-category-filters__note">{cs.filters.unitPriceNote}</p>
          {active && (
            <Link
              className="sf-category-filters__clear"
              data-testid="category-clear-filters"
              href={target}
              onClick={clear}
              size="current"
            >
              {cs.filters.clear}
            </Link>
          )}
        </div>
      </div>
      <div
        aria-busy={pending}
        className="sf-category-results"
        data-pending={pending ? "" : undefined}
        data-testid="category-product-list"
      >
        {children}
      </div>
    </>
  );
};
