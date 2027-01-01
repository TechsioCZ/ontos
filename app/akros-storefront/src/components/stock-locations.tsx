import { Tooltip } from "@techsio/ui-kit/atoms/tooltip";
import { Suspense, use } from "react";
import type { CSSProperties } from "react";
import type { Dictionary } from "@/i18n";
import type { CatalogStockLocation, PendingStockLocations } from "@/ontos/catalog-types";

const quantityText = (quantity: string, locale: string) =>
  Number(quantity).toLocaleString(locale, { maximumFractionDigits: 6 });

interface StockLocationListProps {
  dictionary: Dictionary;
  locale: string;
  locations?: readonly CatalogStockLocation[];
  mode: "row" | "detail";
  unit: string;
}

const StockLocationList = ({
  dictionary: cs,
  locale,
  locations,
  mode,
  unit,
}: StockLocationListProps) => {
  if (locations === undefined || locations.length === 0) {
    return null;
  }
  const rows = locations.map((location) => (
    <li key={`${location.name}-${location.quantity ?? "in-stock"}`}>
      <span>{location.name}</span>{" "}
      <strong>
        {location.quantity === undefined
          ? cs.product.stockStatus["in-stock"]
          : `${quantityText(location.quantity, locale)} ${unit}`}
      </strong>
    </li>
  ));
  if (mode === "row") {
    return (
      <Tooltip
        appearance="outline"
        content={<ul className="sf-variant-table__stock-tooltip">{rows}</ul>}
        placement="bottom"
      >
        <button className="sf-variant-table__stock-summary" type="button">
          {cs.product.stockLocations}
        </button>
      </Tooltip>
    );
  }
  return (
    <dl aria-label={cs.product.stockLocations} className="sf-variant-detail__stock-locations">
      <div>
        <dt>{cs.product.stockLocations}</dt>
        <dd>
          <ul>{rows}</ul>
        </dd>
      </div>
    </dl>
  );
};

const ArrivingStockLocations = ({
  pending,
  ...list
}: StockLocationListProps & { pending: PendingStockLocations }) => (
  <StockLocationList {...list} locations={use(pending.locations)} />
);

/** A unit's warehouses, or the held place a pending list streams into without moving what is around it. */
export const StockLocations = ({
  pending,
  visible = true,
  ...list
}: StockLocationListProps & { pending?: PendingStockLocations; visible?: boolean }) => {
  if (!visible) {
    return null;
  }
  if (pending === undefined) {
    return <StockLocationList {...list} />;
  }
  const place: CSSProperties & { "--sf-stock-lines": number } = {
    "--sf-stock-lines": pending.lines,
  };
  return (
    <div
      className="sf-stock-place"
      data-held={pending.lines > 0 ? list.mode : undefined}
      style={place}
    >
      {/* Keyed by the read: a navigation on the page (the variant detail) shows at once, not when its list arrives. */}
      <Suspense fallback={null} key={pending.id}>
        <ArrivingStockLocations {...list} pending={pending} />
      </Suspense>
    </div>
  );
};
