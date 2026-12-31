import { assortmentProductClassificationBatchV1Operation } from '@app/catalog/api/assortment-product-classification-batch-v1';
import { assortmentSelectionAssessmentV1Operation } from '@app/catalog/api/assortment-selection-assessment-v1';
import { assortmentSetCompositionV1Operation } from '@app/catalog/api/assortment-set-composition-v1';
import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type { OntosOperationRequirementSchema } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { callAnswer } from '@app/core-runtime/sdk';
import type { DeclaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { DateTime, Effect, Option, Schema } from 'effect';

import { AssortmentCatalogSelectionSchema, CatalogProductRefSchema } from '../../shared/domain/decision-contracts.ts';
import type { AssortmentCatalogSelection } from '../../shared/domain/decision-contracts.ts';
import {
  AssortmentCatalogSelectionResolutionSchema,
  AssortmentSetCompositionResolutionSchema,
} from '../../shared/domain/ports/owner-evidence.ts';
import { guestCategoryClassification } from '../services/guest-visibility-proofs.ts';
import { cannotVerify } from '../services/purchase-decision-source.ts';
import { unavailableForeignOwnerReaders } from '../services/purchase-owner-snapshot.ts';
import type { ForeignOwnerReaders } from '../services/purchase-owner-snapshot.ts';

const catalogModuleId = 'commerce.catalog';

/** The Catalog calls a PURCHASE evaluation of Assortment makes; each is relayed from the request's storefront client. */
export type CatalogPurchaseCalls = Readonly<{
  classification: DeclaredCall<typeof assortmentProductClassificationBatchV1Operation, never>;
  selectionAssessment: DeclaredCall<typeof assortmentSelectionAssessmentV1Operation, never>;
  setComposition: DeclaredCall<typeof assortmentSetCompositionV1Operation, never>;
}>;

/** Catalog forbids a company, so each call is relayed at Tenant scope, as the anonymous storefront decisions do. */
export const catalogPurchaseRequirements = (readName: string, condition: string) =>
  [
    {
      declaration: 'assortment-product-classification-batch-v1',
      operation: assortmentProductClassificationBatchV1Operation,
      suffix: 'classification',
    },
    {
      declaration: 'assortment-selection-assessment-v1',
      operation: assortmentSelectionAssessmentV1Operation,
      suffix: 'selection-assessment',
    },
    {
      declaration: 'assortment-set-composition-v1',
      operation: assortmentSetCompositionV1Operation,
      suffix: 'set-composition',
    },
  ].map(({ declaration, operation, suffix }) => ({
    callers: [{ kind: 'person' as const, legalEntityScope: 'tenant' as const }],
    condition,
    entrypointKey: `commerce.assortment.api.${readName}`,
    evidence: [`commerce.catalog.${declaration}.read`],
    key: `commerce.assortment.requirement.${readName}-${suffix}`,
    provider: operation.provider,
  })) satisfies readonly (typeof OntosOperationRequirementSchema.Encoded)[];

export type CatalogPurchaseContext = Pick<
  ReadRunContext<unknown, CatalogPurchaseCalls, NoAccessQuestions>,
  'call' | 'scope'
>;

/**
 * Assortment states an owner revision as text and Catalog issues a sequence number. The mapping is the canonical
 * decimal text of that number and nothing else: no sign, leading zero, fraction, exponent, space or number beyond
 * Catalog's own range, so one text names one revision and every revision has one text. Anything else is not asked.
 */
export const catalogRevisionNumberOfToken = (token: string): Option.Option<number> =>
  /^[1-9]\d{0,9}$/u.test(token)
    ? Option.filter(
        Schema.decodeUnknownOption(CatalogRevisionNumberSchema)(Number(token)),
        (number) => String(number) === token,
      )
    : Option.none();

/** The text Assortment states for a Catalog revision number. */
export const catalogRevisionTokenOfNumber: (revision: number) => string = String;

interface Revisioned {
  readonly ownerModuleId: string;
  readonly revision: string;
  readonly sourceRef: {
    readonly moduleId: string;
    readonly resourceId: string;
    readonly resourceType: string;
    readonly tenantId: string;
  };
}
/** Only a revision Catalog owns maps to one of Catalog's. */
const catalogRevision = ({ ownerModuleId, revision, sourceRef }: Revisioned) =>
  ownerModuleId === catalogModuleId && sourceRef.moduleId === catalogModuleId
    ? Option.map(catalogRevisionNumberOfToken(revision), (number) => ({ resourceRef: sourceRef, revision: number }))
    : Option.none();

/** Catalog's Selection of an Assortment Selection, or none when the Assortment one states more than Catalog can read. */
export const catalogSelectionOf = (selection: AssortmentCatalogSelection): Option.Option<CatalogSelection> => {
  const { configuration, packageOption, productRef, variantRef } = selection;
  const content = packageOption === undefined ? Option.none() : catalogRevision(packageOption.contentRevision);
  const definition =
    configuration.kind === 'CONFIGURED' ? catalogRevision(configuration.definitionRevision) : Option.none();
  const composition =
    selection.variantKind === 'SET' ? catalogRevision(selection.setCompositionRevision) : Option.none();
  const choices =
    configuration.kind === 'CONFIGURED'
      ? Object.entries(configuration.value).map(([choiceKey, value]) =>
          Schema.is(Schema.String)(value) ? { choiceKey, value } : undefined,
        )
      : [];
  if (
    (packageOption !== undefined && Option.isNone(content)) ||
    (configuration.kind === 'CONFIGURED' && (Option.isNone(definition) || choices.includes(undefined))) ||
    (selection.variantKind === 'SET' && Option.isNone(composition))
  ) {
    return Option.none();
  }
  return Schema.decodeUnknownOption(CatalogSelectionSchema)({
    ...(packageOption === undefined || Option.isNone(content)
      ? undefined
      : { packageOption: { contentRevision: content.value, optionRef: packageOption.packageOptionRef } }),
    ...(configuration.kind === 'CONFIGURED' && Option.isSome(definition)
      ? { configuration: { choices, definition: definition.value, productRef, variantRef } }
      : undefined),
    productRef,
    ...(selection.variantKind === 'SET' && Option.isSome(composition)
      ? { setComposition: composition.value }
      : undefined),
    variantRef,
  });
};

const revisionReference = (revision: { readonly resourceRef: Revisioned['sourceRef']; readonly revision: number }) => ({
  ownerModuleId: catalogModuleId,
  revision: catalogRevisionTokenOfNumber(revision.revision),
  sourceRef: revision.resourceRef,
});

/** The Assortment Selection of one non-Set Catalog Selection: a Set component. */
/**
 * An Assortment Configuration states a definition revision and one text per choice key; a Catalog choice that is tied to
 * an Attribute Definition or Unit revision, or a revision that carries an owner revision identifier, cannot be stated
 * without losing that revision, so it is refused here and never reduced to what fits.
 */
const statesExactly = (selection: CatalogSelection): boolean =>
  (selection.configuration?.choices.every(
    ({ attributeDefinition, unit }) => attributeDefinition === undefined && unit === undefined,
  ) ??
    true) &&
  selection.configuration?.definition.revisionId === undefined &&
  selection.packageOption?.contentRevision.revisionId === undefined;

export const assortmentSelectionOf = (selection: CatalogSelection) =>
  statesExactly(selection)
    ? Schema.decodeUnknownOption(AssortmentCatalogSelectionSchema)({
        configuration:
          selection.configuration === undefined
            ? { kind: 'NONE' }
            : {
                definitionRevision: revisionReference(selection.configuration.definition),
                kind: 'CONFIGURED',
                value: Object.fromEntries(
                  selection.configuration.choices.map(({ choiceKey, value }) => [choiceKey, value]),
                ),
              },
        ...(selection.packageOption === undefined
          ? undefined
          : {
              packageOption: {
                contentRevision: revisionReference(selection.packageOption.contentRevision),
                packageOptionRef: selection.packageOption.optionRef,
              },
            }),
        productRef: selection.productRef,
        variantKind: 'ATOMIC',
        variantRef: selection.variantRef,
      })
    : Option.none();

const sourceOf = (revision: ReturnType<typeof revisionReference>) => ({
  evidenceRef: revision.sourceRef,
  ownerModuleId: catalogModuleId,
  sourceRevision: revision,
});

const sameCatalogSelection = Schema.toEquivalence(CatalogSelectionSchema);

/** Whether one exact Catalog Selection is named by more than one component of a composition. */
export const hasDuplicateSelections = (components: readonly { readonly selection: CatalogSelection }[]): boolean =>
  components.some(({ selection }, index) =>
    components.slice(0, index).some((earlier) => sameCatalogSelection(earlier.selection, selection)),
  );

/** Anything Catalog does not state exactly is a dependency failure, never a decision. */
const failClosed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => cannotVerify(cause)));
const none = <A>(value: Option.Option<A>) =>
  Option.match(value, { onNone: () => Effect.fail(cannotVerify()), onSome: (found) => Effect.succeed(found) });

