"use client";

import { readSearchQuery } from "@app/merchandise-storefront-contracts/search-text";
import type { Dispatch, SetStateAction } from "react";
import { createContext, useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { ActionIcon } from "@techsio/ui-kit/atoms/action-icon";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Checkbox } from "@techsio/ui-kit/atoms/checkbox";
import { AvailabilityStatus } from "@techsio/ui-kit/molecules/availability-status";
import { Dialog } from "@techsio/ui-kit/molecules/dialog";
import { FormCheckbox } from "@techsio/ui-kit/molecules/form-checkbox";
import { SearchForm } from "@techsio/ui-kit/molecules/search-form";
import { DataTable } from "@techsio/ui-kit/organisms/data-table";
import type { CellContext, ColumnDef } from "@techsio/ui-kit/organisms/data-table";
import { useOfferGeneration, useRefusedRead } from "@/components/product-offers";
import type { OfferGeneration } from "@/components/product-offers";
import { loadFavoriteProduct } from "@/features/favorites/catalog";
import type { FavoriteCatalogProduct } from "@/features/favorites/catalog";
import { matchesProductVariantSearch } from "@/lib/product-variant-search";
import { describeVariantAvailability } from "@/lib/variant-availability";
import { displayedAmounts } from "@/lib/product-price";
import type { CatalogProductVariant } from "@/ontos/catalog-types";
import { useDictionary, useMarket, useMoney } from "@/ontos/market-context";

const CatalogRequest = ({
  generation,
  loadFailed,
  onError,
  onLoad,
  productId,
  slug,
}: {
  generation: OfferGeneration;
  loadFailed: string;
  onError: (message: string) => void;
  onLoad: (catalog: FavoriteCatalogProduct) => void;
  productId: string;
  slug: string;
}) => {
  const refuseRead = useRefusedRead();
  // A layout effect is cleaned up with the sign-out itself: no answer for the ended session gets in between.
  useLayoutEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const value = await loadFavoriteProduct(slug, controller.signal, generation.asGuest);
        if (!controller.signal.aborted) {
          if (value.sessionRefused === true) {
            refuseRead?.(generation.id);
          }
          // A reassigned slug must never offer another product's variants.
          if (value.product.id === productId) {
            onLoad(value);
          } else {
            onError(loadFailed);
          }
        }
      } catch {
        if (!controller.signal.aborted) {
          onError(loadFailed);
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [generation, loadFailed, onError, onLoad, productId, refuseRead, slug]);
  return null;
};

const SelectionContext = createContext<Set<string> | null>(null);
const SetSelectionContext = createContext<Dispatch<SetStateAction<Set<string>>> | null>(null);

const SelectionCell = ({ row }: CellContext<CatalogProductVariant>) => {
  const selected = useContext(SelectionContext);
  const setSelected = useContext(SetSelectionContext);
  const cs = useDictionary();
  const id = useId();
  if (selected === null || setSelected === null) {
    throw new Error("Variant selection cells need a selection provider.");
  }
  return (
    <label className="sf-favorites-check" htmlFor={id}>
      <Checkbox
        aria-label={cs.variants.selectVariant(row.original.sku)}
        checked={selected.has(row.original.id)}
        id={id}
        onChange={() => {
          setSelected((current) => {
            const next = new Set(current);
            if (next.has(row.original.id)) {
              next.delete(row.original.id);
            } else {
              next.add(row.original.id);
            }
            return next;
          });
        }}
      />
    </label>
  );
};

const VariantCell = ({ row }: CellContext<CatalogProductVariant>) => (
  <span className="sf-favorites-variant">{row.original.label}</span>
);

const SkuCell = ({ row }: CellContext<CatalogProductVariant>) => (
  <span className="sf-favorites-sku">{row.original.sku}</span>
);

const StockCell = ({ row }: CellContext<CatalogProductVariant>) => {
  const cs = useDictionary();
  const channel = useMarket();
  return (
    <AvailabilityStatus
      {...describeVariantAvailability(cs, row.original, channel)}
      showIcon={false}
    />
  );
};

