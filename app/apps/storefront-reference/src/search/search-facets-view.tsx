import { Label } from '@techsio/ui-kit/atoms/label';
import { StorefrontSearchFiltersSchema } from '@app/storefront-foundation/render/view';
import type {
  StorefrontSearchFacet,
  StorefrontSearchFacets,
  StorefrontSearchFacetValue,
  StorefrontSearchFilters,
} from '@app/storefront-foundation/render/view';

import { Checkbox } from '@techsio/ui-kit/atoms/checkbox';
import { Input } from '@techsio/ui-kit/atoms/input';
import { Match, Schema } from 'effect';
import { useRef } from 'react';
import type { Labels } from '../storefront/labels.ts';
import { isValueSelected, toggleInStock, toggleValue, withRange } from './search-filters.ts';

interface RangeBounds {
  max?: string;
  min?: string;
  unitId: string;
}
interface Props {
  readonly filters: StorefrontSearchFilters;
  readonly labels: Labels;
  readonly onFilters: (next: StorefrontSearchFilters) => void;
}
const facetText = (value: StorefrontSearchFacetValue, labels: Labels) =>
  Match.value(value).pipe(
    Match.discriminatorsExhaustive('kind')({
      brand: (v) => v.brandId,
      category: (v) => v.categoryId,
      controlled: (v) => v.valueId,
      measurement: (v) => `${v.amount} ${v.unitId}`,
      special: (v) => labels.product.axisValue[v.state],
      text: (v) => v.text,
    }),
  );
const valid = Schema.is(StorefrontSearchFiltersSchema);
const Range = ({
  facet,
  filters,
  labels,
  onFilters,
}: Props & { readonly facet: Extract<StorefrontSearchFacet, { kind: 'range' }> }) => {
  const lower = useRef<HTMLInputElement>(null);
  const upper = useRef<HTMLInputElement>(null);
  if ('currencyCode' in facet) {
    return (
      <p>
        {facet.min} {facet.max} {facet.currencyCode}
      </p>
    );
  }
  if (facet.key.kind !== 'attribute') {
    return null;
  }
  const { attributeId } = facet.key;
  const current = filters.attributes?.find((entry) => entry.attributeId === attributeId)?.range;
  const apply = () => {
    const min = lower.current?.value ?? '';
    const max = upper.current?.value ?? '';
    const range: RangeBounds = { unitId: facet.unitId };
    if (min !== '') {
      range.min = min;
    }
    if (max !== '') {
      range.max = max;
    }
    const next = withRange(filters, attributeId, min === '' && max === '' ? undefined : range);
    if (valid(next)) {
      onFilters(next);
    }
  };
  return (
    <>
      <Input
        aria-label={labels.search.facets.min}
        defaultValue={current?.min}
        onChange={apply}
        placeholder={facet.min}
        ref={lower}
      />
      <Input
        aria-label={labels.search.facets.max}
        defaultValue={current?.max}
        onChange={apply}
        placeholder={facet.max}
        ref={upper}
      />
    </>
  );
};
type Ready = Extract<StorefrontSearchFacets, { state: 'ready' }>;
const groupId = (key: StorefrontSearchFacet['key']) =>
  key.kind === 'attribute' ? `attribute:${key.attributeId}` : key.kind;
/** The counted groups, then the groups the answer could not count, whose values carry no number. */
const visibleGroups = ({ items, uncounted = [] }: Ready) => [
  ...items,
  ...uncounted.map(({ key, values }) => ({ key, kind: 'uncounted' as const, values: values ?? [] })),
];
export const SearchFacetsView = ({
  categoryScoped = false,
  facets,
  filters,
  labels,
  onFilters,
}: Props & { readonly categoryScoped?: boolean; readonly facets: StorefrontSearchFacets | undefined }) => {
  const words = labels.search.facets;
  const stock = facets?.state === 'ready' ? facets.items.find((item) => item.kind === 'in_stock') : undefined;
  if (facets === undefined && filters.stock === undefined) {
    return null;
  }
  return (
    <section>
      {facets?.state === 'unavailable' && <p>{words.unavailable}</p>}
      {facets?.state === 'ready' && <h2>{words.heading}</h2>}
      {facets?.state === 'ready' &&
        visibleGroups(facets).map((facet, index) => {
          if (facet.kind === 'in_stock') {
            return null;
          }
          const { key } = facet;
          if (categoryScoped && key.kind === 'category') {
            return null;
          }
          return (
            <fieldset key={groupId(key)}>
              <legend>
                {words[key.kind]} {key.kind === 'attribute' && key.attributeId}
                {facet.kind === 'uncounted' && ` ${words.uncounted}`}
              </legend>
              {facet.kind === 'range' ? (
                <Range facet={facet} filters={filters} labels={labels} onFilters={onFilters} />
              ) : (
                facet.values.map(
                  (entry: { readonly count?: number; readonly value: StorefrontSearchFacetValue }, position) => {
                    const { value } = entry;
                    const id = `facet-${index}-${position}`;
                    return (
                      <Label htmlFor={id} key={`${value.kind}:${facetText(value, labels)}`}>
                        <Checkbox
                          checked={isValueSelected(filters, facet.key, value)}
                          id={id}
                          onChange={() => onFilters(toggleValue(filters, facet.key, value))}
                        />
                        {facetText(value, labels)}{' '}
                        {entry.count !== undefined && words.count.replace('{count}', () => String(entry.count))}
                      </Label>
                    );
                  },
                )
              )}
            </fieldset>
          );
        })}
      {(stock !== undefined || filters.stock !== undefined) && (
        <Label htmlFor="facet-stock">
          <Checkbox
            checked={filters.stock !== undefined}
            id="facet-stock"
            onChange={() => onFilters(toggleInStock(filters))}
          />
          {words.inStock} {stock !== undefined && words.count.replace('{count}', () => String(stock.count))}
        </Label>
      )}
    </section>
  );
};
