// @rstest-environment happy-dom
// Tiers the ERP owns (sourcePriceTiers) are shown read-only with the "owned by the ERP" hint, and a staff patch never
// sends them; tiers staff own remain editable.
import { afterEach, expect, it } from 'effect-rstest';
import { Effect, Option, Schema } from 'effect';
import { constVoid } from 'effect/Function';
import { unmountAll } from '@app/admin-ui/testing/module-ui';
import { pinTestDocument } from '@app/shared-contracts/testing/http-double';
import { ProductIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { VariantDetailEditor } from '../../src/routes/[lang]/provoz/produkty/product-variant-editor.tsx';
import { VariantsForm, variantsFields } from '../../src/routes/[lang]/provoz/produkty/product-variants-form.ts';
import type { VariantDetailDraft } from '../../src/routes/[lang]/provoz/produkty/product-variants-form.ts';
import { salesTermsPatchOf } from '../../src/routes/[lang]/provoz/produkty/product-sales-terms-draft.ts';
import type {
  SalesTermsDraft,
  SalesTermsProduct,
} from '../../src/routes/[lang]/provoz/produkty/product-sales-terms-draft.ts';
import { mountInRoute } from '../support/module-ui.ts';

const draftOf = (tiersFromErp: boolean): VariantDetailDraft => ({
  description: '',
  flags: { isAction: false, isNew: false, isRecommended: false, isSale: false },
  imageSrc: '',
  minimumQuantityText: '1',
  originalPriceText: '',
  packageQuantityText: '',
  parameters: [],
  sourceUnit: '',
  tiers: [{ grossText: '0,61', key: 0, minimumText: '100', netText: '0,50' }],
  tiersEdited: false,
  tiersFromErp,
  tiersMinimumText: '1',
  unit: 'ks',
  weightGramsText: '',
});

const editor = (draft: VariantDetailDraft) => (
  <VariantsForm
    className=""
    drafts={[
      { ...draft, active: true, attributes: '', key: 'variant-1', name: 'Šroub', priceText: '1', sku: 'SROUB-1' },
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

it.live('ERP tiers are read-only with the ERP hint, staff tiers stay editable', () =>
  Effect.gen(function* erpTiers() {
    yield* pinTestDocument;
    yield* mountInRoute(editor(draftOf(true)));
    for (const id of ['variant-1-tier-min-0', 'variant-1-tier-net-0', 'variant-1-tier-gross-0']) {
      expect(inputOf(id).disabled).toBe(true);
    }
    expect(document.body.textContent).toContain('Množstevní ceny určuje ERP (Abra). Změňte je v ERP.');
    expect(document.body.textContent).not.toContain('Přidat množstevní cenu');
    unmountAll();
    yield* mountInRoute(editor(draftOf(false)));
    expect(inputOf('variant-1-tier-min-0').disabled).toBe(false);
    expect(inputOf('variant-1-tier-net-0').disabled).toBe(false);
    expect(document.body.textContent).toContain('Přidat množstevní cenu');
    expect(document.body.textContent).not.toContain('Množstevní ceny určuje ERP');
  }),
);

it('a staff patch never replaces tiers the ERP owns, and sends tiers staff own', () => {
  const draft: SalesTermsDraft = {
    minimumText: '1',
    orderMode: 'LEGACY_PACKAGES',
    originalText: '',
    packageText: '',
    sourceUnit: '',
    tiers: [{ grossText: '0,61', key: 0, minimumText: '100', netText: '0,50' }],
    tiersMinimumText: '1',
  };
  const confirmed: SalesTermsDraft = { ...draft, tiers: [] };
  const erpOwned: SalesTermsProduct = { sourcePriceTiers: true, unit: 'ks', variantRecords: [] };
  expect(salesTermsPatchOf(draft, confirmed, erpOwned)).toEqual({});
  const staffOwned: SalesTermsProduct = { unit: 'ks', variantRecords: [] };
  expect(salesTermsPatchOf(draft, confirmed, staffOwned)).toEqual({
    priceTiers: [{ minimumQuantity: 100, priceExcludingVatMinor: 50, priceMinor: 61 }],
  });
});
