import { defaultAkrosParcelSettings } from "@app/merchandise-storefront-contracts/akros-shipping";
import { shippingForCart } from "@/features/checkout/shipping-for-cart";
import { parseStoredCart } from "@/features/cart/cart-storage";
import { describe, expect, it } from "@rstest/core";

import {
  cartLineKey,
  cartReducer,
  createEmptyCart,
  getCartItemCount,
  getMaximumOrderQuantity,
  getCartSubtotal,
  getLineNet,
  getLineTotal,
  normalizeOrderQuantity,
} from "@/features/cart/cart-state";
import type { CartItemSnapshot } from "@/features/cart/cart-state";

const screw: CartItemSnapshot = {
  imageAlt: "Screw",
  imageSrc: "/screw.png",
  minimumQuantity: 1,
  name: "Screw",
  priceExcludingVatMinor: 1066,
  priceMinor: 1290,
  productId: "product-screw",
  sku: "SKU-1",
  slug: "screw",
  stockCount: 100,
  unit: "ks",
  vatRate: 21,
};

const variant = (id: string, priceMinor = 194, priceExcludingVatMinor = 160): CartItemSnapshot => ({
  ...screw,
  priceExcludingVatMinor,
  priceMinor,
  productId: "product-hex-bolt",
  variantId: id,
  variantLabel: id,
});

