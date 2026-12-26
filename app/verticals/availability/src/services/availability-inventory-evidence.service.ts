import type { CallOutcome } from '@app/core-runtime/sdk';
import {
  CatalogStockDemandSchema,
  CatalogToStockBindingResolutionRequestSchema,
  ResolvedCatalogStockDemandSchema,
} from '@app/inventory/api/catalog-to-stock-binding-resolution';
import type {
  CatalogToStockBindingAnswer,
  CatalogToStockBindingResolutionRequest,
  CatalogToStockBindingResolutionResponse,
} from '@app/inventory/api/catalog-to-stock-binding-resolution';
import { CurrentRelevantStockPositionSetRequestSchema } from '@app/inventory/api/current-relevant-stock-position-set';
import type {
  CurrentRelevantStockPositionSetRequest,
  currentRelevantStockPositionSetOperation,
} from '@app/inventory/api/current-relevant-stock-position-set';
import type {
  CurrentStockEvidenceForAvailabilityAnswer,
  CurrentStockEvidenceForAvailabilityRequest,
  CurrentStockEvidenceForAvailabilityResponse,
} from '@app/inventory/api/current-stock-evidence-for-availability';
import type {
  InventoryBackendConfigurationCurrentRequest,
  InventoryBackendConfigurationCurrentResponse,
} from '@app/inventory-contracts/inventory-backend-configuration-current';
import { StockSharingEligibilityResolutionRequestSchema } from '@app/inventory/api/stock-sharing-eligibility-resolution';
import type {
  StockSharingEligibilityAnswer,
  StockSharingEligibilityResolutionRequest,
  StockSharingEligibilityResolutionResponse,
} from '@app/inventory/api/stock-sharing-eligibility-resolution';
import { StockPositionRefSchema } from '@app/inventory/resources/stock-position';
import { Array as Arr, Effect, Match, Predicate, Result, Schema } from 'effect';

import type { AvailabilityExactSelectionMeaning } from '../../shared/domain/availability-catalog-owner.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilityUsablePosition } from '../domain/availability-reusable-quantity.ts';
import { positionAuthorityFailure } from '../domain/availability-source-authority.ts';
import type { AvailabilityStockDemand } from '../domain/availability-source-authority.ts';
import {
  OWNER_CALL_CONCURRENCY,
  askTogether,
  mapAnswer,
  ok,
  sameAnswerForAll,
  sameQuestions,
} from './availability-owner-set-call.ts';
import { availabilityEvidenceUnverifiable, availabilityOwnerAnswer } from './availability-public-evidence.service.ts';

type PositionSetResponse = (typeof currentRelevantStockPositionSetOperation)['response']['Type'];
type PositionSetAnswer = PositionSetResponse['answers'][number];
export type AvailabilityStockPositionSet = Extract<PositionSetAnswer, { readonly outcome: 'COMPLETE' }>;
export type AvailabilityPreviousCompleteness = AvailabilityStockPositionSet['completeness'];

/** The published Inventory reads of one execution. Availability reads nothing else about stock. */
export interface AvailabilityInventoryReads {
  readonly backendConfiguration: (
    request: InventoryBackendConfigurationCurrentRequest,
  ) => Effect.Effect<CallOutcome<InventoryBackendConfigurationCurrentResponse>>;
  readonly binding: (
    request: CatalogToStockBindingResolutionRequest,
  ) => Effect.Effect<CallOutcome<CatalogToStockBindingResolutionResponse>>;
  readonly positionSet: (
    request: CurrentRelevantStockPositionSetRequest,
  ) => Effect.Effect<CallOutcome<PositionSetResponse>>;
  readonly sharing: (
    request: StockSharingEligibilityResolutionRequest,
  ) => Effect.Effect<CallOutcome<StockSharingEligibilityResolutionResponse>>;
  readonly stockEvidence: (
    request: CurrentStockEvidenceForAvailabilityRequest,
  ) => Effect.Effect<CallOutcome<CurrentStockEvidenceForAvailabilityResponse>>;
}

export interface AvailabilityInventorySnapshot {
  readonly configuration: InventoryBackendConfigurationCurrentResponse['configuration'];
  readonly positions: readonly AvailabilityUsablePosition[];
  /** Absent when Inventory proves no complete candidate set; the Positions are then unknown, not none. */
  readonly set?: AvailabilityStockPositionSet;
}

/** One decision rests on the facts of every candidate Position. A larger candidate set stays INDETERMINATE. */
const MAXIMUM_POSITIONS = 12;

