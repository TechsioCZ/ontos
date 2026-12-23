import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { Match } from 'effect';
import type { MouseEvent } from 'react';
import { useState } from 'react';

import type { RenderVariantAxisItem } from '@app/storefront-foundation/render/view';

import type { Labels } from './labels.ts';
import type { OfferedValue, OptionValue, VariantOptions } from './variant-axes.ts';
import { chosenOf, offeredOf, pick } from './variant-axes.ts';

/** A plain click is handled in place; one with a modifier opens the link the browser's own way. */
export const inPlace = (event: MouseEvent, act: () => void) => {
  if (!(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) {
    event.preventDefault();
    act();
  }
};

/**
 * An item's words as Catalog stated them; an item or a measurement Unit with no label is named by its identity, as an
 * unlabelled Variant is.
 */
const itemWords = (labels: Labels, item: RenderVariantAxisItem): string =>
  Match.value(item).pipe(
    Match.discriminatorsExhaustive('kind')({
      controlled: ({ label, valueId }) => label ?? valueId,
      measurement: ({ amount, unitId, unitLabel }) => `${amount} ${unitLabel ?? unitId}`,
      special: ({ state }) => labels.product.axisValue[state],
    }),
  );

const wordsOf = (labels: Labels, { items }: OptionValue): string =>
  items.map((item) => itemWords(labels, item)).join(', ');

/** One value of an axis: a link while it can be chosen, marked as current while it is, shown disabled while it cannot. */
const OfferedOption = ({
  labels,
  offered,
  onPick,
  variantHref,
}: {
  readonly labels: Labels;
  readonly offered: OfferedValue;
  readonly onPick: () => void;
  readonly variantHref: (variantId?: string) => string;
}) => {
  const words = wordsOf(labels, offered.value);
  if (offered.state === 'UNAVAILABLE') {
    return (
      <LinkButton appearance="outline" disabled>
        {words}
      </LinkButton>
    );
  }
  const chosen = offered.state === 'CHOSEN';
  return (
    <LinkButton
      appearance={chosen ? 'solid' : 'outline'}
      aria-current={chosen ? 'true' : false}
      href={chosen ? variantHref() : variantHref(offered.target)}
      onClick={(event) => inPlace(event, onPick)}
    >
      {words}
    </LinkButton>
  );
};

interface VariantOptionsViewProps {
  readonly labels: Labels;
  /** Called with the Variant the choice is once a value is chosen on every axis. */
  readonly onChoose: (variantId: string) => void;
  /** Called when the choice is open again: a value was unchosen, or one axis is still without a value. */
  readonly onOpen: () => void;
  readonly options: VariantOptions;
  /** The Variant the page arrived with chosen: the options start on its values. */
  readonly selectedVariantId?: string | undefined;
  /** The address of the page with this Variant named, or with none. */
  readonly variantHref: (variantId?: string) => string;
}

/**
 * One choice per Variant Axis, in the page model's order, each offering its values in their order. A value no listed
 * Variant has together with the values chosen on the other axes is shown, not available, and cannot be chosen. Each value
 * that can be chosen is a link to the page with a listed Variant that has it named, so a page that runs no script still
 * reaches every listed Variant; the chosen value's link names none and so leaves the choice open again. With scripts a
 * value is chosen in place, and picking a chosen value again opens the choice on its own axis only; once every axis has a
 * value, the one listed Variant with them is chosen.
 */
export const VariantOptionsView = ({
  labels,
  onChoose,
  onOpen,
  options,
  selectedVariantId,
  variantHref,
}: VariantOptionsViewProps) => {
  const [chosen, setChosen] = useState(() => chosenOf(options, selectedVariantId));
  const choose = (position: number, key: string) => {
    const picked = pick(options, chosen, position, key);
    setChosen(picked.chosen);
    if (picked.variantId === undefined) {
      onOpen();
    } else {
      onChoose(picked.variantId);
    }
  };
  return (
    <nav aria-label={labels.product.variants}>
      {offeredOf(options, chosen).map(({ axis, values }, position) => (
        <fieldset key={axis.id}>
          <legend>{axis.label ?? axis.id}</legend>
          <ul>
            {values.map((offered) => (
              <li key={offered.value.key}>
                <OfferedOption
                  labels={labels}
                  offered={offered}
                  onPick={() => choose(position, offered.value.key)}
                  variantHref={variantHref}
                />
              </li>
            ))}
          </ul>
        </fieldset>
      ))}
    </nav>
  );
};
