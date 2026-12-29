import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type {
  CatalogQuantityHandoff,
  CatalogQuantityHandoffReady,
} from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { CatalogQuantityHandoffReadySchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type {
  PricingPurposeEquivalenceAnswer,
  PricingPurposeEquivalenceQuestion,
} from '@app/catalog-selection-contracts/pricing-purpose-equivalence';
import {
  PricingPurposeEquivalenceAnswerSchema,
  PricingPurposeEquivalenceQuestionSchema,
  PricingPurposeEquivalenceRequestSchema,
  PricingPurposeEquivalenceResponseSchema,
} from '@app/catalog-selection-contracts/pricing-purpose-equivalence';
import { readPricingPurposeEquivalence } from '../../src/api/pricing-purpose-equivalence.read.ts';
import type { CatalogQuantityHandoffRequest } from '../../src/persistence/catalog-quantity-handoff.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import { oneByOne, resolveAlone } from '../support/pricing-equivalence-alone.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const effectiveAt = '2026-09-28T12:00:00.000Z';
const validThrough = '2026-09-29T00:00:00.000Z';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: '22222222-2222-4222-8222-222222222222',
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const otherProductRef = { ...productRef, resourceId: '22222222-2222-4222-8222-222222222299' };
const variantRef = {
  moduleId: 'commerce.catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.catalog.variant',
  tenantId,
} as const;
const otherVariantRef = {
  ...variantRef,
  resourceId: '44444444-4444-4444-8444-444444444444',
};
const unitRef = {
  moduleId: 'commerce.catalog',
  resourceId: '55555555-5555-4555-8555-555555555555',
  resourceType: 'commerce.catalog.product-unit',
  tenantId,
} as const;
const categoryRef = {
  moduleId: 'commerce.catalog',
  resourceId: '66666666-6666-4666-8666-666666666666',
  resourceType: 'commerce.catalog.product-category',
  tenantId,
} as const;
const packageRef = {
  moduleId: 'commerce.catalog',
  resourceId: '77777777-7777-4777-8777-777777777777',
  resourceType: 'commerce.catalog.package-definition',
  tenantId,
} as const;
const configurationDefinitionRef = {
  moduleId: 'commerce.catalog',
  resourceId: '88888888-8888-4888-8888-888888888888',
  resourceType: 'commerce.catalog.configuration-definition',
  tenantId,
} as const;
const setCompositionRef = {
  moduleId: 'commerce.catalog',
  resourceId: '99999999-9999-4999-8999-999999999999',
  resourceType: 'commerce.catalog.set-composition',
  tenantId,
} as const;

const selection = Schema.decodeUnknownSync(CatalogSelectionSchema)({ productRef, variantRef });
const otherProductSelection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  productRef: otherProductRef,
  variantRef,
});
const otherSelection = Schema.decodeUnknownSync(CatalogSelectionSchema)({ productRef, variantRef: otherVariantRef });
const packageSelection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  packageOption: {
    contentRevision: { resourceRef: packageRef, revision: 10 },
    optionRef: packageRef,
  },
  productRef,
  variantRef: otherVariantRef,
});
const currentPackageSelection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  packageOption: {
    contentRevision: { resourceRef: packageRef, revision: 11 },
    optionRef: packageRef,
  },
  productRef,
  variantRef: otherVariantRef,
});
const configuredSelection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  configuration: {
    choices: [],
    definition: { resourceRef: configurationDefinitionRef, revision: 10 },
    productRef,
    variantRef: otherVariantRef,
  },
  productRef,
  variantRef: otherVariantRef,
});
const currentConfiguredSelection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  configuration: {
    choices: [],
    definition: { resourceRef: configurationDefinitionRef, revision: 11 },
    productRef,
    variantRef: otherVariantRef,
  },
  productRef,
  variantRef: otherVariantRef,
});
const setSelection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  productRef,
  setComposition: { resourceRef: setCompositionRef, revision: 10 },
  variantRef: otherVariantRef,
});
const currentSetSelection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  productRef,
  setComposition: { resourceRef: setCompositionRef, revision: 11 },
  variantRef: otherVariantRef,
});