const PriceCell = ({ row }: CellContext<CatalogProductVariant>) => {
  const cs = useDictionary();
  const money = useMoney();
  const channel = useMarket();
  const variant = row.original;
  if ((variant.priceUnavailableReason ?? "") !== "" || variant.priceMinor <= 0) {
    return <span className="sf-favorites-price">{cs.product.priceUnavailable}</span>;
  }
  const net = variant.priceTiers.find(
    (tier) => tier.priceMinor === variant.priceMinor,
  )?.priceExcludingVatMinor;
  const amounts = displayedAmounts(variant.priceMinor, net, channel, cs, money);
  return (
    <span className="sf-favorites-price">
      <span>
        {amounts.primary} / {variant.unit}
      </span>
      {amounts.secondary !== null && (
        <small className="block font-normal text-fg-secondary">{amounts.secondary}</small>
      )}
    </span>
  );
};

const priceColumnHeader = (
  cs: ReturnType<typeof useDictionary>,
  channel: ReturnType<typeof useMarket>,
) =>
  channel?.brand === "akros" && channel.business === true
    ? cs.product.priceExcludingVat
    : cs.product.priceIncludingVat;

/** Variants priced for another session are dropped and read again; the choice itself carries no price and stays. */
const useSessionCatalog = () => {
  const generation = useOfferGeneration();
  const [readFor, setReadFor] = useState(generation);
  const [catalog, setCatalog] = useState<FavoriteCatalogProduct>();
  const [error, setError] = useState("");
  if (readFor.id !== generation.id) {
    setReadFor(generation);
    setCatalog(undefined);
    setError("");
  }
  return { catalog, error, generation, setCatalog, setError };
};

