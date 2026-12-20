import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "@rstest/core";
import { StockLocations } from "@/components/stock-locations";
import { dictionaryFor } from "@/i18n";

const locations = [
  { name: "Sklad Praha", quantity: "3" },
  { name: "Sklad Ostrava", quantity: "0" },
  { name: "Sklad Brno" },
];

describe("StockLocations", () => {
  it("summarizes the in-stock warehouses on a variant row", () => {
    render(
      <StockLocations
        dictionary={dictionaryFor("cs")}
        locale="cs"
        locations={locations}
        mode="row"
        unit="ks"
      />,
    );
    expect(screen.getByRole("button")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("lists every warehouse with its figure or unknown state in the variant detail", () => {
    render(
      <StockLocations
        dictionary={dictionaryFor("cs")}
        locale="cs"
        locations={locations}
        mode="detail"
        unit="ks"
      />,
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(locations.length);
  });

  it("renders nothing when no warehouse is known", () => {
    const { container } = render(
      <StockLocations
        dictionary={dictionaryFor("cs")}
        locale="cs"
        locations={[]}
        mode="detail"
        unit="ks"
      />,
    );
    expect(container.childElementCount).toBe(0);
  });
});
