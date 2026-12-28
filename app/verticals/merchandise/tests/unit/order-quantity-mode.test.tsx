// @rstest-environment happy-dom
// The order mode of a product or variant is chosen by staff beside the minimum: the saved mode follows the choice, the
// shopper's rule is previewed from the storefront's own numbers, and an ERP-owned rule shows the mode read-only.
import { acted, unmountAll } from '@app/admin-ui/testing/module-ui';
import { useAtomValue } from '@app/core-runtime/ui/form';
import { pinTestDocument } from '@app/shared-contracts/testing/http-double';
import { Effect, Option, Schema } from 'effect';
import { constVoid } from 'effect/Function';
import { afterEach, expect, it } from 'effect-rstest';
import { ProductIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { VariantDetailEditor } from '../../src/routes/[lang]/provoz/produkty/product-variant-editor.tsx';
import {
  orderModeLockedOf,
  orderModeOf,
  orderRulePreview,
  salesTermsPatchOf,
  variantOrderModeOf,
} from '../../src/routes/[lang]/provoz/produkty/product-sales-terms-draft.ts';
import type {
  SalesTermsDraft,
  SalesTermsProduct,
} from '../../src/routes/[lang]/provoz/produkty/product-sales-terms-draft.ts';
import {
  VariantsForm,
  variantDrafts,
  variantsFields,
} from '../../src/routes/[lang]/provoz/produkty/product-variants-form.ts';
import type {
  VariantDetailDraft,
  VariantDraft,
} from '../../src/routes/[lang]/provoz/produkty/product-variants-form.ts';
import { mountInRoute } from '../support/module-ui.ts';

const productId = Schema.decodeSync(ProductIdSchema)('product-1');
// A product without photos: no gallery, so no main photo either.
const noImages: readonly string[] = [];

const draft: VariantDetailDraft = {
  description: '',
  flags: { isAction: false, isNew: false, isRecommended: false, isSale: false },
  imageSrc: '',
  minimumQuantityText: '10',
  orderQuantityMode: 'MINIMUM_MULTIPLE',
  originalPriceText: '',
  packageQuantityText: '',
  parameters: [],
  sourceUnit: '',
  tiers: [],
  tiersEdited: false,
  tiersMinimumText: '10',
  unit: 'ks',
  weightGramsText: '',
};

/** The editor reads its draft from the form's live values, as the variants tab does, so a typed choice shows at once. */
const LiveEditor = ({ fallback }: { readonly fallback: VariantDraft }) => {
  const [row = fallback] = Option.getOrElse(useAtomValue(variantDrafts), () => [fallback]);
  return (
    <variantsFields.rows.Item index={0}>
      <VariantDetailEditor
        disabled={false}
        draft={row}
        idPrefix="variant-1"
        images={noImages}
        mainImage={noImages[0]}
        onChange={constVoid}
        productId={productId}
        vatRate={21}
      />
    </variantsFields.rows.Item>
  );
};

const editor = (next: Partial<VariantDetailDraft>) => {
  const row: VariantDraft = {
    ...draft,
    ...next,
    active: true,
    attributes: '',
    key: 'variant-1',
    name: 'Hák',
    priceText: '10',
    sku: 'HAK-1',
  };
  return (
    <VariantsForm className="" drafts={[row]}>
      <LiveEditor fallback={row} />
    </VariantsForm>
  );
};

const modeInput = (value: string) =>
  Option.getOrThrow(
    Option.fromNullishOr(document.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)),
  );
const pageText = () => document.body.textContent ?? '';

afterEach(unmountAll);

it.live('a variant shows its chosen mode, and switching it moves the choice and the shopper preview', () =>
  Effect.gen(function* switchMode() {
    yield* pinTestDocument;
    yield* mountInRoute(editor({}));
    expect(modeInput('MINIMUM_MULTIPLE').checked).toBe(true);
    expect(modeInput('LEGACY_PACKAGES').checked).toBe(false);
    const before = pageText();
    yield* acted(() => modeInput('LEGACY_PACKAGES').click());
    expect(modeInput('LEGACY_PACKAGES').checked).toBe(true);
    expect(pageText()).not.toBe(before);
  }),
);