describe("local demo cart", () => {
  it("restores only valid price group stamps without dropping the line", () => {
    const restore = (priceGroupStamp: string) =>
      parseStoredCart(
        JSON.stringify({ lines: [{ ...screw, priceGroupStamp, quantity: 1 }], version: 3 }),
      ).lines;
    const stamp = "a".repeat(64);
    expect(restore(stamp)).toEqual([{ ...screw, priceGroupStamp: stamp, quantity: 1 }]);
    for (const invalid of ["g".repeat(64), `${stamp}0`, "a"]) {
      expect(restore(invalid)).toEqual([{ ...screw, quantity: 1 }]);
    }
  });

  it("adds a new product and merges subsequent quantities", () => {
    const once = cartReducer(createEmptyCart(), { item: screw, quantity: 1, type: "add" });
    const three = cartReducer(once, { item: screw, quantity: 2, type: "add" });

    expect(three.lines).toEqual([{ ...screw, quantity: 3 }]);
    expect(getCartItemCount(three)).toBe(1);
  });

  it("keeps separately selected product variants as distinct cart lines", () => {
    const firstVariant = cartReducer(createEmptyCart(), {
      item: variant("hex-bolt-m2x5"),
      quantity: 1,
      type: "add",
    });
    const secondVariant = cartReducer(firstVariant, {
      item: variant("hex-bolt-m2x8"),
      quantity: 1,
      type: "add",
    });

    expect(secondVariant.lines).toEqual([
      { ...variant("hex-bolt-m2x5"), quantity: 1 },
      { ...variant("hex-bolt-m2x8"), quantity: 1 },
    ]);
    expect(getCartItemCount(secondVariant)).toBe(2);
  });

  it("restores equal metre quantities as distinct cut requests and removes only the chosen one", () => {
    const profile = { ...variant("profile"), quantity: 2, quantityStep: 2, unit: "m" };
    const twoPieces = { ...profile, cut: { cutLengthMm: 1000, pieceCount: 2 } };
    const onePiece = { ...profile, cut: { cutLengthMm: 2000, pieceCount: 1 } };
    const cart = parseStoredCart(
      JSON.stringify({ lines: [profile, twoPieces, onePiece], version: 3 }),
    );
    expect(cart.lines).toEqual([profile, twoPieces, onePiece]);
    expect(new Set(cart.lines.map(cartLineKey)).size).toBe(3);

    const added = cartReducer(cart, { item: profile, quantity: 2, type: "add" });
    expect(added.lines).toEqual([{ ...profile, quantity: 4 }, twoPieces, onePiece]);
    expect(cartReducer(added, { item: twoPieces, quantity: 2, type: "add" })).toBe(added);
    expect(cartReducer(added, { lineKey: cartLineKey(twoPieces), type: "remove" }).lines).toEqual([
      { ...profile, quantity: 4 },
      onePiece,
    ]);
  });

  it("does not restore inconsistent or obsolete cutting details as plain metres", () => {
    const profile = { ...variant("profile"), quantity: 2, unit: "m" };
    const cart = parseStoredCart(
      JSON.stringify({
        lines: [
          { ...profile, cut: { cutLengthMm: 1000, pieceCount: 1 } },
          { ...profile, cut: { cutLengthMm: 1000, pieceCount: 2.5 } },
          { ...profile, cutLengthMm: 1000, pieceCount: 2 },
        ],
        version: 3,
      }),
    );
    expect(cart.lines).toEqual([]);
  });

  it("removes a line when its quantity is set to zero", () => {
    const cart = { lines: [{ ...screw, quantity: 2 }], version: 3 as const };

    expect(
      cartReducer(cart, {
        productId: screw.productId,
        quantity: 0,
        type: "set-quantity",
      }).lines,
    ).toEqual([]);
  });

  it("clears all lines after completing the local checkout", () => {
    const cart = { lines: [{ ...screw, quantity: 2 }], version: 3 as const };

    expect(cartReducer(cart, { type: "clear" })).toEqual(createEmptyCart());
  });

  it("calculates totals net first from the immutable item snapshots", () => {
    const cart = {
      lines: [
        { ...screw, quantity: 3 },
        { ...variant("rope", 4590, 3793), quantity: 2 },
      ],
      version: 3 as const,
    };

    // 3 × 10,66 + 2 × 37,93 = 107,84 net, VAT 22,65 once: 130,49 (gross units × quantity gave 130,50).
    expect(getCartSubtotal(cart)).toBe(13_049);
    expect(getLineTotal({ ...screw, quantity: 3 })).toBe(3870);
  });

  it("gives the customer acceptance totals and never multiplies a gross unit price", () => {
    const acceptance = {
      lines: [
        { ...variant("A", 121, 100), quantity: 2003 },
        { ...variant("B", 242, 200), quantity: 105 },
      ],
      version: 3 as const,
    };
    expect(getCartSubtotal(acceptance)).toBe(267_773);
    const cheap = { ...variant("cheap", 138, 114), quantity: 1003 };
    // 1 003 × 1,14 = 1 143,42 net → 1 383,54 gross, not 1 003 × 1,38 = 1 384,14.
    expect(getLineTotal(cheap)).toBe(138_354);
  });

  it("has no total for a line stored without its net price until the owner verifies it", () => {
    const { priceExcludingVatMinor: _net, ...unverified } = screw;
    expect(getLineTotal({ ...unverified, quantity: 1 })).toBeNull();
    expect(getCartSubtotal({ lines: [{ ...unverified, quantity: 1 }], version: 3 })).toBeNull();
  });

  it("preserves decimal quantities for products sold by length", () => {
    const profile = {
      ...screw,
      minimumQuantity: 0.5,
      priceExcludingVatMinor: 1000,
      priceMinor: 1210,
      productId: "product-profile",
      stockCount: 3.5,
      unit: "m",
    };
    const halfMetre = cartReducer(createEmptyCart(), {
      item: profile,
      quantity: 0.5,
      type: "add",
    });
    const oneMetre = cartReducer(halfMetre, { item: profile, quantity: 0.5, type: "add" });

    expect(oneMetre.lines).toEqual([{ ...profile, quantity: 1 }]);
    expect(getCartItemCount(halfMetre)).toBe(1);
    expect(getCartSubtotal(halfMetre)).toBe(605);
  });

  it("rounds each decimal-quantity line to whole minor currency units", () => {
    const cart = {
      lines: [
        { ...screw, priceExcludingVatMinor: 101, priceMinor: 122, quantity: 0.5 },
        { ...variant("second", 122, 101), quantity: 0.5 },
      ],
      version: 3 as const,
    };
    // Each line net 0,505 → 0,51 once; VAT once on 1,02 → 0,21.
    expect(getCartSubtotal(cart)).toBe(123);
  });

  it("keeps cart quantities on the feed minimum and within available stock", () => {
    const profile = {
      ...screw,
      minimumQuantity: 0.5,
      stockCount: 3.68,
      unit: "m",
    };

    expect(normalizeOrderQuantity(profile, 0.7)).toBe(0.5);
    expect(normalizeOrderQuantity(profile, 2.8)).toBe(2.5);
    expect(normalizeOrderQuantity(profile, 20)).toBe(3.5);
    expect(getMaximumOrderQuantity(profile)).toBe(3.5);
  });

  it.each([0.07, 0.29, 0.58, 1.13, 0.000001])(
    "allows the exact decimal minimum %s when that amount is in stock",
    (minimumQuantity: number) => {
      const item = {
        ...screw,
        minimumQuantity,
        quantityStep: minimumQuantity,
        stockCount: minimumQuantity,
      };

      expect(getMaximumOrderQuantity(item)).toBe(minimumQuantity);
      expect(normalizeOrderQuantity(item, minimumQuantity)).toBe(minimumQuantity);
      expect(
        cartReducer(createEmptyCart(), { item, quantity: minimumQuantity, type: "add" }).lines,
      ).toEqual([{ ...item, quantity: minimumQuantity }]);
    },
  );

  it("does not round insufficient decimal stock up to the minimum", () => {
    const item = { ...screw, minimumQuantity: 0.29, quantityStep: 0.29, stockCount: 0.289999 };

    expect(getMaximumOrderQuantity(item)).toBe(0);
    expect(cartReducer(createEmptyCart(), { item, quantity: 0.29, type: "add" }).lines).toEqual([]);
  });

  it("returns an exact decimal multiple and keeps quantities within stock", () => {
    const item = { ...screw, minimumQuantity: 0.29, quantityStep: 0.29, stockCount: 0.87 };

    expect(getMaximumOrderQuantity(item)).toBe(item.stockCount);
    expect(normalizeOrderQuantity(item, item.stockCount)).toBe(item.stockCount);
    expect(getMaximumOrderQuantity({ ...item, stockCount: 0.869999 })).toBe(2 * item.quantityStep);
  });

  it("does not increase a valid decimal minimum when more stock is available", () => {
    const item = { ...screw, minimumQuantity: 0.07, quantityStep: 0.07, stockCount: 0.14 };

    expect(normalizeOrderQuantity(item, item.minimumQuantity)).toBe(item.minimumQuantity);
  });
});

