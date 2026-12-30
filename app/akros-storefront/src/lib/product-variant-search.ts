import type { CatalogParameter, CatalogProductVariant } from "@/ontos/catalog-types";

export const normalizeCatalogSearchTerm = (value: string) =>
  value
    .normalize("NFD")
    .replaceAll(/[\u0300-\u036F]/gu, "")
    .toLocaleLowerCase("cs-CZ")
    .trim();

const formatCatalogParametersForSearch = (parameters: CatalogParameter[]) =>
  parameters.map(({ label, unit, value }) => `${label} ${value} ${unit}`).join(" ");

const technicalText = (value: string) =>
  normalizeCatalogSearchTerm(value)
    .replaceAll(/(?<digit>\d)\s*[x×]\s*(?=\d)/gu, "$<digit>x")
    .replaceAll(/\b(?<standard>din|iso|csn)\s+(?=\d)/gu, "$<standard>");

/** The words of a query folded as the owner folds its stored search texts (`storefrontSearchWords` in merchandise). */
export const catalogSearchWords = (query: string) =>
  technicalText(query).split(/\s+/u).filter(Boolean);

export const matchesProductVariantSearch = (
  variant: Pick<CatalogProductVariant, "sku" | "label" | "parameters" | "description">,
  normalizedQuery: string,
) => {
  const text = [
    variant.sku,
    variant.label,
    variant.description ?? "",
    formatCatalogParametersForSearch(variant.parameters),
  ]
    .map(technicalText)
    .join(" ");
  return catalogSearchWords(normalizedQuery).every((word) => text.includes(word));
};