/**
 * Binds the foreign readers Catalog answers: the exact Selection, a Set's pinned composition and a Product's
 * classification. Customer-group memberships are Customer Context's: see `customerContextMembershipReader`; without it a
 * decision that needs them is INDETERMINATE.
 */
export const catalogForeignOwnerReaders = (context: CatalogPurchaseContext): ForeignOwnerReaders => ({
  ...unavailableForeignOwnerReaders(),
  resolveCatalogSelection: ({ selection, tenantId }) =>
    failClosed(
      Effect.gen(function* resolveSelection() {
        const asked = yield* none(catalogSelectionOf(selection));
        const answer = callAnswer(
          yield* context.call('selectionAssessment', { request: { operation: 'ASSESS', selection: asked } }),
        );
        if (
          Option.isNone(answer) ||
          answer.value.operation !== 'ASSESS' ||
          !('status' in answer.value.assessment) ||
          answer.value.assessment.status !== 'VALID' ||
          answer.value.missingRoles.length > 0
        ) {
          return yield* Effect.fail(cannotVerify());
        }
        const { variant } = answer.value.assessment.membership;
        return yield* Schema.decodeUnknownEffect(AssortmentCatalogSelectionResolutionSchema)({
          selection,
          source: sourceOf(revisionReference(variant)),
        }).pipe(
          Effect.filterOrFail(
            ({ selection: found }) => found.productRef.tenantId === tenantId,
            () => cannotVerify(),
          ),
        );
      }),
    ),
  resolveCategoryClassification: ({ productRef: asked, tenantId, trustedAt }) =>
    failClosed(
      Effect.gen(function* resolveClassification() {
        const productRef = yield* Schema.decodeUnknownEffect(CatalogProductRefSchema)(asked);
        const request = yield* Schema.decodeUnknownEffect(assortmentProductClassificationBatchV1Operation.request)({
          request: {
            effectiveAt: DateTime.formatIso(trustedAt),
            operation: 'OBSERVE',
            productIds: [productRef.resourceId],
          },
        });
        const answer = callAnswer(yield* context.call('classification', request));
        if (Option.isNone(answer) || answer.value.operation !== 'OBSERVE') {
          return yield* Effect.fail(cannotVerify());
        }
        const { observation } = answer.value;
        const [product, ...others] = observation.products;
        if (
          product === undefined ||
          others.length > 0 ||
          product.status !== 'CLASSIFIED' ||
          product.productRef.tenantId !== tenantId ||
          product.productRef.resourceId !== productRef.resourceId ||
          observation.classification.state !== 'PROVEN' ||
          DateTime.toEpochMillis(observation.effectiveAt) !== DateTime.toEpochMillis(trustedAt)
        ) {
          return yield* Effect.fail(cannotVerify());
        }
        return yield* guestCategoryClassification({
          ancestries: product.ancestries,
          directCategories: product.directCategories,
          ownerRevision: observation.classification.completeness.ownerRevision,
          productRef,
        });
      }),
    ),
  resolveSetComposition: ({ selection, tenantId }) =>
    failClosed(
      Effect.gen(function* resolveComposition() {
        if (selection.variantKind !== 'SET') {
          return yield* Effect.fail(cannotVerify());
        }
        const pinned = yield* none(catalogRevision(selection.setCompositionRevision));
        const effectiveAt = yield* trustedNow;
        const request = yield* Schema.decodeUnknownEffect(Schema.toType(assortmentSetCompositionV1Operation.request))({
          request: {
            compositionRef: pinned.resourceRef,
            effectiveAt,
            operation: 'OBSERVE',
            productRef: selection.productRef,
            requestedRevision: pinned.revision,
            variantRef: selection.variantRef,
          },
        });
        const answer = callAnswer(yield* context.call('setComposition', request));
        if (Option.isNone(answer) || answer.value.operation !== 'OBSERVE') {
          return yield* Effect.fail(cannotVerify());
        }
        const { composition } = answer.value.observation;
        if (
          composition.reference.revision !== pinned.revision ||
          composition.reference.resourceRef.resourceId !== pinned.resourceRef.resourceId
        ) {
          return yield* Effect.fail(cannotVerify());
        }
        // A component's Quantity is Catalog's fact of the composition and decides no constituent's PURCHASE, so it is not
        // stated to Assortment. Two components of one exact Selection would need their amounts added to be one
        // constituent: that is refused, never merged or counted twice.
        const components = composition.components.map(({ selection: component }) => assortmentSelectionOf(component));
        if (components.some(Option.isNone) || hasDuplicateSelections(composition.components)) {
          return yield* Effect.fail(cannotVerify());
        }
        const setCompositionRevision = revisionReference(composition.reference);
        return yield* Schema.decodeUnknownEffect(AssortmentSetCompositionResolutionSchema)({
          composition: {
            requiredComponents: components.flatMap((component) =>
              Option.isSome(component) ? [{ catalogSelection: component.value, role: 'REQUIRED_COMPONENT' }] : [],
            ),
            setCompositionRevision,
          },
          source: sourceOf(setCompositionRevision),
        }).pipe(
          Effect.filterOrFail(
            ({ composition: found }) => found.setCompositionRevision.sourceRef.tenantId === tenantId,
            () => cannotVerify(),
          ),
        );
      }),
    ),
});