const sameDemand = Schema.toEquivalence(CatalogStockDemandSchema);
const sameMeaning = Schema.toEquivalence(CatalogStockDemandSchema.fields.exactSelectionMeaning);
const sameUnit = Schema.toEquivalence(CatalogStockDemandSchema.fields.unitRef);
const sameBindingRef = Schema.toEquivalence(ResolvedCatalogStockDemandSchema.fields.bindingRef);
const sameStockItem = Schema.toEquivalence(ResolvedCatalogStockDemandSchema.fields.stockItem);
const samePositionRef = Schema.toEquivalence(StockPositionRefSchema);

type Eligible = Extract<StockSharingEligibilityAnswer, { readonly outcome: 'ELIGIBLE' }>;
type Evidence = Extract<CurrentStockEvidenceForAvailabilityAnswer, { readonly outcome: 'EVIDENCE' }>;
type PositionRef = CurrentStockEvidenceForAvailabilityRequest['positionRefs'][number];
type Resolved = Extract<CatalogToStockBindingAnswer, { readonly outcome: 'RESOLVED' }>;

/* One item's answer reads as the outcome of a call that asked for that item alone. */
const notFound = (reason: string) => ({ _tag: 'NotFound' as const, reason });
const rejected = (code: string, reason: string) => ({ _tag: 'Rejected' as const, code, reason });

const bindingOutcome = (answer: CatalogToStockBindingAnswer): CallOutcome<Resolved> => {
  if (answer.outcome === 'RESOLVED') {
    return ok(answer);
  }
  return answer.outcome === 'NOT_FOUND'
    ? notFound('Inventory binds no Stock Item to the demand')
    : rejected(answer.reasonCode, answer.outcome);
};
const evidenceOutcome = (answer: CurrentStockEvidenceForAvailabilityAnswer): CallOutcome<Evidence> => {
  if (answer.outcome === 'EVIDENCE') {
    return ok(answer);
  }
  return answer.reasonCode === 'POSITION_NOT_FOUND'
    ? notFound('Inventory holds no such Stock Position')
    : rejected(answer.reasonCode, answer.outcome);
};
const sharingOutcome = (answer: StockSharingEligibilityAnswer): CallOutcome<Eligible> =>
  answer.outcome === 'ELIGIBLE' ? ok(answer) : rejected(answer.reasonCode, answer.outcome);

type Settled<Value> = Result.Result<Value, AvailabilityOwnerFailure>;

/** Takes every item that has not failed one step further; a failed item asks nothing more and hinders no other. */
const eachItem = <Item, Next>(
  items: readonly Settled<Item>[],
  step: (item: Item) => Effect.Effect<Next, AvailabilityOwnerFailure>,
): Effect.Effect<readonly Settled<Next>[]> =>
  Effect.forEach(items, (item) => Effect.fromResult(item).pipe(Effect.flatMap(step), Effect.result), {
    concurrency: 1,
  });

/** An INDETERMINATE decision keeps its cause here only: the outcome's kind, never a fact or identifier. */
const answered = <Value>(read: string) =>
  Effect.fnUntraced(function* answerOf(outcome: CallOutcome<Value>) {
    return yield* availabilityOwnerAnswer('INVENTORY', outcome).pipe(
      Effect.tapError(() =>
        Effect.logWarning('Inventory did not answer a stock read', { outcome: outcome._tag, read }),
      ),
    );
  });

const request = <A, I, Input>(schema: Schema.Codec<A, I>, input: Input): Effect.Effect<A, AvailabilityOwnerFailure> =>
  Schema.decodeUnknownEffect(Schema.toType(schema))(input).pipe(
    Effect.mapError((cause) => availabilityEvidenceUnverifiable('INVENTORY', cause)),
  );

/** Only Inventory's own "no applicable relation" proves that a Position is not shared into this context. */
const usabilityOf = (
  outcome: CallOutcome<Eligible>,
  positionRef: PositionRef,
  context: AvailabilitySharingContext,
): AvailabilityUsablePosition['usability'] | undefined =>
  Match.valueTags(outcome, {
    Forbidden: () => 'INDETERMINATE' as const,
    NotFound: () => 'INDETERMINATE' as const,
    Ok: ({ value: { decision } }) =>
      'evidenceRef' in context &&
      decision.contextEvidenceRef === context.evidenceRef &&
      samePositionRef(decision.positionRef, positionRef) &&
      decision.applicableRelationRefs.every((ref) => ref.tenantId === positionRef.tenantId)
        ? ('USABLE' as const)
        : undefined,
    Rejected: ({ code }) => {
      if (code !== 'NO_APPLICABLE_CURRENT_RELATION') {
        return 'INDETERMINATE' as const;
      }
      return 'evidenceRef' in context ? ('UNUSABLE' as const) : undefined;
    },
    Unavailable: () => 'INDETERMINATE' as const,
  });