export const VariantSelectionDialog = ({
  allowEmpty = false,
  confirmLabel,
  description,
  finalFocusEl,
  initialSelection,
  onClose,
  onConfirm,
  productId,
  productName,
  requireChange = false,
  slug,
  submitErrorMessage,
  title,
}: {
  allowEmpty?: boolean;
  confirmLabel: string;
  description?: string;
  finalFocusEl: () => HTMLElement | null;
  initialSelection: string[];
  onClose: () => void;
  onConfirm: (
    variants: CatalogProductVariant[],
    catalog: FavoriteCatalogProduct,
  ) => void | Promise<void>;
  productId: string;
  productName: string;
  requireChange?: boolean;
  slug: string;
  submitErrorMessage?: string;
  title: string;
}) => {
  const cs = useDictionary();
  const channel = useMarket();
  const { catalog, error, generation, setCatalog, setError } = useSessionCatalog();
  const [selected, setSelected] = useState(() => new Set(initialSelection));
  const [query, setQuery] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const heading = useRef<HTMLSpanElement>(null);
  const variants = catalog?.variants ?? [];
  const search = readSearchQuery(query);
  const filtered = variants.filter((item) => matchesProductVariantSearch(item, search));
  const visibleSelected = filtered.filter((item) => selected.has(item.id)).length;
  const allFiltered = filtered.length > 0 && visibleSelected === filtered.length;
  const initialIds = new Set(initialSelection);
  const changed =
    selected.size !== initialIds.size || [...selected].some((id) => !initialIds.has(id));
  const save = async () => {
    if (!catalog) {
      return;
    }
    const chosen = variants.filter((item) => selected.has(item.id));
    const confirm = async () => {
      try {
        await onConfirm(chosen, catalog);
        return true;
      } catch {
        return false;
      }
    };
    setSubmitting(true);
    const confirmed = await confirm();
    setSubmitting(false);
    if (confirmed) {
      onClose();
    } else {
      setError(submitErrorMessage ?? cs.variants.submitFailed);
    }
  };
  const columns: ColumnDef<CatalogProductVariant>[] = [
    {
      cell: SelectionCell,
      header: cs.variants.selection,
      id: "selection",
      meta: { width: "var(--dimension-60)" },
    },
    { cell: VariantCell, header: cs.variants.variant, id: "variant" },
    { cell: SkuCell, header: cs.product.table.code, id: "sku" },
    { cell: StockCell, header: cs.product.table.availability, id: "stock" },
    {
      cell: PriceCell,
      header: priceColumnHeader(cs, channel),
      id: "price",
    },
  ];
  return (
    <Dialog
      actions={
        <>
          <span className="sf-favorites-total">{cs.variants.selectedTotal(selected.size)}</span>
          <Button appearance="outline" onClick={onClose} severity="secondary" size="md">
            {cs.variants.cancel}
          </Button>
          <Button
            disabled={
              !catalog ||
              submitting ||
              (requireChange && !changed) ||
              (!allowEmpty && !variants.some((item) => selected.has(item.id)))
            }
            onClick={() => {
              void save();
            }}
            severity="primary"
            size="md"
          >
            {submitting ? cs.variants.processing : confirmLabel}
          </Button>
        </>
      }
      className="sf-favorites-dialog"
      closeOnInteractOutside={false}
      customTrigger
      finalFocusEl={finalFocusEl}
      hideCloseButton
      initialFocusEl={() => heading.current}
      onOpenChange={({ open }) => {
        if (!open) {
          onClose();
        }
      }}
      open
      placement="center"
      size="xl"
      title={
        <span ref={heading} tabIndex={-1}>
          {title}
        </span>
      }
    >
      <CatalogRequest
        generation={generation}
        key={attempt}
        loadFailed={cs.variants.loadFailed}
        onError={setError}
        onLoad={setCatalog}
        productId={productId}
        slug={slug}
      />
      <ActionIcon
        aria-label={cs.variants.closeSelection}
        className="sf-favorites-close"
        icon="token-icon-close"
        onClick={onClose}
        size="md"
      />
      <p className="sf-favorites-product">{productName}</p>
      {error && (
        <div className="sf-favorite-message" role="alert">
          {error}
          {!catalog && (
            <Button
              appearance="outline"
              onClick={() => {
                setError("");
                setAttempt((value) => value + 1);
              }}
              severity="secondary"
              size="sm"
            >
              {cs.variants.retry}
            </Button>
          )}
        </div>
      )}
      {!catalog && !error && <output>{cs.variants.loading}</output>}
      {catalog && (
        <>
          <SearchForm
            onSubmit={(event) => event.preventDefault()}
            onValueChange={setQuery}
            size="md"
            value={query}
          >
            <SearchForm.Label>{cs.variants.search}</SearchForm.Label>
            <SearchForm.Control>
              <SearchForm.Input
                aria-label={cs.variants.search}
                placeholder={cs.variants.searchPlaceholder}
              />
              <SearchForm.ClearButton aria-label={cs.variants.clearSearch} />
            </SearchForm.Control>
          </SearchForm>
          <div className="sf-favorites-selection">
            <FormCheckbox
              checked={allFiltered}
              disabled={!filtered.length}
              indeterminate={visibleSelected > 0 && !allFiltered}
              onCheckedChange={(checked) =>
                setSelected((current) => {
                  const next = new Set(current);
                  for (const item of filtered) {
                    if (checked) {
                      next.add(item.id);
                    } else {
                      next.delete(item.id);
                    }
                  }
                  return next;
                })
              }
            >
              {cs.variants.selectAllResults(filtered.length)}
            </FormCheckbox>
            <output>
              {cs.variants.selectedCount(selected.size)}
              {selected.size > visibleSelected
                ? cs.variants.outsideFilter(selected.size - visibleSelected)
                : ""}
            </output>
          </div>
          <SelectionContext value={selected}>
            <SetSelectionContext value={setSelected}>
              <DataTable
                appearance="line"
                caption={description}
                className="sf-favorites-table"
                columns={columns}
                data={filtered}
                enablePagination={false}
                enableSorting={false}
                getRowId={(item) => item.id}
                renderEmpty={() => <output>{cs.variants.noSearchMatch}</output>}
                size="sm"
                slotProps={{ root: { className: "sf-favorites-table__root" } }}
                stickyHeader
              />
            </SetSelectionContext>
          </SelectionContext>
        </>
      )}
    </Dialog>
  );
};
