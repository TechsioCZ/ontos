import { afterEach, describe, expect, it } from "@rstest/core";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProductGallery } from "@/components/product-gallery";

const product = {
  business: false,
  imageAlt: "Vrut z boku",
  imageSrc: "/akros/products/product-01.jpg",
  name: "Vrut",
};
const second = "/akros/products/product-02.jpg";
const third = "/akros/products/product-03.jpg";

const mainImage = () => screen.getAllByRole("img")[0];

describe("ProductGallery", () => {
  afterEach(cleanup);

  it("shows one responsive image without controls when there is no other view", () => {
    render(<ProductGallery {...product} />);
    expect(screen.getAllByRole("img")).toHaveLength(1);
    expect(screen.queryByRole("button")).toBeNull();
    expect(mainImage().getAttribute("alt")).toBe(product.imageAlt);
    expect(mainImage().getAttribute("sizes")).toBe("(max-width: 760px) 100vw, 50vw");
    expect(mainImage().getAttribute("srcset")).toContain("/_next/image?");
  });

  it("does not offer the same photo as a second view", () => {
    render(
      <ProductGallery
        {...product}
        additionalImageSrcs={[product.imageSrc]}
        secondaryImageSrc={product.imageSrc}
      />,
    );
    expect(screen.getAllByRole("img")).toHaveLength(1);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps the original selectable by name when its alt text is empty", async () => {
    render(<ProductGallery {...product} additionalImageSrcs={[second]} imageAlt="" />);
    await userEvent.click(screen.getByRole("button"));
    await userEvent.click(screen.getByRole("button", { name: product.name }));
    expect(mainImage().getAttribute("src")).toContain(encodeURIComponent(product.imageSrc));
  });

  it("promotes each thumbnail and restores the original with keyboard or touch", async () => {
    const user = userEvent.setup();
    render(
      <ProductGallery
        {...product}
        additionalImageSrcs={[second, third]}
        secondaryImageSrc={second}
      />,
    );
    const button = screen.getByRole("button", { name: "Vrut – obrázek 2" });
    expect(button.querySelector("img")?.getAttribute("sizes")).toBe("148px");
    expect(button.querySelector("img")?.getAttribute("loading")).toBe("lazy");
    await user.tab();
    await user.keyboard("{Enter}");
    expect(mainImage().getAttribute("alt")).toBe("Vrut – obrázek 2");
    expect(mainImage().getAttribute("src")).toContain(encodeURIComponent(second));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: product.imageAlt }));
    await user.keyboard(" ");
    expect(mainImage().getAttribute("alt")).toBe(product.imageAlt);
    await user.pointer({
      keys: "[TouchA]",
      target: screen.getByRole("button", { name: "Vrut – obrázek 3" }),
    });
    expect(mainImage().getAttribute("src")).toContain(encodeURIComponent(third));
    expect(mainImage().getAttribute("sizes")).toContain("50vw");
    expect(screen.getAllByRole("img")).toHaveLength(3);
    for (const image of screen.getAllByRole("img")) {
      expect(image.getAttribute("src")).toContain("/_next/image?");
    }
  });

  it.each(["/obrazky/", "/novinky-z-erp/obrazky/"])(
    "keeps private %s drawings out of the optimizer and public photos responsive",
    async (prefix) => {
      const drawing = `${prefix}product/asset`;
      render(<ProductGallery {...product} business secondaryImageSrc={drawing} />);
      const button = screen.getByRole("button", { name: "Technický nákres: Vrut" });
      expect(button.querySelector("img")?.getAttribute("src")).toBe(`${drawing}?velikost=nahled`);
      expect(button.querySelector("img")?.hasAttribute("srcset")).toBe(false);
      await userEvent.click(button);
      expect(mainImage().getAttribute("src")).toBe(drawing);
      expect(mainImage().hasAttribute("srcset")).toBe(false);
      expect(button.querySelector("img")?.getAttribute("srcset")).toContain("/_next/image?");
    },
  );
});
