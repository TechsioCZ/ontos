import type { CatalogParameter, CatalogProductVariant } from "@/ontos/catalog-types";

export const normalizeCatalogSearchTerm = (value: string) =>
  value
    .normalize("NFD")
    .replaceAll(/[\u0300-\u036F]/gu, "")
    .toLocaleLowerCase("cs-CZ")
    .trim();

const formatCatalogParametersForSearch = (parameters: CatalogParameter[]) =>
  parameters.map(({ label, unit, value }) => `${label} ${value} ${unit}`).join(" ");

export const matchesProductVariantSearch = (
  variant: Pick<CatalogProductVariant, "sku" | "label" | "parameters">,
  normalizedQuery: string,
) =>
  normalizeCatalogSearchTerm(
    `${variant.sku} ${variant.label} ${formatCatalogParametersForSearch(variant.parameters)}`,
  ).includes(normalizedQuery);
