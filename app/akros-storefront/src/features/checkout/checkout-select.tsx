"use client";
import { Select } from "@techsio/ui-kit/molecules/select";
import { useDictionary } from "@/ontos/market-context";

export const CheckoutSelect = ({
  error,
  id,
  items,
  label,
  onChange,
  required = true,
  value,
}: {
  error?: string;
  id: string;
  items: { label: string; value: string }[];
  label: string;
  onChange: (value: string) => void;
  required?: boolean;
  value: string;
}) => {
  const { selectPlaceholder } = useDictionary().checkout.fields;
  const hasError = error !== undefined && error !== "";
  return (
    <Select
      className="sf-select"
      id={id}
      items={items}
      onValueChange={({ value: next }) => onChange(next[0] ?? "")}
      required={required}
      size="sm"
      validateStatus={hasError ? "error" : "default"}
      value={value ? [value] : []}
    >
      <Select.Label>{label}</Select.Label>
      <Select.Control>
        <Select.Trigger aria-describedby={hasError ? `${id}-error` : undefined}>
          <Select.ValueText placeholder={selectPlaceholder} />
        </Select.Trigger>
      </Select.Control>
      <Select.Positioner>
        <Select.Content className="max-w-(--reference-width)">
          {items.map((item) => (
            <Select.Item item={item} key={item.value}>
              <Select.ItemText className="whitespace-normal">{item.label}</Select.ItemText>
              <Select.ItemIndicator />
            </Select.Item>
          ))}
        </Select.Content>
      </Select.Positioner>
      {hasError && (
        <Select.StatusText id={`${id}-error`} status="error">
          {error}
        </Select.StatusText>
      )}
    </Select>
  );
};
