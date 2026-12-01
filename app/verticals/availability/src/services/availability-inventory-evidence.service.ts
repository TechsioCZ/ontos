import type { CallOutcome } from '@app/core-runtime/sdk';
import { CatalogToStockBindingResolutionRequestSchema } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import type {
  CatalogToStockBindingResolutionRequest,
  CatalogToStockBindingResolutionResponse,
} from '@app/inventory/api/catalog-to-stock-binding-resolution';
import { CurrentRelevantStockPositionSetRequestSchema } from '@app/inventory/api/current-relevant-stock-position-set';
import type {
  CurrentRelevantStockPositionSetRequest,
  currentRelevantStockPositionSetOperation,
} from '@app/inventory/api/current-relevant-stock-position-set';
import { CurrentStockEvidenceForAvailabilityRequestSchema } from '@app/inventory/api/current-stock-evidence-for-availability';
import type {
  CurrentStockEvidenceForAvailabilityRequest,
  CurrentStockEvidenceForAvailabilityResponse,
} from '@app/inventory/api/current-stock-evidence-for-availability';
import { InventoryBackendConfigurationCurrentRequestSchema } from '@app/inventory/api/inventory-backend-configuration-current';
import type {
  InventoryBackendConfigurationCurrentRequest,
  InventoryBackendConfigurationCurrentResponse,
} from '@app/inventory/api/inventory-backend-configuration-current';
import { StockSharingEligibilityResolutionRequestSchema } from '@app/inventory/api/stock-sharing-eligibility-resolution';
import type {
  StockSharingEligibilityResolutionRequest,
  StockSharingEligibilityResolutionResponse,
} from '@app/inventory/api/stock-sharing-eligibility-resolution';
import { Effect, Match, Schema } from 'effect';

import type { AvailabilityExactSelectionMeaning } from '../../shared/domain/availability-catalog-owner.ts';
import {
  AvailabilityOwnerEvidenceUnavailable,
  AvailabilityOwnerEvidenceUnverifiable,
} from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilitySubject } from '../../shared/domain/availability-subject.ts';
import type { AvailabilityUsablePosition } from '../domain/availability-reusable-quantity.ts';

type PositionSetResponse = (typeof currentRelevantStockPositionSetOperation)['response']['Type'];
export type AvailabilityStockPositionSet = Extract<PositionSetResponse, { readonly outcome: 'COMPLETE' }>;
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

/**
 * One decision reads two facts per candidate Position, twice when it revalidates. A larger candidate set cannot be
 * proven within one read's call budget and stays INDETERMINATE.
 */
const MAXIMUM_POSITIONS = 12;
const POSITION_CONCURRENCY = 4;

const unavailable = (cause: unknown) => {
  const failure = new AvailabilityOwnerEvidenceUnavailable({ owner: 'INVENTORY' });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};
