import { holdsWords, technicalSearchText } from "@app/merchandise-storefront-contracts/search-text";
import type { SearchQuery } from "@app/merchandise-storefront-contracts/search-text";
import type { CatalogParameter, CatalogProductVariant } from "@/ontos/catalog-types";

const formatCatalogParametersForSearch = (parameters: CatalogParameter[]) =>
  parameters.map(({ label, unit, value }) => `${label} ${value} ${unit}`).join(" ");

/** Whether a variant holds every word of the query; one without words holds for every variant. */
export const matchesProductVariantSearch = (
  variant: Pick<CatalogProductVariant, "sku" | "label" | "parameters" | "description">,
  { words }: SearchQuery,
) =>
  words.length === 0 ||
  holdsWords(
    [
      variant.sku,
      variant.label,
      variant.description ?? "",
      formatCatalogParametersForSearch(variant.parameters),
    ]
      .map(technicalSearchText)
      .join(" "),
    words,
  );
