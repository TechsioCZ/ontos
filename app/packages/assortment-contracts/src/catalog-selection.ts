import { Schema } from 'effect';

import { AssortmentOwnerModuleIdSchema, AssortmentOwnerResourceRefSchema, NonEmptyTextSchema } from './references.ts';
import type { AssortmentOwnerResourceRef } from './references.ts';
import {
  CatalogPackageOptionRefSchema,
  CatalogProductRefSchema,
  CatalogVariantRefSchema,
} from './policy-event-fields.ts';

/**
 * The exact Catalog meaning a PURCHASE decision is made for: one Variant, its Configuration, its Package Option and, for a
 * Set, the pinned composition revision, with the pinned composition of its required components. References only; Catalog
 * remains the authority for every identity and revision named here.
 */

const OwnerModuleIdSchema = AssortmentOwnerModuleIdSchema;
const RevisionTokenSchema = NonEmptyTextSchema.check(Schema.isMaxLength(200));

const sameTenant = (tenantId: string, references: readonly { readonly tenantId: string }[]): boolean =>
  references.every((reference) => reference.tenantId === tenantId);

export const AssortmentRevisionReferenceSchema = Schema.Struct({
  ownerModuleId: OwnerModuleIdSchema,
  revision: RevisionTokenSchema,
  sourceRef: AssortmentOwnerResourceRefSchema,
}).check(
  Schema.makeFilter((reference) =>
    reference.ownerModuleId === reference.sourceRef.moduleId
      ? undefined
      : 'revision owner must match the source reference owner module',
  ),
);
export type AssortmentRevisionReference = typeof AssortmentRevisionReferenceSchema.Type;

export const CatalogPackageContentRevisionReferenceSchema = AssortmentRevisionReferenceSchema.pipe(
  Schema.brand('AssortmentCatalogPackageContentRevisionReference'),
);

export const CatalogSetCompositionRevisionReferenceSchema = AssortmentRevisionReferenceSchema.pipe(
  Schema.brand('AssortmentCatalogSetCompositionRevisionReference'),
);

export const CatalogProductConfigurationDefinitionReferenceSchema = AssortmentRevisionReferenceSchema.pipe(
  Schema.brand('AssortmentCatalogProductConfigurationDefinitionReference'),
);

const JsonValueSchema: Schema.Codec<Schema.Json> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Finite,
    Schema.String,
    Schema.Array(JsonValueSchema),
    Schema.Record(Schema.String, JsonValueSchema),
  ]),
);

export const AssortmentProductConfigurationSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('NONE') }),
  Schema.Struct({
    definitionRevision: CatalogProductConfigurationDefinitionReferenceSchema,
    kind: Schema.Literal('CONFIGURED'),
    value: Schema.Record(Schema.String, JsonValueSchema),
  }).check(
    Schema.makeFilter((configuration) =>
      Object.keys(configuration.value).length > 0 ? undefined : 'configured Product Configuration must be complete',
    ),
  ),
]);

const CatalogSelectionFields = {
  configuration: AssortmentProductConfigurationSchema,
  packageOption: Schema.optionalKey(
    Schema.Struct({
      contentRevision: CatalogPackageContentRevisionReferenceSchema,
      packageOptionRef: CatalogPackageOptionRefSchema,
    }),
  ),
  productRef: CatalogProductRefSchema,
  variantRef: CatalogVariantRefSchema,
} as const;

/** Exact, immutable Catalog meaning used by one purchase constituent. */
export const AssortmentCatalogSelectionSchema = Schema.Union([
  Schema.Struct({
    ...CatalogSelectionFields,
    variantKind: Schema.Literal('ATOMIC'),
  }),
  Schema.Struct({
    ...CatalogSelectionFields,
    setCompositionRevision: CatalogSetCompositionRevisionReferenceSchema,
    variantKind: Schema.Literal('SET'),
  }),
]).check(
  Schema.makeFilter((selection) => {
    const references = [
      selection.productRef,
      selection.variantRef,
      ...(selection.configuration.kind === 'CONFIGURED' ? [selection.configuration.definitionRevision.sourceRef] : []),
      ...(selection.packageOption === undefined
        ? []
        : [selection.packageOption.packageOptionRef, selection.packageOption.contentRevision.sourceRef]),
      ...(selection.variantKind === 'SET' ? [selection.setCompositionRevision.sourceRef] : []),
    ];
    return references.every((reference) => reference.tenantId === selection.productRef.tenantId)
      ? undefined
      : 'Catalog Selection references must share one tenant';
  }),
);
export type AssortmentCatalogSelection = typeof AssortmentCatalogSelectionSchema.Type;
const catalogSelectionEquivalence = Schema.toEquivalence(AssortmentCatalogSelectionSchema);

export const selectionReferences = (selection: AssortmentCatalogSelection): AssortmentOwnerResourceRef[] => [
  selection.productRef,
  selection.variantRef,
  ...(selection.configuration.kind === 'CONFIGURED' ? [selection.configuration.definitionRevision.sourceRef] : []),
  ...(selection.packageOption === undefined
    ? []
    : [selection.packageOption.packageOptionRef, selection.packageOption.contentRevision.sourceRef]),
  ...(selection.variantKind === 'SET' ? [selection.setCompositionRevision.sourceRef] : []),
];

export const AssortmentPurchaseConstituentSchema = Schema.Struct({
  catalogSelection: AssortmentCatalogSelectionSchema,
  role: Schema.Literals(['TOP_LEVEL', 'REQUIRED_COMPONENT']),
});
export type AssortmentPurchaseConstituent = typeof AssortmentPurchaseConstituentSchema.Type;

const RequiredComponentConstituentSchema = AssortmentPurchaseConstituentSchema.check(
  Schema.makeFilter((constituent) =>
    constituent.role === 'REQUIRED_COMPONENT' && constituent.catalogSelection.variantKind === 'ATOMIC'
      ? undefined
      : 'required Set components must be independent non-Set constituents',
  ),
);

/** Catalog-owned pinned composition; it does not merge Candidates or outcomes. */
export const AssortmentSetPurchaseCompositionSchema = Schema.Struct({
  requiredComponents: Schema.Array(RequiredComponentConstituentSchema).check(Schema.isMinLength(1)),
  setCompositionRevision: CatalogSetCompositionRevisionReferenceSchema,
}).check(
  Schema.makeFilter((composition) => {
    const selections = composition.requiredComponents.map((component) => component.catalogSelection);
    const hasDuplicate = selections.some((selection, index) =>
      selections.slice(0, index).some((previous) => catalogSelectionEquivalence(previous, selection)),
    );
    if (hasDuplicate) {
      return 'Set constituents must have independent identities';
    }
    const references = composition.requiredComponents.flatMap((component) =>
      selectionReferences(component.catalogSelection),
    );
    return sameTenant(composition.setCompositionRevision.sourceRef.tenantId, references)
      ? undefined
      : 'Set composition references must share one tenant';
  }),
);
export type AssortmentSetPurchaseComposition = typeof AssortmentSetPurchaseCompositionSchema.Type;