export interface AvailabilityInventoryQuestion {
  readonly customerConfigurationId: string;
  /** Inventory requires a demand occurrence; this one names a read-only availability question. */
  readonly demandOccurrenceId: string;
  readonly exactSelectionMeaning: AvailabilityExactSelectionMeaning;
  readonly previousCompleteness?: AvailabilityPreviousCompleteness;
  /** The commerce context Inventory's sharing rule is asked for, or why none can be expressed. */
  readonly sharingContext: AvailabilitySharingContext;
  readonly subject: AvailabilityStockDemand;
}

export type AvailabilitySharingContext =
  (typeof StockSharingEligibilityResolutionRequestSchema.fields.commerceContextEvidence)['Encoded'];

/** One item of the group: its question and the demand Inventory is asked to resolve. */
const demandOf = Effect.fnUntraced(function* demandOf(question: AvailabilityInventoryQuestion) {
  const { customerConfigurationId, demandOccurrenceId, exactSelectionMeaning, subject } = question;
  const binding = yield* request(CatalogToStockBindingResolutionRequestSchema, {
    customerConfigurationId,
    demands: [
      {
        catalogSelection: subject.selection,
        exactSelectionMeaning,
        purchaseDemandOccurrenceId: demandOccurrenceId,
        quantity: subject.quantity.amount,
        unitRef: subject.quantity.unitRef,
      },
    ],
  });
  return { ...binding, question };
});
type Bound = Pick<CatalogToStockBindingResolutionResponse, 'customerConfigurationId'> & Resolved;
type Demanded = Effect.Success<ReturnType<typeof demandOf>>;

/** The Current binding of the demand, in the one selected backend, and the candidate set it leads to. */
const candidatesOf = Effect.fnUntraced(function* candidatesOf(
  { demands, question }: Demanded,
  configured: CallOutcome<InventoryBackendConfigurationCurrentResponse>,
  bound: CallOutcome<Bound>,
) {
  const { customerConfigurationId, previousCompleteness, subject } = question;
  const { tenantId } = subject.selection.productRef;
  const { configuration } =
    yield* answered<InventoryBackendConfigurationCurrentResponse>('backend-configuration')(configured);
  const { customerConfigurationId: boundConfigurationId, resolution } = yield* answered<Bound>('stock-binding')(bound);
  const { stockItem } = resolution;
  if (
    configuration.customerConfigurationId !== customerConfigurationId ||
    configuration.tenantId !== tenantId ||
    boundConfigurationId !== customerConfigurationId ||
    !demands.every(
      (demand) =>
        sameDemand(demand, resolution) &&
        sameUnit(stockItem.unitRef, demand.unitRef) &&
        sameMeaning(stockItem.exactSelectionMeaning, demand.exactSelectionMeaning),
    ) ||
    resolution.bindingRef.tenantId !== tenantId ||
    stockItem.lifecycle !== 'CURRENT' ||
    stockItem.stockItemRef.tenantId !== tenantId
  ) {
    return yield* availabilityEvidenceUnverifiable(
      'INVENTORY',
      'Inventory did not resolve the requested demand in the selected configuration',
    );
  }
  const ownerConfigurationRef = {
    moduleId: 'commerce.inventory',
    resourceId: configuration.configurationId,
    resourceType: 'commerce.inventory.inventory-backend-configuration',
    tenantId,
  };
  const candidates = {
    mode: 'POTENTIALLY_RELEVANT_POSITIONS' as const,
    scope: {
      customerConfigurationId,
      ownerConfigurationRef,
      stockItemRef: stockItem.stockItemRef,
      unitRef: subject.quantity.unitRef,
    },
  };
  const { questions } = yield* request(CurrentRelevantStockPositionSetRequestSchema, {
    questions: [previousCompleteness === undefined ? candidates : { ...candidates, previousCompleteness }],
  });
  return { configuration, ownerConfigurationRef, question, questions, resolution };
});
type Candidates = Effect.Success<ReturnType<typeof candidatesOf>>;

