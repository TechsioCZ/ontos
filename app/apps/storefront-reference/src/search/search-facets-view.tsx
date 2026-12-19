import { Label } from '@techsio/ui-kit/atoms/label';
import { StorefrontSearchFiltersSchema } from '@app/storefront-foundation/render/view';
import type {
  StorefrontSearchFacet,
  StorefrontSearchFacets,
  StorefrontSearchFacetValue,
  StorefrontSearchFilters,
} from '@app/storefront-foundation/render/view';
import { Button } from '@techsio/ui-kit/atoms/button';
// oxlint-disable-next-line effect-native/no-hand-rolled-form-state -- The URL controls facet selections.
import { Checkbox } from '@techsio/ui-kit/atoms/checkbox';
// oxlint-disable-next-line effect-native/no-hand-rolled-form-state -- Uncontrolled bounds navigate to a listing URL.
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
      <Input aria-label={labels.search.facets.min} defaultValue={current?.min} placeholder={facet.min} ref={lower} />
      <Input aria-label={labels.search.facets.max} defaultValue={current?.max} placeholder={facet.max} ref={upper} />
      <Button onClick={apply} type="button">
        {labels.search.facets.apply}
      </Button>
    </>
  );
};
export const SearchFacetsView = ({
  facets,
  filters,
  labels,
  onFilters,
}: Props & { readonly facets: StorefrontSearchFacets | undefined }) => {
  const words = labels.search.facets;
  if (facets === undefined) {
    return null;
  }
  if (facets.state === 'unavailable') {
    return <p>{words.unavailable}</p>;
  }
  return (
    <section>
      <h2>{words.heading}</h2>
      {facets.items.map((facet, index) => {
        if (facet.kind === 'in_stock') {
          const id = `facet-${index}-stock`;
          return (
            <Label htmlFor={id} key={facet.key.kind}>
              <Checkbox
                checked={filters.stock?.inStock === true}
                id={id}
                onChange={() => onFilters(toggleInStock(filters))}
              />
              {words.inStock} {words.count.replace('{count}', () => String(facet.count))}
            </Label>
          );
        }
        const { key } = facet;
        return (
          <fieldset key={key.kind === 'attribute' ? key.attributeId : key.kind}>
            <legend>
              {words[key.kind]} {key.kind === 'attribute' && key.attributeId}
            </legend>
            {facet.kind === 'range' ? (
              <Range facet={facet} filters={filters} labels={labels} onFilters={onFilters} />
            ) : (
              facet.values.map(({ count, value }, position) => {
                const id = `facet-${index}-${position}`;
                return (
                  <Label htmlFor={id} key={`${value.kind}:${facetText(value, labels)}`}>
                    <Checkbox
                      checked={isValueSelected(filters, facet.key, value)}
                      id={id}
                      onChange={() => onFilters(toggleValue(filters, facet.key, value))}
                    />
                    {facetText(value, labels)} {words.count.replace('{count}', () => String(count))}
                  </Label>
                );
              })
            )}
          </fieldset>
        );
      })}
    </section>
  );
};
