import type { PageView, RenderPurchaseFacts } from '@app/storefront-foundation/render/view';

import { productView, SCOPE } from '../support/page-fixtures.ts';

const UNIT = 'unit-1';

const factsOf = (variantId: string, amount: string, quantity: string): RenderPurchaseFacts => ({
  availability: { kind: 'AVAILABLE' },
  price: { amount: String(Number(amount) * Number(quantity)), currencyCode: 'CZK', kind: 'PRICED' },
  quantity,
  scope: SCOPE,
  unitId: UNIT,
  variantId,
});

/** The facts the harness's gate would release for a link naming this Variant; none for a Variant that has none to give. */
export const purchaseOf = (variantId: string, quantity = '1'): RenderPurchaseFacts | null =>
  ({ 'variant-1': factsOf('variant-1', '90', quantity), 'variant-2': factsOf('variant-2', '120', quantity) })[
    variantId
  ] ?? null;

const longText = Array.from({ length: 40 }, (_unused, line) => ({
  id: `p-${String(line)}`,
  kind: 'paragraph' as const,
  spans: [{ kind: 'text' as const, text: `Odstavec ${String(line)} popisu kladiva.` }],
}));

/** The Product page of the harness: four Variants, and a long text so the page can be scrolled. */
export const harnessView = (): PageView => {
  const base = productView();
  const { product } = base;
  return {
    ...base,
    contents: [{ blocks: longText, title: 'Popis kladiva' }],
    product:
      product === undefined
        ? undefined
        : {
            ...product,
            variants: [
              ...product.variants,
              { id: 'variant-3', label: 'Rozbité', unitId: UNIT, unitLabel: 'ks' },
              { id: 'variant-4', label: 'Bez jednotky' },
            ],
          },
  };
};

/** The page the harness serves for an address: the facts of the named Variant are chosen, as the gate would. */
export const pageFor = (variantId: string | null, quantity?: string): PageView => {
  const view = harnessView();
  const { product } = view;
  if (product === undefined) {
    return view;
  }
  const facts = variantId === null ? null : purchaseOf(variantId, quantity);
  const { preselectedVariantId: _named, purchase: _facts, ...unnamed } = product;
  return {
    ...view,
    product: facts === null ? unnamed : { ...unnamed, preselectedVariantId: facts.variantId, purchase: facts },
  };
};

/** A Product with no Variants. */
export const emptyView = (): PageView => {
  const view = harnessView();
  const { product } = view;
  if (product === undefined) {
    return view;
  }
  const { preselectedVariantId: _named, purchase: _facts, ...unnamed } = product;
  return { ...view, product: { ...unnamed, variants: [] } };
};
