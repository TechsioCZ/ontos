import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StockLocations } from "@/components/stock-locations";
import { dictionaryFor } from "@/i18n";

const locations = [
  { name: "Sklad Praha", quantity: "3" },
  { name: "Sklad Ostrava", quantity: "0" },
  { name: "Sklad Brno" },
];

describe("StockLocations", () => {
  it("shows only warehouses with positive stock on a variant row", () => {
    const { container } = render(
      <StockLocations
        dictionary={dictionaryFor("cs")}
        locale="cs"
        locations={locations}
        mode="row"
        unit="ks"
      />,
    );
    expect(container.textContent).toBe("Sklad Praha: 3 ks");
    expect(container.textContent).not.toContain("Sklad Ostrava");
    expect(container.textContent).not.toContain("Sklad Brno");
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
    expect(screen.getByText("Sklady")).toBeTruthy();
    expect(screen.getByText("Sklad Praha")).toBeTruthy();
    expect(screen.getByText("3 ks")).toBeTruthy();
    expect(screen.getByText("Sklad Ostrava")).toBeTruthy();
    expect(screen.getByText("0 ks")).toBeTruthy();
    expect(screen.getByText("Sklad Brno")).toBeTruthy();
    expect(screen.getByText("Neznámé")).toBeTruthy();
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
    expect(container.textContent).toBe("");
  });
});
