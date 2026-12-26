import type { DateTime } from 'effect';
import { Effect, Schema } from 'effect';

import type {
  AssortmentCatalogSelection,
  AssortmentDecisionSubject,
  AssortmentOwnerResourceRef,
  AssortmentSetPurchaseComposition,
} from '../../shared/domain/decision-contracts.ts';
import { AssortmentCatalogSelectionSchema } from '../../shared/domain/decision-contracts.ts';
import type {
  AssortmentCategoryClassification,
  AssortmentCustomerGroupMembershipSet,
  AssortmentOwnerEvidencePort,
  AssortmentOwnerFailure,
} from '../../shared/domain/ports/owner-evidence.ts';
import { cannotVerify } from './purchase-decision-source.ts';

/**
 * The foreign owners' observations, asked outside any transaction (a declared call dies inside one). Each reader is one
 * owner's own Read; a reader that is not bound stays typed UNAVAILABLE, so every decision that needs it is INDETERMINATE.
 */
export type ForeignOwnerReaders = Pick<
  AssortmentOwnerEvidencePort,
  | 'resolveCatalogSelection'
  | 'resolveCategoryClassification'
  | 'resolveCustomerGroupMemberships'
  | 'resolveSetComposition'
>;

export const unavailableForeignOwnerReaders = (): ForeignOwnerReaders => ({
  resolveCatalogSelection: () => Effect.fail(cannotVerify()),
  resolveCategoryClassification: () => Effect.fail(cannotVerify()),
  resolveCustomerGroupMemberships: () => Effect.fail(cannotVerify()),
  resolveSetComposition: () => Effect.fail(cannotVerify()),
});

/** What one decision will ask the foreign owners about. */
export interface ForeignOwnerTargets {
  readonly composition: Pick<AssortmentSetPurchaseComposition, 'requiredComponents'> | undefined;
  readonly operationTime: DateTime.Utc;
  readonly selection: AssortmentCatalogSelection;
  readonly subject: AssortmentDecisionSubject;
}

const sameSelection = Schema.toEquivalence(AssortmentCatalogSelectionSchema);
const refKey = (reference: AssortmentOwnerResourceRef) =>
  `${reference.tenantId}/${reference.moduleId}/${reference.resourceType}/${reference.resourceId}`;

/** An observation whose owner could not answer is absent, never an answer: the port then fails closed on that key. */
const observed = <A>(effect: Effect.Effect<A, AssortmentOwnerFailure>) =>
  effect.pipe(
    Effect.map((value): A | undefined => value),
    Effect.orElseSucceed((): A | undefined => undefined),
  );

export interface Observation {
  readonly classifications: Map<string, AssortmentCategoryClassification>;
  readonly compositions: readonly {
    readonly resolution: Effect.Success<ReturnType<ForeignOwnerReaders['resolveSetComposition']>>;
    readonly selection: AssortmentCatalogSelection;
  }[];
  readonly memberships: Map<string, AssortmentCustomerGroupMembershipSet>;
  readonly selections: readonly {
    readonly resolution: Effect.Success<ReturnType<ForeignOwnerReaders['resolveCatalogSelection']>>;
    readonly selection: AssortmentCatalogSelection;
  }[];
}

const constituentSelections = ({
  composition,
  selection,
}: ForeignOwnerTargets): readonly AssortmentCatalogSelection[] => [
  selection,
  ...(composition?.requiredComponents.map(({ catalogSelection }) => catalogSelection) ?? []),
];