/** Every candidate Position of a complete set, each with the sharing question it needs. */
const positionsOf = Effect.fnUntraced(function* positionsOf(
  item: Candidates,
  observed: CallOutcome<PositionSetAnswer>,
) {
  const { ownerConfigurationRef, question } = item;
  const { tenantId } = question.subject.selection.productRef;
  const set = yield* answered<PositionSetAnswer>('position-set')(observed);
  if (set.outcome !== 'COMPLETE') {
    return { item, positions: [] };
  }
  if (set.completeness.scope.kind !== 'SAFELY_BROADER_SCOPE' || set.sharingEligibility !== 'NOT_EVALUATED') {
    return yield* availabilityEvidenceUnverifiable(
      'INVENTORY',
      'Inventory did not confirm the requested candidate scope',
    );
  }
  if (set.positionRefs.length > MAXIMUM_POSITIONS) {
    return yield* availabilityEvidenceUnverifiable(
      'INVENTORY',
      'The candidate Stock Position set exceeds one decision',
    );
  }
  if (
    set.positionRefs.some((ref) => ref.tenantId !== tenantId) ||
    new Set(set.positionRefs.map((ref) => ref.resourceId)).size !== set.positionRefs.length
  ) {
    return yield* availabilityEvidenceUnverifiable(
      'INVENTORY',
      'Inventory did not identify distinct Stock Positions in the selected Tenant',
    );
  }
  const positionRefs = set.positionRefs.toSorted((left, right) => left.resourceId.localeCompare(right.resourceId));
  const positions = yield* Effect.forEach(
    positionRefs,
    (positionRef) =>
      request(StockSharingEligibilityResolutionRequestSchema, {
        commerceContextEvidence: question.sharingContext,
        scopes: [{ customerConfigurationId: question.customerConfigurationId, ownerConfigurationRef, positionRef }],
      }).pipe(Effect.map((sharing) => ({ positionRef, sharing }))),
    { concurrency: 1 },
  );
  return { item, positions, set };
});
type Position = Effect.Success<ReturnType<typeof positionsOf>>['positions'][number];

/** The facts of one candidate Position, held against the binding that led to it. */
const usablePosition = Effect.fnUntraced(function* usablePosition(
  { configuration, question, resolution }: Candidates,
  { positionRef }: Position,
  read: CallOutcome<Evidence>,
  shared: CallOutcome<Eligible>,
): Effect.fn.Return<AvailabilityUsablePosition, AvailabilityOwnerFailure> {
  const { evidence } = yield* answered<Evidence>('stock-evidence')(read);
  if (
    !samePositionRef(evidence.position.ref, positionRef) ||
    evidence.position.lifecycle !== 'CURRENT' ||
    !Predicate.isTagged(evidence.stockLocation.lifecycle, 'ACTIVE') ||
    !sameBindingRef(evidence.binding.bindingRef, resolution.bindingRef) ||
    !sameStockItem(evidence.stockItem, resolution.stockItem) ||
    positionAuthorityFailure(evidence, question.subject, configuration) !== undefined
  ) {
    return yield* availabilityEvidenceUnverifiable(
      'INVENTORY',
      'Stock Position evidence does not match the resolved demand',
    );
  }
  const usability = usabilityOf(shared, positionRef, question.sharingContext);
  if (usability === undefined) {
    return yield* availabilityEvidenceUnverifiable(
      'INVENTORY',
      'Inventory did not confirm sharing for the requested Position and context',
    );
  }
  return { evidence, usability };
});

type Askers<Item> = Arr.NonEmptyReadonlyArray<Item>;

/* One call per step for all who take it, each answer handed back in the order asked. */
const askConfiguration = (reads: AvailabilityInventoryReads) => (askers: Askers<Demanded>) =>
  reads
    .backendConfiguration({ customerConfigurationId: askers[0].customerConfigurationId })
    .pipe(Effect.map((outcome) => sameAnswerForAll(askers, outcome)));

const boundOutcomes = ({ answers, customerConfigurationId }: CatalogToStockBindingResolutionResponse) =>
  answers.map((answer) =>
    mapAnswer(bindingOutcome(answer), (resolved): Bound => ({ ...resolved, customerConfigurationId })),
  );
const askBinding = (reads: AvailabilityInventoryReads) => (askers: Askers<Demanded>) =>
  reads
    .binding({
      customerConfigurationId: askers[0].customerConfigurationId,
      demands: askers.flatMap(({ demands }) => demands),
    })
    .pipe(Effect.map((outcome) => mapAnswer(outcome, boundOutcomes)));

const askPositionSet = (reads: AvailabilityInventoryReads) => (askers: Askers<Candidates>) =>
  reads
    .positionSet({ questions: askers.flatMap(({ questions }) => questions) })
    .pipe(Effect.map((outcome) => mapAnswer(outcome, ({ answers }) => answers.map(ok))));

