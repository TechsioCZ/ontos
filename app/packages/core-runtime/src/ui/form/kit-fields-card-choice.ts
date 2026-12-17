/**
 * The kit's card select bound to effect-form field state: one large switcher that names what it switches above the
 * chosen item, such as the app switch on top of the Shell's navigation. Each item may carry a tinted icon and a
 * description; a collapsed switcher shows the icon only and names the chosen item in a tooltip.
 *
 * Core runtime is plain TypeScript that Node loads without a JSX transform, so this module builds
 * its elements with `createElement`.
 */
import type { FormReact } from '@lucas-barake/effect-form-react';
import type { IconType } from '@techsio/ui-kit/atoms/icon';
import { Select } from '@techsio/ui-kit/molecules/select';
import { Option } from 'effect';
import { Fragment, createElement } from 'react';
import type { ComponentProps } from 'react';
import { jsx } from 'react/jsx-runtime';

import { useFormContext } from './form-root.ts';

export interface CardChoice {
  readonly description?: string | undefined;
  readonly icon: IconType;
  /** The text colour the item's icon tints itself from. */
  readonly iconClassName: string;
  readonly label: string;
  readonly value: string;
}

interface CardChoiceProps {
  /** Show only the chosen item's icon, e.g. on a collapsed navigation rail. */
  readonly collapsed?: boolean;
  readonly disabled?: boolean;
  readonly items: readonly CardChoice[];
  /** What the card switches: the small line above the chosen item and the accessible name. */
  readonly label: string;
  /** Hears the person choose an item; a value put into the form is not a choice. */
  readonly onChoose?: (value: string) => void;
  readonly placement?: 'bottom-start' | 'right-start';
}

/** One value chosen from a card; `""` is no choice. */
export const CardChoiceField: FormReact.FieldComponent<string, CardChoiceProps> = ({ field, props }) => {
  const { pending } = useFormContext();
  // The kit's hidden native option prints `displayValue`: the label is the name a person reads.
  const items = props.items.map(({ description, icon, label, value }) => ({
    description,
    displayValue: label,
    icon,
    label,
    value,
  }));
  const chosen = props.items.find((item) => item.value === field.value);
  return jsx(Select, {
    children: createElement(
      Fragment,
      null,
      createElement(Select.Label, { className: 'sr-only' }, props.label),
      createElement(
        Select.Control,
        null,
        createElement(
          Select.Trigger,
          { appearance: 'card', collapsed: props.collapsed ?? false, tooltip: chosen?.label },
          createElement(Select.ValueIcon, { className: chosen?.iconClassName ?? '' }),
          createElement(Select.ValueText, { caption: props.label }),
        ),
      ),
      createElement(
        Select.Positioner,
        null,
        createElement(
          Select.Content,
          { appearance: 'subtle' },
          items.map((item, index) =>
            createElement(
              Select.Item,
              { item, key: item.value },
              createElement(Select.ItemIcon, { className: props.items[index]?.iconClassName ?? '' }),
              createElement(
                'span',
                { className: 'flex min-w-0 flex-grow flex-col' },
                createElement(Select.ItemText, null, item.label),
                item.description === undefined ? null : createElement(Select.ItemDescription),
              ),
              createElement(Select.ItemIndicator),
            ),
          ),
        ),
      ),
    ),
    disabled: pending || props.disabled,
    items,
    name: field.path,
    onValueChange: (details) => {
      const value = details.value[0] ?? '';
      field.onChange(value);
      field.onBlur();
      props.onChoose?.(value);
    },
    positioning: { placement: props.placement ?? 'bottom-start' },
    size: 'sm',
    validateStatus: Option.isSome(field.error) ? 'error' : 'default',
    // The kit clears a value its items no longer offer and reports that as a change; the form owns
    // the value, so the kit only sees an offered one and never writes a change the person did not make.
    value: chosen === undefined ? [] : [chosen.value],
  } satisfies ComponentProps<typeof Select>);
};