it.live('an ERP-owned variant shows its mode read-only', () =>
  Effect.gen(function* erpOwned() {
    yield* pinTestDocument;
    yield* mountInRoute(editor({ sourceOrderMultiple: 10 }));
    expect(modeInput('MINIMUM_MULTIPLE').disabled).toBe(true);
    expect(modeInput('LEGACY_PACKAGES').disabled).toBe(true);
  }),
);

it.live('shows the actual ERP step, the first valid order and a pack warning on the affected variant', () =>
  Effect.gen(function* erpPreview() {
    yield* pinTestDocument;
    yield* mountInRoute(
      editor({ minimumQuantityText: '30', packageFromErp: true, packageQuantityText: '250', sourceOrderMultiple: 20 }),
    );
    expect(modeInput('MINIMUM_MULTIPLE').disabled).toBe(true);
    expect(pageText()).toContain('40, 60, 80');
    expect(pageText()).toContain('Ke kontrole');
    expect(pageText()).not.toContain('Jen násobky minima');
  }),
);

it('a variant saves the staff choice, and an ERP-fixed row keeps the mode it stores', () => {
  expect(variantOrderModeOf({ orderQuantityMode: 'MINIMUM_MULTIPLE' }, 'LEGACY_PACKAGES')).toBe('MINIMUM_MULTIPLE');
  expect(
    variantOrderModeOf({ orderQuantityMode: 'LEGACY_PACKAGES', sourceOrderMultiple: 10 }, 'MINIMUM_MULTIPLE'),
  ).toBe('MINIMUM_MULTIPLE');
  expect(variantOrderModeOf({ orderQuantityMode: 'LEGACY_PACKAGES', packageFromErp: true }, 'MINIMUM_MULTIPLE')).toBe(
    'MINIMUM_MULTIPLE',
  );
});

const salesTerms: SalesTermsDraft = {
  minimumText: '10',
  orderMode: 'LEGACY_PACKAGES',
  originalText: '',
  packageText: '',
  sourceUnit: '',
  tiers: [],
  tiersMinimumText: '10',
};
const product: SalesTermsProduct = { unit: 'ks', variantRecords: [] };

it('a product without variants sends only a switched mode', () => {
  expect(salesTermsPatchOf({ ...salesTerms, orderMode: 'MINIMUM_MULTIPLE' }, salesTerms, product)).toEqual({
    orderQuantityMode: 'MINIMUM_MULTIPLE',
  });
  expect(salesTermsPatchOf(salesTerms, salesTerms, product)).toEqual({});
});

it('an ERP-owned product rule (multiple or pack) locks the mode', () => {
  expect(orderModeLockedOf({ sourceOrderMultiple: 10 })).toBe(true);
  expect(orderModeLockedOf({ sourcePackaging: true })).toBe(true);
  expect(orderModeLockedOf({})).toBe(false);
});

it('the preview states the rule the storefront applies', () => {
  expect(
    orderRulePreview({ minimum: 10, mode: 'MINIMUM_MULTIPLE', packageQuantity: null, unit: 'ks' })?.match(/\d+/gu),
  ).toEqual(['10', '20', '30']);
  expect(
    orderRulePreview({ minimum: 10, mode: 'LEGACY_PACKAGES', packageQuantity: null, unit: '' })?.match(/\d+/gu),
  ).toEqual(['10']);
  // Legacy with a pack: the pack is the step, and the first quantity is the minimum rounded up to it.
  expect(
    orderRulePreview({ minimum: 10, mode: 'LEGACY_PACKAGES', packageQuantity: 6, unit: 'ks' })?.match(/\d+/gu),
  ).toEqual(['12', '18', '24']);
  expect(orderRulePreview({ minimum: null, mode: 'MINIMUM_MULTIPLE', packageQuantity: null, unit: 'ks' })).toBeNull();
  expect(orderModeOf('MINIMUM_MULTIPLE')).toBe('MINIMUM_MULTIPLE');
  expect(orderModeOf('LEGACY_PACKAGES')).toBe('LEGACY_PACKAGES');
  expect(orderModeOf('')).toBe('LEGACY_PACKAGES');
});