const askStockEvidence = (reads: AvailabilityInventoryReads) => (askers: Askers<Position>) =>
  reads
    .stockEvidence({ positionRefs: askers.map(({ positionRef }) => positionRef) })
    .pipe(Effect.map((outcome) => mapAnswer(outcome, ({ answers }) => answers.map(evidenceOutcome))));

const askSharing = (reads: AvailabilityInventoryReads) => (askers: Askers<Position>) =>
  reads
    .sharing({
      commerceContextEvidence: askers[0].sharing.commerceContextEvidence,
      scopes: askers.flatMap(({ sharing }) => sharing.scopes),
    })
    .pipe(Effect.map((outcome) => mapAnswer(outcome, ({ answers }) => answers.map(sharingOutcome))));

/** Questions of one Customer Configuration in one commerce context, taken step by step together. */
const evidenceOfGroup = Effect.fnUntraced(function* evidenceOfGroup(
  reads: AvailabilityInventoryReads,
  group: readonly AvailabilityInventoryQuestion[],
) {
  const demanded = yield* eachItem(
    group.map((question) => Result.succeed(question)),
    demandOf,
  );
  const demands = Arr.getSuccesses(demanded);
  const [configured, bound] = yield* Effect.all(
    [askTogether(demands, askConfiguration(reads)), askTogether(demands, askBinding(reads))] as const,
    { concurrency: 2 },
  );
  const candidates = yield* eachItem(demanded, (item) => candidatesOf(item, configured(item), bound(item)));
  const observed = yield* askTogether(Arr.getSuccesses(candidates), askPositionSet(reads));
  const positioned = yield* eachItem(candidates, (item) => positionsOf(item, observed(item)));
  const positions = Arr.getSuccesses(positioned).flatMap((item) => item.positions);
  const [read, shared] = yield* Effect.all(
    [askTogether(positions, askStockEvidence(reads)), askTogether(positions, askSharing(reads))] as const,
    { concurrency: 2 },
  );
  return yield* eachItem(
    positioned,
    Effect.fnUntraced(function* snapshotOf({ item, positions: own, set }) {
      const usable = yield* Effect.forEach(
        own,
        (position) => usablePosition(item, position, read(position), shared(position)),
        { concurrency: 1 },
      );
      const snapshot: AvailabilityInventorySnapshot = { configuration: item.configuration, positions: usable };
      return set === undefined ? snapshot : { ...snapshot, set };
    }),
  );
});

const sameSharingContext = Schema.toEquivalence(
  Schema.toEncoded(StockSharingEligibilityResolutionRequestSchema.fields.commerceContextEvidence),
);

/**
 * Selected backend, Current binding, complete candidate set and the facts of every candidate, for each question asked
 * together. Every question settles on its own, in the order asked. Nothing is written.
 */
export const availabilityInventoryEvidenceForSet = Effect.fn('availabilityInventoryEvidenceForSet')(
  function* availabilityInventoryEvidenceForSet(
    reads: AvailabilityInventoryReads,
    questions: readonly AvailabilityInventoryQuestion[],
  ) {
    const groups = sameQuestions(
      questions,
      (left, right) =>
        left.customerConfigurationId === right.customerConfigurationId &&
        sameSharingContext(left.sharingContext, right.sharingContext),
    );
    const settled = new Map<AvailabilityInventoryQuestion, Settled<AvailabilityInventorySnapshot>>();
    yield* Effect.forEach(
      groups,
      Effect.fnUntraced(function* settleGroup(group) {
        const snapshots = yield* evidenceOfGroup(reads, group);
        for (const [index, question] of group.entries()) {
          const snapshot = snapshots[index];
          if (snapshot !== undefined) {
            settled.set(question, snapshot);
          }
        }
      }),
      { concurrency: OWNER_CALL_CONCURRENCY, discard: true },
    );
    return questions.flatMap((question) => settled.get(question) ?? []);
  },
);

export const availabilityInventoryEvidenceService = Effect.fn('availabilityInventoryEvidenceService')(
  function* availabilityInventoryEvidenceService(
    reads: AvailabilityInventoryReads,
    question: AvailabilityInventoryQuestion,
  ): Effect.fn.Return<AvailabilityInventorySnapshot, AvailabilityOwnerFailure> {
    const [snapshot] = yield* evidenceOfGroup(reads, [question]);
    return snapshot === undefined
      ? yield* availabilityEvidenceUnverifiable('INVENTORY', 'Inventory evidence was not settled')
      : yield* Effect.fromResult(snapshot);
  },
);