interface HandoffOptions {
  readonly cutoff?: string;
  readonly equivalentSelectionKey?: string;
  readonly finiteValidity?: boolean;
  readonly ownerRevision?: string;
  readonly packageMeaningRevision?: number;
  readonly selection?: CatalogSelection;
  readonly unitRuleRevision?: number;
}

const handoff = ({
  cutoff,
  equivalentSelectionKey = 'commerce.catalog.pricing-purpose:shared',
  finiteValidity = true,
  ownerRevision = 'commerce.catalog.quantity:revision-7',
  packageMeaningRevision,
  selection: exactSelection = selection,
  unitRuleRevision = 7,
}: HandoffOptions = {}): CatalogQuantityHandoffReady => {
  const selectedPackage = exactSelection.packageOption;
  const targetRef = selectedPackage?.optionRef ?? exactSelection.variantRef;
  const contentRevision = packageMeaningRevision ?? selectedPackage?.contentRevision.revision;
  const end = cutoff ?? (selectedPackage === undefined ? validThrough : '2026-09-28T12:10:00.000Z');
  const boundaryFields = finiteValidity
    ? {
        completeness: { nextApplicabilityBoundary: end },
        evidence: { validUntil: end },
      }
    : { completeness: {}, evidence: {} };
  const packageFields =
    selectedPackage === undefined || contentRevision === undefined
      ? {}
      : {
          packageContent: {
            amount: '20',
            path: [{ resourceRef: selectedPackage.contentRevision.resourceRef, revision: contentRevision }],
            status: 'VALID' as const,
            unitRef,
          },
          packageRevision: {
            amount: '10',
            form: { productRef, variantRef: exactSelection.variantRef },
            reference: { resourceRef: selectedPackage.contentRevision.resourceRef, revision: contentRevision },
            unitRef,
          },
        };

  return Schema.decodeUnknownSync(CatalogQuantityHandoffReadySchema)({
    completeness: {
      ...boundaryFields.completeness,
      observedAt: effectiveAt,
      ownerRevision,
      scope: {
        kind: 'EXACT_PREDICATE',
        predicateRef: `commerce.catalog.quantity-preparation:${targetRef.resourceId}:2`,
      },
    },
    divisible: true,
    equivalentSelectionKey,
    evidence: {
      ...boundaryFields.evidence,
      assessedAt: effectiveAt,
      basis: [
        { role: 'PRODUCT', source: { resourceRef: productRef, revision: 2 } },
        { role: 'VARIANT', source: { resourceRef: exactSelection.variantRef, revision: 3 } },
        {
          provenance: 'CATALOG_OWNER_CONFIRMED_UNTYPED_DECISION',
          role: 'PRODUCT_TYPE_UNTYPED_DECISION',
          source: { resourceRef: productRef, revision: 2 },
        },
        { role: 'CATEGORY', source: { resourceRef: categoryRef, revision: 4 } },
        ...(selectedPackage === undefined || contentRevision === undefined
          ? []
          : [
              {
                role: 'PACKAGE_CONTENT' as const,
                source: { resourceRef: selectedPackage.contentRevision.resourceRef, revision: contentRevision },
              },
            ]),
        ...(exactSelection.configuration === undefined
          ? []
          : [
              {
                role: 'CONFIGURATION_DEFINITION' as const,
                source: exactSelection.configuration.definition,
              },
              ...exactSelection.configuration.choices.flatMap(({ attributeDefinition, unit }) => [
                ...(attributeDefinition === undefined
                  ? []
                  : [{ role: 'ATTRIBUTE_DEFINITION' as const, source: attributeDefinition }]),
                ...(unit === undefined ? [] : [{ role: 'UNIT' as const, source: unit }]),
              ]),
            ]),
        ...(exactSelection.setComposition === undefined
          ? []
          : [{ role: 'SET_COMPOSITION' as const, source: exactSelection.setComposition }]),
        { role: 'UNIT_RULE', source: { resourceRef: unitRef, revision: unitRuleRevision } },
        { role: 'UNIT_TARGET_DIVISIBILITY', source: { resourceRef: targetRef, revision: 5 } },
      ],
      membership: {
        attestationId: `commerce.catalog.membership:${exactSelection.variantRef.resourceId}`,
        observedAt: effectiveAt,
        productRef,
        source: 'CATALOG_OWNER_CURRENT_READ',
        variant: { resourceRef: exactSelection.variantRef, revision: 3 },
      },
      purpose: 'PRICING',
      selection: exactSelection,
      status: 'VALID',
    },
    hierarchyRevision: 'commerce.catalog.hierarchy:revision-5',
    ownerRevision,
    ...packageFields,
    quantity: {
      changed: false,
      notice: null,
      requested: '2',
      resulting: '2',
      rounding: 'UP',
      status: 'VALID',
      step: '1',
      targetId: targetRef.resourceId,
      tenantId,
      unitId: unitRef.resourceId,
      unitRuleRevision,
    },
    quantityBasis: {
      targetDivisibilityRevision: 5,
      targetRef,
      unitRef,
      unitRuleRevision,
    },
    selection: exactSelection,
    status: 'READY',
    unitRef,
  });
};

