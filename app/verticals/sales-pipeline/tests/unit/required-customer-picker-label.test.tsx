// @rstest-environment happy-dom
import { unmountAll } from '@app/admin-ui/testing/module-ui';
import { Effect, Option } from 'effect';
import { afterEach, expect, it } from 'effect-rstest';
import { emptyDraft } from '../../src/routes/[lang]/prodej/prilezitosti/opportunity-draft.ts';
import { OpportunityForm } from '../../src/routes/[lang]/prodej/prilezitosti/opportunity-fields.tsx';
import { mountInRoute } from '../support/module-ui.ts';

// Read only the labels actually associated with this input, never an unrelated required field's label.
const associatedLabels = (input: HTMLInputElement) => {
  const ids = input.getAttribute('aria-labelledby');
  return ids === null
    ? [...(input.labels ?? [])]
    : ids
        .trim()
        .split(/\s+/u)
        .map((id) => Option.getOrThrow(Option.fromNullOr(document.querySelector(`#${CSS.escape(id)}`))));
};

afterEach(unmountAll);

it.live('identifies the customer picker and its required state to screen readers', () =>
  Effect.gen(function* requiredCustomer() {
    yield* mountInRoute(
      <OpportunityForm
        customers={{ items: [], status: 'ready' }}
        employees={{ items: [], status: 'ready' }}
        isEdit={false}
        opened={emptyDraft}
        products={{ items: [], status: 'ready' }}
      />,
      { language: 'cs', path: 'prodej/prilezitosti', url: '/cs/prodej/prilezitosti' },
    );
    const customers = document.querySelectorAll<HTMLInputElement>('input[role="combobox"][aria-required="true"]');
    expect(customers).toHaveLength(1);
    const input = Option.getOrThrow(Option.fromNullishOr(customers[0]));
    expect(input.getAttribute('aria-required')).toBe('true');
    const labels = associatedLabels(input);
    expect(labels).toHaveLength(1);
    const label = Option.getOrThrow(Option.fromNullishOr(labels[0]));
    expect(label.tagName).toBe('LABEL');
    expect(label.getAttribute('for')).toBe(input.id);
  }),
);
