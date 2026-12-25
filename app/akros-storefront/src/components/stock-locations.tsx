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
  if (mode === "row") {
    const inStock = locations.flatMap((location) => {
      if (location.quantity === undefined) {
        return [];
      }
      const amount = Number(location.quantity);
      return Number.isFinite(amount) && amount > 0
        ? [{ name: location.name, quantity: location.quantity }]
        : [];
    });
    if (inStock.length === 0) {
      return null;
    }
    return (
      <Tooltip
        appearance="outline"
        content={
          <ul className="sf-variant-table__stock-tooltip">
            {locations.map((location) => (
              <li key={`${location.name}-${location.quantity ?? "unknown"}`}>
                <span>{location.name}</span>{" "}
                <strong>
                  {location.quantity === undefined
                    ? cs.product.stockLocationUnknown
                    : `${quantityText(location.quantity, locale)} ${unit}`}
                </strong>
              </li>
            ))}
          </ul>
        }
        placement="bottom"
      >
        <button className="sf-variant-table__stock-summary" type="button">
          {cs.product.stockLocationsSummary(inStock.length)}
        </button>
      </Tooltip>
    );
  }
  return (
    <dl aria-label={cs.product.stockLocations} className="sf-variant-detail__stock-locations">
      <div>
        <dt>{cs.product.stockLocations}</dt>
        <dd>
          <ul>
            {locations.map((location) => (
              <li key={`${location.name}-${location.quantity ?? "unknown"}`}>
                <span>{location.name}</span>{" "}
                <strong>
                  {location.quantity === undefined
                    ? cs.product.stockLocationUnknown
                    : `${quantityText(location.quantity, locale)} ${unit}`}
                </strong>
              </li>
            ))}
          </ul>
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
  ...list
}: StockLocationListProps & { pending?: PendingStockLocations }) => {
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
