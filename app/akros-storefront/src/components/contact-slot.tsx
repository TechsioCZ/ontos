import type { ComponentProps } from "react";
import { ContactForm } from "@/components/contact-form";
import { getDictionary } from "@/ontos/active-market";
import { readProducts } from "@/ontos/catalog-server";

const first = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value.at(0) : value;
/** `variantIds=a,b` (or repeated): unique, non-empty, bounded. */
const parseVariantIds = (value: string | string[] | undefined) => {
  const ids = new Set<string>();
  for (const part of Array.isArray(value) ? value : [value ?? ""]) {
    for (const chunk of part.split(",")) {
      const id = chunk.trim();
      if (id !== "") {
        ids.add(id);
      }
      if (ids.size === 50) {
        return [...ids];
      }
    }
  }
  return [...ids];
};

// Product questions name the product and the selected variants as OntOS has them now.
const readQuestionProduct = async (productId: string, variantIds: string[]) => {
  const withVariants = variantIds.length > 0;
  const { products } = await readProducts(
    withVariants
      ? { pageSize: 1, productIds: [productId], variantIds }
      : { pageSize: 1, productIds: [productId] },
    withVariants ? "full" : "card",
    true,
  );
  return products.find((item) => item.id === productId);
};

export const ContactSlot = async ({
  searchParams,
}: {
  searchParams: Promise<{ productId?: string | string[]; variantIds?: string | string[] }>;
}) => {
  const query = await searchParams;
  const productId = first(query.productId) ?? "";
  const variantIds = productId === "" ? [] : parseVariantIds(query.variantIds);
  const product = productId === "" ? undefined : await readQuestionProduct(productId, variantIds);
  const selectedIds = new Set(variantIds);
  const variants = product
    ? product.detail.variants.filter((variant) => selectedIds.has(variant.id))
    : [];
  const { contact } = await getDictionary();
  const defaultMessage = product
    ? [
        contact.productLine(product.name),
        contact.productCode(product.sku),
        ...variants.map((variant) => contact.variantLine(variant.sku, variant.label)),
        "",
        contact.question,
        "",
      ].join("\n")
    : undefined;
  const form: ComponentProps<typeof ContactForm> = {
    kind: productId === "" ? "CONTACT" : "PRODUCT_QUESTION",
  };
  if (defaultMessage !== undefined && defaultMessage !== "") {
    form.defaultMessage = defaultMessage;
  }
  if (productId !== "") {
    form.productId = productId;
  }
  if (product !== undefined) {
    form.productName = product.name;
  }
  return (
    <section className="sf-content-section" id="primy-kontakt">
      <h2>{contact.page.formTitle}</h2>
      <ContactForm
        key={`${product?.id ?? "general"}:${variants.map((item) => item.id).join(",")}`}
        {...form}
      />
    </section>
  );
};
