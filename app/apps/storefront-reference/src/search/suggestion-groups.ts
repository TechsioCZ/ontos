import type {
  StorefrontSearchCategory,
  StorefrontSearchContent,
  StorefrontSearchProduct,
  StorefrontSearchSuggestionsResponse,
} from '@app/storefront-foundation/render/view';
import type { ComboboxItemGroup } from '@techsio/ui-kit/molecules/combobox';
import type { Labels } from '../storefront/labels.ts';
import type { SearchAnswer, SearchRefusal } from './search-wire.ts';

/** The panel's own outage text for an outage, and the specific refusal for every other reason. */
const refusalTextOf = (reason: SearchRefusal, labels: Labels) =>
  reason === 'SEARCH_UNAVAILABLE' ? labels.search.box.unavailable : labels.search.refusal[reason];
export const suggestionErrorOf = (answer: SearchAnswer | undefined, labels: Labels) =>
  answer?.outcome === 'REFUSED' ? refusalTextOf(answer.reason, labels) : undefined;

export interface SuggestionData {
  readonly exact?: 'variant' | 'package';
  readonly unavailable?: 'NO_ROUTE' | 'TEMPORARILY_UNAVAILABLE';
}
type Hit = StorefrontSearchProduct | StorefrontSearchCategory | StorefrontSearchContent;
const suggestionValue = (hit: Hit): string => {
  if ('categoryId' in hit) {
    return `category:${hit.categoryId}`;
  }
  if ('contentId' in hit) {
    return `content:${hit.contentId}:${hit.language}`;
  }
  const base = `product:${hit.productId}`;
  const target = hit.exactTarget;
  if (target === undefined) {
    return base;
  }
  const variant = `${base}:${target.variantId}`;
  return target.kind === 'package' ? `${variant}:${target.packageId}` : variant;
};
const itemOf = (hit: Hit) => {
  const data: SuggestionData = 'exactTarget' in hit ? { exact: hit.exactTarget.kind } : {};
  const item = { label: hit.name, value: suggestionValue(hit) };
  return hit.link.state === 'available'
    ? { ...item, data, href: hit.link.url }
    : { ...item, data: { ...data, unavailable: hit.link.reason }, disabled: true };
};
export const suggestionGroupsOf = (
  answer: StorefrontSearchSuggestionsResponse,
  labels: Labels,
): ComboboxItemGroup<SuggestionData>[] =>
  answer.state === 'suggestions'
    ? answer.groups.map(({ group, items }) => ({
        id: `search-group-${group}`,
        items: items.map(itemOf),
        label: labels.search.groups[group],
      }))
    : [];
export const suggestionsMessageOf = (answer: StorefrontSearchSuggestionsResponse | undefined, labels: Labels) =>
  answer?.state === 'suggestions' && answer.groups.every(({ items }) => items.length === 0)
    ? labels.search.box.noSuggestions
    : '';