/** Observes every owner fact a decision of these targets can rest on, once. */
export const observeForeignOwners = Effect.fn('PurchaseOwners.observe')(function* observe(
  readers: ForeignOwnerReaders,
  targets: ForeignOwnerTargets,
): Effect.fn.Return<Observation> {
  const { operationTime, subject } = targets;
  const selections = constituentSelections(targets);
  const { tenantId } = targets.selection.productRef;
  const found = yield* Effect.all(
    {
      classifications: Effect.forEach(
        selections,
        ({ productRef }) =>
          observed(readers.resolveCategoryClassification({ productRef, tenantId, trustedAt: operationTime })).pipe(
            Effect.map((classification) => [refKey(productRef), classification] as const),
          ),
        { concurrency: 1 },
      ),
      memberships:
        subject.kind === 'IDENTIFIED' && subject.subject.kind === 'RETAIL_CUSTOMER_PROFILE'
          ? Effect.forEach(
              [subject.subject.profileRef],
              (profileRef) =>
                observed(readers.resolveCustomerGroupMemberships({ asOf: operationTime, profileRef, tenantId })).pipe(
                  Effect.map((set) => [refKey(profileRef), set] as const),
                ),
              { concurrency: 1 },
            )
          : Effect.succeed([]),
      resolved: Effect.forEach(
        selections,
        (selection) =>
          observed(readers.resolveCatalogSelection({ selection, tenantId })).pipe(
            Effect.map((resolution) => ({ resolution, selection })),
          ),
        { concurrency: 1 },
      ),
      sets:
        targets.selection.variantKind === 'SET'
          ? observed(readers.resolveSetComposition({ selection: targets.selection, tenantId })).pipe(
              Effect.map((resolution) => [{ resolution, selection: targets.selection }]),
            )
          : Effect.succeed([]),
    },
    { concurrency: 1 },
  );
  return {
    classifications: new Map(
      found.classifications.flatMap(([key, value]) => (value === undefined ? [] : [[key, value] as const])),
    ),
    compositions: found.sets.flatMap(({ resolution, selection }) =>
      resolution === undefined ? [] : [{ resolution, selection }],
    ),
    memberships: new Map(
      found.memberships.flatMap(([key, value]) => (value === undefined ? [] : [[key, value] as const])),
    ),
    selections: found.resolved.flatMap(({ resolution, selection }) =>
      resolution === undefined ? [] : [{ resolution, selection }],
    ),
  };
});

/** Several observations as one: what any of them found, the later found overriding the earlier for the same key. */
export const mergeObservations = (observations: readonly Observation[]): Observation => ({
  classifications: new Map(observations.flatMap(({ classifications }) => [...classifications])),
  compositions: observations.flatMap(({ compositions }) => compositions),
  memberships: new Map(observations.flatMap(({ memberships }) => [...memberships])),
  selections: observations.flatMap(({ selections }) => selections),
});

/**
 * The owner-evidence port of one decision, answering from observations already made. What the decision resolves comes
 * from `first`; every re-verification of a proof is answered by `second`, a later observation of the same owners, whose
 * evidence the final revalidation compares with the evidence the decision rests on: any change is then a changed fact.
 */
export const snapshotOwnerEvidencePort = (
  first: Observation,
  second: Observation,
  base: AssortmentOwnerEvidencePort,
): AssortmentOwnerEvidencePort => {
  const secondCurrentness = [...second.classifications.values()].flatMap(({ currentness }) => currentness);
  const secondCompleteness = [
    ...[...second.classifications.values()].map(({ completeness }) => completeness),
    ...[...second.memberships.values()].map(({ completeness }) => completeness),
  ];
  return {
    ...base,
    resolveCatalogSelection: ({ selection }) => {
      const found = first.selections.find((item) => sameSelection(item.selection, selection));
      return found === undefined ? Effect.fail(cannotVerify()) : Effect.succeed(found.resolution);
    },
    resolveCategoryClassification: ({ productRef }) => {
      const found = first.classifications.get(refKey(productRef));
      return found === undefined ? Effect.fail(cannotVerify()) : Effect.succeed(found);
    },
    resolveCustomerGroupMemberships: ({ profileRef }) => {
      const found = first.memberships.get(refKey(profileRef));
      return found === undefined ? Effect.fail(cannotVerify()) : Effect.succeed(found);
    },
    resolveSetComposition: ({ selection }) => {
      const found = first.compositions.find((item) => sameSelection(item.selection, selection));
      return found === undefined ? Effect.fail(cannotVerify()) : Effect.succeed(found.resolution);
    },
    verifyFactCurrentness: ({ factRef, observedAt }) => {
      const found = secondCurrentness.find((fact) => refKey(fact.factRef) === refKey(factRef));
      return found === undefined ? Effect.fail(cannotVerify()) : Effect.succeed({ evidence: found, observedAt });
    },
    verifySetCompleteness: ({ predicate, scopeRef }) => {
      const found = secondCompleteness.find(
        (evidence) => evidence.predicate === predicate && refKey(evidence.proof.evidenceRef) === refKey(scopeRef),
      );
      return found === undefined ? Effect.fail(cannotVerify()) : Effect.succeed({ evidence: found });
    },
  };
};
