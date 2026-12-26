import { Array as Arr, Effect } from 'effect';
import {
  CreateProductCategoryPayloadSchema,
  CreateProductCategoryResultSchema,
} from '../../verticals/catalog/shared/actions/create-product-category.ts';
import { MoveProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/move-product-category.ts';
import { RenameProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/rename-product-category.ts';
import {
  SetProductCategoryAssignmentsPayloadSchema,
  SetProductCategoryAssignmentsResultSchema,
} from '../../verticals/catalog/shared/actions/set-product-category-assignments.ts';
import {
  CreateProductUnitPayloadSchema,
  CreateProductUnitResultSchema,
} from '../../verticals/catalog/shared/actions/create-product-unit.ts';
import {
  CatalogCategorySourceRequestSchema,
  CatalogCategorySourceResponseSchema,
} from '../../verticals/catalog/shared/apis/catalog-category-source.ts';
import {
  ProductUnitsByCodeRequestSchema,
  ProductUnitsByCodeResponseSchema,
} from '../../verticals/catalog/shared/apis/product-units-by-code.ts';
import {
  CatalogSourceProductPageRequestSchema,
  CatalogSourceProductPageResponseSchema,
} from '../../verticals/catalog/shared/apis/catalog-source-product-page.ts';
import {
  ProductImportStateRequestSchema,
  ProductImportStateResponseSchema,
} from '../../verticals/catalog/shared/apis/product-import-state.ts';
import {
  CreateProductPayloadSchema,
  CreateProductResultSchema,
} from '../../verticals/catalog/shared/actions/create-product.ts';
import {
  CreateVariantPayloadSchema,
  CreateVariantResultSchema,
} from '../../verticals/catalog/shared/actions/create-variant.ts';
import {
  SetProductLocalizedFactsPayloadSchema,
  SetVariantLocalizedFactsPayloadSchema,
  LocalizedFactsChangeResultSchema,
} from '../../verticals/catalog/shared/actions/localized-facts.ts';
import {
  UpdateProductPayloadSchema,
  UpdateProductResultSchema,
} from '../../verticals/catalog/shared/actions/update-product.ts';
import {
  SetProductSupplementaryFactsPayloadSchema,
  SetProductSupplementaryFactsResultSchema,
} from '../../verticals/catalog/shared/actions/set-product-supplementary-facts.ts';
import {
  GovernVariantAxesPayloadSchema,
  GovernVariantAxesResultSchema,
} from '../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import {
  ConfirmVariantCombinationPayloadSchema,
  ConfirmVariantCombinationResultSchema,
} from '../../verticals/catalog/shared/actions/confirm-variant-combination.ts';
import {
  SetProductUnitTargetDivisibilityPayloadSchema,
  SetProductUnitTargetDivisibilityResultSchema,
} from '../../verticals/catalog/shared/actions/set-product-unit-target-divisibility.ts';
import {
  DecideProductTypeUnnecessaryPayloadSchema,
  DecideProductTypeUnnecessaryResultSchema,
} from '../../verticals/catalog/shared/actions/decide-product-type-unnecessary.ts';
import { AssignSkuPayloadSchema, AssignSkuResultSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import { SkuLookupRequestSchema, SkuLookupResponseSchema } from '../../verticals/catalog/shared/apis/sku-lookup.ts';
import {
  VariantDetailRequestSchema,
  VariantDetailResponseSchema,
} from '../../verticals/catalog/shared/apis/variant-detail.ts';
import { catalogModule, fail } from './owner.mts';
import type { Owners } from './owner.mts';
import { categoryIds, forms } from './source.mts';
import type { Category, Form, SourceProduct } from './source.mts';

const catalog = 'catalog';
type CategoryRecord = Extract<
  typeof CatalogCategorySourceResponseSchema.Encoded,
  { operation: 'LIST' }
>['categories'][number];
type ProductRecord = (typeof CatalogSourceProductPageResponseSchema.Encoded.items)[number];
type State = typeof ProductImportStateResponseSchema.Encoded;

const readCategories = (api: Owners) =>
  Effect.gen(function* readCategoriesProgram() {
    const { source } = api;
    const known = new Map<string, CategoryRecord>();
    let afterRecordId: string | undefined;
    do {
      const listed = yield* api.read(
        catalog,
        'catalog-category-source',
        CatalogCategorySourceRequestSchema,
        afterRecordId === undefined
          ? { ...source, operation: 'LIST' }
          : { ...source, afterRecordId, operation: 'LIST' },
        CatalogCategorySourceResponseSchema,
      );
      if (listed.operation !== 'LIST') {
        return yield* fail('Expected category list.');
      }
      for (const category of listed.categories) {
        if (known.has(category.recordId)) {
          return yield* fail('Repeated category source page.');
        }
        known.set(category.recordId, category);
      }
      afterRecordId = listed.nextAfterRecordId;
    } while (afterRecordId !== undefined);
    return known;
  });
export const categoriesFor = (api: Owners, categories: ReadonlyMap<string, Category>) =>
  Effect.gen(function* syncCategories() {
    const { correlation, id, reason, ref } = api;
    const known = yield* readCategories(api);
    const synced = new Map<string, CategoryRecord['categoryRef']>();
    const pending = new Map(categories);
    while (pending.size) {
      const before = pending.size;
      for (const [key, category] of pending) {
        const parentRef = category.parentId === null ? undefined : synced.get(category.parentId);
        if (category.parentId !== null && !parentRef) {
          continue;
        }
        const parent = parentRef ? { parentRef } : {};
        const fields = {
          hidden: category.published === false,
          name: category.name.trim(),
          position: category.position,
          reason,
        };
        const old = known.get(key);
        if (old) {
          if (old.lifecycle !== 'ACTIVE') {
            return yield* fail(`Retired category ${key}.`);
          }
          let expectedRevision = old.revision;
          if (old.parentRef?.resourceId !== parentRef?.resourceId) {
            const moved = yield* api.write(
              catalog,
              'move-product-category',
              MoveProductCategoryPayloadSchema,
              { ...parent, categoryRef: old.categoryRef, expectedRevision, reason },
              CreateProductCategoryResultSchema,
            );
            expectedRevision = moved?.category.revision ?? expectedRevision + 1;
          }
          if (fields.name !== old.name || fields.hidden !== old.hidden || fields.position !== old.position) {
            yield* api.write(
              catalog,
              'rename-product-category',
              RenameProductCategoryPayloadSchema,
              { ...fields, categoryRef: old.categoryRef, expectedRevision },
              CreateProductCategoryResultSchema,
            );
          }
          synced.set(key, old.categoryRef);
        } else {
          const created = yield* api.write(
            catalog,
            'create-product-category',
            CreateProductCategoryPayloadSchema,
            { ...fields, ...parent, sourceCorrelation: correlation(key) },
            CreateProductCategoryResultSchema,
          );
          synced.set(
            key,
            created?.category.categoryRef ??
              ref(catalogModule, 'commerce.catalog.product-category', id(`plan:category:${key}`)),
          );
        }
        pending.delete(key);
      }
      if (before === pending.size) {
        return yield* fail('Missing or cyclic category parent.');
      }
    }
    return synced;
  });

export const unitsFor = (api: Owners, products: readonly SourceProduct[]) =>
  Effect.gen(function* syncUnits() {
    const { id, reason, source, unit } = api;
    const codes = [...new Set(products.flatMap((row) => forms(row).map((item) => item.unit)))];
    const units = yield* Effect.forEach(Arr.chunksOf(codes, 100), (batch) =>
      api.read(
        catalog,
        'product-units-by-code',
        ProductUnitsByCodeRequestSchema,
        { codes: batch },
        ProductUnitsByCodeResponseSchema,
      ),
    ).pipe(Effect.map((pages) => pages.flatMap((page) => page.units)));
    const refs = new Map<string, ReturnType<Owners['unit']>>();
    for (const code of codes) {
      const current = units.find((item) => item.code === code);
      if (current?.lifecycle === 'RETIRED') {
        return yield* fail(`Retired unit ${code}.`);
      }
      const unitRef = current?.unitRef ?? unit(id(`unit:${code}`));
      if (!current) {
        yield* api.write(
          catalog,
          'create-product-unit',
          CreateProductUnitPayloadSchema,
          { code, evidenceRefs: [source.issuerId], label: code, reason, rule: { rounding: 'UP', step: '1' }, unitRef },
          CreateProductUnitResultSchema,
        );
      }
      refs.set(code, unitRef);
    }
    return refs;
  });

export const currentProducts = (api: Owners) =>
  Effect.gen(function* currentProductsProgram() {
    const { source } = api;
    const known = new Map<string, ProductRecord>();
    while (true) {
      const answer = yield* api.read(
        catalog,
        'catalog-source-product-page',
        CatalogSourceProductPageRequestSchema,
        { ...source, limit: 100, offset: known.size },
        CatalogSourceProductPageResponseSchema,
      );
      const before = known.size;
      for (const row of answer.items) {
        known.set(row.source.recordId, row);
      }
      if (known.size === answer.count) {
        return known;
      }
      if (known.size !== before + answer.items.length || !answer.items.length) {
        return yield* fail('Catalog source page incomplete.');
      }
    }
  });

type ProductRef = ReturnType<Owners['product']>;
type VariantRef = ReturnType<Owners['variant']>;
type Units = Effect.Success<ReturnType<typeof unitsFor>>;
type Categories = Effect.Success<ReturnType<typeof categoriesFor>>;
interface TextFacts {
  description?: string;
  name: string;
  shortDescription?: string;
}
const textFor = (item: SourceProduct | Form, locale: 'cs' | 'en' | 'sk', variantRef?: VariantRef) => {
  const name = locale === 'cs' ? item.name : item.localized?.[locale]?.name;
  if (name === undefined || !name.trim()) {
    return null;
  }
  const facts: TextFacts = { name: name.trim() };
  if (locale === 'cs') {
    const description = item.description?.trim();
    if (description !== undefined && description.length > 0 && (variantRef || description.length <= 4000)) {
      facts.description = description;
    }
    if (!variantRef && 'shortDescription' in item) {
      const short = item.shortDescription?.trim();
      if (short !== undefined && short.length > 0) {
        facts.shortDescription = short;
      }
    }
  }
  return facts;
};
const localize = (
  api: Owners,
  productRef: ProductRef,
  item: SourceProduct | Form,
  current: State['localized'],
  variantRef?: VariantRef,
) =>
  Effect.gen(function* setTexts() {
    for (const locale of ['cs', 'en', 'sk'] as const) {
      const facts = textFor(item, locale, variantRef);
      const old = current.find((entry) => entry.locale === locale);
      if (
        !facts ||
        (old?.name === facts.name &&
          old.description === facts.description &&
          old.shortDescription === facts.shortDescription)
      ) {
        continue;
      }
      const payload = {
        evidenceRefs: [item.id],
        expectedRevision: old?.revision ?? 0,
        facts,
        locale,
        productRef,
        reason: api.reason,
      };
      yield* variantRef
        ? api.write(
            catalog,
            'set-variant-localized-facts',
            SetVariantLocalizedFactsPayloadSchema,
            { ...payload, variantRef },
            LocalizedFactsChangeResultSchema,
          )
        : api.write(
            catalog,
            'set-product-localized-facts',
            SetProductLocalizedFactsPayloadSchema,
            payload,
            LocalizedFactsChangeResultSchema,
          );
    }
  });

const openProduct = (api: Owners, row: SourceProduct, current: ProductRecord | undefined) =>
  Effect.gen(function* open() {
    const { correlation, id, product, reason, ref, variant } = api;
    const items = forms(row);
    const variantOf = (item: Form) => {
      const link = current?.variantSources.find((v) => v.source.recordId === item.key);
      return link ? ref(catalogModule, 'commerce.catalog.variant', link.variantId) : variant(item.key);
    };
    const [first] = items;
    if (!first) {
      return yield* fail(`No sellable variant: ${row.id}.`);
    }
    const evidenceRefs = [row.id] as const;
    const created = current
      ? undefined
      : yield* api.write(
          catalog,
          'create-product',
          CreateProductPayloadSchema,
          {
            name: row.name,
            reason,
            sourceCorrelation: { ...correlation(row.id), initialVariantRecordId: first.key },
            variantId: variant(first.key).resourceId,
          },
          CreateProductResultSchema,
        );
    const productRef = current?.product.productRef ?? created?.product.productRef ?? product(id(`plan:${row.id}`));
    const readState = () =>
      api.read(
        catalog,
        'product-import-state',
        ProductImportStateRequestSchema,
        { productRef },
        ProductImportStateResponseSchema,
      );
    const state = current ? yield* readState() : undefined;
    if (
      state?.lifecycle === 'RETIRED' ||
      state?.variants.some((v) => !items.some((item) => variantOf(item).resourceId === v.variantRef.resourceId)) ===
        true
    ) {
      return yield* fail(`Retired product or changed variant set for ${row.id}; review before removal.`);
    }
    const revision = state?.revision ?? created?.product.revision ?? 1;
    return {
      common: { evidenceRefs, productRef, reason },
      current,
      first,
      items,
      productRef,
      readState,
      revision,
      row,
      state,
      variantOf,
    };
  });
type OpenProduct = Effect.Success<ReturnType<typeof openProduct>>;
const factsFor = (api: Owners, open: OpenProduct) =>
  Effect.gen(function* productFacts() {
    const { common, productRef, row, state } = open;
    const { evidenceRefs, reason } = common;
    yield* localize(api, productRef, row, state?.localized ?? []);
    const { revision: supplementaryRevision, ...facts } = state?.supplementaryFacts ?? { revision: 0 };
    if (row.taxClassificationCode !== undefined && facts.taxCategory !== row.taxClassificationCode) {
      yield* api.write(
        catalog,
        'set-product-supplementary-facts',
        SetProductSupplementaryFactsPayloadSchema,
        { ...common, ...facts, expectedRevision: supplementaryRevision, taxCategory: row.taxClassificationCode },
        SetProductSupplementaryFactsResultSchema,
      );
    }
    let axisRevision = state?.axisRevision ?? 0;
    if (!axisRevision) {
      const governed = yield* api.write(
        catalog,
        'govern-variant-axes',
        GovernVariantAxesPayloadSchema,
        {
          axes: [],
          classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
          expectedAxisRevision: 0,
          productRef,
          reason,
        },
        GovernVariantAxesResultSchema,
      );
      axisRevision = governed?.axisRevision ?? 1;
    }
    return axisRevision;
  });
const validateUnit = (units: Units, item: Form, old: State['variants'][number] | undefined) => {
  const unitRef = units.get(item.unit);
  if (!unitRef || (old?.unit && old.unit.unitRef.resourceId !== unitRef.resourceId)) {
    return fail(`Unit conflict: ${item.key}.`);
  }
  return Effect.succeed(unitRef);
};
const syncVariant = (api: Owners, open: OpenProduct, item: Form, axisRevision: number, units: Units) =>
  Effect.gen(function* syncVariantProgram() {
    const { common, current, first, productRef, revision, state, variantOf } = open;
    const { correlation } = api;
    const variantRef = variantOf(item);
    const variantId = variantRef.resourceId;
    const old = state?.variants.find((v) => v.variantRef.resourceId === variantId);
    const link = current?.variantSources.find((v) => v.source.recordId === item.key);
    if (old?.lifecycle === 'RETIRED' || old?.variantRef.resourceId !== link?.variantId) {
      return yield* fail(`Variant correlation conflict: ${item.key}.`);
    }
    if (!old && (current || item !== first)) {
      yield* api.write(
        catalog,
        'create-variant',
        CreateVariantPayloadSchema,
        {
          ...common,
          classification: {
            ...common,
            affectsOpenSelection: true,
            kind: 'NEW_REALIZATION',
            newVariantRef: variantRef,
          },
          expectedProductRevision: revision,
          sourceCorrelation: correlation(item.key),
          variantRef,
        },
        CreateVariantResultSchema,
      );
    }
    let variantRevision = old?.revision ?? 1;
    if (old?.lifecycle !== 'ACTIVE') {
      const confirmed = yield* api.write(
        catalog,
        'confirm-variant-combination',
        ConfirmVariantCombinationPayloadSchema,
        { ...common, expectedAxisRevision: axisRevision, expectedVariantRevision: variantRevision, variantRef },
        ConfirmVariantCombinationResultSchema,
      );
      variantRevision = confirmed?.variantRevision ?? variantRevision + 1;
    }
    if (!item.key.startsWith('single:')) {
      yield* localize(api, productRef, item, old?.localized ?? [], variantRef);
    }
    const unitRef = yield* validateUnit(units, item, old);
    return { item, link, old, selection: { productRef, variantRef }, unitRef, variantRevision };
  });
type Selections = readonly Effect.Success<ReturnType<typeof syncVariant>>[];
const completeVariants = (api: Owners, open: OpenProduct, selections: Selections) =>
  Effect.gen(function* completeVariantsProgram() {
    const { common, productRef, state } = open;
    const { evidenceRefs, reason } = common;
    const { correlation, tenantId } = api;
    let { revision } = open;
    if (state?.lifecycle !== 'ACTIVE') {
      const activated = yield* api.write(
        catalog,
        'update-product',
        UpdateProductPayloadSchema,
        { expectedRevision: revision, productRef, reason, targetLifecycle: 'ACTIVE' },
        UpdateProductResultSchema,
      );
      revision = activated?.product.revision ?? revision + 1;
    }
    for (const {
      item,
      link,
      old,
      selection: { variantRef },
      unitRef,
      variantRevision,
    } of selections) {
      if (!old?.unit) {
        yield* api.write(
          catalog,
          'set-product-unit-target-divisibility',
          SetProductUnitTargetDivisibilityPayloadSchema,
          {
            divisible: false,
            evidenceRefs,
            expectedSources: {
              product: { resourceRef: productRef, revision },
              variant: { resourceRef: variantRef, revision: variantRevision },
            },
            reason,
            target: { targetId: variantRef.resourceId, targetType: variantRef.resourceType, tenantId, unit: unitRef },
          },
          SetProductUnitTargetDivisibilityResultSchema,
        );
      }
      if (link?.sku !== item.sku) {
        yield* api.write(
          catalog,
          'assign-sku',
          AssignSkuPayloadSchema,
          {
            code: item.sku,
            evidenceRefs,
            expectedRevision: 0,
            reason,
            sourceCorrelation: correlation(item.key),
            target: { kind: 'VARIANT', tenantId, variantId: variantRef.resourceId },
          },
          AssignSkuResultSchema,
        );
      }
    }
    return revision;
  });
const confirmType = (api: Owners, open: OpenProduct, selections: Selections, axisRevision: number, revision: number) =>
  Effect.gen(function* confirmTypeProgram() {
    const { common, readState, state } = open;
    const changed = selections.some(({ old }) => old?.lifecycle !== 'ACTIVE');
    if (state?.productTypeAssigned !== true && (changed || state?.untypedDecision.state !== 'CONFIRMED')) {
      const latest = api.apply ? yield* readState() : state;
      yield* api.write(
        catalog,
        'decide-product-type-unnecessary',
        DecideProductTypeUnnecessaryPayloadSchema,
        {
          ...common,
          decisionState: 'CONFIRMED',
          expectedAxisRevision: axisRevision,
          expectedDecisionRevision: latest?.untypedDecision.revision ?? 0,
          expectedProductRevision: revision,
          expectedValueRevisionTokens: latest?.untypedDecision.expectedValueRevisionTokens ?? [],
          expectedVariantRevisionTokens:
            latest?.untypedDecision.expectedVariantRevisionTokens ??
            selections.map(({ selection, variantRevision }) => `${selection.variantRef.resourceId}:${variantRevision}`),
          structuredAttributesRequired: false,
          variantAxesRequired: false,
        },
        DecideProductTypeUnnecessaryResultSchema,
      );
    }
  });
const assignCategories = (api: Owners, { current, productRef, row }: OpenProduct, categories: Categories) =>
  Effect.gen(function* assignCategoriesProgram() {
    const { reason } = api;
    const categoryRefs = categoryIds(row).flatMap((key) => categories.get(key) ?? []);
    const assigned = current
      ? yield* api.read(
          catalog,
          'catalog-category-source',
          CatalogCategorySourceRequestSchema,
          { operation: 'ASSIGNMENTS', productRefs: [productRef] },
          CatalogCategorySourceResponseSchema,
        )
      : undefined;
    const oldRefs = assigned?.operation === 'ASSIGNMENTS' ? assigned.products[0]?.categoryRefs : undefined;
    if (current && !oldRefs) {
      return yield* fail(`Missing category assignments for ${row.id}.`);
    }
    if (
      oldRefs?.length !== categoryRefs.length ||
      categoryRefs.some((entry) => !oldRefs.some((old) => old.resourceId === entry.resourceId))
    ) {
      yield* api.write(
        catalog,
        'set-product-category-assignments',
        SetProductCategoryAssignmentsPayloadSchema,
        { categoryRefs, productRef, reason },
        SetProductCategoryAssignmentsResultSchema,
      );
    }
    return yield* Effect.void;
  });
export const syncProduct = (
  api: Owners,
  row: SourceProduct,
  current: ProductRecord | undefined,
  categories: Categories,
  units: Units,
) =>
  Effect.gen(function* productProgram() {
    const opened = yield* openProduct(api, row, current);
    const axisRevision = yield* factsFor(api, opened);
    const selections = [];
    for (const item of opened.items) {
      selections.push(yield* syncVariant(api, opened, item, axisRevision, units));
    }
    const revision = yield* completeVariants(api, opened, selections);
    yield* confirmType(api, opened, selections, axisRevision, revision);
    yield* assignCategories(api, opened, categories);
    return { productRef: opened.productRef, selections };
  });

const foreignVariant = (api: Owners, row: SourceProduct, current: ProductRecord | undefined, item: Form) =>
  Effect.gen(function* matchVariant() {
    const link = current?.variantSources.find((v) => v.source.recordId === item.key);
    if (link && item.catalogVariantId !== undefined && link.variantId !== item.catalogVariantId) {
      return yield* fail(`Variant source mismatch: ${item.key}.`);
    }
    if (link?.sku === item.sku) {
      return null;
    }
    const lookup = yield* api.read(
      catalog,
      'sku-lookup',
      SkuLookupRequestSchema,
      { code: item.sku },
      SkuLookupResponseSchema,
    );
    if (!('target' in lookup)) {
      if (!current && item.catalogVariantId !== undefined) {
        return item.catalogVariantId;
      }
      if (!link && row.catalogProductId !== undefined) {
        return yield* fail(`Unverified Catalog link: ${item.key}.`);
      }
      return null;
    }
    if (lookup.state !== 'CURRENT' || lookup.target.kind !== 'VARIANT' || lookup.target.tenantId !== api.tenantId) {
      return yield* fail(`SKU conflict: ${item.key}.`);
    }
    const { variantId } = lookup.target;
    if (current || (item.catalogVariantId !== undefined && item.catalogVariantId !== variantId)) {
      return yield* fail(`Variant conflict: ${item.key}.`);
    }
    return variantId;
  });
/** Retain a foreign owner's whole product. Never infer ownership from a name, or split an ERP product. */
export const matchProducts = (api: Owners, rows: readonly SourceProduct[], known: ReadonlyMap<string, ProductRecord>) =>
  Effect.gen(function* match() {
    const retained = new Map<string, string>();
    const variants = new Set<string>();
    for (const row of rows) {
      const current = known.get(row.id);
      if (
        row.catalogProductId !== undefined &&
        current &&
        row.catalogProductId !== current.product.productRef.resourceId
      ) {
        return yield* fail(`Product source mismatch: ${row.id}.`);
      }
      const items = forms(row);
      let matches = 0;
      for (const item of items) {
        const variantId = yield* foreignVariant(api, row, current, item);
        if (variantId === null) {
          continue;
        }
        const { record } = yield* api.read(
          catalog,
          'variant-detail',
          VariantDetailRequestSchema,
          { variantRef: api.ref(catalogModule, 'commerce.catalog.variant', variantId) },
          VariantDetailResponseSchema,
        );
        if (
          variants.has(variantId) ||
          record.variantId !== variantId ||
          (row.catalogProductId !== undefined && record.productId !== row.catalogProductId) ||
          record.lifecycleState !== 'ACTIVE' ||
          (retained.has(row.id) && retained.get(row.id) !== record.productId)
        ) {
          return yield* fail(`Ambiguous SKU match: ${item.key}.`);
        }
        retained.set(row.id, record.productId);
        variants.add(variantId);
        matches += 1;
      }
      if (matches && matches !== items.length) {
        return yield* fail(`Partial SKU match: ${row.id}.`);
      }
    }
    return retained;
  });
