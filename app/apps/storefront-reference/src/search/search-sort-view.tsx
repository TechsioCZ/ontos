import type { StorefrontSearchSort } from '@app/storefront-foundation/render/view';
// oxlint-disable-next-line effect-native/no-hand-rolled-form-state -- The selection navigates to a listing URL.
import { Select } from '@techsio/ui-kit/molecules/select';
import type { Labels } from '../storefront/labels.ts';

interface Props {
  readonly labels: Labels;
  readonly onSort: (sort: StorefrontSearchSort) => void;
  readonly sort: StorefrontSearchSort;
}
const orders = ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'] as const;
export const SearchSortView = ({ labels, onSort, sort }: Props) => {
  const items = orders.map((value) => ({ label: labels.search.sort[value], value }));
  return (
    <Select
      items={items}
      onValueChange={({ value }) => {
        const next = orders.find((order) => order === value[0]);
        if (next !== undefined) {
          onSort(next);
        }
      }}
      value={[sort]}
    >
      <Select.Label>{labels.search.sort.label}</Select.Label>
      <Select.Control>
        <Select.Trigger>
          <Select.ValueText />
        </Select.Trigger>
      </Select.Control>
      <Select.Positioner>
        <Select.Content>
          {items.map((item) => (
            <Select.Item item={item} key={item.value}>
              <Select.ItemText>{item.label}</Select.ItemText>
              <Select.ItemIndicator />
            </Select.Item>
          ))}
        </Select.Content>
      </Select.Positioner>
    </Select>
  );
};