const unverifiable = (cause: unknown) => {
  const failure = new AvailabilityOwnerEvidenceUnverifiable({ owner: 'INVENTORY' });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/** A missing or refused record is never a stock fact: it leaves the evidence unverifiable, not zero. */
const stockFact = <Value>(outcome: CallOutcome<Value>): Effect.Effect<Value, AvailabilityOwnerFailure> =>
  Match.valueTags(outcome, {
    Forbidden: (refusal) => Effect.fail(unavailable(refusal)),
    NotFound: (absence) => Effect.fail(unverifiable(absence)),
    Ok: ({ value }) => Effect.succeed(value),
    Rejected: (rejection) => Effect.fail(unverifiable(rejection)),
    Unavailable: (outage) => Effect.fail(unavailable(outage)),
  });
/** An INDETERMINATE decision keeps its cause here only: the outcome's kind, never a fact or identifier. */
const answered = <Value>(read: string) =>
  Effect.fnUntraced(function* answerOf(outcome: CallOutcome<Value>) {
    return yield* stockFact(outcome).pipe(
      Effect.tapError(() =>
        Effect.logWarning('Inventory did not answer a stock read', { outcome: outcome._tag, read }),
      ),
    );
  });

const request = <A, I, Input>(schema: Schema.Codec<A, I>, input: Input): Effect.Effect<A, AvailabilityOwnerFailure> =>
  Schema.decodeUnknownEffect(Schema.toType(schema))(input).pipe(Effect.mapError(unverifiable));

/**
 * Inventory's sharing rule is evaluated for the Commerce-verified context only. A context Inventory cannot express
 * (another Channel, or no verified storefront) is passed on as unverifiable, so no Position counts as shared.
 */
const sharingContext = (subject: AvailabilitySubject, customerConfigurationId: string) => {
  const { contextVerification, dimensions } = subject.purchasingContext;
  const { currentness, verificationRef, verifiedScope } = contextVerification.evidence;
  const { channelId, legalEntityId, marketId, tenantId } = verifiedScope;
  const storefrontApp = dimensions?.storefrontRef;
  if ((channelId !== 'B2C' && channelId !== 'B2B') || storefrontApp === undefined) {
    return {
      _tag: 'UNVERIFIABLE' as const,
      customerConfigurationId,
      reason: 'OWNER_EVIDENCE_MISSING' as const,
      tenantId,
    };
  }
  return {
    channel: channelId,
    commerceMarketRef: {
      moduleId: 'commerce.market-catalog' as const,
      resourceId: marketId,
      resourceType: 'commerce.market-catalog.market' as const,
      tenantId,
    },
    customerConfigurationId,
    evidenceRef: verificationRef,
    observedAt: currentness.observedAt,
    sellingLegalEntityRef: {
      moduleId: 'core.identity' as const,
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity' as const,
      tenantId,
    },
    status: 'CURRENT_OWNER_VERIFIED' as const,
    storefrontRef: { appId: storefrontApp, tenantId },
    tenantId,
  };
};

/** Only Inventory's own "no applicable relation" proves that a Position is not shared into this context. */
const usabilityOf = (
  outcome: CallOutcome<StockSharingEligibilityResolutionResponse>,
): AvailabilityUsablePosition['usability'] =>
  Match.valueTags(outcome, {
    Forbidden: () => 'INDETERMINATE' as const,
    NotFound: () => 'INDETERMINATE' as const,
    Ok: () => 'USABLE' as const,
    Rejected: ({ code }) =>
      code === 'NO_APPLICABLE_CURRENT_RELATION' ? ('UNUSABLE' as const) : ('INDETERMINATE' as const),
    Unavailable: () => 'INDETERMINATE' as const,
  });

export interface AvailabilityInventoryQuestion {
  readonly customerConfigurationId: string;
  /** Inventory requires a demand occurrence; this one names a read-only availability question. */
  readonly demandOccurrenceId: string;
  readonly exactSelectionMeaning: AvailabilityExactSelectionMeaning;
  readonly previousCompleteness?: AvailabilityPreviousCompleteness;
  readonly subject: AvailabilitySubject;
}

/** Selected backend, Current binding, complete candidate set and the facts of every candidate. Nothing is written. */
export const availabilityInventoryEvidenceService = Effect.fn('availabilityInventoryEvidenceService')(
  function* availabilityInventoryEvidenceService(
    reads: AvailabilityInventoryReads,
    question: AvailabilityInventoryQuestion,
  ): Effect.fn.Return<AvailabilityInventorySnapshot, AvailabilityOwnerFailure> {
    const { customerConfigurationId, demandOccurrenceId, exactSelectionMeaning, previousCompleteness, subject } =
      question;
    const { tenantId } = subject.selection.productRef;
    const [{ configuration }, { resolution }] = yield* Effect.all(
      [
        request(InventoryBackendConfigurationCurrentRequestSchema, {
          customerConfigurationId,
        }).pipe(Effect.flatMap(reads.backendConfiguration), Effect.flatMap(answered('backend-configuration'))),
        request(CatalogToStockBindingResolutionRequestSchema, {
          customerConfigurationId,
          demand: {
            catalogSelection: subject.selection,
            exactSelectionMeaning,
            purchaseDemandOccurrenceId: demandOccurrenceId,
            quantity: subject.quantity.amount,
            unitRef: subject.quantity.unitRef,
          },
        }).pipe(Effect.flatMap(reads.binding), Effect.flatMap(answered('stock-binding'))),
      ] as const,
      { concurrency: 2 },
    );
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
        stockItemRef: resolution.stockItem.stockItemRef,
        unitRef: subject.quantity.unitRef,
      },
    };
    const set = yield* request(
      CurrentRelevantStockPositionSetRequestSchema,
      previousCompleteness === undefined ? candidates : { ...candidates, previousCompleteness },
    ).pipe(Effect.flatMap(reads.positionSet), Effect.flatMap(answered('position-set')));
    if (set.outcome !== 'COMPLETE') {
      return { configuration, positions: [] };
    }
    if (set.positionRefs.length > MAXIMUM_POSITIONS) {
      return yield* unverifiable('The candidate Stock Position set exceeds one decision');
    }
    const positionRefs = set.positionRefs.toSorted((left, right) => left.resourceId.localeCompare(right.resourceId));
    const context = sharingContext(subject, customerConfigurationId);
    const positions = yield* Effect.forEach(
      positionRefs,
      Effect.fnUntraced(function* readPosition(positionRef) {
        const [{ evidence }, sharing] = yield* Effect.all(
          [
            request(CurrentStockEvidenceForAvailabilityRequestSchema, { positionRef }).pipe(
              Effect.flatMap(reads.stockEvidence),
              Effect.flatMap(answered('stock-evidence')),
            ),
            request(StockSharingEligibilityResolutionRequestSchema, {
              commerceContextEvidence: context,
              scope: { customerConfigurationId, ownerConfigurationRef, positionRef },
            }).pipe(Effect.flatMap(reads.sharing)),
          ] as const,
          { concurrency: 2 },
        );
        return { evidence, usability: usabilityOf(sharing) };
      }),
      { concurrency: POSITION_CONCURRENCY },
    );
    return { configuration, positions, set };
  },
);
