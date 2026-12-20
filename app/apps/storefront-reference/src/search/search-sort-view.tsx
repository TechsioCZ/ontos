import type { StorefrontSearchSort } from '@app/storefront-foundation/render/view';
import { Select } from '@techsio/ui-kit/molecules/select';
import type { Labels } from '../storefront/labels.ts';

interface Props {
  readonly labels: Labels;
  readonly onSort: (sort: StorefrontSearchSort) => void;
  readonly sort: StorefrontSearchSort;
  readonly sorts?: readonly StorefrontSearchSort[] | undefined;
}
const legacyOrders = ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'] as const;
/** The answer's offered orders; an answer that names none keeps the menu it always had. */
export const SearchSortView = ({ labels, onSort, sort, sorts: orders = legacyOrders }: Props) => {
  const items = orders.map((value) => ({ label: labels.search.sort[value], value }));
  if (items.length === 0) {
    return null;
  }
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
