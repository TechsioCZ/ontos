import { ReadHandlerNotFound, ReadHandlerUnavailable } from '@app/core-runtime';
import {
  CustomerAttributeValueIdSchema,
  CustomerMeasurementUnitIdSchema,
  CustomerProductIdSchema,
  CustomerUnitIdSchema,
  CustomerVariantAxisIdSchema,
  CustomerVariantIdSchema,
} from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import {
  CUSTOMER_PRODUCT_VARIANT_MAXIMUM,
  CustomerProductDetailResponseSchema,
  CustomerVariantAxisValueKeySchema,
  variantAxesDescribeVariants,
} from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import { NodeCrypto } from '@effect/platform-node';
import {
  CatalogSelectionBasisSchema,
  CatalogSelectionMembershipSchema,
} from '@app/catalog-selection-contracts/catalog-selection-evidence';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { Cause, Effect, Exit, Option, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';

import { customerProductDetailRead, readCustomerProductDetail } from '../../src/api/customer-product-detail.read.ts';
import { customerProductPageRead, readCustomerProductPage } from '../../src/api/customer-product-page.read.ts';
import {
  assessmentsAhead,
  CUSTOMER_PRODUCT_ASSESSMENT_BUDGET,
  customerProductReadiness,
  withinPackageOptionMaximum,
  withinVariantMaximum,
} from '../../src/persistence/customer-product-reads.ts';
import type {
  CustomerMeasurementForm,
  CustomerProductReads,
  CustomerRecordedAxisValue,
  CustomerRecordedVariant,
} from '../../src/persistence/customer-product-reads.ts';
import { catalogSelectionEvidenceFromCurrentReader } from '../../src/persistence/catalog-selection-evidence-service.ts';
import { ProductVariantSchema } from '../../shared/domain/product.ts';
import type { CatalogSelectionCurrentFacts } from '../../shared/domain/catalog-selection-assessment.ts';
import { CatalogPersistenceUnavailable, CustomerProductAssessmentBudgetSpent } from '../../src/persistence/errors.ts';

const uuid = (index: number) => `00000000-0000-4000-8000-00000000000${index}`;
const first = CustomerProductIdSchema.make(uuid(1));
const second = CustomerProductIdSchema.make(uuid(2));
const third = CustomerProductIdSchema.make(uuid(3));
const fourth = CustomerProductIdSchema.make(uuid(4));
const ids = [first, second, third, fourth];
const candidatesOf = (limit: number, cursor?: CustomerProductId) => ({
  request:
    cursor === undefined ? { limit, view: 'CANDIDATES' as const } : { cursor, limit, view: 'CANDIDATES' as const },
});
const summariesOf = (locale: string, productIds: readonly [CustomerProductId, ...CustomerProductId[]]) => ({
  request: { locale, productIds, view: 'SUMMARIES' as const },
});
const smallVariant = CustomerVariantIdSchema.make(uuid(5));
const largeVariant = CustomerVariantIdSchema.make(uuid(6));
const unit = CustomerUnitIdSchema.make(uuid(7));
const sizeAxis = CustomerVariantAxisIdSchema.make('00000000-0000-4000-8000-000000000011');
const finishAxis = CustomerVariantAxisIdSchema.make('00000000-0000-4000-8000-000000000012');
const lengthAxis = CustomerVariantAxisIdSchema.make('00000000-0000-4000-8000-000000000015');
const colourAxis = CustomerVariantAxisIdSchema.make('00000000-0000-4000-8000-000000000016');
const smallValue = CustomerAttributeValueIdSchema.make('00000000-0000-4000-8000-000000000014');
const largeValue = CustomerAttributeValueIdSchema.make('00000000-0000-4000-8000-000000000013');
const centimetre = CustomerMeasurementUnitIdSchema.make('00000000-0000-4000-8000-000000000017');
const keyOf = (digit: string) => CustomerVariantAxisValueKeySchema.make(digit.repeat(64));
const sizeOf = (valueId: typeof smallValue): CustomerRecordedAxisValue => ({
  axisId: sizeAxis,
  items: [{ kind: 'CONTROLLED', valueId }],
  key: keyOf(valueId === smallValue ? 'a' : 'b'),
});
const lengthOf = (amount: string, key: string): CustomerRecordedAxisValue => ({
  axisId: lengthAxis,
  items: [{ amount, kind: 'MEASUREMENT', unitSymbol: 'cm' }],
  key: keyOf(key),
});
const notApplicable: CustomerRecordedAxisValue = {
  axisId: lengthAxis,
  items: [{ kind: 'SPECIAL', state: 'NOT_APPLICABLE' }],
  key: keyOf('e'),
};
const matte: CustomerRecordedAxisValue = { axisId: finishAxis, items: [{ kind: 'TEXT' }], key: keyOf('c') };
const gloss: CustomerRecordedAxisValue = { axisId: finishAxis, items: [{ kind: 'TEXT' }], key: keyOf('d') };
const red: CustomerRecordedAxisValue = {
  axisId: colourAxis,
  items: [{ kind: 'CONTROLLED', valueId: CustomerAttributeValueIdSchema.make(uuid(9)) }],
  key: keyOf('f'),
};
const retiredVariant = CustomerVariantIdSchema.make(uuid(8));
/**
 * Two listed Variants told apart by a size and a length, sharing a colour, differing by a finish of text; and one that
 * only a hidden Variant would carry.
 */
const axisVariants = (withRetired: boolean): readonly CustomerRecordedVariant[] => [
  { axisValues: [sizeOf(largeValue), lengthOf('20', '2'), red, matte], variantId: largeVariant },
  { axisValues: [sizeOf(smallValue), lengthOf('9.50', '1'), red, gloss], variantId: smallVariant },
  ...(withRetired ? [{ axisValues: [sizeOf(smallValue), notApplicable, red, matte], variantId: retiredVariant }] : []),
];

/** Each read a detail makes of the disclosure facts, with what it asked. */
interface Asked {
  readonly controlled: (readonly string[])[];
  readonly grants: (readonly [readonly string[], readonly string[]])[];
  readonly labels: (readonly [string, Parameters<CustomerProductReads['axisLabels']>[1]])[];
  readonly measurements: (readonly string[])[];
}

/** The disclosure Catalog grants: every value of every Variant, the controlled values and a bound centimetre. */
interface Disclosed {
  readonly controlled?: readonly string[];
  readonly granted?: (variantId: string, axisId: string) => boolean;
  readonly measured?: readonly string[];
}

const outage = new CatalogPersistenceUnavailable({
  code: 'catalog_persistence_unavailable',
  reason: 'private database diagnostic',
});

/** Catalog's binding publishes a value stored in `cm` in the centimetre Unit, and no other. */
const inCentimetres: CustomerMeasurementForm = ({ amount, unitSymbol }) =>
  unitSymbol === 'cm' ? Option.some({ amount, unitId: centimetre }) : Option.none();

const grantedAxes = (
  granted: (variantId: string, axisId: string) => boolean,
  variantId: string,
  axisIds: readonly string[],
): ReadonlySet<string> => new Set(axisIds.filter((axisId) => granted(variantId, axisId)));

const axisIdsOf = (detail: { readonly variantAxes?: readonly { readonly axisId: string }[] }) =>
  detail.variantAxes?.map(({ axisId }) => axisId);

const catalog = (options: {
  readonly disclosed?: Disclosed;
  readonly notReady?: readonly CustomerProductId[];
  readonly products: readonly CustomerProductId[];
  readonly unverifiable?: readonly CustomerProductId[];
  readonly variants?: Effect.Effect<readonly CustomerRecordedVariant[], CatalogPersistenceUnavailable>;
}) => {
  const examined: CustomerProductId[] = [];
  const asked: Asked = { controlled: [], grants: [], labels: [], measurements: [] };
  const {
    controlled = [smallValue, largeValue, uuid(9)],
    granted = () => true,
    measured = [lengthAxis],
  } = options.disclosed ?? {};
  const services: CustomerProductReads = {
    activeProductIds: (after, take) =>
      Effect.succeed(options.products.filter((id) => after === undefined || id > after).slice(0, take)),
    axisLabels: (locale, resources) =>
      Effect.sync(() => {
        asked.labels.push([locale, resources]);
        return locale === 'cs'
          ? {
              axes: new Map([[sizeAxis, 'Velikost']]),
              units: new Map([[centimetre, 'cm']]),
              values: new Map([[smallValue, 'S']]),
            }
          : { axes: new Map(), units: new Map(), values: new Map() };
      }),
    axisMeasurements: (axisIds) =>
      Effect.sync(() => {
        asked.measurements.push(axisIds);
        return new Map(
          axisIds.flatMap((axisId) => (measured.includes(axisId) ? [[axisId, inCentimetres] as const] : [])),
        );
      }),
    axisValueGrants: (variantIds, axisIds) =>
      Effect.sync(() => {
        asked.grants.push([variantIds, axisIds]);
        return new Map(variantIds.map((variantId) => [variantId, grantedAxes(granted, variantId, axisIds)]));
      }),
    disclosedControlledValues: (valueIds) =>
      Effect.sync(() => {
        asked.controlled.push(valueIds);
        return new Set(valueIds.filter((valueId) => controlled.includes(valueId)));
      }),
    isCatalogReady: (productId) =>
      Effect.suspend(() => {
        examined.push(productId);
        if (options.unverifiable?.includes(productId) === true) {
          return Effect.fail(outage);
        }
        return Effect.succeed(options.products.includes(productId) && options.notReady?.includes(productId) !== true);
      }),
    prepare: () => Effect.void,
    recordedVariants: () =>
      options.variants ??
      Effect.succeed([
        { axisValues: [], variantId: largeVariant },
        { axisValues: [], variantId: smallVariant },
      ]),
    summary: (productId, locale) =>
      Effect.succeed<CustomerProductSummary>(
        locale === 'cs'
          ? { locale, name: `Produkt ${productId}`, productId, translationStatus: 'PRESENT' }
          : { locale, productId, translationStatus: 'MISSING_TRANSLATION' },
      ),
    variantFacts: (_productId, _variantIds, locale) =>
      Effect.succeed(locale === 'cs' ? new Map([[smallVariant, { name: 'Malá' }]]) : new Map()),
    variantPackageOptions: () => Effect.succeed(new Map()),
    variantUnits: () => Effect.succeed(new Map([[smallVariant, { label: 'ks', unitId: unit }]])),
  };
  return { asked, examined, services };
};

const detailOf = (
  options: Parameters<typeof catalog>[0],
  locale = 'cs',
): Effect.Effect<
  { readonly asked: Asked; readonly detail: Effect.Success<ReturnType<typeof readCustomerProductDetail>> },
  unknown
> => {
  const { asked, services } = catalog(options);
  return readCustomerProductDetail({ locale, productId: first }, services).pipe(
    Effect.map((detail) => ({ asked, detail })),
    Effect.provide(NodeCrypto.layer),
  );
};

/** The two listed Variants' values on the axes Catalog discloses, by Variant. */
const keysOf = (detail: {
  readonly variants: readonly { readonly axisValues?: unknown; readonly variantId: string }[];
}) => detail.variants.map(({ axisValues, variantId }) => ({ axisValues, variantId }));

describe('customer Product page', () => {
  it.effect('takes candidate ids by keyset without assessing any of them', () =>
    Effect.gen(function* keysetCandidates() {
      const { examined, services } = catalog({ notReady: [second], products: ids });
      expect(yield* readCustomerProductPage(candidatesOf(2), services)).toEqual({
        completeness: 'MORE_CANDIDATES',
        nextCursor: second,
        productIds: [first, second],
        view: 'CANDIDATES',
      });
      expect(yield* readCustomerProductPage(candidatesOf(2, second), services)).toEqual({
        completeness: 'CANDIDATES_EXHAUSTED',
        productIds: [third, fourth],
        view: 'CANDIDATES',
      });
      expect(yield* readCustomerProductPage(candidatesOf(2, fourth), services)).toEqual({
        completeness: 'CANDIDATES_EXHAUSTED',
        productIds: [],
        view: 'CANDIDATES',
      });
      expect(examined).toEqual([]);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('summarizes exactly the Products asked about that are Catalog-ready, in the order asked', () =>
    Effect.gen(function* askedSummaries() {
      const { examined, services } = catalog({ notReady: [second], products: ids });
      expect(yield* readCustomerProductPage(summariesOf('cs', [first, second, third]), services)).toEqual({
        examinedThrough: third,
        items: [first, third].map((productId) => ({
          locale: 'cs',
          name: `Produkt ${productId}`,
          productId,
          translationStatus: 'PRESENT',
        })),
        view: 'SUMMARIES',
      });
      expect(examined).toEqual([first, second, third]);
      expect(yield* readCustomerProductPage(summariesOf('de', [second]), services)).toEqual({
        examinedThrough: second,
        items: [],
        view: 'SUMMARIES',
      });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('fails the whole answer when one Product cannot be verified instead of dropping it', () =>
    Effect.gen(function* unverifiableProduct() {
      const { services } = catalog({ products: [first, second], unverifiable: [second] });
      const failure = yield* readCustomerProductPage(summariesOf('cs', [first, second]), services).pipe(Effect.flip);
      expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
      expect(failure.reason).not.toContain('private');
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});

describe('customer Product detail', () => {
  it.effect('lists the verified ACTIVE recorded Variants of a ready Product by id in a stable order', () =>
    Effect.gen(function* readyDetail() {
      const { services } = catalog({ products: [first] });
      expect(yield* readCustomerProductDetail({ locale: 'cs', productId: first }, services)).toEqual({
        locale: 'cs',
        name: `Produkt ${first}`,
        productId: first,
        translationStatus: 'PRESENT',
        variants: [
          { name: 'Malá', unitId: unit, unitLabel: 'ks', variantId: smallVariant },
          { variantId: largeVariant },
        ],
      });
      // No translation of a Variant name in the locale asked: the fact is absent, never another language's.
      expect(yield* readCustomerProductDetail({ locale: 'en', productId: first }, services)).toMatchObject({
        variants: [{ unitLabel: 'ks', variantId: smallVariant }, { variantId: largeVariant }],
      });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect(
    'carries the disclosed axes the listed Variants differ on, in value order, labelled only in the locale',
    () =>
      Effect.gen(function* axesOfListedVariants() {
        const { asked, detail: czech } = yield* detailOf({
          products: [first],
          variants: Effect.succeed(axisVariants(false)),
        });
        expect(czech.variantAxes).toEqual([
          {
            axisId: sizeAxis,
            label: 'Velikost',
            values: [
              // Catalog's value order, not the order the listed Variants sort in.
              { items: [{ kind: 'CONTROLLED', valueId: largeValue }], key: keyOf('b') },
              { items: [{ kind: 'CONTROLLED', label: 'S', valueId: smallValue }], key: keyOf('a') },
            ],
          },
          {
            axisId: lengthAxis,
            values: [
              // A measurement in the Unit its binding publishes, never the stored symbol; by exact amount.
              {
                items: [{ amount: '9.50', kind: 'MEASUREMENT', unitId: centimetre, unitLabel: 'cm' }],
                key: keyOf('1'),
              },
              { items: [{ amount: '20', kind: 'MEASUREMENT', unitId: centimetre, unitLabel: 'cm' }], key: keyOf('2') },
            ],
          },
        ]);
        expect(keysOf(czech)).toEqual([
          {
            axisValues: [
              { axisId: sizeAxis, key: keyOf('a') },
              { axisId: lengthAxis, key: keyOf('1') },
            ],
            variantId: smallVariant,
          },
          {
            axisValues: [
              { axisId: sizeAxis, key: keyOf('b') },
              { axisId: lengthAxis, key: keyOf('2') },
            ],
            variantId: largeVariant,
          },
        ]);
        expect(variantAxesDescribeVariants(czech)).toBe(true);
        expect(Schema.is(CustomerProductDetailResponseSchema)(czech)).toBe(true);
        // The colour every listed Variant shares and the text finish are not asked about: neither is ever stated.
        expect(asked.grants).toEqual([
          [
            [smallVariant, largeVariant],
            [sizeAxis, lengthAxis],
          ],
        ]);
        expect(asked.controlled).toEqual([[smallValue, largeValue]]);
        expect(asked.measurements).toEqual([[lengthAxis]]);
        expect(asked.labels).toEqual([
          ['cs', { axisIds: [sizeAxis, lengthAxis], unitIds: [centimetre], valueIds: [largeValue, smallValue] }],
        ]);
        expect(JSON.stringify(czech)).not.toContain('"unit"');
        // No approved and granted label in the locale asked: the label is absent, never another language's.
        const { detail: english } = yield* detailOf(
          { products: [first], variants: Effect.succeed(axisVariants(false)) },
          'en',
        );
        expect(english.variantAxes?.map(({ axisId, values }) => ({ axisId, values }))).toEqual(
          czech.variantAxes?.map(({ axisId, values }) => ({
            axisId,
            values: values.map(({ items, key }) => ({
              items: items.map((item) => {
                if (item.kind === 'CONTROLLED') {
                  return { kind: item.kind, valueId: item.valueId };
                }
                return item.kind === 'MEASUREMENT'
                  ? { amount: item.amount, kind: item.kind, unitId: item.unitId }
                  : item;
              }),
              key,
            })),
          })),
        );
        expect(english.variantAxes?.some((axis) => 'label' in axis)).toBe(false);
      }),
  );

  it.effect(
    'leaves out an axis any listed Variant value of which Catalog does not disclose, and asks no label of it',
    () =>
      Effect.gen(function* withheldAxes() {
        const variants = Effect.succeed(axisVariants(false));
        // One Variant's value on the size is not granted for display: the whole axis goes, the length stays.
        const ungranted = yield* detailOf({
          disclosed: { granted: (variantId, axisId) => !(variantId === largeVariant && axisId === sizeAxis) },
          products: [first],
          variants,
        });
        expect(axisIdsOf(ungranted.detail)).toEqual([lengthAxis]);
        expect(ungranted.asked.labels[0]?.[1].valueIds).toEqual([]);
        expect(keysOf(ungranted.detail).map(({ axisValues }) => axisValues)).toEqual([
          [{ axisId: lengthAxis, key: keyOf('1') }],
          [{ axisId: lengthAxis, key: keyOf('2') }],
        ]);
        // A Controlled Attribute Value not in effect or in no allowed state.
        const ineffective = yield* detailOf({ disclosed: { controlled: [smallValue] }, products: [first], variants });
        expect(axisIdsOf(ineffective.detail)).toEqual([lengthAxis]);
        // A measurement without a binding Search would publish it by.
        const unbound = yield* detailOf({ disclosed: { measured: [] }, products: [first], variants });
        expect(axisIdsOf(unbound.detail)).toEqual([sizeAxis]);
        // Nothing disclosed: no axis, no Variant value, no label read; the Variants are listed as before.
        const nothing = yield* detailOf({ disclosed: { granted: () => false }, products: [first], variants });
        expect('variantAxes' in nothing.detail).toBe(false);
        expect(nothing.detail.variants.every((variant) => !('axisValues' in variant))).toBe(true);
        expect(nothing.asked.labels).toEqual([]);
        expect(Schema.is(CustomerProductDetailResponseSchema)(nothing.detail)).toBe(true);
      }),
  );

  it.effect('states no axis on which the listed Variants do not differ, and none for a single Variant', () =>
    Effect.gen(function* undistinguishingAxes() {
      const [large] = axisVariants(false);
      assert(large !== undefined);
      const single = yield* detailOf({ products: [first], variants: Effect.succeed([large]) });
      expect('variantAxes' in single.detail).toBe(false);
      expect(single.detail.variants).toEqual([{ variantId: largeVariant }]);
      expect(single.asked).toEqual({ controlled: [], grants: [], labels: [], measurements: [] });
      const sameSize = yield* detailOf({
        products: [first],
        variants: Effect.succeed([
          { axisValues: [sizeOf(smallValue), lengthOf('9.50', '1')], variantId: smallVariant },
          { axisValues: [sizeOf(smallValue), lengthOf('20', '2')], variantId: largeVariant },
        ]),
      });
      expect(sameSize.detail.variantAxes?.map(({ axisId }) => axisId)).toEqual([lengthAxis]);
    }),
  );

  it.effect('leaves out an axis whose text has no approved label, and one whose stored item has no customer form', () =>
    Effect.gen(function* undisclosableItems() {
      const textOnly = yield* detailOf({
        products: [first],
        variants: Effect.succeed([
          { axisValues: [matte], variantId: largeVariant },
          { axisValues: [gloss], variantId: smallVariant },
        ]),
      });
      expect('variantAxes' in textOnly.detail).toBe(false);
      expect(textOnly.asked.grants).toEqual([]);
      // A unit longer than the read allows, or any other stored item no owner write produces, is not a customer value:
      // the Product keeps its detail and the whole-Variant choice instead of becoming unavailable.
      const unreadable = yield* detailOf({
        products: [first],
        variants: Effect.succeed([
          { axisValues: [sizeOf(largeValue), { axisId: lengthAxis, key: keyOf('2') }], variantId: largeVariant },
          { axisValues: [sizeOf(smallValue), lengthOf('9.50', '1')], variantId: smallVariant },
        ]),
      });
      expect(unreadable.detail.variantAxes?.map(({ axisId }) => axisId)).toEqual([sizeAxis]);
      expect(unreadable.detail.variants.map(({ variantId }) => variantId)).toEqual([smallVariant, largeVariant]);
    }),
  );

  it.effect('names no axis value, count or gap of a Variant it does not list', () =>
    Effect.gen(function* hiddenVariantValues() {
      const listedThree = yield* detailOf({ products: [first], variants: Effect.succeed(axisVariants(true)) });
      expect(listedThree.detail.variantAxes?.[1]?.values.map(({ key }) => key)).toEqual([
        keyOf('1'),
        keyOf('2'),
        keyOf('e'),
      ]);
      // The same Product once that Variant is no longer recorded ACTIVE: its length is gone, nothing marks the place.
      const listedTwo = yield* detailOf({ products: [first], variants: Effect.succeed(axisVariants(false)) });
      expect(listedTwo.detail.variantAxes?.[1]?.values.map(({ key }) => key)).toEqual([keyOf('1'), keyOf('2')]);
      expect(JSON.stringify(listedTwo.detail)).not.toContain(keyOf('e'));
      expect(JSON.stringify(listedTwo.detail)).not.toContain(retiredVariant);
      expect(JSON.stringify(listedTwo.asked)).not.toContain(retiredVariant);
    }),
  );

  it.effect('states no axes for a Product without a Current Variant Axis, and reads no disclosure', () =>
    Effect.gen(function* noAxes() {
      const { asked, detail } = yield* detailOf({ products: [first] });
      expect('variantAxes' in detail).toBe(false);
      expect(detail.variants.every((variant) => !('axisValues' in variant))).toBe(true);
      expect(asked).toEqual({ controlled: [], grants: [], labels: [], measurements: [] });
    }),
  );

  it.effect('answers a ready Product with no recorded combination with an empty list of Variants', () =>
    Effect.gen(function* noRecordedVariants() {
      const { services } = catalog({ products: [first], variants: Effect.succeed([]) });
      expect(yield* readCustomerProductDetail({ locale: 'cs', productId: first }, services)).toMatchObject({
        productId: first,
        variants: [],
      });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('answers an absent, inactive or not ready Product with one identical not-found', () =>
    Effect.gen(function* hiddenAndAbsent() {
      const { services } = catalog({ notReady: [first], products: [first] });
      const read = (productId: CustomerProductId) =>
        readCustomerProductDetail({ locale: 'cs', productId }, services).pipe(Effect.flip);
      const notReady = yield* read(first);
      expect(Schema.is(ReadHandlerNotFound)(notReady)).toBe(true);
      expect(yield* read(second)).toEqual(notReady);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('is unavailable when readiness or the recorded combinations cannot be verified', () =>
    Effect.gen(function* unverifiableDetail() {
      for (const options of [
        { products: [first], unverifiable: [first] },
        { products: [first], variants: Effect.fail(outage) },
      ]) {
        const failure = yield* readCustomerProductDetail(
          { locale: 'cs', productId: first },
          catalog(options).services,
        ).pipe(Effect.flip);
        expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
      }
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});

const OutcomeSchema = Schema.Literals(['CHANGED', 'DEFECT', 'INCOMPLETE', 'UNREADABLE', 'VALID']);
type Outcome = typeof OutcomeSchema.Type;

const tenantId = uuid(9);
const assessedAt = '2026-11-27T10:00:00.000Z';
const catalogRef = <const Kind extends string>(resourceType: Kind, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId,
});

/** The first Variant id group names the Current outcome the scripted owner reader gives that Variant. */
const outcomeGroups = {
  CHANGED: '0000000c',
  DEFECT: '0000000f',
  INCOMPLETE: '0000000d',
  UNREADABLE: '0000000e',
  VALID: '0000000a',
} satisfies Record<Outcome, string>;

const decodeVariant = Schema.decodeUnknownSync(ProductVariantSchema);
const decodeBasis = Schema.decodeUnknownSync(CatalogSelectionBasisSchema);
const decodeMembership = Schema.decodeUnknownSync(CatalogSelectionMembershipSchema);
const fact = (role: string, resourceRef: ReturnType<typeof catalogRef> | CatalogSelection['productRef']) =>
  decodeBasis({ role, source: { resourceRef, revision: 1 } });

/** `from` keeps the Variant ids of several Products of one test apart. */
const candidate = (productId: CustomerProductId, outcomes: readonly Outcome[], from = 0) => {
  const productRef = catalogRef('commerce.catalog.product', productId);
  return {
    lifecycle: 'ACTIVE' as const,
    variants: outcomes.map((outcome, index) => {
      const variantId = `${outcomeGroups[outcome]}-0000-4000-8000-${String(from + index).padStart(12, '0')}`;
      return decodeVariant({
        lifecycle: 'ACTIVE',
        productRef,
        variantId,
        variantRef: catalogRef('commerce.catalog.variant', variantId),
      });
    }),
  };
};

const validFacts = (selection: CatalogSelection): CatalogSelectionCurrentFacts => {
  const { productRef, variantRef } = selection;
  return {
    assessedAt,
    basis: [
      fact('PRODUCT', productRef),
      fact('VARIANT', variantRef),
      fact('PRODUCT_TYPE', catalogRef('commerce.catalog.product-type', uuid(7))),
      fact('VARIANT_AXIS', productRef),
      fact('UNIT_RULE', catalogRef('commerce.catalog.product-unit', uuid(8))),
      fact('UNIT_TARGET_DIVISIBILITY', variantRef),
    ],
    dependentFactsComplete: true,
    membership: decodeMembership({
      attestationId: 'customer-product-readiness',
      observedAt: assessedAt,
      productRef,
      source: 'CATALOG_OWNER_CURRENT_READ',
      variant: { resourceRef: variantRef, revision: 1 },
    }),
    productLifecycle: 'ACTIVE',
    purpose: 'PURCHASE_ACCEPTANCE',
    selection,
    source: 'CATALOG_OWNER_CURRENT_READ',
    status: 'OBSERVED',
    variantLifecycle: 'ACTIVE',
  };
};

/** The real evidence service over a scripted owner reader, and the Variants it was asked to assess. */
const scriptedEvidence = () => {
  const reads = new Map<string, number>();
  const assessed: string[] = [];
  const evidence = catalogSelectionEvidenceFromCurrentReader({
    read: ({ purpose, selection }) =>
      Effect.suspend(() => {
        const { resourceId } = selection.variantRef;
        const read = (reads.get(resourceId) ?? 0) + 1;
        reads.set(resourceId, read);
        if (read === 1) {
          assessed.push(resourceId);
        }
        if (resourceId.startsWith(outcomeGroups.DEFECT)) {
          return Effect.die(`Scripted defect of Variant ${resourceId}`);
        }
        if (resourceId.startsWith(outcomeGroups.UNREADABLE)) {
          return Effect.fail(outage);
        }
        if (resourceId.startsWith(outcomeGroups.VALID)) {
          return Effect.succeed(validFacts(selection));
        }
        return Effect.succeed<CatalogSelectionCurrentFacts>({
          assessedAt,
          basis: [],
          purpose,
          reason: resourceId.startsWith(outcomeGroups.CHANGED)
            ? `Source observation ${read}`
            : 'Current Unit proof is missing',
          selection,
          source: 'CATALOG_OWNER_CURRENT_READ',
          status: 'INDETERMINATE',
        });
      }),
  });
  return { assessed, evidence };
};

/** One request's readiness over that service, so it sees real assessment results. */
const readiness = (productsAsked?: number) => {
  const { assessed, evidence } = scriptedEvidence();
  const isReady = customerProductReadiness(evidence.assess, productsAsked);
  return { assessed, isReady: (input: ReturnType<typeof candidate>) => isReady(input, ['Observed sample']) };
};

/** One Product's readiness with the later Variants assessed ahead of their turn, as the customer reads do. */
const readinessAhead = (outcomes: readonly Outcome[]) => {
  const { assessed, evidence } = scriptedEvidence();
  const product = candidate(first, outcomes);
  const requests = product.variants.map(({ productRef, variantRef }) => ({
    purpose: 'PURCHASE_ACCEPTANCE' as const,
    selection: { productRef, variantRef },
  }));
  const assessments = assessmentsAhead(evidence, (request) => {
    const index = requests.findIndex(
      ({ selection }) => selection.variantRef.resourceId === request.selection.variantRef.resourceId,
    );
    return index > 0 ? requests.slice(index) : [request];
  });
  const isReady = customerProductReadiness(assessments.assess);
  return { assessed, assessments, isReady: isReady(product, ['Observed sample']), requests };
};

const isUnavailable = Schema.is(CatalogPersistenceUnavailable);
const packs = (variantId: string, count: number) => Array.from({ length: count }, () => ({ variantId }));
const isBudgetSpent = Schema.is(CustomerProductAssessmentBudgetSpent);

const incompleteVariants = (count: number) => Array.from({ length: count }, () => 'INCOMPLETE' as const);

/** One request over scripted Products: its assessment budget follows how many Products it is asked about. */
const requestOver = (outcomes: ReadonlyMap<CustomerProductId, readonly Outcome[]>): CustomerProductReads => {
  let request = readiness();
  return {
    ...catalog({ products: [...outcomes.keys()] }).services,
    isCatalogReady: (productId) => request.isReady(candidate(productId, outcomes.get(productId) ?? [])),
    prepare: (productIds) =>
      Effect.sync(() => {
        request = readiness(productIds.length);
      }),
  };
};

describe('customer Product readiness', () => {
  it.effect('is unverifiable, not hidden, when a Current source is unreadable or changes during assessment', () =>
    Effect.gen(function* transientOutcomes() {
      for (const outcome of ['UNREADABLE', 'CHANGED'] as const) {
        const failure = yield* readiness()
          .isReady(candidate(first, [outcome, 'INCOMPLETE']))
          .pipe(Effect.flip);
        expect(isUnavailable(failure)).toBe(true);
        expect(yield* readiness().isReady(candidate(first, [outcome, 'VALID']))).toBe(true);
      }
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('hides a deterministically incomplete Product without failing the page that holds it', () =>
    Effect.gen(function* badlyConfiguredNeighbour() {
      const { isReady } = readiness();
      const { services } = catalog({ products: [first, second] });
      const page = yield* readCustomerProductPage(summariesOf('cs', [first, second]), {
        ...services,
        isCatalogReady: (productId) =>
          isReady(candidate(productId, productId === first ? ['INCOMPLETE', 'INCOMPLETE'] : ['VALID'])),
      });
      expect(page).toMatchObject({ items: [{ productId: second }] });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('decides no Product once one request has spent its assessment budget across Products', () =>
    Effect.gen(function* boundedWork() {
      const { assessed, isReady } = readiness();
      expect(yield* isReady(candidate(first, incompleteVariants(CUSTOMER_PRODUCT_ASSESSMENT_BUDGET - 1)))).toBe(false);
      // The last assessment of the budget may still decide a Product.
      expect(yield* isReady(candidate(second, ['VALID']))).toBe(true);
      const failure = yield* isReady(candidate(third, ['VALID'])).pipe(Effect.flip);
      expect(isBudgetSpent(failure)).toBe(true);
      expect(assessed).toHaveLength(CUSTOMER_PRODUCT_ASSESSMENT_BUDGET);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('stays unavailable when the budget runs out after a source could not be read', () =>
    Effect.gen(function* unreadableAndSpent() {
      const outcomes = new Map([
        [first, ['UNREADABLE' as const, ...incompleteVariants(CUSTOMER_PRODUCT_ASSESSMENT_BUDGET)]],
      ]);
      expect(isUnavailable(yield* requestOver(outcomes).isCatalogReady(first).pipe(Effect.flip))).toBe(true);
      const failure = yield* readCustomerProductPage(summariesOf('cs', [first]), requestOver(outcomes)).pipe(
        Effect.flip,
      );
      expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('moves past a Product that alone exceeds the budget without calling it ready or absent', () =>
    Effect.gen(function* oversizedProduct() {
      // The second Product is ready, but only by a Variant past the budget.
      const outcomes = new Map<CustomerProductId, readonly Outcome[]>([
        [first, incompleteVariants(2)],
        [second, [...incompleteVariants(CUSTOMER_PRODUCT_ASSESSMENT_BUDGET), 'VALID']],
        [third, ['VALID']],
      ]);
      const ask = (productIds: readonly [CustomerProductId, ...CustomerProductId[]]) =>
        readCustomerProductPage(summariesOf('de', productIds), requestOver(outcomes));

      // It shares this request's budget with the first Product, so the answer ends before it.
      expect(yield* ask([first, second, third])).toEqual({ examinedThrough: first, items: [], view: 'SUMMARIES' });
      // With a whole budget it is still undecided: it is left out and counts as examined.
      expect(yield* ask([second, third])).toEqual({ examinedThrough: second, items: [], view: 'SUMMARIES' });
      expect(yield* ask([third])).toEqual({
        examinedThrough: third,
        items: [{ locale: 'de', productId: third, translationStatus: 'MISSING_TRANSLATION' }],
        view: 'SUMMARIES',
      });

      const detail = yield* readCustomerProductDetail({ locale: 'de', productId: second }, requestOver(outcomes)).pipe(
        Effect.flip,
      );
      expect(Schema.is(ReadHandlerUnavailable)(detail)).toBe(true);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('gives each five Products asked about together their own budget, up to five budgets', () =>
    Effect.gen(function* scaledBudget() {
      for (const [productsAsked, budgets] of [
        [1, 1],
        [5, 1],
        [6, 2],
        [25, 5],
        [50, 5],
      ] as const) {
        const { assessed, isReady } = readiness(productsAsked);
        // One Product never gets more than one budget, so one more Product than budgets spends them all.
        const exits = yield* Effect.forEach(
          Array.from({ length: budgets + 1 }, (_, index) =>
            candidate(first, incompleteVariants(CUSTOMER_PRODUCT_ASSESSMENT_BUDGET), index * 1000),
          ),
          (product) => isReady(product).pipe(Effect.exit),
          { concurrency: 1 },
        );
        expect(exits.filter(Exit.isSuccess)).toHaveLength(budgets);
        expect(assessed).toHaveLength(budgets * CUSTOMER_PRODUCT_ASSESSMENT_BUDGET);
      }
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('leaves out a Product that spent its own bound among others and goes on', () =>
    Effect.gen(function* oversizedAmongOthers() {
      const rest = [4, 5, 6].map((index) => CustomerProductIdSchema.make(uuid(index)));
      const outcomes = new Map<CustomerProductId, readonly Outcome[]>([
        [first, incompleteVariants(2)],
        [second, [...incompleteVariants(CUSTOMER_PRODUCT_ASSESSMENT_BUDGET), 'VALID']],
        [third, ['VALID']],
        ...rest.map((productId) => [productId, incompleteVariants(1)] as const),
      ]);
      expect(
        yield* readCustomerProductPage(summariesOf('de', [first, second, third, ...rest]), requestOver(outcomes)),
      ).toEqual({
        examinedThrough: rest.at(-1),
        items: [{ locale: 'de', productId: third, translationStatus: 'MISSING_TRANSLATION' }],
        view: 'SUMMARIES',
      });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('assesses no Variant ahead that the budget could not use', () =>
    Effect.gen(function* boundedAhead() {
      const { assessed, isReady } = readinessAhead(incompleteVariants(CUSTOMER_PRODUCT_ASSESSMENT_BUDGET + 10));
      expect(isBudgetSpent(yield* isReady.pipe(Effect.flip))).toBe(true);
      expect(assessed).toHaveLength(CUSTOMER_PRODUCT_ASSESSMENT_BUDGET);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('answers although a Variant assessed ahead and never asked about fails', () =>
    Effect.gen(function* unusedFailure() {
      const grouped = readinessAhead(['INCOMPLETE', 'INCOMPLETE', 'VALID', 'DEFECT']);
      expect(yield* grouped.isReady).toBe(true);
      expect(grouped.assessed).toContain(grouped.requests[3]?.selection.variantRef.resourceId);

      // The first Variants of several Products are loaded together before any of them is asked about.
      const together = readinessAhead(['VALID', 'DEFECT']);
      yield* together.assessments.load(together.requests);
      expect(yield* together.isReady).toBe(true);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('still fails when the Variant asked about is the one that fails', () =>
    Effect.gen(function* usedFailure() {
      const { assessments, isReady, requests } = readinessAhead(['INCOMPLETE', 'DEFECT', 'VALID']);
      yield* assessments.load(requests);
      const exit = yield* isReady.pipe(Effect.exit);
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain('Scripted defect');
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('reads no recorded Variant of a Product with more ACTIVE Variants than the contract lists', () =>
    Effect.gen(function* variantMaximum() {
      let reads = 0;
      const read = Effect.sync(() => (reads += 1));
      expect(yield* withinVariantMaximum(CUSTOMER_PRODUCT_VARIANT_MAXIMUM, read)).toBe(1);
      const failure = yield* withinVariantMaximum(CUSTOMER_PRODUCT_VARIANT_MAXIMUM + 1, read).pipe(Effect.flip);
      expect(isUnavailable(failure)).toBe(true);
      expect(reads).toBe(1);
    }),
  );

  it.effect('refuses a Variant with more active Package Options than the contract lists, and counts each alone', () =>
    Effect.gen(function* packMaximum() {
      yield* withinPackageOptionMaximum([...packs('a', 100), ...packs('b', 100)]);
      const failure = yield* withinPackageOptionMaximum(packs('a', 101)).pipe(Effect.flip);
      expect(isUnavailable(failure)).toBe(true);
    }),
  );
});

describe('customer Product read declarations', () => {
  it.effect('admits only the Storefront API edge acting for a registered Storefront Client, with no company', () =>
    Effect.sync(() => {
      for (const read of [customerProductPageRead, customerProductDetailRead]) {
        expect(read.descriptor.accessActor).toMatchObject({
          callers: ['commerce-storefront-api'],
          subject: 'rights',
          subjectWorkloads: ['commerce.storefront-client'],
        });
        expect(read.descriptor.legalEntityScope).toBe('forbidden');
        expect(read.descriptor.evidencePolicy.captureMode).toBe('metadata_only');
      }
    }),
  );
});
