import type { CatalogParameter, CatalogProductVariant } from "@/ontos/catalog-types";

export const normalizeCatalogSearchTerm = (value: string) =>
  value
    .normalize("NFD")
    .replaceAll(/[\u0300-\u036F]/gu, "")
    .toLocaleLowerCase("cs-CZ")
    .trim();

const formatCatalogParametersForSearch = (parameters: CatalogParameter[]) =>
  parameters.map(({ label, unit, value }) => `${label} ${value} ${unit}`).join(" ");

/** Words of standards in a row. What follows is asked after the match: a lookahead would retry every word of a long row. */
const STANDARD_CHAIN = /(?<![a-z0-9])(?:din|iso|csn|en)(?:[\s\-–]*(?:din|iso|csn|en))*[\s\-–]*/gu;
/** A Czech standard's class and number: „ČSN 02 1101“. */
const CZECH_NUMBER = /(?<![a-z0-9])(?<start>csn\d{2})[\s\-–]+(?=\d{4}(?!\d))/gu;

/**
 * One spelling for a standard in an already folded text, however it was typed: „din 933“, „din-933“ and „din933“ are
 * `din933`, „din-en-iso 4017“ and „dineniso4017“ are `din en iso4017`.
 */
export const foldStandards = (folded: string) =>
  folded
    .replaceAll(STANDARD_CHAIN, (chain: string, start: number) =>
      /^\d?$/u.test(folded.charAt(start + chain.length))
        ? (chain.match(/din|iso|csn|en/gu) ?? []).join(" ")
        : chain,
    )
    .replaceAll(CZECH_NUMBER, "$<start>");

/** The fold of names, SKUs and queries: no case, no diacritics, one spelling of dimensions and standards. */
export const technicalText = (value: string) =>
  foldStandards(
    normalizeCatalogSearchTerm(value).replaceAll(/(?<digit>\d)\s*[x×]\s*(?=\d)/gu, "$<digit>x"),
  );

/** The words of a query, folded like the texts they are looked up in. */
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
