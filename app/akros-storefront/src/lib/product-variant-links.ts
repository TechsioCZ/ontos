import type { CatalogProductVariant } from "@/ontos/catalog-types";

export const parseVariantIds = (value: string | string[] | undefined): string[] => {
  const ids = new Set<string>();
  for (const part of Array.isArray(value) ? value : [value ?? ""]) {
    for (const token of part.split(",")) {
      const id = token.trim();
      if (id !== "") {
        ids.add(id);
      }
    }
  }
  return [...ids];
};

export const resolveVariantSelection = (
  variants: CatalogProductVariant[],
  value: string | string[] | undefined,
) => {
  const requested = new Set(parseVariantIds(value));
  return variants.filter((variant) => requested.has(variant.id));
};

export const buildVariantSelectionHref = (slug: string, ids: string[]): string => {
  const path = `/produkt/${encodeURIComponent(slug)}`;
  const unique = [...new Set(ids)];
  return unique.length
    ? `${path}?${new URLSearchParams({ variantIds: unique.join(",") })}#product-variants`
    : path;
};

export const buildVariantQuestionHref = (slug: string, ids: string[]): string => {
  const params = new URLSearchParams({ product: slug });
  if (ids.length) {
    params.set("variantIds", [...new Set(ids)].join(","));
  }
  return `/kontakty?${params}#primy-kontakt`;
};

/** Keep list selection and search intact when opening or closing one variant detail. */
export const buildVariantDetailHref = (slug: string, id: string | null, search = ""): string => {
  const params = new URLSearchParams(search);
  if (id !== null && id !== "") {
    params.set("variantDetail", id);
  } else {
    params.delete("variantDetail");
  }
  const query = params.toString();
  const searchSuffix = query === "" ? "" : `?${query}`;
  return `/produkt/${encodeURIComponent(slug)}${searchSuffix}#product-variants`;
};