describe("discounted cart amounts", () => {
  it.each([
    [100, 2000, 2420],
    [250, 5000, 6050],
  ])(
    "calculates VAT on the whole line of %i pieces, not rounded gross units",
    (quantity, net, gross) => {
      const line = { ...screw, priceExcludingVatMinor: 20, priceMinor: 24, quantity };
      expect(getLineNet(line)).toBe(net);
      expect(getLineTotal(line)).toBe(gross);
      expect(getCartSubtotal({ lines: [line], version: 3 })).toBe(gross);
    },
  );

  it("takes ten percent off the entire quantity tier exactly once, including backorders", () => {
    const discounted = {
      ...screw,
      dealerDiscount: { baseNetMinor: 110, bps: 1000 },
      priceExcludingVatMinor: 99,
      priceMinor: 120,
      quantity: 500,
      quantityPriceFrom: 500,
    };
    expect(getLineNet(discounted)).toBe(49_500);
    expect(getCartSubtotal({ lines: [discounted], version: 3 })).toBe(59_895);
  });

  it.each([
    // 27 × 102.03 × 90% = 2479.329. Multiplying the displayed 91.83 instead would wrongly waive both fees.
    [299_999, 27, 10_203, 9183, 11_111, 13_000, 4000],
    [300_000, 1, 275_482, 247_934, 300_000, 0, 0],
    [300_001, 1, 275_483, 247_935, 300_001, 0, 0],
  ])(
    "prices shipping and COD on discounted goods gross of %i minor units",
    (gross, quantity, baseNetMinor, priceExcludingVatMinor, priceMinor, shipping, cod) => {
      const line = {
        ...screw,
        dealerDiscount: { baseNetMinor, bps: 1000 },
        priceExcludingVatMinor,
        priceMinor,
        quantity,
      };
      const cart = { lines: [line], version: 3 as const };
      expect(getCartSubtotal(cart)).toBe(gross);
      const offers = shippingForCart(
        {
          methods: [{ id: "PPL", priceMinor: 13_000, title: "PPL" }],
          parcelTariffs: defaultAkrosParcelSettings,
          paymentMethods: [
            { id: "CASH_ON_DELIVERY", priceMinor: 4000, shippingMethodIds: ["PPL"], title: "COD" },
          ],
        },
        cart,
        "PPL",
      );
      expect(offers?.methods[0].priceMinor).toBe(shipping);
      expect(offers?.paymentMethods[0].priceMinor).toBe(cod);
    },
  );
});