const request = (
  anchorSelection: CatalogSelection,
  members: readonly { readonly handoff: CatalogQuantityHandoffReady; readonly occurrenceId: string }[],
): PricingPurposeEquivalenceQuestion =>
  Schema.decodeUnknownSync(PricingPurposeEquivalenceQuestionSchema)({ anchorSelection, effectiveAt, members });

const preparedInOrder = (...handoffs: readonly CatalogQuantityHandoff[]) => {
  let callIndex = 0;
  const calls: CatalogQuantityHandoffRequest[] = [];
  return {
    calls,
    prepare: (input: CatalogQuantityHandoffRequest) =>
      Effect.sync(() => {
        calls.push(input);
        const prepared = handoffs[callIndex];
        callIndex += 1;
        return prepared ?? { reason: 'Unexpected preparation call', status: 'UNVERIFIABLE' as const };
      }),
  };
};

const expectSchemaValid = (result: PricingPurposeEquivalenceAnswer): void => {
  expect(Schema.is(PricingPurposeEquivalenceAnswerSchema)(result)).toBe(true);
};

describe('Catalog Pricing-purpose equivalence read', () => {
  it('rejects cross-Product member reads before the anchor resource authorization boundary', () => {
    const current = handoff();
    expect(() =>
      request(otherProductSelection, [{ handoff: current, occurrenceId: 'unauthorized-product-line' }]),
    ).toThrow();
  });

  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('confirms the exact same Current selection with finite owner currentness and completeness', () =>
      Effect.gen(function* confirmsExactCurrentMeaning() {
        const current = handoff();
        const prepared = preparedInOrder(current, current);
        const result = yield* resolveAlone(
          request(selection, [{ handoff: current, occurrenceId: 'line-1' }]),
          prepared,
        );

        expect(prepared.calls).toEqual([
          { amount: '2', purpose: 'PRICING', selection },
          { amount: '2', purpose: 'PRICING', selection },
        ]);
        expect(result).toMatchObject({
          assessments: [
            { handoff: current, role: 'ANCHOR' },
            { handoff: current, occurrenceId: 'line-1', role: 'MEMBER' },
          ],
          currentness: {
            effectiveAt,
            observedAt: effectiveAt,
            status: 'CURRENT',
            validThrough,
          },
          currentnessEvidence: {
            effectiveAt,
            observedAt: effectiveAt,
            revalidatedAt: effectiveAt,
            validThrough,
            verificationMode: 'OWNER_CURRENT_QUANTITY_REVALIDATED',
          },
          evidence: {
            anchorSelection: selection,
            effectiveAt,
            members: [{ occurrenceId: 'line-1', selection }],
            observedAt: effectiveAt,
            ownerModuleId: 'commerce.catalog',
            purpose: 'PRICING',
            status: 'CONFIRMED',
            validThrough,
          },
          outcome: 'CATALOG_EQUIVALENCE_CONFIRMED',
          verificationReceipt: {
            issuedAt: effectiveAt,
            ownerModuleId: 'commerce.catalog',
            predicate: {
              anchor: {
                quantityBasis: current.quantityBasis,
                requestedQuantity: current.quantity.requested,
                selection,
              },
              effectiveAt,
              members: [
                {
                  occurrenceId: 'line-1',
                  quantityBasis: current.quantityBasis,
                  requestedQuantity: current.quantity.requested,
                  selection,
                },
              ],
              purpose: 'PRICING',
            },
          },
        });
        expect(result.outcome === 'CATALOG_EQUIVALENCE_CONFIRMED' && result.generation).toMatch(
          /^commerce\.catalog\.pricing-purpose-equivalence-generation:/u,
        );
        expectSchemaValid(result);
      }),
    );

    suite.effect('issues a replayable owner generation and changes it only when owner-native revisions change', () =>
      Effect.gen(function* verifiesOwnerGeneration() {
        const current = handoff();
        const initial = yield* resolveAlone(
          request(selection, [{ handoff: current, occurrenceId: 'line-1' }]),
          preparedInOrder(current, current),
        );
        const revised = yield* Schema.decodeUnknownEffect(CatalogQuantityHandoffReadySchema)({
          ...current,
          completeness: { ...current.completeness, ownerRevision: 'commerce.catalog.quantity:revision-8' },
          ownerRevision: 'commerce.catalog.quantity:revision-8',
        });
        const revalidated = yield* resolveAlone(
          request(selection, [{ handoff: current, occurrenceId: 'line-1' }]),
          preparedInOrder(revised, revised),
        );

        if (
          initial.outcome !== 'CATALOG_EQUIVALENCE_CONFIRMED' ||
          revalidated.outcome !== 'CATALOG_EQUIVALENCE_CONFIRMED'
        ) {
          throw new Error('Fixtures must produce confirmed Catalog equivalence');
        }
        expect(initial.verificationReceipt.generation).toBe(initial.generation);
        expect(initial.verificationReceipt.ownerRevision).toBe(initial.evidence.ownerRevision);
        expect(revalidated.generation).not.toBe(initial.generation);
        expect(revalidated.verificationReceipt.predicate).toEqual(initial.verificationReceipt.predicate);
        expect(
          Schema.is(PricingPurposeEquivalenceAnswerSchema)({
            ...initial,
            verificationReceipt: {
              ...initial.verificationReceipt,
              predicate: {
                ...initial.verificationReceipt.predicate,
                members: initial.verificationReceipt.predicate.members.map((member) => ({
                  ...member,
                  quantityBasis: { ...member.quantityBasis, unitRuleRevision: 999 },
                })),
              },
            },
          }),
        ).toBe(false);
      }),
    );

    suite.effect(
      'does not infer equivalence for different exact selections from equal quantities or caller occurrence IDs',
      () =>
        Effect.gen(function* rejectsCallerInferences() {
          const anchor = handoff({ equivalentSelectionKey: 'catalog-meaning:anchor' });
          const member = handoff({ equivalentSelectionKey: 'catalog-meaning:member', selection: otherSelection });
          const original = yield* resolveAlone(
            request(selection, [{ handoff: member, occurrenceId: 'same-caller-key' }]),
            preparedInOrder(anchor, member),
          );
          const renamed = yield* resolveAlone(
            request(selection, [{ handoff: member, occurrenceId: 'different-caller-key' }]),
            preparedInOrder(anchor, member),
          );

          expect(anchor.quantity.requested).toBe(member.quantity.requested);
          expect(original).toMatchObject({
            assessments: [
              { handoff: { selection }, role: 'ANCHOR' },
              { handoff: { selection: otherSelection }, occurrenceId: 'same-caller-key', role: 'MEMBER' },
            ],
            currentness: { status: 'CURRENT' },
            outcome: 'CATALOG_EQUIVALENCE_NON_EQUIVALENT',
          });
          expect(renamed).toMatchObject({
            assessments: [{ role: 'ANCHOR' }, { occurrenceId: 'different-caller-key', role: 'MEMBER' }],
            currentness: original.currentness,
            outcome: 'CATALOG_EQUIVALENCE_NON_EQUIVALENT',
          });
          expectSchemaValid(original);
          expectSchemaValid(renamed);
        }),
    );

    suite.effect('reports stale supplied Unit and Package revisions against owner Current preparation', () =>
      Effect.gen(function* rejectsStaleMaterialRevisions() {
        const anchor = handoff();
        const suppliedUnit = handoff({ selection: otherSelection, unitRuleRevision: 7 });
        const currentUnit = handoff({
          ownerRevision: 'commerce.catalog.quantity:revision-8',
          selection: otherSelection,
          unitRuleRevision: 8,
        });
        const staleUnit = yield* resolveAlone(
          request(selection, [{ handoff: suppliedUnit, occurrenceId: 'unit-line' }]),
          preparedInOrder(anchor, currentUnit),
        );

        expect(staleUnit).toMatchObject({ currentness: { status: 'STALE' }, outcome: 'CATALOG_EQUIVALENCE_STALE' });
        expectSchemaValid(staleUnit);

        const suppliedPackage = handoff({ packageMeaningRevision: 10, selection: packageSelection });
        const currentPackage = handoff({
          ownerRevision: 'commerce.catalog.quantity:revision-11',
          packageMeaningRevision: 11,
          selection: currentPackageSelection,
        });
        const stalePackage = yield* resolveAlone(
          request(selection, [{ handoff: suppliedPackage, occurrenceId: 'package-line' }]),
          preparedInOrder(anchor, currentPackage),
        );

        expect(stalePackage).toMatchObject({ currentness: { status: 'STALE' }, outcome: 'CATALOG_EQUIVALENCE_STALE' });
        expectSchemaValid(stalePackage);

        if (suppliedPackage.packageRevision === undefined) {
          throw new Error('Package fixture must contain its exact owner revision');
        }
        const forgedPackageParentage = {
          ...suppliedPackage,
          packageRevision: {
            ...suppliedPackage.packageRevision,
            form: { productRef, variantRef },
          },
        };
        const staleParentage = yield* resolveAlone(
          request(selection, [{ handoff: forgedPackageParentage, occurrenceId: 'package-parent-line' }]),
          preparedInOrder(anchor, suppliedPackage),
        );

        expect(staleParentage).toMatchObject({
          currentness: { status: 'STALE' },
          outcome: 'CATALOG_EQUIVALENCE_STALE',
        });
        expectSchemaValid(staleParentage);
      }),
    );

    suite.effect('rejects caller-asserted equivalence and changed Configuration or Set revisions', () =>
      Effect.gen(function* rejectsCallerAssertions() {
        const anchor = handoff();

        const assertedEquivalent = handoff({
          equivalentSelectionKey: anchor.equivalentSelectionKey,
          selection: otherSelection,
        });
        const ownerMeaning = handoff({
          equivalentSelectionKey: 'commerce.catalog.pricing-purpose:owner-meaning',
          ownerRevision: 'commerce.catalog.quantity:owner-meaning',
          selection: otherSelection,
        });
        const forged = yield* resolveAlone(
          request(selection, [{ handoff: assertedEquivalent, occurrenceId: 'forged-equivalence' }]),
          preparedInOrder(anchor, ownerMeaning),
        );
        expect(forged).toMatchObject({
          currentness: { status: 'STALE' },
          outcome: 'CATALOG_EQUIVALENCE_STALE',
        });
        expectSchemaValid(forged);

        const suppliedConfiguration = handoff({ selection: configuredSelection });
        const currentConfiguration = handoff({
          ownerRevision: 'commerce.catalog.quantity:configuration-11',
          selection: currentConfiguredSelection,
        });
        const staleConfiguration = yield* resolveAlone(
          request(selection, [{ handoff: suppliedConfiguration, occurrenceId: 'configuration-line' }]),
          preparedInOrder(anchor, currentConfiguration),
        );
        expect(staleConfiguration).toMatchObject({
          currentness: { status: 'STALE' },
          outcome: 'CATALOG_EQUIVALENCE_STALE',
        });
        expectSchemaValid(staleConfiguration);

        const suppliedSet = handoff({ selection: setSelection });
        const currentSet = handoff({
          ownerRevision: 'commerce.catalog.quantity:set-11',
          selection: currentSetSelection,
        });
        const staleSet = yield* resolveAlone(
          request(selection, [{ handoff: suppliedSet, occurrenceId: 'set-line' }]),
          preparedInOrder(anchor, currentSet),
        );
        expect(staleSet).toMatchObject({
          currentness: { status: 'STALE' },
          outcome: 'CATALOG_EQUIVALENCE_STALE',
        });
        expectSchemaValid(staleSet);
      }),
    );

    suite.effect('accepts a fresh Current attestation when material selection and quantity still agree', () =>
      Effect.gen(function* acceptsFreshOwnerRevision() {
        const current = handoff();
        const supplied = yield* Schema.decodeUnknownEffect(CatalogQuantityHandoffReadySchema)({
          ...current,
          completeness: { ...current.completeness, ownerRevision: 'commerce.catalog.quantity:old' },
          ownerRevision: 'commerce.catalog.quantity:old',
        });
        const result = yield* resolveAlone(
          request(selection, [{ handoff: supplied, occurrenceId: 'line-1' }]),
          preparedInOrder(current, current),
        );

        expect(result).toMatchObject({ currentness: { status: 'CURRENT' }, outcome: 'CATALOG_EQUIVALENCE_CONFIRMED' });
        expectSchemaValid(result);
      }),
    );

    suite.effect('reports a conflict when one repeated exact selection has contradictory Current meaning', () =>
      Effect.gen(function* detectsOwnerConflict() {
        const anchorMeaning = handoff({ equivalentSelectionKey: 'catalog-meaning:first' });
        const contradictoryMeaning = handoff({ equivalentSelectionKey: 'catalog-meaning:second' });
        const result = yield* resolveAlone(
          request(selection, [{ handoff: anchorMeaning, occurrenceId: 'line-1' }]),
          preparedInOrder(anchorMeaning, contradictoryMeaning),
        );

        expect(result).toMatchObject({
          currentness: { status: 'CONFLICT' },
          outcome: 'CATALOG_EQUIVALENCE_CONFLICT',
        });
        expectSchemaValid(result);
      }),
    );

    suite.effect('returns retryable unavailable when the owner Current reader is unavailable', () =>
      Effect.gen(function* reportsUnavailableReader() {
        const current = handoff();
        const result = yield* resolveAlone(request(selection, [{ handoff: current, occurrenceId: 'line-1' }]), {
          prepare: () =>
            Effect.fail(
              new CatalogPersistenceUnavailable({
                code: 'catalog_persistence_unavailable',
                reason: 'Catalog storage is unavailable',
              }),
            ),
        });

        expect(result).toMatchObject({
          currentness: { effectiveAt, status: 'UNAVAILABLE' },
          outcome: 'CATALOG_EQUIVALENCE_UNAVAILABLE',
          retryable: true,
        });
        expectSchemaValid(result);
      }),
    );

    suite.effect('keeps the original package cutoff on both exact assessments and aggregate evidence', () =>
      Effect.gen(function* preservesPackageLease() {
        const cutoff = '2026-09-28T12:03:00.000Z';
        const prior = handoff({ cutoff, selection: packageSelection });
        const fresh = handoff({ selection: packageSelection });
        const result = yield* resolveAlone(
          request(packageSelection, [{ handoff: prior, occurrenceId: 'package' }]),
          preparedInOrder(fresh, fresh),
        );
        const bounded = {
          handoff: { completeness: { nextApplicabilityBoundary: cutoff }, evidence: { validUntil: cutoff } },
        };
        expect(result).toMatchObject({
          assessments: [bounded, bounded],
          currentness: { validThrough: cutoff },
          currentnessEvidence: { validThrough: cutoff },
          evidence: { validThrough: cutoff },
          outcome: 'CATALOG_EQUIVALENCE_CONFIRMED',
        });
        expectSchemaValid(result);
      }),
    );

    suite.effect('refuses missing, inconsistent, expired or shortened package leases despite unchanged revisions', () =>
      Effect.gen(function* rejectsUnprovenPackageLease() {
        const fresh = handoff({ selection: packageSelection });
        const missing = handoff({ finiteValidity: false, selection: packageSelection });
        const short = handoff({ cutoff: '2026-09-28T12:03:00.000Z', selection: packageSelection });
        const later = '2026-09-28T12:03:00.000Z';
        const reread = yield* Schema.decodeUnknownEffect(CatalogQuantityHandoffReadySchema)({
          ...fresh,
          completeness: { ...fresh.completeness, observedAt: later },
          evidence: {
            ...fresh.evidence,
            assessedAt: later,
            membership: { ...fresh.evidence.membership, observedAt: later },
          },
        });
        const inconsistent = { ...fresh, completeness: short.completeness };
        for (const [prior, current, outcome] of [
          [missing, fresh, 'CATALOG_EQUIVALENCE_STALE'],
          [handoff({ cutoff: validThrough, selection: packageSelection }), fresh, 'CATALOG_EQUIVALENCE_STALE'],
          [inconsistent, fresh, 'CATALOG_EQUIVALENCE_STALE'],
          [short, reread, 'CATALOG_EQUIVALENCE_STALE'],
          [fresh, short, 'CATALOG_EQUIVALENCE_STALE'],
          [fresh, missing, 'CATALOG_EQUIVALENCE_UNVERIFIABLE'],
        ] as const) {
          const result = yield* resolveAlone(
            request(selection, [{ handoff: prior, occurrenceId: 'package' }]),
            preparedInOrder(handoff(), current),
          );
          expect(result.outcome).toBe(outcome);
          expectSchemaValid(result);
        }
      }),
    );

    suite.effect('bounds a Current selection with no scheduled end by a lease on a five-minute grid', () =>
      Effect.gen(function* leasesBoundarylessSelections() {
        const lease = '2026-09-28T12:10:00.000Z';
        const boundaryless = handoff({ finiteValidity: false });
        const result = yield* resolveAlone(
          request(selection, [{ handoff: boundaryless, occurrenceId: 'line-1' }]),
          preparedInOrder(boundaryless, boundaryless),
        );

        expect(result).toMatchObject({
          currentness: { effectiveAt, observedAt: effectiveAt, status: 'CURRENT', validThrough: lease },
          evidence: { status: 'CONFIRMED', validThrough: lease },
        });
        expectSchemaValid(result);

        // A scheduled end later than the lease never extends it.
        const finite = handoff();
        const mixed = yield* resolveAlone(
          request(selection, [{ handoff: boundaryless, occurrenceId: 'line-1' }]),
          preparedInOrder(finite, boundaryless),
        );
        expect(mixed).toMatchObject({
          currentness: { effectiveAt, observedAt: effectiveAt, status: 'CURRENT', validThrough: lease },
        });
        expectSchemaValid(mixed);
      }),
    );

    suite.effect(
      'still compares meanings of selections with no scheduled end and refuses them when not equivalent',
      () =>
        Effect.gen(function* rejectsBoundarylessNonEquivalence() {
          const anchor = handoff({ equivalentSelectionKey: 'catalog-meaning:anchor', finiteValidity: false });
          const member = handoff({
            equivalentSelectionKey: 'catalog-meaning:member',
            finiteValidity: false,
            selection: otherSelection,
          });
          const result = yield* resolveAlone(
            request(selection, [{ handoff: member, occurrenceId: 'line-1' }]),
            preparedInOrder(anchor, member),
          );

          expect(result).toMatchObject({
            currentness: { effectiveAt, observedAt: effectiveAt, status: 'CURRENT' },
            outcome: 'CATALOG_EQUIVALENCE_NON_EQUIVALENT',
          });
          expectSchemaValid(result);
        }),
    );

    suite.effect('rejects internally inconsistent or non-Pricing owner handoffs without reissuing their evidence', () =>
      Effect.gen(function* rejectsIncoherentOwnerEvidence() {
        const current = handoff();
        const nonPricing = yield* Schema.decodeUnknownEffect(CatalogQuantityHandoffReadySchema)({
          ...current,
          evidence: { ...current.evidence, purpose: 'CHECKOUT' },
        });
        const result = yield* resolveAlone(
          request(selection, [{ handoff: current, occurrenceId: 'line-1' }]),
          preparedInOrder(nonPricing, current),
        );

        expect(result).toMatchObject({
          assessments: [],
          currentness: { effectiveAt, status: 'UNVERIFIABLE' },
          outcome: 'CATALOG_EQUIVALENCE_UNVERIFIABLE',
        });
        expect(result).not.toHaveProperty('evidenceRef');
        expectSchemaValid(result);
      }),
    );

    suite.effect('answers a mixed set as each question alone, and no refusal or failure touches another question', () =>
      Effect.gen(function* answersMixedSet() {
        const current = handoff();
        const other = handoff({ equivalentSelectionKey: 'catalog-meaning:other', selection: otherSelection });
        const revised = yield* Schema.decodeUnknownEffect(CatalogQuantityHandoffReadySchema)({
          ...current,
          hierarchyRevision: 'commerce.catalog.hierarchy:superseded',
        });
        const foreignTenant = '99999999-9999-4999-8999-999999999999';
        const foreign = yield* Schema.decodeUnknownEffect(PricingPurposeEquivalenceQuestionSchema)(
          JSON.parse(
            JSON.stringify(request(selection, [{ handoff: current, occurrenceId: 'foreign' }])).replaceAll(
              tenantId,
              foreignTenant,
            ),
          ),
        );
        const unreadable = handoff({ selection: packageSelection });
        const questions = [
          request(selection, [{ handoff: current, occurrenceId: 'confirmed' }]),
          request(selection, [
            { handoff: current, occurrenceId: 'same' },
            { handoff: other, occurrenceId: 'another-meaning' },
          ]),
          foreign,
          request(selection, [{ handoff: revised, occurrenceId: 'superseded' }]),
          request(packageSelection, [{ handoff: unreadable, occurrenceId: 'unreadable' }]),
          request(otherSelection, [{ handoff: other, occurrenceId: 'confirmed-last' }]),
        ];
        const asked: CatalogQuantityHandoffRequest[][] = [];
        const reader = oneByOne({
          prepare: (input) => {
            if (input.selection.packageOption !== undefined) {
              return Effect.fail(
                new CatalogPersistenceUnavailable({
                  code: 'catalog_persistence_unavailable',
                  reason: 'Catalog storage is unavailable',
                }),
              );
            }
            return Effect.succeed(
              input.selection.variantRef.resourceId === otherSelection.variantRef.resourceId ? other : current,
            );
          },
        });
        const { answers } = yield* readPricingPurposeEquivalence({ questions }, tenantId, {
          prepareTogether: (inputs) => {
            asked.push([...inputs]);
            return reader.prepareTogether(inputs);
          },
        });
        expect(answers.map(({ outcome }) => outcome)).toEqual([
          'CATALOG_EQUIVALENCE_CONFIRMED',
          'CATALOG_EQUIVALENCE_NON_EQUIVALENT',
          'NOT_FOUND',
          'CATALOG_EQUIVALENCE_STALE',
          'CATALOG_EQUIVALENCE_UNAVAILABLE',
          'CATALOG_EQUIVALENCE_CONFIRMED',
        ]);
        expect(Schema.is(PricingPurposeEquivalenceResponseSchema)({ answers })).toBe(true);
        const alone = yield* Effect.forEach(
          questions,
          (question) => readPricingPurposeEquivalence({ questions: [question] }, tenantId, reader),
          { concurrency: 1 },
        );
        expect(answers).toEqual(alone.flatMap((response) => response.answers));

        // Anchors, first members, then the only second member: no two handoffs of one question share a pass, nothing is
        // read for another Tenant, and nothing more for a question Catalog already cannot answer.
        expect(asked.map((inputs) => inputs.length)).toEqual([5, 4, 1]);
        expect(asked.flat().some(({ selection: { productRef: product } }) => product.tenantId !== tenantId)).toBe(
          false,
        );
      }),
    );
  });

  it('takes from one to sixteen questions with at most five hundred members in all', () => {
    const current = handoff();
    const asking = (questions: number, members = 1) => ({
      questions: Array.from({ length: questions }, () =>
        request(
          selection,
          Array.from({ length: members }, (_, index) => ({ handoff: current, occurrenceId: `line-${index}` })),
        ),
      ),
    });
    const accepted = Schema.is(PricingPurposeEquivalenceRequestSchema);
    expect([asking(0), asking(1), asking(16), asking(17)].map(accepted)).toEqual([false, true, true, false]);
    expect([asking(2, 250), asking(2, 251)].map(accepted)).toEqual([true, false]);
  });
});
