// @rstest-environment happy-dom
// A variant whose unit the ERP owns shows the unit and the storefront unit read-only, with the "owned by the ERP" hint.
import { afterEach, expect, it } from 'effect-rstest';
import { Effect, Option, Schema } from 'effect';
import { constVoid } from 'effect/Function';
import { unmountAll } from '@app/admin-ui/testing/module-ui';
import { pinTestDocument } from '@app/shared-contracts/testing/http-double';
import { ProductIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { VariantDetailEditor } from '../../src/routes/[lang]/provoz/produkty/product-variant-editor.tsx';
import { VariantsForm, variantsFields } from '../../src/routes/[lang]/provoz/produkty/product-variants-form.ts';
import type { VariantDetailDraft } from '../../src/routes/[lang]/provoz/produkty/product-variants-form.ts';
import { mountInRoute } from '../support/module-ui.ts';

const draftOf = (unitFromErp: boolean): VariantDetailDraft => ({
  description: '',
  flags: { isAction: false, isNew: false, isRecommended: false, isSale: false },
  imageSrc: '',
  minimumQuantityText: '',
  originalPriceText: '',
  packageQuantityText: '',
  parameters: [],
  sourceUnit: '',
  tiers: [],
  tiersEdited: false,
  tiersMinimumText: '',
  unit: 'm',
  unitFromErp,
  weightGramsText: '',
});

const editor = (draft: VariantDetailDraft) => (
  <VariantsForm
    className=""
    drafts={[
      { ...draft, active: true, attributes: '', key: 'variant-1', name: 'Kabel', priceText: '10', sku: 'KAB-1' },
    ]}
  >
    <variantsFields.rows.Item index={0}>
      <VariantDetailEditor
        disabled={false}
        draft={draft}
        idPrefix="variant-1"
        images={[]}
        mainImage={undefined}
        onChange={constVoid}
        productId={Schema.decodeSync(ProductIdSchema)('product-1')}
        vatRate={21}
      />
    </variantsFields.rows.Item>
  </VariantsForm>
);

const inputOf = (id: string) =>
  Option.getOrThrow(Option.fromNullishOr(document.querySelector<HTMLInputElement>(`#${id}`)));

afterEach(unmountAll);

it.live('a unit the ERP owns is read-only with the ERP hint, a unit staff own stays editable', () =>
  Effect.gen(function* erpUnit() {
    yield* pinTestDocument;
    yield* mountInRoute(editor(draftOf(true)));
    expect(inputOf('variant-1-unit').disabled).toBe(true);
    expect(inputOf('variant-1-source-unit').disabled).toBe(true);
    expect(document.body.textContent).toContain('Jednotku určuje ERP (Abra). Změňte ji v ERP.');
    unmountAll();
    yield* mountInRoute(editor(draftOf(false)));
    expect(inputOf('variant-1-unit').disabled).toBe(false);
    expect(inputOf('variant-1-source-unit').disabled).toBe(false);
    expect(document.body.textContent).not.toContain('Jednotku určuje ERP');
  }),
);
