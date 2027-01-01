import { afterEach, expect, it } from "@rstest/core";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { cartLineKey, getLineTotal } from "@/features/cart/cart-state";
import { serializeCuttingNotes } from "@/features/checkout/cutting-note";
import type { CuttingNotes } from "@/features/checkout/cutting-note";
import { CuttingNoteFields } from "@/features/checkout/cutting-note-fields";
import { renderStorefront } from "../support/storefront";

afterEach(cleanup);

const material = {
  imageAlt: "",
  imageSrc: "",
  minimumQuantity: 1,
  name: "Kulatina",
  priceExcludingVatMinor: 10_000,
  priceMinor: 12_100,
  productId: "rod",
  quantity: 2,
  sku: "ROD-110",
  slug: "rod",
  stockCount: 10,
  unit: "m",
  variantId: "110",
  vatRate: 21,
};

const StatefulCuttingNotes = () => {
  const [values, setValues] = useState<CuttingNotes>({});
  return (
    <CuttingNoteFields
      helpText="Počet a délka dílů"
      lines={[material]}
      note={"x".repeat(100)}
      notes={values}
      onChange={(key, value) =>
        setValues((current) => ({
          ...current,
          [key]: value,
        }))
      }
    />
  );
};

it("keeps an unpriced request on the chosen variant without adding a fee or changing metres", () => {
  const other = { ...material, sku: "ROD-90", variantId: "90" };
  const quoted = { ...material, cut: { cutLengthMm: 1000, pieceCount: 2 } };
  const pieces = { ...material, sku: "PCS", unit: "ks", variantId: "pcs" };
  const lines = [other, pieces, quoted, Object.freeze(material)];
  const total = getLineTotal(material);
  expect(total).not.toBeNull();
  const notes = {
    [cartLineKey(pieces)]: "not metres",
    [cartLineKey(quoted)]: "already priced",
  };
  renderStorefront(
    <CuttingNoteFields
      helpText="Počet a délka dílů"
      lines={lines}
      note="Osobní odběr"
      notes={notes}
      onChange={(key, value) => {
        notes[key] = value;
      }}
    />,
  );
  expect(screen.getAllByRole("textbox")).toHaveLength(2);
  fireEvent.change(screen.getByRole("textbox", { name: /ROD-110/u }), {
    target: { value: "2 × 1000 mm" },
  });
  expect(serializeCuttingNotes("Osobní odběr", lines, notes)).toBe(
    "Osobní odběr\nŘezání [ROD-110, 2 m]: 2 × 1000 mm",
  );
  expect(serializeCuttingNotes("Osobní odběr", [other], notes)).toBe("Osobní odběr");
  expect(getLineTotal(material)).toBe(total);
});

it("clamps a cutting note to the remaining combined order-note budget", () => {
  renderStorefront(<StatefulCuttingNotes />);
  const field = screen.getByRole("textbox", { name: /ROD-110/u });
  const max = 160 - 100 - 1 - "Řezání [ROD-110, 2 m]: ".length;
  expect(field).toHaveProperty("maxLength", max);
  fireEvent.change(field, { target: { value: "y".repeat(max + 5) } });
  expect(field).toHaveProperty("value", "y".repeat(max));
});
